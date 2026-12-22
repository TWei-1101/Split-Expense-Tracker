import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyShareOverrides, buildExpenseRecord, defaultShares, validateExpenseRecord,
} from '../src/lib/expense-record.js';

const occurredAt = new Date('2026-12-22T03:12:00Z');
const lunch = {
  description: '午餐 ', originalAmount: '12000', currency: 'KRW',
  payerName: 'a', shares: { a: 1, b: 2, c: 0 }, category: 'food', occurredAt,
};

test('default and override shares keep zeros in the draft without mutating saved defaults', () => {
  const defaults = Object.freeze({ b: 0, c: 2, departed: 5 });
  const shares = defaultShares(['a', 'b', 'c'], defaults);
  assert.deepEqual(shares, { a: 1, b: 0, c: 2 });

  const overridden = applyShareOverrides(shares, { a: 0, b: 2 });
  assert.deepEqual(overridden, { a: 0, b: 2, c: 2 });
  assert.deepEqual(shares, { a: 1, b: 0, c: 2 });
  assert.deepEqual(defaultShares(['a'], {}), { a: 1 });
  assert.deepEqual(defaultShares(['constructor'], {}), { constructor: 1 });
});

test('ordinary expense preserves amount and description, applies rate fallback, and omits zero shares', () => {
  assert.deepEqual(buildExpenseRecord(lunch), {
    description: '午餐 ', originalAmount: '12000', currency: 'KRW',
    exchangeRate: 0.023, amountInTWD: 276, payerName: 'a',
    shares: { a: 1, b: 2 }, category: 'food', timestamp: occurredAt,
    luggageId: '', taxRefund: { eligible: false, status: 'pending' },
  });
  const fromAgent = buildExpenseRecord({ ...lunch, exchangeRate: 0.024, source: 'agent' });
  assert.equal(fromAgent.amountInTWD, 288);
  assert.equal(fromAgent.source, 'agent');
  assert.equal(buildExpenseRecord({ ...lunch, exchangeRate: 0 }).exchangeRate, 0.023);
});

test('editing reuses the saved conversion and keeps the original amount type', () => {
  const saved = { ...buildExpenseRecord(lunch), originalAmount: 12000, amountInTWD: 271 };
  const same = buildExpenseRecord({ ...lunch, originalAmount: 12000, exchangeRate: 0.03 }, { saved });
  assert.equal(same.originalAmount, 12000);
  assert.equal(same.exchangeRate, 0.023);
  assert.equal(same.amountInTWD, 271);
  const changed = buildExpenseRecord({ ...lunch, originalAmount: '13000', exchangeRate: 0.03 }, { saved });
  assert.equal(changed.exchangeRate, 0.023);
  assert.equal(changed.amountInTWD, 299);
  const newCurrency = buildExpenseRecord({ ...lunch, currency: 'JPY', exchangeRate: 0.25 }, { saved });
  assert.equal(newCurrency.exchangeRate, 0.25);
  assert.equal(newCurrency.amountInTWD, 3000);
});

test('joint payment, assigned items and discounts retain the existing persisted fields', () => {
  const item = { name: '午餐', amount: 12000, quantity: 1 };
  const taxRefund = { eligible: true, status: 'pending', estimatedAmount: 100 };
  const record = buildExpenseRecord({
    ...lunch, category: 'unknown', luggageId: ' bag ', taxRefund,
    payers: { a: 9000, b: 3000 }, customSplits: { a: 0, b: 12000 },
    itemAssignments: { 0: 'b' }, items: [item],
    receiptDiscounts: [{ label: ' 即時退稅 ', amount: '₩2,000' }],
  });
  assert.deepEqual(record.payers, { a: 9000, b: 3000 });
  assert.deepEqual(record.customSplits, { a: 0, b: 12000 });
  assert.deepEqual(record.shares, record.customSplits);
  assert.deepEqual(record.itemAssignments, { 0: 'b' });
  assert.deepEqual(record.items, [item]);
  assert.deepEqual(record.receiptDiscounts, [{ label: '即時退稅', amount: 2000 }]);
  assert.deepEqual(record.taxRefund, taxRefund);
  assert.equal(record.luggageId, 'bag');
  assert.equal(record.category, 'other');
  assert.equal(record.originalAmount, '12000');
});

test('validation rejects invalid API inputs and retains the form’s existing self-pay behavior', () => {
  const members = ['a', 'b', 'c'];
  assert.doesNotThrow(() => validateExpenseRecord(buildExpenseRecord(lunch), members));
  for (const originalAmount of [0, -1, 'invalid', Infinity]) {
    assert.throws(() => validateExpenseRecord({ ...lunch, originalAmount }, members), /金額/);
  }
  assert.throws(() => validateExpenseRecord({ ...lunch, currency: 'constructor' }, members), /幣別/);
  assert.throws(() => validateExpenseRecord({ ...lunch, payerName: 'someone' }, members), /付款人必須/);
  assert.throws(() => validateExpenseRecord({ ...lunch, shares: { a: 0 } }, members), /大於 0/);
  assert.throws(() => validateExpenseRecord({ ...lunch, shares: { someone: 2 } }, members), /分攤者/);
  assert.throws(() => validateExpenseRecord({ ...lunch, shares: { a: 1, b: Infinity } }, members), /份數必須/);
  assert.throws(() => validateExpenseRecord({ ...lunch, shares: { a: 1, b: -2 } }, members), /份數必須/);
  const selfPay = { ...lunch, payerName: '__self__', shares: {} };
  assert.doesNotThrow(() => validateExpenseRecord(selfPay, members, { legacyForm: true }));
  assert.throws(() => validateExpenseRecord(selfPay, members), /付款人必須/);
  assert.throws(() => validateExpenseRecord({ ...selfPay, originalAmount: 0 }, members,
    { legacyForm: true }), /金額/);
});

test('builder uses a plain timestamp and allows the caller to supply a server timestamp', () => {
  assert.equal(buildExpenseRecord({ ...lunch, occurredAt: occurredAt.toISOString() }).timestamp.toISOString(),
    occurredAt.toISOString());
  assert.equal(Object.hasOwn(buildExpenseRecord({ ...lunch, occurredAt: undefined }), 'timestamp'), false);
  assert.throws(() => buildExpenseRecord({ ...lunch, occurredAt: 'invalid' }), /日期與時間/);
});
