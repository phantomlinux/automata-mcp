// Wake mode and pacing settings of outbound message webhooks — the pure half
// (server/utils/message-webhook-core.ts): which messages trigger a notice,
// wake-word matching, mentions of the account, the account's own messages,
// and the settings' validation. Run with `pnpm test:webhooks`.
//
// Ids below are placeholders, not real accounts.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ALL_MODE_ACCEPTS,
  bareJid,
  DEFAULT_MIN_INTERVAL_SECONDS,
  DEFAULT_WAKE_WORDS,
  DEBOUNCE_MS,
  extractMessageHints,
  extractMessageItems,
  hintsFrom,
  MAX_MIN_INTERVAL_SECONDS,
  MIN_MIN_INTERVAL_SECONDS,
  messageTriggers,
  needsOwnJids,
  textAndMentions,
  validateWakeWords,
  validMinInterval,
  wakeWordMatcher,
} from '../server/utils/message-webhook-core.ts'

const NOW = Date.UTC(2026, 11, 9, 12, 0, 0)
const nowSec = Math.floor(NOW / 1000)
const CHAT = '5511900000001@s.whatsapp.net'
const GROUP = '120363000000000001@g.us'
const OWN_PHONE = '5511900000099@s.whatsapp.net'
const OWN_LID = '111111111111111@lid'
const OTHER_LID = '222222222222222@lid'
const OWN = new Set([OWN_PHONE, OWN_LID])

const item = (message, key = {}, over = {}) => ({
  key: { remoteJid: CHAT, fromMe: false, id: `ID-${Math.random()}`, ...key },
  message,
  messageTimestamp: nowSec - 5,
  ...over,
})
const upsert = data => ({ event: 'messages.upsert', instance: 'inst-1', data })
const itemsOf = (...data) => extractMessageItems(upsert(data), NOW).items

const wake = (words = ['mata'], mentionsMe = true) => ({ mode: 'wake', wakeWords: words, mentionsMe })
const ALL = { mode: 'all', wakeWords: [], mentionsMe: true }
/** Whether one Evolution item triggers `trigger`, through the same steps enqueue takes. */
function triggers(raw, trigger, opts = {}) {
  const [i] = itemsOf(raw)
  if (!i) return false
  const own = 'own' in opts ? opts.own : OWN
  return messageTriggers({ ...i, sentByApp: opts.sentByApp ?? false }, trigger, wakeWordMatcher(trigger.wakeWords), own)
}

// ── matching words ──────────────────────────────────────────────────────────

test('case-insensitive, whole word', () => {
  const m = wakeWordMatcher(['mata'])
  for (const text of ['mata', 'Mata, are you there?', 'hey MATA!', 'ok @mata', '(mata)', 'mata\nnext line', 'é mata é']) {
    assert.equal(m(text), true, text)
  }
  for (const text of ['automata', 'matador', 'matas', 'mata_bot', 'mata2', 'tomatada', '']) {
    assert.equal(m(text), false, text)
  }
})

test('Unicode letters are word characters: accents and other scripts', () => {
  assert.equal(wakeWordMatcher(['mata'])('matá'), false, 'accented letter continues the word')
  assert.equal(wakeWordMatcher(['Ömer'])('hallo ömer!'), true, 'non-ASCII case folding')
  assert.equal(wakeWordMatcher(['мата'])('Мата, привет'), true, 'Cyrillic, whole word, any case')
  assert.equal(wakeWordMatcher(['мата'])('автомата'), false, 'Cyrillic inside a longer word')
  // Combining mark (NFD é) right after the word continues it.
  assert.equal(wakeWordMatcher(['mate'])('maté'), false)
})

test('phrases and regex metacharacters are literal', () => {
  assert.equal(wakeWordMatcher(['hey bot'])('Hey bot, help'), true)
  assert.equal(wakeWordMatcher(['hey bot'])('hey  bot'), false)
  assert.equal(wakeWordMatcher(['c++'])('try c++ now'), true)
  assert.equal(wakeWordMatcher(['a.b'])('axb'), false)
  assert.equal(wakeWordMatcher(['(x'])('a (x b'), true)
})

test('CJK, kana, Hangul, Thai: plain substring', () => {
  assert.equal(wakeWordMatcher(['小助手'])('请问小助手在吗'), true)
  assert.equal(wakeWordMatcher(['マタ'])('マタさん、こんにちは'), true)
  assert.equal(wakeWordMatcher(['마타'])('마타야 도와줘'), true)
  assert.equal(wakeWordMatcher(['มาตา'])('สวัสดีมาตาครับ'), true)
  assert.equal(wakeWordMatcher(['小助手'])('小帮手'), false)
  // A word mixing Latin letters keeps word edges.
  assert.equal(wakeWordMatcher(['mata君'])('automata君'), false)
  assert.equal(wakeWordMatcher(['mata君'])('hi mata君'), true)
})

