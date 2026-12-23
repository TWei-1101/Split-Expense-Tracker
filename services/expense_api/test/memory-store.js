import { isSettlement } from '../../../src/lib/expense-math.js';

export const actor = { name: 'codex', uid: 'owner', bookIds: ['owner', 'older', 'revoked'] };
export const otherActor = { ...actor, name: 'reviewer' };

export function memoryStore({ empty = false } = {}) {
  const initial = (id, year, currency) => ({
    id, timestamp: new Date(`${year}-01-01T00:00:00Z`), payerName: 'owner',
    description: '既有支出', currency, originalAmount: 800, shares: { owner: 1 },
  });
  let state = {
    books: new Map([
      ['owner', { id: 'owner', name: '釜山', owner: 'owner', members: ['owner', 'member', 'third'] }],
      ['older', { id: 'older', name: '舊帳本', owner: 'owner', members: ['owner'] }],
      ['revoked', { id: 'revoked', name: '已離開', owner: 'other', members: ['other'] }],
      ['unlisted', { id: 'unlisted', name: '未授權', owner: 'owner', members: ['owner'] }],
    ]),
    settings: new Map([['owner', { list: [], defaultShares: { owner: 1, member: 3, third: 1 } }]]),
    profiles: { owner: '廷瑋', member: '郁軒', third: '郁傑' },
    expenses: new Map([
      ['owner', new Map(empty ? [] : [['existing', initial('existing', 2026, 'KRW')]])],
      ['older', new Map(empty ? [] : [['old', initial('old', 2025, 'JPY')]])],
    ]),
    operations: new Map(),
    recycled: new Map(),
  };
  let tail = Promise.resolve();
  const store = {
    appId: 'mock',
    get state() { return state; },
    run(work, { readOnly = false } = {}) {
      const result = tail.then(async () => {
        const next = structuredClone(state);
        const groupExpenses = book => next.expenses.get(book) || new Map();
        const expenses = book => [...groupExpenses(book).values()];
        const newest = book => expenses(book).sort((a, b) => b.timestamp - a.timestamp || b.id.localeCompare(a.id));
        const write = () => { if (readOnly) throw new Error('write to read-only test transaction'); };
        const value = await work({
          getBooks: async ids => ids.map(id => next.books.get(id)),
          getBook: async id => next.books.get(id),
          getExpenses: async id => expenses(id),
          getExpense: async (book, id) => groupExpenses(book).get(id),
          latestExpense: async id => newest(id).find(expense => !isSettlement(expense)),
          getSettings: async id => next.settings.get(id) || { list: [], defaultShares: {} },
          getProfiles: async () => next.profiles,
          getAccount: async () => ({ email: 'account@example.test' }),
          getOperation: async id => next.operations.get(id),
          createOperation: (id, record) => { write(); next.operations.set(id, record); },
          createExpense: (book, id, record) => {
            write();
            groupExpenses(book).set(id, { ...record, id });
          },
          updateExpense: (book, id, patch) => {
            write();
            groupExpenses(book).set(id, { ...groupExpenses(book).get(id), ...patch });
          },
          moveToRecycleBin: (book, id, record) => {
            write();
            next.recycled.set(id, record);
            groupExpenses(book).delete(id);
          },
          markUndone: id => { write(); next.operations.get(id).undone = true; },
        });
        if (!readOnly) state = next;
        return value;
      });
      tail = result.catch(() => {});
      return result;
    },
  };
  return store;
}
