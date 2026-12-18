import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { leaveGroupBook } from '../src/lib/leave-group-book.js';

function fixture(group) {
  const writes = [];
  return {
    writes,
    transact: callback => callback({
      get: async () => ({ exists: () => Boolean(group), data: () => group }),
      update: (ref, data) => writes.push({ ref, data }),
    }),
  };
}

test('leaving only removes self from sharing membership, preserving history and other members', async () => {
  const group = { owner: 'owner', members: ['owner', 'me', 'other'], name: 'Trip' };
  const f = fixture(group);
  await leaveGroupBook({ uid: 'me', groupRef: 'group', transact: f.transact });
  assert.deepEqual(f.writes, [{ ref: 'group', data: { members: ['owner', 'other'] } }]);
  assert.deepEqual(group.members, ['owner', 'me', 'other']);
});

test('owner check uses transaction data, not potentially stale UI state', async () => {
  const f = fixture({ owner: 'me', members: ['me'] });
  await assert.rejects(leaveGroupBook({ uid: 'me', groupRef: 'group', transact: f.transact }), /擁有者/);
  assert.deepEqual(f.writes, []);
});

test('repeat exit and already deleted books safely require no writes', async () => {
  for (const group of [null, { owner: 'other', members: ['other'] }]) {
    const f = fixture(group);
    await leaveGroupBook({ uid: 'me', groupRef: 'group', transact: f.transact });
    assert.deepEqual(f.writes, []);
  }
});

test('failed transactions propagate failure and unauthenticated exits are blocked', async () => {
  await assert.rejects(leaveGroupBook({ uid: 'me', transact: async () => { throw Error('offline'); } }), /offline/);
  await assert.rejects(leaveGroupBook({ uid: null }), /登入/);
});

test('exit UI confirms, requires membership, and remembers fallback only after successful exit', () => {
  const source = readFileSync(new URL('../src/App.real.jsx', import.meta.url), 'utf8');
  const handler = source.slice(source.indexOf('const leaveCurrentGroupBook'), source.indexOf('const deleteCurrentGroupBook'));
  assert.match(handler, /openConfirmModal\('退出帳本'/);
  assert.match(handler, /if \(!isOnline\)/);
  assert.match(handler, /if \(!canLeaveCurrentBook\) return;/);
  assert.ok(handler.indexOf('await ensureDefaultGroup') < handler.indexOf('await leaveGroupBook'));
  assert.ok(handler.indexOf('await leaveGroupBook') < handler.indexOf('rememberGroupBook'));
  assert.match(handler, /manualBookUrl/);
  assert.doesNotMatch(handler, /deleteDoc|saveMembers|deleteObject/);
  assert.match(source, /const currentListedBook = groupBooks\.find\(book => book\.id === currentCollectionId\)/);
  assert.match(source, /const canLeaveCurrentBook = !isGuest && !isOwner && currentListedBook\?\.role === 'member'/);
  assert.match(source, /\{canLeaveCurrentBook &&/);
  assert.match(source, /value=\{currentListedBook\?\.id \|\| ''\}/);
  assert.match(source, /!currentListedBook && <option value="" disabled>/);
});
