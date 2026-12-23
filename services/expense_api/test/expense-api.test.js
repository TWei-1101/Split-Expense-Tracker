import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import { chmod, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildExpenseRecord } from '../../../src/lib/expense-record.js';
import { calculateBalances } from '../../../src/lib/settlement.js';
import { createExpenseService, createRateProvider, parseQuickAdd } from '../expense-service.js';
import { createAuthenticator, loadConfig, readPrivateFile } from '../config.js';
import { createMcpHandler } from '../mcp.js';
import { createFirestoreStore } from '../firestore-store.js';
import { actor, otherActor, memoryStore } from './memory-store.js';

const clock = () => new Date('2026-12-22T11:00:00Z');
const options = { now: clock, getRates: async () => ({ KRW: 0.025, JPY: 0.2, TWD: 1 }) };
const draft = { payer: '廷瑋', description: '午餐', amount: 12000, idempotencyKey: 'lunch' };

test('quick_add 解析多詞品項、千分位與臨時份數，拒絕格式錯誤', () => {
  assert.deepEqual(parseQuickAdd(' 廷瑋   郁軒２ 郁傑0  韓式 晚餐 30,000 '), {
    payer: '廷瑋', description: '韓式 晚餐', amount: 30000,
    shareOverrides: [{ member: '郁軒', shares: 2 }, { member: '郁傑', shares: 0 }],
  });
  for (const text of ['廷瑋', '廷瑋 晚餐 0', '廷瑋 晚餐 12,00', '廷瑋 郁軒-1 晚餐 3', '廷瑋 郁軒2 3']) {
    assert.throws(() => parseQuickAdd(text), { code: 'INVALID_INPUT' });
  }
});

test('選最近支出的帳本/幣別並以共用模組建立支出，單筆覆寫不更動設定', async () => {
  const store = memoryStore();
  const api = createExpenseService(store, options);
  const lunch = await api.quickAdd(actor, { text: '廷瑋 午餐 12000', idempotencyKey: 'lunch' });
  const dinner = await api.quickAdd(actor, { text: '廷瑋 郁軒2 郁傑0 晚餐 30000', idempotencyKey: 'dinner' });
  assert.deepEqual(lunch.book, { id: 'owner', name: '釜山' });
  assert.deepEqual(lunch.expense, {
    ...buildExpenseRecord({
      description: '午餐', originalAmount: 12000, currency: 'KRW', exchangeRate: 0.025, payerName: 'owner',
      shares: { owner: 1, member: 3, third: 1 }, category: 'food', occurredAt: clock(), source: 'api',
    }),
    id: lunch.id, appId: 'mock', creatorId: 'owner', createdBy: 'agent:codex',
  });
  assert.deepEqual(dinner.expense.shares, { owner: 1, member: 2 });
  assert.deepEqual(calculateBalances(['owner', 'member', 'third'], [dinner.expense]), {
    owner: 500, member: -500, third: 0,
  });
  assert.deepEqual(store.state.settings.get('owner').defaultShares, { owner: 1, member: 3, third: 1 });
  const overridden = await api.add(actor, { ...draft, book: '舊帳本', currency: 'TWD', idempotencyKey: 'older-lunch' });
  assert.equal(overridden.book.id, 'older');
  assert.equal(overridden.expense.amountInTWD, 12000);

  const listed = await api.listExpenses(actor, { book: 'owner', limit: 1 });
  assert.equal(listed.expenses.length, 1);
  assert.equal(listed.expenses[0].source, 'api');
  assert.deepEqual((await api.listMembers(actor, { book: 'owner' })).members.map(m => m.name), ['廷瑋', '郁軒', '郁傑']);
});

