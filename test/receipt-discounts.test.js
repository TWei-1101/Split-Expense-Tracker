import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeReceiptOcrIntoExpense, normalizeReceiptOcrResult, receiptDiscountBreakdown } from '../src/lib/receipt-ocr.js';
import { computeItemSplits } from '../src/lib/expense-math.js';
import { pendingTaxRefundTotalInTWD } from '../src/lib/tax-refund.js';

const refund = { label: '即時退稅', amount: 2000 };
const sample = {
  description: 'UNIQLO',
  currency: 'KRW',
  originalAmount: 37800,
  discount: 2000,
  receiptDiscounts: [refund],
  items: [{ name: '衣物', amount: 39800, quantity: 2 }],
};

test('OCR carries receipt discounts through an expense save and reload', () => {
  const draft = mergeReceiptOcrIntoExpense({}, sample);
  assert.equal(draft.originalAmount, '37800');
  assert.deepEqual(draft.receiptDiscounts, [refund]);
  assert.equal(draft.items[0].amount, 39800);
  const reloaded = JSON.parse(JSON.stringify(draft));
  assert.deepEqual(receiptDiscountBreakdown(reloaded), {
    paidAmount: 37800, grossAmount: 39800, discounts: [refund],
  });
});

test('receipt breakdown adds each valid deduction to the amount paid', () => {
  const fields = normalizeReceiptOcrResult({
    ...sample,
    receiptDiscounts: [
      { label: ' 即時退稅  ', amount: '₩2,000' },
      { label: '折扣', amount: 400 },
      { label: '負值', amount: -1 },
      { label: '', amount: 100 },
      { label: '無效', amount: Infinity },
      null,
    ],
  });
  assert.deepEqual(receiptDiscountBreakdown(fields), {
    paidAmount: 37800,
    grossAmount: 40200,
    discounts: [refund, { label: '折扣', amount: 400 }],
  });
  assert.equal(receiptDiscountBreakdown({ originalAmount: 37800 }), null);
  assert.equal(receiptDiscountBreakdown({ originalAmount: '', receiptDiscounts: [refund] }), null);
  assert.equal(normalizeReceiptOcrResult({ receiptDiscounts: [refund] }).receiptDiscounts, undefined);
});

test('rescan replaces discounts with the newly recognized paid amount', () => {
  const draft = mergeReceiptOcrIntoExpense({}, sample);
  assert.deepEqual(mergeReceiptOcrIntoExpense(draft, { originalAmount: 1000 }).receiptDiscounts, []);
  assert.deepEqual(mergeReceiptOcrIntoExpense(draft, { description: 'Updated merchant' }).receiptDiscounts, [refund]);
});

test('receipt discounts do not reduce split weights or increase refunds still owed', () => {
  const draft = mergeReceiptOcrIntoExpense({ taxRefund: { eligible: false, status: 'pending' } }, sample);
  assert.deepEqual(draft.taxRefund, { eligible: false, status: 'pending' });
  const splits = computeItemSplits(draft.items, { 0: 'all' }, 'A', ['A', 'B'], draft.originalAmount);
  assert.deepEqual(splits, { A: 18900, B: 18900 });

  const pending = { taxRefund: { eligible: true, status: 'pending', estimatedAmountInTWD: 75 } };
  const received = { taxRefund: { eligible: true, status: 'received', estimatedAmountInTWD: 30 } };
  assert.equal(pendingTaxRefundTotalInTWD([draft, pending, received]), 75);
});
