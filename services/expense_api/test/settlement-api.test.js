import assert from 'node:assert/strict';
import test from 'node:test';
import { calculateBalances, calculateSettlements } from '../../../src/lib/settlement.js';
import { normalizeStoredExpense } from '../../../src/lib/expense-record.js';
import { createExpenseService } from '../expense-service.js';
import { actor, otherActor, memoryStore } from './memory-store.js';
import { seedSettlementFixture } from './settlement-fixture.js';

const fixedTime = new Date('2026-12-22T11:00:00Z');
const options = { now: () => fixedTime, getRates: async () => ({ KRW: 0.025, JPY: 0.2, TWD: 1 }) };
const draft = { payer: '廷瑋', description: '午餐', amount: 12000, currency: 'KRW', idempotencyKey: 'lunch' };

test('entire book settlement uses the App inputs for repayments, self pay, co-payers and item splits', async () => {
  const store = memoryStore({ empty: true });
  const api = createExpenseService(store, options);
  const expenses = seedSettlementFixture(store);
  const report = await api.getSettlement(actor, {});
  const members = ['owner', 'member', 'third', 'custom', 'historical'];
  const balances = calculateBalances(members, [...expenses.values()].map(expense => normalizeStoredExpense(expense)),
    { selfPayerKey: '__self__' });
  assert.deepEqual(balances, { owner: 385, member: -471, third: -164, custom: 200, historical: 50 });
  assert.deepEqual(report.members, members.map(id => ({ id, name: store.state.profiles[id] })));
  assert.deepEqual(report.balances, members.map(memberId => ({
    memberId, name: store.state.profiles[memberId], balance: balances[memberId],
  })));
  assert.deepEqual(report.settlements, calculateSettlements(balances).map(transfer => ({
    ...transfer, fromName: store.state.profiles[transfer.from], toName: store.state.profiles[transfer.to],
  })));
  assert.equal(report.expenseCount, 6);
  assert.equal(report.currency, 'TWD');
  assert.equal(report.book.id, 'owner');
  await assert.rejects(api.getSettlement(actor, { book: 'revoked' }), { code: 'BOOK_FORBIDDEN' });
  await assert.rejects(api.getSettlement(actor, { book: 'unlisted' }), { code: 'BOOK_FORBIDDEN' });
});

test('list_expenses keeps previous fields and exposes exchange, split, provenance and receipt data', async () => {
  const store = memoryStore({ empty: true });
  const api = createExpenseService(store, options);
  seedSettlementFixture(store);
  const { expenses, nextCursor, totalCount } = await api.listExpenses(actor, { book: 'owner' });
  const item = expenses.find(expense => expense.id === 'items');
  assert.deepEqual(item, {
    id: 'items', description: '伴手禮', payerName: 'custom', originalAmount: 1000, currency: 'JPY',
    timestamp: '2026-12-03T00:00:00.000Z', exchangeRate: 0.2, amountInTWD: 200,
    shares: { member: 400, third: 600 }, customSplits: { member: 400, third: 600 }, payers: null,
    category: 'other', isSettlement: false, createdBy: 'user:owner', source: 'import',
    receiptDiscounts: [{ amount: 100, label: '折扣' }], items: [{ name: '點心', amount: 1000 }],
  });
  assert.deepEqual(expenses.find(expense => expense.id === 'multi').payers, { member: 300, third: 700 });
  assert.ok(expenses.find(expense => expense.id === 'repayment').isSettlement);
  assert.equal(expenses.find(expense => expense.id === 'historical').amountInTWD, 100);
  assert.equal(nextCursor, null);
  assert.equal(totalCount, 6);
});

test('more than 200 rows paginate with timestamp precision, ties, missing dates and insertions', async () => {
  const store = memoryStore();
  const api = createExpenseService(store, options);
  const rows = store.state.expenses.get('owner');
  rows.clear();
  const expense = rowsId => ({ id: rowsId, originalAmount: 10, shares: { owner: 1 }, payerName: 'owner' });
  for (let i = 0; i < 254; i++) {
    const id = `item-${String(i).padStart(3, '0')}`;
    rows.set(id, {
      ...expense(id), timestamp: { seconds: 1_800_000_000, nanoseconds: Math.floor(i / 2) },
    });
  }
  rows.set('undated', expense('undated'));
  const expectedIds = [...rows.keys()].slice(0, -1).reverse().concat('undated');
  const first = await api.listExpenses(actor, { book: 'owner', limit: 200 });
  assert.equal(first.expenses.length, 200);
  assert.equal(first.totalCount, 255);
  assert.ok(first.nextCursor);
  assert.deepEqual(first.expenses.map(row => row.id), expectedIds.slice(0, 200));
  assert.equal((await api.listExpenses(actor, { book: 'owner' })).expenses.length, 50);
  rows.set('newer', { ...expense('newer'), timestamp: new Date('2030-01-01T00:00:00Z') });
  rows.set('backdated', { ...expense('backdated'), timestamp: new Date('2026-01-01T00:00:00Z') });
  store.state.expenses.get('older').set('latest-elsewhere', {
    ...expense('latest-elsewhere'), timestamp: new Date('2031-01-01T00:00:00Z'),
  });
  await assert.rejects(api.listExpenses(actor, { book: 'older', cursor: first.nextCursor }), { code: 'INVALID_CURSOR' });
  await assert.rejects(api.listExpenses(actor, { cursor: 'bad-cursor' }), { code: 'INVALID_CURSOR' });
  const second = await api.listExpenses(actor, { cursor: first.nextCursor });
  const third = await api.listExpenses(actor, { cursor: second.nextCursor });
  const ids = [...first.expenses, ...second.expenses, ...third.expenses].map(row => row.id);
  assert.deepEqual(ids, expectedIds.slice(0, -1).concat('backdated', 'undated'));
  assert.equal(new Set(ids).size, 256);
  assert.equal(second.totalCount, 257);
  assert.equal(third.nextCursor, null);
  store.state.books.get('owner').members = ['member'];
  await assert.rejects(api.listExpenses(actor, { cursor: first.nextCursor }), { code: 'BOOK_FORBIDDEN' });
});

