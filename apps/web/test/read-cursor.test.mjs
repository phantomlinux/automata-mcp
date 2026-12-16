// The `after` cursor of the read tools (server/utils/read-cursor.ts).
//
//   pnpm test:cursor
//
// Node loads the .ts module directly (type stripping, Node >= 22.18); it has no imports.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decodeCursor, encodeCursor, startCursor } from '../server/utils/read-cursor.ts'

const chat = '79972425314508@lid'

test('a cursor round-trips', () => {
  const cursor = { kind: 'whatsapp', chat, ts: 1765000000, id: '3A1F00AABB' }
  assert.deepEqual(decodeCursor(encodeCursor(cursor), 'whatsapp', chat), cursor)
  const start = startCursor('telegram', '-1001234567890')
  assert.deepEqual(decodeCursor(encodeCursor(start), 'telegram', '-1001234567890'), start)
})

test('a cursor from another chat or kind is refused, never applied', () => {
  const raw = encodeCursor({ kind: 'whatsapp', chat, ts: 1, id: 'x' })
  assert.match(decodeCursor(raw, 'whatsapp', '5511999999999@s.whatsapp.net').refused, /different chat/)
  assert.ok('refused' in decodeCursor(raw, 'telegram', chat))
})

test('garbage is refused', () => {
  for (const raw of ['', 'not a cursor', 'e30', Buffer.from('{"v":2}').toString('base64url'), 'a'.repeat(601),
    Buffer.from(JSON.stringify({ v: 1, k: 'whatsapp', c: chat, t: -1, i: 'x' })).toString('base64url'),
    Buffer.from(JSON.stringify({ v: 1, k: 'whatsapp', c: chat, t: 1.5, i: 'x' })).toString('base64url'),
  ]) assert.ok('refused' in decodeCursor(raw, 'whatsapp', chat), raw.slice(0, 40))
})
