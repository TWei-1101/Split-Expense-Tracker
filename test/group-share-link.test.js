import test from 'node:test';
import assert from 'node:assert/strict';
import { copyShareUrl, ensureGroupShortCode, resolveShareCode, shareLinkUrl } from '../src/lib/group-share-link.js';

test('resolves an existing personal link before looking up groups', async () => {
  const calls = [];
  const lookups = {
    findUser: async code => { calls.push(['user', code]); return code === 'PERSON' ? 'owner' : null; },
    findGroup: async code => { calls.push(['group', code]); return code === 'GROUPLINK' ? 'book' : null; },
  };
  assert.equal(await resolveShareCode('PERSON', lookups), 'owner');
  assert.deepEqual(calls, [['user', 'PERSON']]);
  assert.equal(await resolveShareCode('GROUPLINK', lookups), 'book');
  assert.deepEqual(calls.slice(-2), [['user', 'GROUPLINK'], ['group', 'GROUPLINK']]);
  assert.equal(await resolveShareCode('MISSING', lookups), null);
});

test('first share retries collisions in either collection and reuses the stored group code', async () => {
  const codes = ['USERTAKEN', 'GROUPTAKEN', 'FRESHCODE'];
  const group = { members: ['alice'] };
  const writes = [];
  const options = {
    userId: 'alice',
    readGroup: async () => group,
    findUser: async code => code === 'USERTAKEN' ? 'some-user' : null,
    findGroup: async code => code === 'GROUPTAKEN' ? 'some-group' : null,
    makeCode: () => codes.shift(),
    saveIfMissing: async code => {
      writes.push(code);
      group.shortCode ||= code;
      return group.shortCode;
    },
  };
  assert.equal(await ensureGroupShortCode(options), 'FRESHCODE');
  assert.equal(await ensureGroupShortCode({ ...options, userId: 'bob' }), 'FRESHCODE');
  assert.deepEqual(writes, ['FRESHCODE']);
  assert.equal(codes.length, 0);
});

test('creation requires a member and uses the transaction result when another tab finished first', async () => {
  const options = {
    userId: 'bob',
    readGroup: async () => ({ members: ['alice'] }),
    findUser: async () => null,
    findGroup: async () => null,
    makeCode: () => 'PENDINGCODE',
    saveIfMissing: async () => 'WINNERCODE',
  };
  await assert.rejects(ensureGroupShortCode(options), /帳本成員/);
  assert.equal(await ensureGroupShortCode({ ...options, userId: 'alice' }), 'WINNERCODE');
  await assert.rejects(ensureGroupShortCode({
    ...options, userId: 'alice', findGroup: async () => 'taken',
  }), /可用的分享代碼/);
});

test('share URLs replace the active shared path and preserve the deployment base', () => {
  assert.equal(shareLinkUrl('https://example.test/app/g/OLD?tg=1#x', 'NEW'), 'https://example.test/app/g/NEW');
  assert.equal(shareLinkUrl('https://example.test/?shareId=old', 'BOOK'), 'https://example.test/g/BOOK');
});

function clipboardFixture(execCommand) {
  const calls = [];
  const textarea = {
    style: {},
    select: () => calls.push('select'),
    setSelectionRange: (start, end) => calls.push([start, end]),
    remove: () => calls.push('remove'),
  };
  return {
    calls,
    document: {
      activeElement: { focus: () => calls.push('focus') },
      createElement: tag => { calls.push(tag); return textarea; },
      body: { appendChild: node => calls.push(node.value) },
      execCommand: operation => { calls.push(operation); return execCommand(); },
    },
  };
}

test('modern clipboard bypasses the legacy copy path on success', async () => {
  const { document, calls } = clipboardFixture(() => true);
  assert.equal(await copyShareUrl('link', { clipboard: { writeText: async text => calls.push(text) }, document }), true);
  assert.deepEqual(calls, ['link']);
});

test('a rejected clipboard uses the legacy return value and always removes the textarea', async () => {
  for (const legacyResult of [true, false, new Error('blocked')]) {
    const { document, calls } = clipboardFixture(() => {
      if (legacyResult instanceof Error) throw legacyResult;
      return legacyResult;
    });
    const clipboard = { writeText: async () => { throw new Error('denied'); } };
    assert.equal(await copyShareUrl('link', { clipboard, document }), legacyResult === true);
    assert.deepEqual(calls, ['textarea', 'link', 'select', [0, 4], 'copy', 'remove', 'focus']);
  }
});
