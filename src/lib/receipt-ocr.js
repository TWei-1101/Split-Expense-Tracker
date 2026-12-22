const SUPPORTED_CURRENCIES = new Set(['TWD', 'CNY', 'HKD', 'USD', 'THB', 'EUR', 'CAD', 'VND', 'IDR', 'JPY', 'KRW', 'AUD', 'NOK']);
const SUPPORTED_CATEGORIES = new Set(['food', 'transport', 'lodging', 'other']);

export function getLocalTimeForCurrency(currency) {
  const timezones = {
    JPY: 'Asia/Tokyo',
    KRW: 'Asia/Seoul',
    TWD: 'Asia/Taipei',
    CNY: 'Asia/Shanghai',
    HKD: 'Asia/Hong_Kong',
    THB: 'Asia/Bangkok',
    VND: 'Asia/Ho_Chi_Minh',
    SGD: 'Asia/Singapore',
    EUR: 'Europe/Paris',
    GBP: 'Europe/London',
    USD: 'America/New_York',
    CAD: 'America/Toronto',
    AUD: 'Australia/Sydney',
  };
  const timeZone = timezones[currency] || undefined;
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(new Date());
    const hour = parts.find(p => p.type === 'hour')?.value || '12';
    const minute = parts.find(p => p.type === 'minute')?.value || '00';
    return `${hour}:${minute}`;
  } catch (_e) {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(now.getHours())}:${pad(now.getMinutes())}`;
  }
}

function toDateTimeLocal(value, currency) {
  if (typeof value !== 'string' || !value) return undefined;

  // 1. Explicit printed time on receipt, e.g. "2026-09-11T14:24"
  const localDateTime = value.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/);
  if (localDateTime) return `${localDateTime[1]}T${localDateTime[2]}`;

  // 2. Receipt only has date without explicit time, e.g. "2026-09-11"
  // Keep the date, and infer the current wall-clock time in the currency's local timezone.
  const dateOnly = value.match(/^(\d{4}-\d{2}-\d{2})/);
  if (dateOnly) {
    const time = getLocalTimeForCurrency(currency);
    return `${dateOnly[1]}T${time}`;
  }

  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return undefined;
  // datetime-local represents the receipt's printed wall-clock time. Keep an
  // ISO response's calendar portion instead of converting it to the browser's
  // timezone (which made OCR results differ between Taipei and CI's UTC).
  const pad = (number) => String(number).padStart(2, '0');
  return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())}T${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`;
}

function toPositiveAmount(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : undefined;
  if (typeof value !== 'string') return undefined;

  // OCR commonly returns currency symbols and locale-specific thousands
  // separators (for example, \"￥1，161\").  Accept only a complete monetary
  // value after removing those presentation characters, never a number
  // embedded in arbitrary text.
  const normalized = value
    .trim()
    .replace(/\s/g, '')
    .replace(/^(?:NT\$|TWD|USD|JPY|CNY|HKD|THB|EUR|CAD|VND|IDR|KRW|AUD|NOK|[¥￥$€£₩￦])/i, '')
    .replace(/(?:yen|円|원)$/i, '')
    .replace(/^(\d{1,3}(?:[.,，．]\d{3})+)(\.\d{1,2})?$/,
      (_match, groups, fraction = '') => groups.replace(/[.,，．]/g, '') + fraction);
  if (!/^\d+(?:\.\d{1,2})?$/.test(normalized)) return undefined;
  const amount = Number(normalized);
  return Number.isFinite(amount) && amount > 0 ? amount : undefined;
}

export function normalizeReceiptDiscounts(entries) {
  if (!Array.isArray(entries)) return [];
  return entries
    .map(entry => ({
      label: typeof entry?.label === 'string' ? entry.label.trim() : '',
      amount: toPositiveAmount(entry?.amount),
    }))
    .filter(entry => entry.label && entry.amount !== undefined);
}

