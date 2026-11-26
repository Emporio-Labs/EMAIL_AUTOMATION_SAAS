import { test } from 'node:test';
import assert from 'node:assert/strict';
import { contactIdByEmail, splitByExistingJobs, splitSendResult } from '../src/utils/campaign-chunk';

const A = { id: 'c-a', email: 'a@example.com' };
const B = { id: 'c-b', email: 'B@Example.com ' };
const C = { id: 'c-c', email: 'c@example.com' };

test('splitByExistingJobs never resends a recipient that already has a job', () => {
  // Simulates a crash after sending A, before its progress was marked.
  const { alreadySent, toSend } = splitByExistingJobs([A, B, C], new Set(['c-a']));
  assert.deepEqual(alreadySent.map((c) => c.id), ['c-a']);
  assert.deepEqual(toSend.map((c) => c.id), ['c-b', 'c-c']);
});

test('splitByExistingJobs with a fully sent chunk sends nothing', () => {
  const { alreadySent, toSend } = splitByExistingJobs([A, B], new Set(['c-a', 'c-b']));
  assert.equal(alreadySent.length, 2);
  assert.equal(toSend.length, 0);
});

test('splitByExistingJobs with no prior jobs sends everyone', () => {
  const { alreadySent, toSend } = splitByExistingJobs([A, B, C], new Set());
  assert.equal(alreadySent.length, 0);
  assert.equal(toSend.length, 3);
});

test('contactIdByEmail keys by the normalized address the send pipeline uses', () => {
  const map = contactIdByEmail([A, B]);
  assert.equal(map.get('a@example.com'), 'c-a');
  assert.equal(map.get('b@example.com'), 'c-b');
  assert.equal(map.has('B@Example.com '), false);
});

test('contactIdByEmail keeps the first row when two normalize to the same address', () => {
  const map = contactIdByEmail([{ id: 'first', email: 'X@y.com' }, { id: 'second', email: 'x@y.com' }]);
  assert.equal(map.size, 1);
  assert.equal(map.get('x@y.com'), 'first');
});

test('splitSendResult marks recipients with a job as sent and the rest as skipped', () => {
  const { sent, skipped } = splitSendResult([A, B, C], new Set(['c-a', 'c-c']));
  assert.deepEqual(sent, ['c-a', 'c-c']);
  assert.deepEqual(skipped, ['c-b']);
});
