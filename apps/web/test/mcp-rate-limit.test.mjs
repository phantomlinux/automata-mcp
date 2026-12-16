// Checks for how the MCP rate limit counts a request (server/utils/mcp-rpc-body.ts)
// and charges it (server/utils/token-bucket.ts), and the week a weekly
// tool-call limit counts in (server/utils/week-window.ts).
//
//   pnpm test:rate-limit
//
// Node loads the .ts modules directly (type stripping, Node >= 22.18); neither
// imports anything, for this reason.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rpcBodyOf } from '../server/utils/mcp-rpc-body.ts'
import { decideBuckets } from '../server/utils/token-bucket.ts'
import { nextWeekStartUtc, noticesCrossed, weekStartDate, weekStartUtc } from '../server/utils/week-window.ts'

const call = (id, name = 'list-tables') => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: {} } })

test('a single tools/call is one message and one call', () => {
  const body = rpcBodyOf(JSON.stringify(call(1, 'run-query')))
  assert.equal(body.messages, 1)
  assert.deepEqual(body.calls.map(c => c.name), ['run-query'])
})

test('a JSON-escaped method is still a tool call', () => {
  // "tools\/call" decodes to "tools/call"; the SDK runs it. It must be counted.
  const raw = '{"jsonrpc":"2.0","id":1,"method":"tools\\/call","params":{"name":"run-query","arguments":{}}}'
  assert.ok(!raw.includes('tools/call'))
  const body = rpcBodyOf(raw)
  assert.equal(body.calls.length, 1)
  assert.equal(body.messages, 1)
})

test('every message of a batch counts, tool calls or not', () => {
  const batch = [
    ...Array.from({ length: 500 }, (_, i) => call(i)),
    ...Array.from({ length: 300 }, (_, i) => ({ jsonrpc: '2.0', id: 1000 + i, method: 'tools/list' })),
  ]
  const body = rpcBodyOf(JSON.stringify(batch))
  assert.equal(body.messages, 800)
  assert.equal(body.calls.length, 500)
})

test('unparseable, empty and missing bodies cost one', () => {
  for (const raw of [undefined, '', '{not json', '[]', 'null']) {
    assert.equal(rpcBodyOf(raw).messages, 1, String(raw))
  }
})

test('a cost above capacity is refused, never clamped, and writes nothing', () => {
  const charges = [{ key: 'tok:a', perMinute: 120, cost: 20_000 }]
  const decision = decideBuckets([undefined], charges, Date.now())
  assert.ok(decision.waitMs > 0)
  assert.equal(decision.limiting, 0)
  assert.equal(decision.next, undefined)
})

test('a cost equal to capacity fits a full bucket and empties it', () => {
  const now = Date.now()
  const decision = decideBuckets([undefined], [{ key: 'tok:a', perMinute: 120, cost: 120 }], now)
  assert.equal(decision.waitMs, 0)
  assert.equal(decision.next[0].tokens, 0)
})

test('one oversized bucket refuses the whole charge, all or nothing', () => {
  const charges = [
    { key: 'tok:a', perMinute: 120, cost: 40 },
    { key: 'exp:c', perMinute: 30, cost: 40 },
  ]
  const decision = decideBuckets([undefined, undefined], charges, Date.now())
  assert.ok(decision.waitMs > 0)
  assert.equal(decision.limiting, 1)
  assert.equal(decision.next, undefined)
})

// --- Weekly tool-call limit: the week (week-window.ts) ---

test('a week starts Monday 00:00 UTC, whatever day it is now', () => {
  const monday = Date.UTC(2026, 11, 7) // Monday 7 December 2026
  for (let day = 0; day < 7; day++) {
    const now = monday + day * 86_400_000 + 13 * 3_600_000 + 17
    assert.equal(weekStartUtc(now), monday, `day ${day}`)
    assert.equal(weekStartDate(now), '2026-12-07')
  }
  // Sunday 23:59:59.999 is still the same week; Monday 00:00 is the next.
  assert.equal(weekStartUtc(monday + 7 * 86_400_000 - 1), monday)
  assert.equal(weekStartUtc(monday + 7 * 86_400_000), monday + 7 * 86_400_000)
})

test('the wait for the next week is never zero and never over a week', () => {
  const monday = Date.UTC(2026, 11, 7)
  assert.equal(nextWeekStartUtc(monday) - monday, 7 * 86_400_000)
  assert.equal(nextWeekStartUtc(monday + 7 * 86_400_000 - 1) - (monday + 7 * 86_400_000 - 1), 1)
})

test('a week crossing the year keeps Monday', () => {
  // Thursday 1 January 2026 belongs to the week of Monday 29 December 2025.
  assert.equal(weekStartDate(Date.UTC(2026, 0, 1, 12)), '2025-12-29')
})

test('notices fire once, when their threshold is crossed', () => {
  assert.deepEqual(noticesCrossed(7_999, 8_000, 10_000), { warn: true, exhausted: false })
  assert.deepEqual(noticesCrossed(8_000, 8_001, 10_000), { warn: false, exhausted: false })
  assert.deepEqual(noticesCrossed(9_999, 10_000, 10_000), { warn: false, exhausted: true })
  // One batch jumping both thresholds answers both.
  assert.deepEqual(noticesCrossed(7_990, 10_000, 10_000), { warn: true, exhausted: true })
  assert.deepEqual(noticesCrossed(10_000, 10_000, 10_000), { warn: false, exhausted: false })
})
