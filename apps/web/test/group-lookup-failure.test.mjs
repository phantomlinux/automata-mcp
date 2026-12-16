// What a failed group lookup says, from Evolution's error answer
// (server/utils/group-lookup-failure.ts).
//
//   pnpm test:group-lookup
//
// Node loads the .ts module directly (type stripping, Node >= 22.18); it
// imports nothing, for this reason.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classifyGroupLookupFailure } from '../server/utils/group-lookup-failure.ts'

const JID = '120363000000000000@g.us'

test('stock 2.3.7 / reforged <= 3.6.1: the second entry decides', () => {
  const gone = classifyGroupLookupFailure(404, ['Error fetching group', 'Error: forbidden'], 'x')
  assert.equal(gone.kind, 'gone')
  assert.equal(gone.reason, 'Error: forbidden')
  assert.equal(classifyGroupLookupFailure(404, ['Error fetching group', 'Error: item-not-found'], 'x').kind, 'gone')
  assert.equal(classifyGroupLookupFailure(404, ['Error fetching group', 'Error: not-authorized'], 'x').kind, 'gone')
  assert.equal(classifyGroupLookupFailure(404, ['Error fetching group', 'Error: rate-overlimit'], 'x').kind, 'throttled')

  const dead = classifyGroupLookupFailure(404, ['Error fetching group', 'Error: Connection Closed'], 'x')
  assert.equal(dead.kind, 'other')
  assert.deepEqual(dead.causes, ['Error: Connection Closed'])
})

test('stock shape: gone needs the 404 and an exact text', () => {
  assert.equal(classifyGroupLookupFailure(500, ['Error fetching group', 'Error: forbidden'], 'x').kind, 'other')
  assert.equal(classifyGroupLookupFailure(404, ['Error fetching group', 'Error: forbidden by policy'], 'x').kind, 'other')
})

test('reforged >= 3.6.2: 403 not a participant and 404 not found are gone', () => {
  const left = classifyGroupLookupFailure(403, [`This account is not a participant of group "${JID}"`], 'x')
  assert.equal(left.kind, 'gone')
  assert.deepEqual(left.causes, [])
  assert.equal(classifyGroupLookupFailure(404, [`Group "${JID}" not found`], 'x').kind, 'gone')
})

test('reforged >= 3.6.2: the generic 500 is other, with nothing to read a dead socket from', () => {
  const verdict = classifyGroupLookupFailure(500, ['Error fetching group info'], 'x')
  assert.equal(verdict.kind, 'other')
  assert.equal(verdict.reason, 'Error fetching group info')
  assert.deepEqual(verdict.causes, [])
})

test('3.6.2 texts under the wrong status, or reworded, fail safe', () => {
  assert.equal(classifyGroupLookupFailure(404, [`This account is not a participant of group "${JID}"`], 'x').kind, 'other')
  assert.equal(classifyGroupLookupFailure(403, [`Group "${JID}" not found`], 'x').kind, 'other')
  assert.equal(classifyGroupLookupFailure(403, ['Forbidden'], 'x').kind, 'other')
  assert.equal(classifyGroupLookupFailure(404, [`Group "${JID}" not found`, 'extra'], 'x').kind, 'other')
})

test('3.6.2 "instance is not connected" (no socket) is other, never dead-socket evidence', () => {
  const verdict = classifyGroupLookupFailure(400, ['The "i-abc" instance is not connected'], 'x')
  assert.equal(verdict.kind, 'other')
  assert.deepEqual(verdict.causes, [])
})

test('no body: the request error is the reason', () => {
  const verdict = classifyGroupLookupFailure(undefined, [], 'fetch failed')
  assert.equal(verdict.kind, 'other')
  assert.equal(verdict.reason, 'fetch failed')
})

test('reforged >= 3.6.3: the 500\'s reason names a rate limit or a dead socket', () => {
  const generic = ['Error fetching group info']
  const limited = classifyGroupLookupFailure(500, generic, 'x', 'rate-overlimit')
  assert.equal(limited.kind, 'throttled')
  assert.equal(limited.reason, 'Error fetching group info (rate-overlimit)')

  const dead = classifyGroupLookupFailure(500, generic, 'x', 'connection-closed')
  assert.equal(dead.kind, 'other')
  assert.equal(dead.deadSocket, true)

  for (const reason of ['timed-out', 'unknown']) {
    const verdict = classifyGroupLookupFailure(500, generic, 'x', reason)
    assert.equal(verdict.kind, 'other')
    assert.equal(verdict.deadSocket, undefined)
  }
})

test('a reason outside the set, or off a 500, is ignored', () => {
  const generic = ['Error fetching group info']
  assert.equal(classifyGroupLookupFailure(500, generic, 'x', 'Rate-Overlimit').kind, 'other')
  assert.equal(classifyGroupLookupFailure(500, generic, 'x', 'connection-closed; drop table').deadSocket, undefined)
  assert.equal(classifyGroupLookupFailure(500, generic, 'x', 42).kind, 'other')
  assert.equal(classifyGroupLookupFailure(400, ['The "i-abc" instance is not connected'], 'x', 'connection-closed').deadSocket, undefined)
  assert.equal(classifyGroupLookupFailure(503, generic, 'x', 'rate-overlimit').kind, 'other')
})

test('a reason never turns a 403/404 into anything but gone', () => {
  assert.equal(classifyGroupLookupFailure(403, [`This account is not a participant of group "${JID}"`], 'x', 'rate-overlimit').kind, 'gone')
})
