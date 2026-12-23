import { createHash } from 'node:crypto';
import { buildExpenseRecord, defaultShares, applyShareOverrides, validateExpenseRecord,
  HARDCODED_DEFAULT_RATES, normalizeStoredExpense } from '../../src/lib/expense-record.js';
import { buildExpenseMemberList, expenseMemberDisplayName } from '../../src/lib/expense-members.js';
import { findDuplicateExpenses, expenseTimestampToDate } from '../../src/lib/duplicate-expenses.js';
import { inferExpenseCategory } from '../../src/lib/expense-categories.js';
import { calculateBalances, calculateSettlements, DEFAULT_SELF_PAYER_KEY } from '../../src/lib/settlement.js';
import { isSettlement } from '../../src/lib/expense-math.js';
import { createRecycleBinRecord } from '../../src/lib/expense-recycle-bin.js';
import { normalizeFrankfurterRates } from '../../src/lib/currency.js';
import { decodeCursor, expensePage } from './expense-page.js';

export class ExpenseError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const bookSummary = ({ id, name }) => ({ id, name });
const overridesFingerprint = entries => entries.map(({ member, shares }) => [member, shares])
  .sort(([a], [b]) => a.localeCompare(b));
const byTime = expense => expenseTimestampToDate(expense?.timestamp)?.getTime() ?? -Infinity;
const positiveAmount = /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,6})?$/;
const overrideToken = /^(.+?)([+-]?\d+(?:\.\d+)?)$/;
export const MAX_AMOUNT = 1e12;
export const MAX_SHARE = 1e6;

function invalid(message) {
  return new ExpenseError('INVALID_INPUT', message);
}

export function parseQuickAdd(text) {
  const [payer, ...words] = text.trim().split(/\s+/);
  const amountText = words.pop()?.normalize('NFKC') || '';
  const amount = Number(amountText.replaceAll(',', ''));
  if (!payer || !words.length || !positiveAmount.test(amountText) || amount <= 0 || amount > MAX_AMOUNT) {
    throw invalid('格式為「付款人 [成員份數 …] 品項 金額」，金額須為正數。');
  }
  const shareOverrides = [];
  while (words.length) {
    const match = overrideToken.exec(words[0].normalize('NFKC'));
    if (!match) break;
    const shares = Number(match[2]);
    if (shares < 0 || shares > MAX_SHARE || shareOverrides.length >= 50) {
      throw invalid('分攤份數需介於 0 至 1,000,000，最多可覆寫 50 位成員。');
    }
    shareOverrides.push({ member: match[1], shares });
    words.shift();
  }
  if (!words.length) throw invalid('請在臨時份數與金額之間輸入品項。');
  return { payer, description: words.join(' '), amount, shareOverrides };
}

export function createRateProvider({
  fetchRates = fetch, now = Date.now, cachedRates = {}, saveRates = () => {},
} = {}) {
  const currencies = Object.keys(HARDCODED_DEFAULT_RATES);
  const url = `https://api.frankfurter.dev/v2/rates?base=TWD&quotes=${currencies.filter(code => code !== 'TWD').join(',')}`;
  let lastRates = Object.fromEntries(currencies.map(code => {
    const cached = cachedRates?.[code];
    return [code, code !== 'TWD' && Number.isFinite(cached) && cached > 0 ? cached : HARDCODED_DEFAULT_RATES[code]];
  }));
  let refreshAt = 0;
  let pending;
  return async () => {
    if (pending) return pending;
    if (now() < refreshAt) return lastRates;
    pending = (async () => {
      try {
        const response = await fetchRates(url, { signal: AbortSignal.timeout(4000) });
        if (!response.ok) throw new Error('rate_lookup_failed');
        lastRates = normalizeFrankfurterRates(await response.json(), currencies, HARDCODED_DEFAULT_RATES);
        refreshAt = now() + 60 * 60_000;
        saveRates(lastRates);
      } catch {
        refreshAt = now() + 60_000;
      }
      return lastRates;
    })();
    try {
      return await pending;
    } finally {
      pending = undefined;
    }
  };
}

