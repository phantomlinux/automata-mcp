// Checks for the chat id that read-messages, search-messages and
// download-whatsapp-media accept (server/utils/chat-jid.ts): a full id from
// list-chats, never a bare number.
//
//   pnpm test:jid
//
// Node loads the .ts module directly (type stripping, Node >= 22.18); it
// imports only zod, for this reason. The test checks the tools' own schema.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import { CHAT_JID_MESSAGE, CHAT_JID_PATTERN, MAX_CHAT_JID_LENGTH, chatJidSchema } from '../server/utils/chat-jid.ts'

test('a full chat id is accepted', () => {
  for (const jid of [
    '5511999999999@s.whatsapp.net',
    '79972425314508@lid',
    '120363000000000000@g.us',
    '5511999999999-1600000000@g.us',
    '120363000000000000@newsletter',
    'status@broadcast',
    '5511999999999@c.us',
  ]) assert.ok(CHAT_JID_PATTERN.test(jid), jid)
})

test('a bare number or a half id is refused', () => {
  for (const jid of [
    '',
    '5511999999999',
    '79972425314508',
    '5511999999999@',
    '@s.whatsapp.net',
    '5511999999999@@lid',
    '5511999999999 @lid',
    ' 5511999999999@lid',
    '5511999999999@lid ',
    '5511999999999@lid\n',
    '+55 11 99999-9999',
  ]) assert.ok(!CHAT_JID_PATTERN.test(jid), JSON.stringify(jid))
})

test('the schema the tools build refuses a bare number with that message', () => {
  const required = chatJidSchema
  const optional = required.optional()
  const bare = required.safeParse('5511999999999')
  assert.equal(bare.success, false)
  assert.equal(bare.error.issues[0].message, CHAT_JID_MESSAGE)
  assert.equal(optional.safeParse('5511999999999').success, false)
  assert.equal(optional.safeParse(undefined).success, true)
  assert.equal(required.safeParse('5511999999999@s.whatsapp.net').success, true)
  assert.equal(required.safeParse(`${'1'.repeat(MAX_CHAT_JID_LENGTH)}@lid`).success, false)
})