test('patch uses saved rate, resets on currency change, retains shares and never replays a write', async () => {
  const store = memoryStore();
  let krw = 0.025;
  const api = createExpenseService(store, { ...options, getRates: async () => ({ KRW: krw, JPY: 0.2, TWD: 1 }) });
  const added = await api.add(actor, draft);
  krw = 0.01;
  const patch = {
    id: added.id, idempotencyKey: 'first-edit', description: '晚餐', amount: 30000, payer: '郁軒',
    shareOverrides: [{ member: '郁傑', shares: 0 }], category: 'food',
  };
  const changes = await Promise.all([api.update(actor, patch), api.update(actor, patch)]);
  const updated = changes[0].expense;
  assert.equal(changes[1].status, 'already_updated');
  assert.equal(updated.originalAmount, 30000);
  assert.equal(updated.amountInTWD, 750);
  assert.equal(updated.exchangeRate, 0.025);
  assert.equal(updated.payerName, 'member');
  assert.deepEqual(updated.shares, { owner: 1, member: 3 });
  assert.equal(updated.updatedBy, 'agent:codex');
  assert.deepEqual(updated.updatedAt, fixedTime);
  assert.equal(updated.createdBy, 'agent:codex');
  assert.deepEqual(updated.timestamp, added.expense.timestamp);
  await assert.rejects(api.update(actor, { ...patch, amount: 1000 }), { code: 'IDEMPOTENCY_CONFLICT' });
  await assert.rejects(api.update(actor, { ...patch, idempotencyKey: draft.idempotencyKey }), { code: 'IDEMPOTENCY_CONFLICT' });
  await assert.rejects(api.add(actor, { ...draft, idempotencyKey: patch.idempotencyKey }), { code: 'IDEMPOTENCY_CONFLICT' });
  const changed = await api.update(actor, { id: added.id, idempotencyKey: 'currency', currency: 'JPY' });
  assert.equal(changed.expense.amountInTWD, 6000);
  assert.equal((await api.update(actor, patch)).status, 'already_updated');
  assert.equal(store.state.expenses.get('owner').get(added.id).currency, 'JPY');
  assert.deepEqual(store.state.settings.get('owner').defaultShares, { owner: 1, member: 3, third: 1 });
});

test('update refuses App records, other agents, settlements, revoked access and inconsistent split changes', async () => {
  const store = memoryStore();
  const api = createExpenseService(store, options);
  const added = await api.add(actor, draft);
  const other = await api.add(otherActor, { ...draft, amount: 6000 });
  Object.assign(store.state.expenses.get('owner').get('existing'), {
    source: 'api', createdBy: 'agent:codex', creatorId: 'owner',
  });
  const patch = { description: '新名稱', idempotencyKey: 'edit' };
  await assert.rejects(api.update(actor, { ...patch, id: 'existing' }), { code: 'UPDATE_FORBIDDEN' });
  await assert.rejects(api.update(actor, { ...patch, id: other.id }), { code: 'UPDATE_FORBIDDEN' });
  await assert.rejects(api.update(actor, { ...patch, description: '[結清] 填錯', id: added.id }), { code: 'INVALID_INPUT' });
  const current = store.state.expenses.get('owner').get(added.id);
  current.kind = 'settlement';
  await assert.rejects(api.update(actor, { ...patch, id: added.id }), { code: 'UPDATE_FORBIDDEN' });
  delete current.kind;
  current.customSplits = { owner: 6000, member: 6000 };
  await assert.rejects(api.update(actor, { ...patch, id: added.id, amount: 3000 }), { code: 'INVALID_INPUT' });
  store.state.books.get('owner').members = ['member'];
  await assert.rejects(api.update(actor, { ...patch, id: added.id }), { code: 'BOOK_FORBIDDEN' });
  assert.equal(store.state.operations.size, 2);
  assert.equal(store.state.expenses.get('owner').get(added.id).description, '午餐');
});

test('updating the duplicate key excludes itself and checks other records', async () => {
  const store = memoryStore();
  const api = createExpenseService(store, options);
  const one = await api.add(actor, draft);
  const two = await api.add(actor, { ...draft, amount: 18000, idempotencyKey: 'other-lunch' });
  const patch = { id: two.id, amount: 12000, idempotencyKey: 'edit' };
  await assert.rejects(api.update(actor, patch), error =>
    error.code === 'POSSIBLE_DUPLICATE' && error.details.matches[0].id === one.id);
  assert.equal(store.state.expenses.get('owner').get(two.id).originalAmount, 18000);
  assert.equal((await api.update(actor, { ...patch, force: true })).status, 'updated');
});
