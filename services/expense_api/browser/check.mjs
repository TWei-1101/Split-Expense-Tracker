import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import { createExpenseService } from '../expense-service.js';
import { actor, memoryStore } from '../test/memory-store.js';

const store = memoryStore({ empty: true });
const api = createExpenseService(store, {
  now: () => new Date('2026-12-22T11:00:00Z'), getRates: async () => ({ KRW: 0.025 }),
});
await api.quickAdd(actor, { text: '廷瑋 午餐 12000', book: 'owner', currency: 'KRW', idempotencyKey: 'browser-lunch' });
await api.quickAdd(actor, { text: '廷瑋 郁軒2 郁傑0 晚餐 30000', idempotencyKey: 'browser-dinner' });
const fixture = {
  group: store.state.books.get('owner'),
  profiles: store.state.profiles,
  settings: store.state.settings.get('owner'),
  expenses: [...store.state.expenses.get('owner').values()].map(expense => ({
    ...expense, timestamp: expense.timestamp.toISOString(),
  })),
};
const root = fileURLToPath(new URL('../../../', import.meta.url));
process.chdir(root);
const server = await createServer({
  root,
  configFile: false,
  optimizeDeps: { entries: ['services/expense_api/browser/index.html'], include: ['react', 'react-dom/client', 'lucide-react', 'firebase/storage'] },
  plugins: [react()],
  resolve: { alias: [{
    find: /^firebase\/(?:app|auth|firestore)$/,
    replacement: fileURLToPath(new URL('./firebase-mock.mjs', import.meta.url)),
  }] },
  server: { host: '127.0.0.1', port: 0, hmr: false, open: false },
});

let browser;
let page;
const errors = [];
try {
  await server.listen();
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage();
  page.setDefaultTimeout(10_000);
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    return url.origin === origin ? route.continue() : route.abort();
  });
  await page.addInitScript(data => { window.expenseApiTestFixture = data; }, fixture);
  await page.goto(`${origin}/services/expense_api/browser/index.html`);
  const badge = '由 agent 建立 · codex';
  await page.getByText(badge, { exact: true }).first().waitFor({ state: 'visible' });
  assert.equal(await page.getByText(badge, { exact: true }).count(), 2);
  const dinner = page.locator('div.rounded-xl.border-l-4').filter({ hasText: '晚餐' });
  await dinner.getByText('KRW 30000', { exact: true }).waitFor({ state: 'visible' });
  await dinner.getByText('郁軒 (2份)', { exact: false }).waitFor({ state: 'visible' });
  assert.equal(await dinner.getByText('郁傑 (0份)', { exact: false }).count(), 0);
  // Lunch allocates 180 and 60 to the two debtors; dinner adds 500 to 郁軒.
  const settlement = page.locator('div.bg-yellow-50').filter({ hasText: '郁軒' });
  await settlement.getByText('TWD 680', { exact: true }).waitFor({ state: 'visible' });
  await page.locator('div.bg-yellow-50').filter({ hasText: '郁傑' })
    .getByText('TWD 60', { exact: true }).waitFor({ state: 'visible' });
  await dinner.getByRole('button', { name: '編輯支出' }).click();
  await page.getByRole('dialog').getByText(badge, { exact: true }).waitFor({ state: 'visible' });
  assert.deepEqual(errors, []);
  console.info('Playwright verified both API formats, agent badges, and TWD 680/60 balances against mocked Firebase.');
} catch (error) {
  if (page) console.error({ errors, visibleText: (await page.locator('body').innerText()).slice(0, 1600) });
  throw error;
} finally {
  await browser?.close();
  await server.close();
}
