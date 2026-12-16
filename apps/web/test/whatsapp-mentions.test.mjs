// @mentions on outgoing WhatsApp messages (server/utils/whatsapp-mentions.ts):
// group chats only, full member jids only, and the text must carry each
// "@<digits>".
//
//   pnpm test:mentions
//
// Node loads the .ts module directly (type stripping, Node >= 22.18); it
// imports only zod, for this reason.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkMentions, mentionTextOf, mentionsSchema } from '../server/utils/whatsapp-mentions.ts'

const GROUP = '120363000000000000@g.us'
const LID = '79972425314508@lid'
const PHONE = '5511999999999@s.whatsapp.net'

test('no mentions is fine anywhere', () => {
  assert.deepEqual(checkMentions('5511999999999@s.whatsapp.net', 'hi', undefined), { mentioned: [] })
  assert.deepEqual(checkMentions(GROUP, 'hi', []), { mentioned: [] })
})

test('a LID and a phone jid, both in the text, are passed through deduplicated', () => {
  const result = checkMentions(GROUP, `hey @79972425314508 and @5511999999999`, [LID, PHONE, LID])
  assert.deepEqual(result, { mentioned: [LID, PHONE] })
})

test('mentions outside a group are refused', () => {
  const result = checkMentions(PHONE, '@79972425314508', [LID])
  assert.ok('refused' in result && /group chats only/.test(result.refused))
})

test('a mention missing from the text is refused, naming the token to add', () => {
  const result = checkMentions(GROUP, 'hey @Maria', [LID])
  assert.ok('refused' in result && result.refused.includes('@79972425314508'))
})

test('the token must not be the front of a longer number', () => {
  const result = checkMentions(GROUP, 'call @799724253145089', [LID])
  assert.ok('refused' in result)
  assert.deepEqual(checkMentions(GROUP, 'hi @79972425314508!', [LID]), { mentioned: [LID] })
})

test('bare digits and group jids are not member jids', () => {
  assert.ok('refused' in checkMentions(GROUP, '@79972425314508', ['79972425314508']))
  assert.equal(mentionsSchema.safeParse(['79972425314508']).success, false)
  assert.equal(mentionsSchema.safeParse([GROUP]).success, false)
  assert.equal(mentionsSchema.safeParse(['7997@lid:1']).success, false)
  assert.equal(mentionsSchema.safeParse([LID, PHONE]).success, true)
})

test('mentionTextOf is "@" and the digits before the domain', () => {
  assert.equal(mentionTextOf(LID), '@79972425314508')
  assert.equal(mentionTextOf(PHONE), '@5511999999999')
})