function authorizedBook(book, actor) {
  if (!book || !actor.bookIds.includes(book.id) || !book.members.includes(actor.uid)) {
    throw new ExpenseError('BOOK_FORBIDDEN', '找不到指定帳本，或此 agent 沒有帳本權限。');
  }
  return book;
}

async function accessibleBooks(tx, actor) {
  return (await tx.getBooks(actor.bookIds)).filter(book => book?.members.includes(actor.uid));
}

async function rankedBooks(tx, books) {
  const ranked = await Promise.all(books.map(async book => ({ book, latest: await tx.latestExpense(book.id) })));
  return ranked.sort((a, b) => byTime(b.latest) - byTime(a.latest) || a.book.id.localeCompare(b.book.id));
}

async function chooseBook(tx, actor, input) {
  // Try the authorized ID first, then allow an exact, unique display name.
  if (input && actor.bookIds.includes(input)) return authorizedBook(await tx.getBook(input), actor);
  const books = await accessibleBooks(tx, actor);
  if (input) {
    const matches = books.filter(book => book.name === input);
    if (matches.length > 1) {
      throw new ExpenseError('AMBIGUOUS_BOOK', '有同名帳本，請指定帳本 ID。', { books: matches.map(bookSummary) });
    }
    return authorizedBook(matches[0], actor);
  }
  if (books.length <= 1) return authorizedBook(books[0], actor);
  const [first, second] = await rankedBooks(tx, books);
  if (byTime(first.latest) === byTime(second.latest)) {
    throw new ExpenseError('AMBIGUOUS_BOOK', '無法判定唯一的最新帳本，請指定 book。', { books: books.map(bookSummary) });
  }
  return first.book;
}

async function memberContext(tx, book, uid, expenses) {
  const settings = await tx.getSettings(book.id);
  const members = buildExpenseMemberList({
    collectionId: book.id, ownerId: book.owner, currentUserId: uid,
    groupMembers: book.members, customMembers: settings.list, expenses,
  });
  const profiles = await tx.getProfiles(members);
  const account = Object.hasOwn(profiles, uid) ? null : await tx.getAccount(uid);
  const getDisplayName = memberId => expenseMemberDisplayName(memberId, {
    profiles, userId: uid, account, collectionId: book.id,
  });
  return { members, settings, getDisplayName };
}

function resolveMember(name, context) {
  const normalized = name.trim().normalize('NFKC');
  const matches = context.members.filter(id => context.getDisplayName(id).trim().normalize('NFKC') === normalized);
  if (matches.length !== 1) {
    const message = matches.length ? '成員顯示名稱有歧義，請在 App 調整成員暱稱。' : '找不到此成員，請使用帳本中的顯示名稱。';
    throw new ExpenseError('INVALID_MEMBER', message, { members: context.members.map(context.getDisplayName) });
  }
  return matches[0];
}

function expenseSummary(expense) {
  return {
    id: expense.id, description: expense.description || '', payerName: expense.payerName || '',
    originalAmount: expense.originalAmount ?? expense.amount ?? null, currency: expense.currency || 'TWD',
    timestamp: expenseTimestampToDate(expense.timestamp)?.toISOString() ?? null,
    ...(expense.source === 'api' ? { source: 'api', createdBy: expense.createdBy || '' } : {}),
  };
}

function fullExpenseSummary(expense, rates) {
  const normalized = normalizeStoredExpense(expense, rates);
  return {
    ...expenseSummary(expense),
    amountInTWD: normalized.amountInTWD, exchangeRate: normalized.exchangeRate, shares: normalized.shares,
    customSplits: expense.customSplits ?? null, payers: expense.payers ?? null, category: expense.category || 'other',
    isSettlement: isSettlement(expense), createdBy: expense.createdBy ?? null, source: expense.source ?? null,
    receiptDiscounts: expense.receiptDiscounts ?? [],
    ...(Array.isArray(expense.items) ? { items: expense.items } : {}),
  };
}