test('several words: any of them; empty list matches nothing', () => {
  const m = wakeWordMatcher(['mata', '小助手'])
  assert.equal(m('小助手你好'), true)
  assert.equal(m('hi mata'), true)
  assert.equal(m('hello'), false)
  assert.equal(wakeWordMatcher([])('mata'), false)
  assert.equal(wakeWordMatcher(['  '])('mata'), false)
})

// ── where the text is ───────────────────────────────────────────────────────

test('text from conversation, extendedText and image/video captions', () => {
  const t = wake()
  assert.equal(triggers(item({ conversation: 'hi mata' }), t), true)
  assert.equal(triggers(item({ extendedTextMessage: { text: 'mata look' } }), t), true)
  assert.equal(triggers(item({ imageMessage: { caption: 'for mata', mimetype: 'image/jpeg' } }), t), true)
  assert.equal(triggers(item({ videoMessage: { caption: 'MATA' } }), t), true)
  // Not read: document captions, file names, reactions, polls.
  assert.equal(triggers(item({ documentMessage: { caption: 'mata', fileName: 'mata.pdf' } }), t), false)
  assert.equal(triggers(item({ imageMessage: { mimetype: 'image/jpeg' } }), t), false)
  assert.equal(triggers(item({ pollCreationMessage: { name: 'mata?' } }), t), false)
})

test('wrapped messages are unwrapped first', () => {
  const t = wake()
  assert.equal(triggers(item({ ephemeralMessage: { message: { extendedTextMessage: { text: 'mata' } } } }), t), true)
  assert.equal(triggers(item({ viewOnceMessageV2: { message: { imageMessage: { caption: 'mata' } } } }), t), true)
  assert.equal(triggers(item({
    ephemeralMessage: { message: { associatedChildMessage: { message: { videoMessage: { caption: 'Mata!' } } } } },
  }), t), true)
  assert.equal(triggers(item({ messageContextInfo: {}, conversation: 'mata' }), t), true)
})

test('control records never trigger (dropped before matching)', () => {
  const t = wake()
  assert.equal(triggers(item({ reactionMessage: { text: 'mata' } }), t), false)
  assert.equal(triggers(item({ protocolMessage: { type: 14, editedMessage: { conversation: 'mata' } } }), t), false)
})

// ── mentions ────────────────────────────────────────────────────────────────

const mentioning = (jids, where = 'row') => where === 'row'
  ? item({ conversation: '@123 look' }, { remoteJid: GROUP, participant: OTHER_LID }, { contextInfo: { mentionedJid: jids } })
  : item({ extendedTextMessage: { text: '@123 look', contextInfo: { mentionedJid: jids } } }, { remoteJid: GROUP, participant: OTHER_LID })

test('a mention of the account by phone JID or by LID wakes (mentionsMe)', () => {
  const t = wake([], true)
  assert.equal(triggers(mentioning([OWN_PHONE]), t), true, 'phone, row contextInfo')
  assert.equal(triggers(mentioning([OWN_LID]), t), true, 'LID, row contextInfo')
  assert.equal(triggers(mentioning([OWN_LID], 'node'), t), true, 'LID, contextInfo inside the content node')
  assert.equal(triggers(mentioning(['111111111111111:7@lid']), t), true, 'device suffix ignored')
  assert.equal(triggers(mentioning([OTHER_LID]), t), false, 'someone else mentioned')
  assert.equal(triggers(mentioning([]), t), false)
})

// A messages.upsert as Evolution (reforged 3.5.x, Baileys 7) posts it for a
// LID group: sender addressed by LID with the phone form in participantAlt,
// the mention list in the row-level contextInfo (prepareMessage moves the
// extendedTextMessage into conversation and drops its node). Ids are
// placeholders. To verify against a real account.
const realisticLidGroupUpsert = (mentionedJid, text = '@111111111111111 can you summarise?') => ({
  event: 'messages.upsert',
  instance: 'inst-1',
  destination: 'https://app.example/api/webhook/evolution',
  date_time: '2026-12-09T12:00:00.000Z',
  sender: OWN_PHONE,
  server_url: 'http://evolution.example',
  apikey: 'placeholder',
  data: {
    key: {
      remoteJid: GROUP,
      fromMe: false,
      id: '3EB0A1B2C3D4E5F60718',
      participant: OTHER_LID,
      participantAlt: '5511900000002@s.whatsapp.net',
    },
    pushName: 'Someone',
    status: 'DELIVERY_ACK',
    message: {
      conversation: text,
      messageContextInfo: { deviceListMetadata: {}, deviceListMetadataVersion: 2, messageSecret: 'cGxhY2Vob2xkZXI=' },
    },
    contextInfo: { mentionedJid, expiration: 0, groupMentions: [] },
    messageType: 'conversation',
    messageTimestamp: nowSec - 2,
    instanceId: '00000000-0000-0000-0000-000000000001',
    source: 'android',
  },
})

