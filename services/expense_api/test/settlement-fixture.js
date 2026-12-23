export function seedSettlementFixture(store) {
  const settings = store.state.settings.get('owner');
  settings.list = ['custom'];
  store.state.profiles.custom = '小俞';
  store.state.profiles.historical = '旅伴';
  const expenses = store.state.expenses.get('owner');
  const rows = [
    { id: 'lunch', description: '午餐', payerName: 'owner', originalAmount: 1000, shares: { owner: 1, member: 1 } },
    { id: 'multi', description: '計程車', category: 'transport', payerName: 'member',
      originalAmount: 1000, currency: 'KRW', exchangeRate: 0.03, amountInTWD: 30,
      payers: { member: 300, third: 700 }, shares: { owner: 1, third: 1 } },
    { id: 'items', description: '伴手禮', payerName: 'custom', originalAmount: 1000, currency: 'JPY',
      exchangeRate: 0.2, amountInTWD: 200, customSplits: { member: 400, third: 600 },
      shares: { member: 400, third: 600 }, taxRefund: { eligible: true, status: 'pending', estimatedRefundTWD: 10 },
      source: 'import', createdBy: 'user:owner',
      receiptDiscounts: [{ amount: 100, label: '折扣' }],
      items: [{ name: '點心', amount: 1000 }] },
    { id: 'historical', description: '舊款支出', payerName: 'historical',
      amount: '100', shares: { historical: 1, third: 1 } },
    { id: 'self', description: '各自付款', payerName: '__self__', originalAmount: 5000, shares: { third: 1 } },
    { id: 'repayment', description: '[結清] 還款', payerName: 'member', originalAmount: 100, shares: { owner: 1 } },
  ];
  for (const [i, row] of rows.entries()) {
    expenses.set(row.id, { ...row, timestamp: new Date(Date.UTC(2026, 11, i + 1)) });
  }
  return expenses;
}