function resolveShares(base, shareOverrides, context) {
  const overrides = new Map();
  for (const { member, shares } of shareOverrides) {
    const memberId = resolveMember(member, context);
    if (overrides.has(memberId)) throw invalid('同一成員的份數只能覆寫一次。');
    overrides.set(memberId, shares);
  }
  const shares = applyShareOverrides(base, Object.fromEntries(overrides));
  const normalized = Object.fromEntries(Object.entries(shares).map(([id, value]) => [id, Number(value)]));
  if (Object.values(normalized).some(value => !Number.isFinite(value) || value < 0 || value > MAX_SHARE)) {
    throw invalid('帳本的分攤份數無效，請在 App 檢查份數。');
  }
  return normalized;
}

function validateRecord(record, members) {
  if (record.payerName === DEFAULT_SELF_PAYER_KEY) throw invalid('付款人必須是實際帳本成員。');
  try {
    validateExpenseRecord(record, members);
  } catch (error) {
    throw invalid(error.message);
  }
}

function checkDuplicates(record, expenses, context, selected, force, excludeExpenseId) {
  if (force) return;
  const matches = findDuplicateExpenses({
    expense: record,
    expenses: expenses.map(expense => ({
      ...expense, originalAmount: expense.originalAmount ?? expense.amount, currency: expense.currency || 'TWD',
    })),
    payerIdentityOptions: context, excludeExpenseId,
  });
  if (matches.length) {
    const confirmation = excludeExpenseId ? '' : '指定回傳的帳本 ID，';
    throw new ExpenseError('POSSIBLE_DUPLICATE',
      `發現疑似重複支出。確認後請${confirmation}沿用 idempotencyKey 並設定 force=true 再送。`, {
        book: bookSummary(selected), matches: matches.slice(0, 10).map(expenseSummary),
      });
  }
}

async function ownedExpenseOperation(tx, actor, id, action) {
  const denied = () => new ExpenseError(
    action === 'update' ? 'UPDATE_FORBIDDEN' : 'UNDO_FORBIDDEN',
    `只能${action === 'update' ? '修改' : '撤銷'}此 agent 透過 API 建立的支出。`,
  );
  const operation = await tx.getOperation(id);
  if (!operation || operation.kind === 'update' || operation.agent !== actor.name || operation.uid !== actor.uid) {
    throw denied();
  }
  return { operation, book: authorizedBook(await tx.getBook(operation.bookId), actor), denied };
}

async function readOwnedExpense(tx, actor, book, id, denied) {
  const expense = await tx.getExpense(book.id, id);
  if (!expense) throw new ExpenseError('EXPENSE_MISSING', '這筆支出已不在帳本中。', { book: bookSummary(book) });
  if (expense.source !== 'api' || expense.createdBy !== `agent:${actor.name}`
    || expense.creatorId !== actor.uid || isSettlement(expense)) throw denied();
  return expense;
}