test('realistic LID-group upsert: a mention of the own LID wakes, of another LID does not', () => {
  const t = wake([], true)
  const [mine] = extractMessageItems(realisticLidGroupUpsert([OWN_LID]), NOW).items
  assert.ok(mine)
  assert.equal(mine.chatJid, GROUP)
  assert.deepEqual(mine.mentioned.map(bareJid), [OWN_LID])
  assert.equal(messageTriggers(mine, t, wakeWordMatcher([]), OWN), true)
  const [other] = extractMessageItems(realisticLidGroupUpsert([OTHER_LID]), NOW).items
  assert.equal(messageTriggers(other, t, wakeWordMatcher([]), OWN), false)
  // The own LID as readOwnLid finds it: key.participant of a fromMe group row, device suffix included.
  const ownFromRow = new Set([OWN_PHONE, bareJid('111111111111111:12@lid')])
  assert.equal(messageTriggers(mine, t, wakeWordMatcher([]), ownFromRow), true)
  // Sender's push name never matched as text.
  const [named] = extractMessageItems({ ...realisticLidGroupUpsert([]), data: { ...realisticLidGroupUpsert([]).data, pushName: 'mata' } }, NOW).items
  assert.equal(messageTriggers(named, wake(['mata'], false), wakeWordMatcher(['mata']), OWN), false)
})

test('mentions off, or own ids unknown: a mention does not wake', () => {
  assert.equal(triggers(mentioning([OWN_LID]), wake(['mata'], false)), false)
  assert.equal(triggers(mentioning([OWN_LID]), wake([], true), { own: undefined }), false)
})

test('needsOwnJids: only wake + mentionsMe + someone else\'s message with mentions', () => {
  const withMention = [{ fromMe: false, mentioned: [OWN_LID] }]
  assert.equal(needsOwnJids(wake(), withMention), true)
  assert.equal(needsOwnJids(wake(['x'], false), withMention), false)
  assert.equal(needsOwnJids(ALL, withMention), false)
  assert.equal(needsOwnJids(wake(), [{ fromMe: true, mentioned: [OWN_LID] }]), false)
  assert.equal(needsOwnJids(wake(), [{ fromMe: false, mentioned: [] }]), false)
})

// ── the account's own messages ──────────────────────────────────────────────

test('fromMe: counts with a wake word, never by mention, never when the app sent it', () => {
  const t = wake(['mata'], true)
  assert.equal(triggers(item({ conversation: 'mata, summarise' }, { fromMe: true }), t), true, 'owner wakes it from their phone')
  assert.equal(triggers(item({ conversation: 'hello' }, { fromMe: true }), t), false)
  assert.equal(triggers(item({ conversation: '@me' }, { fromMe: true, remoteJid: GROUP }, { contextInfo: { mentionedJid: [OWN_LID] } }), t), false,
    'own message mentioning itself')
  assert.equal(triggers(item({ conversation: 'Mata here: done' }, { fromMe: true }), t, { sentByApp: true }), false,
    'the bot\'s own reply naming the bot')
})

test('all mode is unchanged: every received message, never fromMe, text ignored', () => {
  assert.equal(triggers(item({ conversation: 'hello' }), ALL), true)
  assert.equal(triggers(item({ imageMessage: {} }), ALL), true)
  assert.equal(triggers(item({ conversation: 'mata' }, { fromMe: true }), ALL), false)
  const raw = [item({ conversation: 'a' }), item({ conversation: 'b' }, { fromMe: true }), item({ conversation: 'c' }, { remoteJid: GROUP })]
  const viaItems = hintsFrom(itemsOf(...raw), i => messageTriggers(i, ALL, () => false, undefined))
  assert.deepEqual(viaItems, extractMessageHints(upsert(raw), NOW).hints, 'all mode = the extractor as before')
  assert.deepEqual(viaItems, hintsFrom(itemsOf(...raw), ALL_MODE_ACCEPTS))
  assert.deepEqual(viaItems.map(h => [h.chatJid, h.count]), [[CHAT, 1], [GROUP, 1]])
})

// ── counts ──────────────────────────────────────────────────────────────────