test('按 allowlist 與實際成員身份限制讀寫，姓名未知或歧義時不寫入', async () => {
  const store = memoryStore();
  const api = createExpenseService(store, options);
  assert.deepEqual((await api.listBooks(actor)).map(book => book.id), ['owner', 'older']);
  for (const book of ['unlisted', 'revoked', '不存在']) {
    await assert.rejects(api.add(actor, { ...draft, book }), { code: 'BOOK_FORBIDDEN' });
    await assert.rejects(api.listExpenses(actor, { book }), { code: 'BOOK_FORBIDDEN' });
    await assert.rejects(api.listMembers(actor, { book }), { code: 'BOOK_FORBIDDEN' });
  }
  await assert.rejects(api.add(actor, { ...draft, payer: '不知道' }), error =>
    error.code === 'INVALID_MEMBER' && error.details.members.includes('廷瑋'));
  await assert.rejects(api.quickAdd(actor, { text: '廷瑋 不知道2 晚餐 100', idempotencyKey: 'unknown' }), { code: 'INVALID_MEMBER' });
  await assert.rejects(api.add(actor, { ...draft, description: '[結清] 晚餐' }), { code: 'INVALID_INPUT' });
  await assert.rejects(api.add(actor, { ...draft, shareOverrides: [
    { member: '廷瑋', shares: 0 }, { member: '郁軒', shares: 0 }, { member: '郁傑', shares: 0 },
  ] }), { code: 'INVALID_INPUT' });
  store.state.profiles.member = '廷瑋';
  await assert.rejects(api.add(actor, draft), { code: 'INVALID_MEMBER' });
  assert.equal(store.state.operations.size, 0);
});

test('冪等交易防止同時重送及預設帳本切換後重複寫入', async () => {
  const store = memoryStore();
  const api = createExpenseService(store, options);
  const results = await Promise.all([api.add(actor, draft), api.add(actor, draft)]);
  assert.deepEqual(results.map(result => result.status).sort(), ['already_recorded', 'recorded']);
  assert.equal(results[0].id, results[1].id);
  assert.equal(store.state.operations.size, 1);
  store.state.expenses.get('older').get('old').timestamp = new Date('2027-01-01T00:00:00Z');
  assert.equal((await api.add(actor, draft)).book.id, 'owner');
  await assert.rejects(api.add(actor, { ...draft, amount: 2, force: true }), { code: 'IDEMPOTENCY_CONFLICT' });
  store.state.books.get('owner').members = ['member'];
  await assert.rejects(api.add(actor, draft), { code: 'BOOK_FORBIDDEN' });
  await assert.rejects(api.undo(actor, { id: results[0].id }), { code: 'BOOK_FORBIDDEN' });
});

test('重複偵測沿用 App 分類與舊金額欄位，確認 force 後才寫入', async () => {
  const store = memoryStore();
  const api = createExpenseService(store, options);
  const existing = store.state.expenses.get('owner').get('existing');
  Object.assign(existing, { payerName: 'owner', category: 'food', originalAmount: undefined, amount: 12000 });
  await assert.rejects(api.add(actor, draft), error =>
    error.code === 'POSSIBLE_DUPLICATE' && error.details.matches[0].id === 'existing');
  assert.equal(store.state.operations.size, 0);
  const added = await api.add(actor, { ...draft, force: true });
  assert.equal(added.status, 'recorded');
  assert.equal(store.state.expenses.get('owner').size, 2);
});

test('撤銷只允許真正透過此 agent API 建立的支出，並保留冪等紀錄', async () => {
  const store = memoryStore();
  const api = createExpenseService(store, options);
  const added = await api.add(actor, draft);
  Object.assign(store.state.expenses.get('owner').get('existing'), { source: 'api', createdBy: 'agent:codex', creatorId: 'owner' });
  await assert.rejects(api.undo(actor, { id: 'existing' }), { code: 'UNDO_FORBIDDEN' });
  await assert.rejects(api.undo(otherActor, { id: added.id }), { code: 'UNDO_FORBIDDEN' });
  assert.equal((await api.undo(actor, { id: added.id })).status, 'undone');
  assert.deepEqual(store.state.recycled.get(added.id), { id: added.id, deletedAt: clock(), expense: added.expense });
  assert.equal(store.state.expenses.get('owner').size, 1);
  assert.equal((await api.undo(actor, { id: added.id })).status, 'already_undone');
  assert.equal((await api.add(actor, draft)).status, 'already_undone');
});

test('無唯一最新帳本須指定 book，空帳本預設 TWD', async () => {
  const api = createExpenseService(memoryStore({ empty: true }), options);
  await assert.rejects(api.add(actor, draft), { code: 'AMBIGUOUS_BOOK' });
  assert.equal((await api.add(actor, { ...draft, book: 'owner' })).expense.currency, 'TWD');
});

