// Split in currency minor units, assigning the rounding remainder once.
function currencyScale(currency) {
  const digits = new Intl.NumberFormat('en', { style: 'currency', currency })
    .resolvedOptions().maximumFractionDigits;
  return 10 ** digits;
}

export function splitItemAmounts(amount, parts, currency = 'TWD') {
  const scale = currencyScale(currency);
  const units = Math.round(Number(amount) * scale);
  const base = Math.floor(units / parts);
  const remainder = units - base * parts;
  return Array.from({ length: parts }, (_, i) => (base + (i < remainder ? 1 : 0)) / scale);
}

function splitItem(item, parts, currency) {
  const scale = currencyScale(currency);
  const discounts = (item.discounts || []).map(discount => ({
    label: discount.label,
    amounts: splitItemAmounts(discount.amount, parts, currency),
  }));
  return splitItemAmounts(item.amount, parts, currency).map((amount, index) => {
    const piece = {
      ...item,
      name: (item.name || '').replace(/\s*\(\d+\/\d+\)$/, '') + ' (' + (index + 1) + '/' + parts + ')',
      amount,
      quantity: 1,
    };
    if (discounts.length) {
      piece.discounts = discounts.map(discount => ({
        label: discount.label,
        amount: discount.amounts[index],
      })).filter(discount => discount.amount > 0);
      if (piece.discounts.length) {
        const units = piece.discounts.reduce((sum, discount) => sum + Math.round(discount.amount * scale),
          Math.round(amount * scale));
        piece.grossAmount = units / scale;
      } else {
        delete piece.discounts;
        delete piece.grossAmount;
      }
    }
    return piece;
  });
}

// Rebuild items and assignments together so shifted indices stay aligned.
export function splitExpenseItems(items, assignments, currency, index = null, partsCount = 2) {
  const nextItems = [];
  const nextAssignments = {};
  items.forEach((item, oldIndex) => {
    const requested = index === null ? Number(item.quantity) : oldIndex === index ? Number(partsCount) : 1;
    const parts = Number.isFinite(requested) ? Math.max(1, Math.floor(requested)) : 1;
    const pieces = parts === 1 ? [item] : splitItem(item, parts, currency);
    for (const piece of pieces) {
      if (assignments[oldIndex] !== undefined) nextAssignments[nextItems.length] = assignments[oldIndex];
      nextItems.push(piece);
    }
  });
  return { items: nextItems, assignments: nextAssignments };
}