test('count = triggering messages only; non-matching queue nothing', () => {
  const t = wake()
  const matchWord = wakeWordMatcher(t.wakeWords)
  const items = itemsOf(
    item({ conversation: 'hello' }, {}, { messageTimestamp: nowSec - 30 }),
    item({ conversation: 'mata?' }, {}, { messageTimestamp: nowSec - 20 }),
    item({ conversation: 'anyone' }, {}, { messageTimestamp: nowSec - 10 }),
    item({ conversation: 'MATA!!' }, {}, { messageTimestamp: nowSec - 5 }),
    item({ conversation: 'other chat' }, { remoteJid: GROUP }),
  )
  const hints = hintsFrom(items, i => messageTriggers(i, t, matchWord, OWN))
  assert.equal(hints.length, 1)
  assert.equal(hints[0].chatJid, CHAT)
  assert.equal(hints[0].count, 2)
  assert.equal(hints[0].firstMessageAt, new Date((nowSec - 20) * 1000).toISOString(), 'since = first trigger')
  assert.equal(hints[0].messageAt, new Date((nowSec - 5) * 1000).toISOString())
  assert.deepEqual(hintsFrom(itemsOf(item({ conversation: 'hello' })), i => messageTriggers(i, t, matchWord, OWN)), [])
})

test('items keep text in memory only: hints carry chat, times and a count', () => {
  const items = itemsOf(item({ conversation: 'secret mata text' }))
  assert.equal(items[0].text, 'secret mata text')
  const hint = hintsFrom(items, () => true)[0]
  assert.deepEqual(Object.keys(hint).sort(), ['chatJid', 'count', 'firstMessageAt', 'messageAt'])
  assert.ok(!JSON.stringify(hint).includes('secret'))
})

test('textAndMentions reads a stored row (message + contextInfo column)', () => {
  const row = { message: { conversation: 'hi' }, contextInfo: { mentionedJid: ['111111111111111@LID'] } }
  assert.deepEqual(textAndMentions(row), { text: 'hi', mentioned: [OWN_LID] })
  assert.deepEqual(textAndMentions({ message: null, contextInfo: null }), { mentioned: [] })
})

test('bareJid strips the device and lowercases', () => {
  assert.equal(bareJid('5511900000099:12@s.whatsapp.net'), OWN_PHONE)
  assert.equal(bareJid(' 111111111111111@LID '), OWN_LID)
})

// ── settings ────────────────────────────────────────────────────────────────

test('wake words: trimmed, de-duplicated, 1–40 characters, at most 20', () => {
  assert.deepEqual(validateWakeWords([' mata ', 'Mata', '', 'bot']), { words: ['mata', 'bot'] })
  assert.deepEqual(validateWakeWords(['小'.repeat(40)]), { words: ['小'.repeat(40)] }, 'counted in characters')
  assert.ok('problem' in validateWakeWords(['x'.repeat(41)]))
  assert.ok('problem' in validateWakeWords(['a\nb']))
  assert.ok('problem' in validateWakeWords([3]))
  assert.ok('problem' in validateWakeWords(Array.from({ length: 21 }, (_, i) => `w${i}`)))
  assert.deepEqual(validateWakeWords(Array.from({ length: 20 }, (_, i) => `w${i}`)).words?.length, 20)
  assert.deepEqual(DEFAULT_WAKE_WORDS, ['mata'])
})

test('minimum interval: whole seconds, 10 (= coalescing window) to 86400, default 300', () => {
  assert.equal(MIN_MIN_INTERVAL_SECONDS * 1000, DEBOUNCE_MS, 'the coalescing window is the floor')
  assert.equal(DEFAULT_MIN_INTERVAL_SECONDS, 300)
  for (const ok of [10, 11, 900, 86_400]) assert.equal(validMinInterval(ok), true, String(ok))
  for (const bad of [9, 0, -1, 86_401, 10.5, '900', null, Number.NaN]) assert.equal(validMinInterval(bad), false, String(bad))
  assert.equal(MAX_MIN_INTERVAL_SECONDS, 86_400)
})

// ── unpaired surrogates (half an emoji, cut by a client) ────────────────────

test('an unpaired surrogate in a message neither throws nor hides a wake word', () => {
  const m = wakeWordMatcher(['mata'])
  assert.equal(m('hello \uD800'), false)
  assert.equal(m('\uDC00'), false)
  assert.equal(m('mata, look \uD83D'), true)
})

test('a wake word with an unpaired surrogate is a validation problem', () => {
  for (const word of ['\uD800', 'mata\uD83D', '\uDE00bot']) {
    assert.match(validateWakeWords(['ok', word]).problem ?? '', /not valid text/, JSON.stringify(word))
  }
  assert.deepEqual(validateWakeWords(['mata😀']), { words: ['mata😀'] }, 'a whole emoji is fine')
})