test('共用 Frankfurter 換算和硬編碼 fallback，斷線時保留最近一次成功匯率', async () => {
  let now = 0;
  let ok = true;
  const getRates = createRateProvider({
    now: () => now,
    fetchRates: async url => {
      assert.ok(url.startsWith('https://api.frankfurter.dev/v2/rates?base=TWD'));
      return { ok, json: async () => [{ base: 'TWD', quote: 'KRW', rate: 40 }] };
    },
  });
  assert.equal((await getRates()).KRW, 0.025);
  assert.equal((await getRates()).JPY, 0.25);
  ok = false;
  now = 3_700_000;
  assert.equal((await getRates()).KRW, 0.025);
  assert.equal((await createRateProvider({ fetchRates: async () => ({ ok: false }) })()).KRW, 0.023);
  const afterRestart = createRateProvider({ cachedRates: { KRW: 0.025, JPY: -1 }, fetchRates: async () => ({ ok: false }) });
  assert.equal((await afterRestart()).KRW, 0.025);
  assert.equal((await afterRestart()).JPY, 0.25);
});

test('機密檔權限及 HTTPS 區網設定', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'expense-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'config.json');
  const config = {
    host: '192.168.0.10', port: 8789, projectId: 'example-test', appId: 'mock',
    allowedHosts: ['192.168.0.10:8789'], agents: { codex: { uid: 'owner', bookIds: ['owner'], tokenFile: path } },
  };
  await writeFile(path, JSON.stringify(config), { mode: 0o600 });
  assert.throws(() => loadConfig(path), /tls_required_for_lan/);
  await chmod(path, 0o644);
  assert.throws(() => readPrivateFile(path), /private_file_permissions/);
  assert.throws(() => createAuthenticator({ one: config.agents.codex, two: config.agents.codex }, () => 't'.repeat(32)), /duplicate_agent_token/);
});

