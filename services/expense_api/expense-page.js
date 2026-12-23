import { expenseTimestampToDate } from '../../src/lib/duplicate-expenses.js';

function position({ id, timestamp }) {
  // Keep Firestore's sub-millisecond precision in the sort key.
  if (Number.isSafeInteger(timestamp?.seconds) && Number.isInteger(timestamp.nanoseconds)) {
    return [timestamp.seconds, timestamp.nanoseconds, id];
  }
  const millis = expenseTimestampToDate(timestamp)?.getTime();
  if (!Number.isFinite(millis)) return [null, 0, id];
  const seconds = Math.floor(millis / 1000);
  return [seconds, (millis - seconds * 1000) * 1e6, id];
}

function newestFirst(a, b) {
  return (b[0] ?? -Infinity) - (a[0] ?? -Infinity) || b[1] - a[1] ||
    Buffer.compare(Buffer.from(b[2]), Buffer.from(a[2]));
}

export function decodeCursor(cursor) {
  if (typeof cursor !== 'string' || cursor.length > 12_288 || !/^[\w-]+$/.test(cursor)) return null;
  try {
    const token = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!Array.isArray(token) || token.length !== 5) return null;
    const [version, book, seconds, nanos, id] = token;
    if (version !== 1 || typeof book !== 'string' || !book || typeof id !== 'string' || !id ||
      (seconds !== null && !Number.isSafeInteger(seconds)) ||
      !Number.isInteger(nanos) || nanos < 0 || nanos >= 1e9 || (seconds === null && nanos !== 0)) return null;
    return { book, position: [seconds, nanos, id] };
  } catch {
    return null;
  }
}

export function expensePage(expenses, book, limit, after) {
  const remaining = expenses
    .map(expense => ({ expense, position: position(expense) }))
    .filter(entry => !after || newestFirst(entry.position, after) > 0)
    .sort((a, b) => newestFirst(a.position, b.position));
  const page = remaining.slice(0, limit);
  const nextCursor = remaining.length > limit
    ? Buffer.from(JSON.stringify([1, book, ...page.at(-1).position])).toString('base64url')
    : null;
  return { page: page.map(entry => entry.expense), nextCursor, totalCount: expenses.length };
}
