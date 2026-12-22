import { isSettlement } from '../../src/lib/expense-math.js';

export function createFirestoreStore({ db, auth, appId }) {
  const artifact = db.collection('artifacts').doc(appId);
  const groupRef = id => artifact.collection('groups').doc(id);
  const expensesRef = id => groupRef(id).collection('expenses');
  // This collection is accessible only to the Admin SDK. An expense's public
  // source and createdBy fields alone cannot authorize an undo.
  const operationRef = id => artifact.collection('expense-api-operations').doc(id);
  const expenseFrom = snap => snap.exists ? { ...snap.data(), id: snap.id } : null;
  const bookFrom = snap => {
    if (!snap.exists) return null;
    const data = snap.data();
    return {
      id: snap.id, name: data.name?.trim() || '分帳記帳簿',
      owner: data.owner, members: Array.isArray(data.members) ? data.members : [],
    };
  };

  return {
    appId,
    run(work, { readOnly = false } = {}) {
      return db.runTransaction(transaction => work({
        getBooks: async ids => ids.length ? (await transaction.getAll(...ids.map(groupRef))).map(bookFrom) : [],
        getBook: async id => bookFrom(await transaction.get(groupRef(id))),
        getExpenses: async id => (await transaction.get(expensesRef(id))).docs.map(expenseFrom),
        getExpense: async (book, id) => expenseFrom(await transaction.get(expensesRef(book).doc(id))),
        listExpenses: async (book, limit) =>
          (await transaction.get(expensesRef(book).orderBy('timestamp', 'desc').limit(limit))).docs.map(expenseFrom),
        latestExpense: async book => {
          const query = expensesRef(book).orderBy('timestamp', 'desc').limit(25);
          let page = await transaction.get(query);
          while (page.docs.length) {
            const expense = page.docs.map(expenseFrom).find(entry => entry.timestamp && !isSettlement(entry));
            if (expense) return expense;
            if (page.docs.length < 25) break;
            page = await transaction.get(query.startAfter(page.docs.at(-1)));
          }
          return null;
        },
        getSettings: async book => {
          const snap = await transaction.get(groupRef(book).collection('settings').doc('members'));
          const data = snap.data() || {};
          return { list: Array.isArray(data.list) ? data.list : [], defaultShares: data.defaultShares || {} };
        },
        getProfiles: async members => {
          const ids = members.filter(id => id.length <= 128 && !id.includes('/') && id !== '.' && id !== '..'
            && !/^__.*__$/.test(id));
          if (!ids.length) return {};
          const profiles = artifact.collection('public_profiles');
          const docs = await transaction.getAll(...ids.map(id => profiles.doc(id)));
          return Object.fromEntries(docs.filter(doc => doc.exists)
            .map(doc => [doc.id, doc.get('displayName') || doc.get('email')])
            .filter(([, name]) => typeof name === 'string' && name));
        },
        getAccount: async uid => {
          try {
            return await auth.getUser(uid);
          } catch (error) {
            if (error.code === 'auth/user-not-found') return null;
            throw error;
          }
        },
        getOperation: async id => (await transaction.get(operationRef(id))).data(),
        createOperation: (id, record) => transaction.create(operationRef(id), record),
        createExpense: (book, id, record) => transaction.create(expensesRef(book).doc(id), record),
        moveToRecycleBin: (book, id, record) => {
          transaction.create(groupRef(book).collection('expense-recycle-bin').doc(id), record);
          transaction.delete(expensesRef(book).doc(id));
        },
        markUndone: id => transaction.update(operationRef(id), { undone: true }),
      }), { readOnly });
    },
  };
}