test('官方 MCP client 可認證呼叫，拒絕錯誤 token、Origin、Host 和過大 body', async t => {
  const store = memoryStore();
  const api = createExpenseService(store, options);
  const token = 'x'.repeat(32);
  const authenticate = createAuthenticator({ codex: { ...actor, tokenFile: 'mock' } }, () => token);
  const allowedHosts = [];
  const server = createServer(createMcpHandler({ api, authenticate, allowedHosts }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const host = `127.0.0.1:${server.address().port}`;
  allowedHosts.push(host);
  const url = new URL(`http://${host}/mcp`);
  assert.equal((await fetch(url, { method: 'POST' })).status, 401);
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  assert.equal((await fetch(url, {
    method: 'POST', headers: { ...headers, Authorization: `Bearer ${'z'.repeat(32)}` },
  })).status, 401);
  assert.equal((await fetch(url, { method: 'POST', headers: { ...headers, Origin: 'https://bad.example' } })).status, 403);
  assert.equal((await fetch(url, { method: 'POST', headers, body: ' '.repeat(16_385) })).status, 413);
  const badHost = await new Promise((resolve, reject) => {
    const req = request(url, { method: 'POST', headers: { ...headers, Host: 'bad.example' } }, response => {
      response.resume();
      resolve(response.statusCode);
    });
    req.on('error', reject);
    req.end('{}');
  });
  assert.equal(badHost, 403);
  const client = new Client({ name: 'expense-api-tests', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }));
  t.after(() => client.close());
  assert.equal((await client.listTools()).tools.length, 8);
  const call = args => client.callTool({ name: 'quick_add', arguments: args });
  const denied = await call({ text: '廷瑋 午餐 12000', idempotencyKey: 'one', book: 'revoked' });
  assert.equal(denied.structuredContent.code, 'BOOK_FORBIDDEN');
  const unauthorizedForce = await call({ text: '廷瑋 午餐 12000', idempotencyKey: 'one', force: 'true' });
  assert.equal(unauthorizedForce.isError, true);
  assert.equal(store.state.operations.size, 0);
  const added = await call({ text: '廷瑋 午餐 12000', idempotencyKey: 'one' });
  assert.equal(added.structuredContent.expense.originalAmount, 12000);
  const id = added.structuredContent.id;
  const updated = await client.callTool({
    name: 'update_expense', arguments: { id, amount: 6000, idempotencyKey: 'mcp-edit' },
  });
  assert.equal(updated.structuredContent.expense.originalAmount, 6000);
  const settlement = await client.callTool({ name: 'get_settlement', arguments: { book: 'owner' } });
  assert.equal(settlement.structuredContent.expenseCount, 2);
  const page = await client.callTool({ name: 'list_expenses', arguments: { book: 'owner', limit: 1 } });
  assert.ok(page.structuredContent.nextCursor);
  assert.equal(page.structuredContent.expenses[0].originalAmount, 6000);
  const undid = await client.callTool({ name: 'undo_expense', arguments: { id: added.structuredContent.id } });
  assert.equal(undid.structuredContent.status, 'undone');
});

test('Firebase adapter commits each App expense write together with its ledger change', async () => {
  const artifact = 'artifacts/mock';
  const group = `${artifact}/groups/owner`;
  const documents = new Map([
    [group, { name: '釜山', owner: 'owner', members: ['owner'] }],
    [`${artifact}/public_profiles/owner`, { displayName: '廷瑋' }],
    [`${group}/settings/members`, { list: [], defaultShares: { owner: 2 } }],
  ]);
  let commitCount = 0;
  function ref(path) {
    return { path, collection: id => ref(`${path}/${id}`), doc: id => ref(`${path}/${id}`) };
  }
  function document(path) {
    return {
      id: path.split('/').at(-1), exists: documents.has(path),
      data: () => documents.get(path), get: key => documents.get(path)?.[key],
    };
  }
  const db = {
    collection: ref,
    async runTransaction(run) {
      const writes = [];
      const checkedRead = path => {
        assert.equal(writes.length, 0, 'all reads must precede writes');
        return document(path);
      };
      const result = await run({
        get: async ({ path }) => {
          if (!path.endsWith('/expenses')) return checkedRead(path);
          return { docs: [...documents.keys()].filter(key => key.startsWith(`${path}/`)).map(checkedRead) };
        },
        getAll: async (...refs) => refs.map(({ path }) => checkedRead(path)),
        create: ({ path }, data) => {
          assert.equal(documents.has(path), false);
          writes.push(() => documents.set(path, data));
        },
        update: ({ path }, data) => writes.push(() => documents.set(path, { ...documents.get(path), ...data })),
        delete: ({ path }) => writes.push(() => documents.delete(path)),
      });
      writes.forEach(write => write());
      commitCount += Number(writes.length > 0);
      return result;
    },
  };
  const auth = { getUser: () => assert.fail('public profile already contains the display name') };
  const api = createExpenseService(createFirestoreStore({ db, auth, appId: 'mock' }), options);
  const added = await api.add(actor, { ...draft, book: 'owner' });
  const active = `${group}/expenses/${added.id}`;
  const ledger = `${artifact}/expense-api-operations/${added.id}`;
  const recycled = `${group}/expense-recycle-bin/${added.id}`;
  assert.equal(documents.get(active).shares.owner, 2);
  assert.equal(documents.get(ledger).agent, 'codex');
  assert.equal(commitCount, 1);
  const patch = { id: added.id, description: '早餐', idempotencyKey: 'adapter-edit' };
  await api.update(actor, patch);
  assert.equal(documents.get(active).description, '早餐');
  assert.equal(documents.get(active).updatedBy, 'agent:codex');
  assert.equal([...documents.values()].find(value => value.kind === 'update').expenseId, added.id);
  assert.equal(commitCount, 2);
  assert.equal((await api.update(actor, patch)).status, 'already_updated');
  assert.equal(commitCount, 2);
  await api.undo(actor, { id: added.id });
  assert.equal(documents.has(active), false);
  assert.equal(documents.get(recycled).expense.creatorId, 'owner');
  assert.equal(documents.get(recycled).expense.description, '早餐');
  assert.equal(documents.get(ledger).undone, true);
  assert.equal(commitCount, 3);
});
