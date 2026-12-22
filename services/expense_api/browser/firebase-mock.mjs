// This module is aliased for Firebase imports only by the browser-test server.
const fixture = window.expenseApiTestFixture;
const user = { uid: 'owner', displayName: '廷瑋', isAnonymous: false };
const auth = { currentUser: user };

export const initializeApp = () => ({});
export const getApp = initializeApp;
export const getApps = () => [];
export const initializeAuth = () => auth;
export const getAuth = initializeAuth;
export const indexedDBLocalPersistence = {};
export const browserLocalPersistence = {};
export const onAuthStateChanged = (_auth, callback) => {
  queueMicrotask(() => callback(user));
  return () => {};
};
export const initializeFirestore = () => ({});
export const getFirestore = initializeFirestore;
export const persistentLocalCache = () => ({});
export const collection = (ref, ...path) => ({ path: [ref.path, ...path].filter(Boolean).join('/') });
export const doc = collection;
export const query = (ref, ...constraints) => ({ ...ref, constraints });
export const where = (field, operator, value) => ({ field, operator, value });
export const limit = count => ({ count });

const metadata = { fromCache: false, hasPendingWrites: false };

function snapshot(id, data) {
  return { id, metadata, exists: () => Boolean(data), data: () => data };
}

function lookup(path) {
  const id = path.split('/').at(-1);
  if (path.endsWith('/groups/owner')) return snapshot(id, fixture.group);
  if (path.endsWith('/users/owner')) return snapshot(id, { shortCode: 'test-owner' });
  if (path.endsWith('/settings/members')) return snapshot(id, fixture.settings);
  return snapshot(id);
}

function select({ path, constraints = [] }) {
  let docs = [];
  if (path.endsWith('/groups')) docs = [snapshot('owner', fixture.group)];
  if (path.endsWith('/public_profiles')) {
    docs = Object.entries(fixture.profiles).map(([id, name]) => snapshot(id, { uid: id, displayName: name }));
  }
  if (path.endsWith('/owner/expenses')) {
    docs = fixture.expenses.map(expense => snapshot(expense.id, {
      ...expense, timestamp: { toDate: () => new Date(expense.timestamp) },
    }));
  }
  for (const constraint of constraints) {
    if (constraint.operator === '==') docs = docs.filter(doc => doc.data()[constraint.field] === constraint.value);
    if (constraint.operator === 'array-contains') docs = docs.filter(doc => doc.data()[constraint.field]?.includes(constraint.value));
    if (constraint.count) docs = docs.slice(0, constraint.count);
  }
  return { docs, metadata, empty: !docs.length, forEach: callback => docs.forEach(callback) };
}

export const getDoc = async ref => lookup(ref.path);
export const getDocFromServer = getDoc;
export const getDocFromCache = getDoc;
export const getDocs = async ref => select(ref);
export const getDocsFromServer = getDocs;
export const getDocsFromCache = getDocs;
export const onSnapshot = (ref, ...args) => {
  const callback = args.find(arg => typeof arg === 'function');
  let active = true;
  queueMicrotask(() => {
    if (!active) return;
    const isCollection = ref.path.split('/').length % 2 === 1;
    callback(isCollection ? select(ref) : lookup(ref.path));
  });
  return () => { active = false; };
};

function unexpectedWrite() {
  throw new Error('Browser test cannot write to Firebase');
}
export const setDoc = unexpectedWrite;
export const updateDoc = unexpectedWrite;
export const deleteDoc = unexpectedWrite;
export const runTransaction = unexpectedWrite;
export const writeBatch = unexpectedWrite;
export const signInWithEmailAndPassword = unexpectedWrite;
export const createUserWithEmailAndPassword = unexpectedWrite;
export const signInAnonymously = unexpectedWrite;
export const signOut = unexpectedWrite;
export const updateProfile = unexpectedWrite;
export const serverTimestamp = () => new Date();
export const arrayUnion = (...values) => values;
export const arrayRemove = (...values) => values;
export const deleteField = () => null;