export function createExpenseService(store, { getRates = createRateProvider(), now = () => new Date() } = {}) {
  async function add(actor, input) {
    if (isSettlement(input)) throw invalid('記帳 API 無法建立結清紀錄。');
    const { idempotencyKey, force = false, book, payer, description, amount, currency, category,
      shareOverrides = [] } = input;
    const id = hash([actor.uid, actor.name, idempotencyKey]);
    const fingerprint = hash([book, payer, description, amount, currency, category,
      overridesFingerprint(shareOverrides)]);
    const rates = await getRates();
    const timestamp = now();
    return store.run(async tx => {
      const saved = await tx.getOperation(id);
      if (saved) {
        const savedBook = authorizedBook(await tx.getBook(saved.bookId), actor);
        if (saved.kind === 'update' || saved.fingerprint !== fingerprint) {
          throw new ExpenseError('IDEMPOTENCY_CONFLICT', '此 idempotencyKey 已用於不同的支出。', { book: bookSummary(savedBook) });
        }
        return { status: saved.undone ? 'already_undone' : 'already_recorded', id, book: bookSummary(savedBook) };
      }

      const selected = await chooseBook(tx, actor, book);
      const expenses = await tx.getExpenses(selected.id);
      const latest = expenses.filter(expense => !isSettlement(expense) && Number.isFinite(byTime(expense)))
        .sort((a, b) => byTime(b) - byTime(a) || b.id.localeCompare(a.id))[0];
      const resolvedCurrency = currency ?? latest?.currency ?? 'TWD';
      const context = await memberContext(tx, selected, actor.uid, expenses);
      const payerName = resolveMember(payer, context);
      const configured = defaultShares(context.members, context.settings.defaultShares);
      const shares = resolveShares(configured, shareOverrides, context);
      const record = buildExpenseRecord({
        description, originalAmount: amount, currency: resolvedCurrency, exchangeRate: rates[resolvedCurrency],
        payerName, shares, category: category ?? inferExpenseCategory(description),
        occurredAt: timestamp, source: 'api',
      });
      validateRecord(record, context.members);
      checkDuplicates(record, expenses, context, selected, force);
      const expense = { ...record, creatorId: actor.uid, createdBy: `agent:${actor.name}`, appId: store.appId };
      tx.createExpense(selected.id, id, expense);
      tx.createOperation(id, { bookId: selected.id, fingerprint, agent: actor.name, uid: actor.uid, undone: false });
      return { status: 'recorded', book: bookSummary(selected), id, expense: { ...expense, id } };
    });
  }

  async function update(actor, input) {
    const { id, idempotencyKey, description, amount, currency, payer, shareOverrides, category, force = false } = input;
    if ([description, amount, currency, payer, category].every(value => value === undefined) && !shareOverrides?.length) {
      throw invalid('請指定至少一項要修改的欄位。');
    }
    if (isSettlement(input)) throw invalid('記帳 API 無法修改支出為結清紀錄。');
    const requestId = hash([actor.uid, actor.name, idempotencyKey]);
    const fingerprint = hash([id, description, amount, currency, payer, category,
      shareOverrides === undefined ? null : overridesFingerprint(shareOverrides)]);
    const updatedAt = now();
    return store.run(async tx => {
      const { operation, book, denied } = await ownedExpenseOperation(tx, actor, id, 'update');
      if (operation.undone) throw denied();
      const expense = await readOwnedExpense(tx, actor, book, id, denied);
      const previous = await tx.getOperation(requestId);
      if (previous) {
        if (previous.kind !== 'update' || previous.expenseId !== id || previous.fingerprint !== fingerprint) {
          throw new ExpenseError('IDEMPOTENCY_CONFLICT', '此 idempotencyKey 已用於不同的帳本操作。', { book: bookSummary(book) });
        }
        return { status: 'already_updated', id, book: bookSummary(book) };
      }

      const expenses = await tx.getExpenses(book.id);
      const context = await memberContext(tx, book, actor.uid, expenses);
      const rates = await getRates();
      const saved = normalizeStoredExpense(expense, rates);
      const newAmount = amount ?? saved.originalAmount;
      const newCurrency = currency ?? saved.currency;
      const payerName = payer === undefined ? saved.payerName : resolveMember(payer, context);
      const splitDetails = [saved.payers, saved.customSplits].some(value => value && Object.keys(value).length);
      const moneyChanged = newAmount !== saved.originalAmount || newCurrency !== saved.currency;
      if ((splitDetails && (payerName !== saved.payerName || shareOverrides?.length)) ||
        (moneyChanged && (splitDetails || saved.items?.length || saved.receiptDiscounts?.length || saved.taxRefund?.eligible))) {
        throw invalid('此筆含共同付款、品項分帳或收據／退稅明細，請在 App 修改相關欄位。');
      }
      const shares = shareOverrides === undefined ? saved.shares : resolveShares(saved.shares, shareOverrides, context);
      const record = buildExpenseRecord({
        description: description ?? saved.description,
        originalAmount: newAmount, currency: newCurrency, exchangeRate: rates[newCurrency],
        payerName, shares, category: category ?? saved.category, customSplits: saved.customSplits,
      }, { saved });
      validateRecord(record, context.members);
      if (moneyChanged || payerName !== saved.payerName || (category !== undefined && record.category !== saved.category)) {
        checkDuplicates(record, expenses, context, book, force, id);
      }

      const patch = {
        ...(description !== undefined ? { description: record.description } : {}),
        ...(moneyChanged ? {
          originalAmount: record.originalAmount, currency: record.currency,
          exchangeRate: record.exchangeRate, amountInTWD: record.amountInTWD,
        } : {}),
        ...(payer !== undefined ? { payerName: record.payerName } : {}),
        ...(category !== undefined ? { category: record.category } : {}),
        ...(shareOverrides?.length ? { shares: record.shares } : {}),
        updatedBy: `agent:${actor.name}`, updatedAt,
      };
      tx.updateExpense(book.id, id, patch);
      tx.createOperation(requestId, {
        kind: 'update', expenseId: id, bookId: book.id, fingerprint, agent: actor.name, uid: actor.uid,
      });
      return { status: 'updated', book: bookSummary(book), id, expense: { ...expense, ...patch, id } };
    });
  }

  return {
    add,
    quickAdd: (actor, { text, ...options }) => add(actor, { ...options, ...parseQuickAdd(text) }),
    listBooks: actor => store.run(async tx => (await rankedBooks(tx, await accessibleBooks(tx, actor)))
      .map(({ book, latest }) => ({ ...bookSummary(book), latestExpenseAt: latest ? expenseSummary(latest).timestamp : null })), { readOnly: true }),
    listMembers: (actor, { book }) => store.run(async tx => {
      const selected = await chooseBook(tx, actor, book);
      const context = await memberContext(tx, selected, actor.uid, await tx.getExpenses(selected.id));
      const shares = defaultShares(context.members, context.settings.defaultShares);
      return { book: bookSummary(selected), members: context.members.map(id => ({
        id, name: context.getDisplayName(id), defaultShares: shares[id],
      })) };
    }, { readOnly: true }),
    getSettlement: (actor, { book }) => store.run(async tx => {
      const selected = await chooseBook(tx, actor, book);
      const expenses = await tx.getExpenses(selected.id);
      const { members, getDisplayName } = await memberContext(tx, selected, actor.uid, expenses);
      // The App feeds all expenses to settlement, including repayments. The
      // shared calculator handles self-paid records and ignores tax refunds.
      const rates = await getRates();
      const balances = calculateBalances(members, expenses.map(expense => normalizeStoredExpense(expense, rates)),
        { selfPayerKey: DEFAULT_SELF_PAYER_KEY });
      return {
        book: bookSummary(selected), currency: 'TWD', expenseCount: expenses.length,
        members: members.map(id => ({ id, name: getDisplayName(id) })),
        balances: members.map(memberId => ({ memberId, name: getDisplayName(memberId), balance: balances[memberId] })),
        settlements: calculateSettlements(balances).map(transfer => ({
          ...transfer, fromName: getDisplayName(transfer.from), toName: getDisplayName(transfer.to),
        })),
      };
    }, { readOnly: true }),
    listExpenses: (actor, { book, cursor, limit = 50 }) => store.run(async tx => {
      const after = cursor === undefined ? null : decodeCursor(cursor);
      if (cursor !== undefined && !after) throw new ExpenseError('INVALID_CURSOR', '請使用 list_expenses 回傳的 nextCursor。');
      // Pin implicit selections to the first page's book and recheck access.
      const selected = after && book === undefined
        ? authorizedBook(actor.bookIds.includes(after.book) ? await tx.getBook(after.book) : null, actor)
        : await chooseBook(tx, actor, book);
      if (after && after.book !== selected.id) throw new ExpenseError('INVALID_CURSOR', '游標與指定帳本不符。');
      const expenses = await tx.getExpenses(selected.id);
      const { page, ...pagination } = expensePage(expenses, selected.id, limit, after?.position);
      const rates = await getRates();
      return { book: bookSummary(selected), expenses: page.map(expense => fullExpenseSummary(expense, rates)), ...pagination };
    }, { readOnly: true }),
    update,
    undo: (actor, { id }) => store.run(async tx => {
      const { operation, book, denied } = await ownedExpenseOperation(tx, actor, id, 'undo');
      if (operation.undone) return { status: 'already_undone', id, book: bookSummary(book) };
      const expense = await readOwnedExpense(tx, actor, book, id, denied);
      tx.moveToRecycleBin(book.id, id, createRecycleBinRecord({ expense: { ...expense, id }, deletedAt: now() }));
      tx.markUndone(id);
      return { status: 'undone', id, book: bookSummary(book) };
    }),
  };
}
