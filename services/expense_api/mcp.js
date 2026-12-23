import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { HARDCODED_DEFAULT_RATES } from '../../src/lib/expense-record.js';
import { EXPENSE_CATEGORY_OPTIONS } from '../../src/lib/expense-categories.js';
import { ExpenseError, MAX_AMOUNT, MAX_SHARE } from './expense-service.js';

const book = z.string().trim().min(1).max(150).optional().describe('帳本 ID 或完整名稱。省略時選最近有支出的帳本。');
const writeOptions = {
  idempotencyKey: z.string().regex(/^[a-zA-Z0-9._:-]{1,128}$/).describe('此筆操作的唯一識別碼。重試時沿用原值。'),
  force: z.boolean().optional().describe('使用者確認疑似重複項目後才設為 true。'),
};
const classification = {
  currency: z.enum(Object.keys(HARDCODED_DEFAULT_RATES)).optional(),
  category: z.enum(EXPENSE_CATEGORY_OPTIONS.map(({ value }) => value)).optional(),
};
const id = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);
const name = z.string().trim().min(1).max(150);
const expenseFields = {
  payer: name.describe('付款人顯示名稱'),
  description: z.string().trim().min(1).max(500),
  amount: z.number().positive().max(MAX_AMOUNT),
  shareOverrides: z.array(z.strictObject({ member: name, shares: z.number().min(0).max(MAX_SHARE) })).max(50).optional(),
};

function reply(body, isError = false) {
  return { content: [{ type: 'text', text: JSON.stringify(body) }], structuredContent: body, isError };
}

export function createMcpServer(api, actor) {
  const server = new McpServer({ name: 'split-expense', version: '1.0.0' });
  const tool = (name, description, schema, run, annotations) => {
    server.registerTool(name, { description, inputSchema: z.strictObject(schema), annotations }, async args => {
      try {
        const result = await run(actor, args);
        return reply(Array.isArray(result) ? { books: result } : result);
      } catch (error) {
        if (error instanceof ExpenseError) {
          return reply({ code: error.code, message: error.message, ...error.details }, true);
        }
        console.error('expense_api: operation failed');
        return reply({ code: 'STORE_ERROR', message: '無法完成帳本操作。請使用原 idempotencyKey 重試。' }, true);
      }
    });
  };
  tool('quick_add', '快速記帳，格式為「付款人 [成員份數 …] 品項 金額」。', {
    text: z.string().trim().min(1).max(1000), book, ...classification, ...writeOptions,
  }, api.quickAdd, { destructiveHint: false, idempotentHint: true });
  tool('add_expense', '建立一筆依帳本預設或臨時分攤份數計算的支出。', {
    ...expenseFields, book, ...classification, ...writeOptions,
  }, api.add, { destructiveHint: false, idempotentHint: true });
  tool('list_books', '列出此 agent 可存取的帳本及最近支出時間。', {}, api.listBooks, { readOnlyHint: true });
  tool('list_members', '列出帳本成員的顯示名稱和預設份數。', { book }, api.listMembers, { readOnlyHint: true });
  tool('list_expenses', '依日期從新到舊列出帳本支出。', {
    book, limit: z.number().int().min(1).max(200).optional(),
    cursor: z.string().min(1).max(12_288).optional(),
  }, api.listExpenses, { readOnlyHint: true });
  tool('get_settlement', '讀取整本帳本，回傳每位成員結餘與建議轉帳。', {
    book,
  }, api.getSettlement, { readOnlyHint: true });
  tool('update_expense', '修改此 agent 自己建立的 API 支出，僅更動提供的欄位。', {
    id, ...writeOptions, ...classification, shareOverrides: expenseFields.shareOverrides,
    payer: expenseFields.payer.optional(), description: expenseFields.description.optional(), amount: expenseFields.amount.optional(),
  }, api.update, { destructiveHint: true, idempotentHint: true });
  tool('undo_expense', '將此 agent 透過 API 建立的支出移到帳本回收桶。', {
    id,
  }, api.undo, { destructiveHint: true, idempotentHint: true });
  return server;
}

const BODY_LIMIT = 16_384;

export function createMcpHandler({ api, authenticate, allowedHosts, allowedOrigins = [] }) {
  return async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.url !== '/mcp') return res.writeHead(404).end();
    if (!allowedHosts.includes(req.headers.host) ||
      (req.headers.origin !== undefined && !allowedOrigins.includes(req.headers.origin))) {
      return res.writeHead(403).end();
    }
    const actor = authenticate(req.headers.authorization);
    if (!actor) return res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end();
    if (req.method !== 'POST') return res.writeHead(405, { Allow: 'POST' }).end();
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return res.writeHead(415).end();
    }
    if (Number(req.headers['content-length']) > BODY_LIMIT) {
      return res.writeHead(413, { Connection: 'close' }).end();
    }
    let server;
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > BODY_LIMIT) return res.writeHead(413, { Connection: 'close' }).end();
        chunks.push(chunk);
      }
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null,
        }));
      }
      server = createMcpServer(api, actor);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.once('close', () => { void server.close().catch(() => {}); });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch {
      if (!res.headersSent) res.writeHead(500);
      if (!res.writableEnded) res.end();
      console.error('expense_api: request failed');
    }
  };
}