export function receiptDiscountBreakdown(expense) {
  const discounts = normalizeReceiptDiscounts(expense.receiptDiscounts);
  const paidAmount = toPositiveAmount(expense.originalAmount);
  if (!discounts.length || paidAmount === undefined) return null;
  const grossAmount = discounts.reduce((total, entry) => total + entry.amount, paidAmount);
  if (!Number.isFinite(grossAmount)) return null;
  return { grossAmount, paidAmount, discounts };
}

export function normalizeReceiptOcrResult(result = {}) {
  const normalized = {};
  if (typeof result.description === 'string' && result.description.trim()) normalized.description = result.description.trim();
  const amount = toPositiveAmount(result.originalAmount ?? result.amount);
  if (amount !== undefined) {
    normalized.originalAmount = amount;
    const breakdown = receiptDiscountBreakdown({ originalAmount: amount, receiptDiscounts: result.receiptDiscounts });
    if (breakdown) normalized.receiptDiscounts = breakdown.discounts;
  }
  const currency = typeof result.currency === 'string' ? result.currency.toUpperCase() : '';
  if (SUPPORTED_CURRENCIES.has(currency)) normalized.currency = currency;
  if (typeof result.category === 'string' && SUPPORTED_CATEGORIES.has(result.category)) normalized.category = result.category;
  const occurredAt = toDateTimeLocal(result.occurredAt, currency);
  if (occurredAt) normalized.occurredAt = occurredAt;
  if (Array.isArray(result.items)) {
    const validItems = result.items
      .filter(item => item && typeof item === 'object')
      .map(item => {
        const amount = item.amount === 0 || item.amount === '0' ? 0 : toPositiveAmount(item.amount);
        const grossAmount = toPositiveAmount(item.grossAmount);
        const discounts = Array.isArray(item.discounts) ? item.discounts.map(entry => ({
          label: typeof entry?.label === 'string' ? entry.label.trim() : '',
          amount: toPositiveAmount(entry?.amount),
        })) : [];
        const discountTotal = discounts.reduce((total, discount) => total + (discount.amount ?? 0), 0);
        const validDiscount = grossAmount > amount && discounts.length > 0
          && discounts.every(discount => discount.label && discount.amount !== undefined)
          && Math.abs(grossAmount - amount - discountTotal) < 1e-8;
        return {
          name: typeof item.name === 'string' ? item.name.trim() : '',
          originalName: typeof item.originalName === 'string' ? item.originalName.trim() : '',
          amount,
          quantity: Number.isFinite(item.quantity) ? Math.max(1, Math.round(item.quantity)) : 1,
          ...(validDiscount ? { grossAmount, discounts } : {}),
        };
      })
      .filter(item => (item.name || item.originalName) && (item.amount > 0 || item.grossAmount > 0));
    if (validItems.length > 0) {
      normalized.items = validItems;
    }
  }
  return normalized;
}

export function receiptOcrReviewMessage(result = {}) {
  const warnings = Array.isArray(result.warnings)
    ? result.warnings.filter(value => typeof value === 'string' && value.trim()).slice(0, 10)
    : [];
  return warnings.length
    ? `⚠️ 辨識結果需要確認：${warnings.join('；')}`
    : '已預填辨識結果，請確認後再儲存。';
}

// Keep form state in the same shape produced by a native number input: its
// value is a string while the user is editing.  In particular, do not rely on
// React coercing a numeric OCR value for a controlled <input type="number">.
// That coercion was the last ambiguous hop between the API response and the
// visible field on iOS.
export function mergeReceiptOcrIntoExpense(expense = {}, result = {}) {
  const fields = normalizeReceiptOcrResult(result);
  return {
    ...expense,
    ...fields,
    ...(fields.items !== undefined ? { items: fields.items } : {}),
    ...(fields.originalAmount !== undefined
      ? {
        originalAmount: String(fields.originalAmount),
        ...(expense.receiptDiscounts !== undefined && fields.receiptDiscounts === undefined
          ? { receiptDiscounts: [] } : {}),
      }
      : {}),
  };
}
