import { normalizeExpenseCategory } from './expense-categories.js';
import { parseExpenseDateTimeLocal } from './expense-date-time.js';
import { resolveExpenseConversion } from './expense-math.js';
import { normalizeReceiptDiscounts } from './receipt-ocr.js';

export const HARDCODED_DEFAULT_RATES = Object.freeze({
  TWD: 1,
  CNY: 4.5,
  HKD: 3.9,
  USD: 30.5,
  THB: 0.85,
  EUR: 33,
  CAD: 22.5,
  VND: 0.0013,
  IDR: 0.002,
  JPY: 0.25,
  KRW: 0.023,
  AUD: 20,
  NOK: 2.9,
});

// Read the stored amounts the same way for the App and the settlement API,
// including older documents that predate originalAmount and amountInTWD.
export function normalizeStoredExpense(expense, rates = HARDCODED_DEFAULT_RATES) {
  const originalAmount = expense.originalAmount !== undefined ? expense.originalAmount : expense.amount;
  const currency = expense.currency || 'TWD';
  const exchangeRate = expense.exchangeRate || rates[currency] || 1;
  const amountInTWD = expense.amountInTWD !== undefined ? expense.amountInTWD : originalAmount * exchangeRate;
  return {
    ...expense,
    originalAmount: typeof originalAmount === 'number' ? originalAmount : parseFloat(originalAmount || 0),
    currency,
    exchangeRate,
    amountInTWD: typeof amountInTWD === 'number' ? amountInTWD : parseFloat(amountInTWD || 0),
    shares: expense.shares || {},
  };
}

export function defaultShares(members, defaultSharesConfig = {}) {
  return Object.fromEntries(members.map(member => {
    const configured = Object.hasOwn(defaultSharesConfig, member) ? defaultSharesConfig[member] : undefined;
    return [member, configured === undefined ? 1 : configured];
  }));
}

export function applyShareOverrides(shares, overrides = {}) {
  return { ...shares, ...overrides };
}

/**
 * Build an ordinary expense document from a draft. Payers and custom splits
 * are prepared by the caller. IDs, image data and Firebase markers are added
 * by the caller when it writes the document.
 */
export function buildExpenseRecord({
  description, originalAmount, currency, exchangeRate, payerName, shares = {},
  category, occurredAt, source, luggageId, taxRefund, payers, customSplits,
  itemAssignments, items, receiptDiscounts,
}, { saved = null } = {}) {
  const { rate, amount } = resolveExpenseConversion(
    { originalAmount, currency }, saved, exchangeRate || HARDCODED_DEFAULT_RATES[currency] || 1,
  );
  const timestamp = occurredAt == null ? null : parseExpenseDateTimeLocal(occurredAt);
  if (occurredAt != null && !timestamp) throw new Error('請設定有效的建立日期與時間。');
  const discounts = normalizeReceiptDiscounts(receiptDiscounts);

  return {
    description,
    originalAmount,
    currency,
    exchangeRate: rate,
    amountInTWD: amount,
    category: normalizeExpenseCategory(category),
    luggageId: String(luggageId || '').trim(),
    taxRefund: taxRefund || { eligible: false, status: 'pending' },
    payerName,
    ...(payers ? { payers } : {}),
    ...(customSplits ? { customSplits, itemAssignments: itemAssignments || {} } : {}),
    shares: customSplits || Object.fromEntries(Object.entries(shares).filter(([, share]) => share > 0)),
    ...(timestamp ? { timestamp } : {}),
    ...(Array.isArray(items) && items.length ? { items } : {}),
    ...(discounts.length ? { receiptDiscounts: discounts } : {}),
    ...(source !== undefined ? { source } : {}),
  };
}

/**
 * Throw a user-facing error for invalid data. The existing form also accepts
 * 「各自付款」 and zero shares, so it opts into its original draft checks.
 */
export function validateExpenseRecord(record, members, { legacyForm = false } = {}) {
  const amount = Number(record.originalAmount);
  const invalidAmount = legacyForm ? amount <= 0 : !Number.isFinite(amount) || amount <= 0;
  if (typeof record.description !== 'string' || !record.description.trim() || invalidAmount || !record.payerName) {
    throw new Error('請輸入有效的品項、金額和付款人！');
  }
  if (legacyForm) return;
  if (!Object.hasOwn(HARDCODED_DEFAULT_RATES, record.currency)) {
    throw new Error('請選擇支援的幣別。');
  }
  if (!members.includes(record.payerName)) {
    throw new Error('付款人必須是帳本成員。');
  }
  const shares = Object.entries(record.shares || {}).map(([member, share]) => [member, Number(share)]);
  if (shares.some(([, share]) => !Number.isFinite(share) || share < 0)) {
    throw new Error('分攤份數必須是大於或等於 0 的數字。');
  }
  if (!shares.some(([, share]) => share > 0)) {
    throw new Error('至少一位成員的分攤份數須大於 0。');
  }
  if (shares.some(([member]) => !members.includes(member))) {
    throw new Error('分攤者必須是帳本成員。');
  }
}
