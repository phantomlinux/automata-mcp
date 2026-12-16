/**
 * The pure half of outbound message webhooks (#381, docs/plans/message-webhooks.md):
 * hint extraction, wake-mode matching, signing, retry arithmetic, allowlist and
 * header checks. Only
 * node:crypto is imported, so `pnpm test:webhooks` loads it in plain Node;
 * message-webhooks.ts holds the I/O. A hint says *that* a chat has news, never
 * *what* — the woken agent reads through read-messages, where scope is decided.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

export const DEBOUNCE_MS = 10_000
export const WEBHOOK_RATE_PER_MINUTE = 30
/** Across every token's webhook on a connection: the per-webhook cap alone multiplies with the token count. */
export const DEFAULT_CONNECTION_RATE_PER_MINUTE = 30
export const MAX_CONNECTION_RATE_PER_MINUTE = 600
export const DEFAULT_WEBHOOKS_PER_ORG = 10
export const DEFAULT_ENABLED_WEBHOOKS_PER_CONNECTION = 3

/**
 * A count limit from runtime config. Blank or unparseable = `fallback` (a typo
 * must not lift it); 0 = no limit, as for the /mcp rate budgets.
 */
export function webhookLimit(value: unknown, fallback: number): number {
  if (value === undefined || value === null || String(value).trim() === '') return fallback
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0) return fallback
  return Math.floor(parsed)
}

/**
 * Deliveries per minute per connection, from runtime config: a whole number in
 * [1, MAX_CONNECTION_RATE_PER_MINUTE], anything else = the default. Unlike
 * `webhookLimit`, 0 is not "no limit": the rate is what protects receivers.
 */
export function connectionRatePerMinute(value: unknown): number {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN
  const valid = Number.isInteger(parsed) && parsed >= 1 && parsed <= MAX_CONNECTION_RATE_PER_MINUTE
  return valid ? parsed : DEFAULT_CONNECTION_RATE_PER_MINUTE
}

export const DELIVERY_DEADLINE_MS = 10_000
/** One claimed delivery's whole run (auth reads, DNS, POST); then its AbortSignal fires. */
export const DELIVERY_WORK_DEADLINE_MS = DELIVERY_DEADLINE_MS + 20_000
/** Room after the work deadline for the closing write. */
export const DELIVERY_FINISH_MARGIN_MS = 10_000
/**
 * A claim's lease. Must exceed work deadline + finish margin, so a cancelled
 * delivery's closing write still lands while its claim is live.
 */
export const LEASE_MS = 60_000
export const MAX_DELIVERY_ATTEMPTS = 6

/** Messages per Evolution delivery looked at; the rest of a giant batch is dropped. */
const MAX_ITEMS = 500
const STALE_MS = 24 * 60 * 60 * 1000
/**
 * The only chat shapes a hint may name (phone, group incl. old `creator-time`,
 * LID): the id reaches a receiver's prompt, so odd values are skipped.
 */
const CHAT_JID_SHAPES = [
  /^\d{5,20}@s\.whatsapp\.net$/,
  /^\d{5,40}(-\d{5,20})?@g\.us$/,
  /^\d{5,40}@lid$/,
]
/**
 * Control records read-messages drops (classifyContent in chats.ts): no wake-up.
 * Decided on the unwrapped keys; `messageType` counts only when it names one.
 */
const CONTROL_TYPES = new Set(['protocolMessage', 'reactionMessage', 'senderKeyDistributionMessage'])
/** `{ message }` wrappers (Baileys normalizeMessageContent + associatedChildMessage, as WRAPPER_KEYS in chats.ts). */
export const WRAPPER_KEYS: ReadonlySet<string> = new Set([
  'ephemeralMessage',
  'viewOnceMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension',
  'documentWithCaptionMessage',
  'editedMessage',
  'associatedChildMessage',
])

export const MAX_WRAPPER_DEPTH = 4

const BACKOFF_BASE_MS = 15_000
const BACKOFF_CAP_MS = 30 * 60 * 1000

export interface MessageHint {
  /** The literal `key.remoteJid` — what token scope and read-messages match. */
  chatJid: string
  firstMessageAt: string
  messageAt: string
  count: number
}

type Rec = Record<string, unknown>

const isRecord = (value: unknown): value is Rec =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export function isHintChatJid(value: unknown): value is string {
  return typeof value === 'string' && CHAT_JID_SHAPES.some(shape => shape.test(value))
}

/** Seconds as number, numeric string or protobuf Long `{ low, high }`; undefined if none of those. */
function timestampSeconds(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim())
  if (isRecord(value) && typeof value.low === 'number' && typeof value.high === 'number') {
    return (value.low >>> 0) + value.high * 2 ** 32
  }
  return undefined
}

// messageContextInfo rides beside the content; it says nothing about what it is.
const contentKeys = (message: Rec): string[] => Object.keys(message).filter(k => k !== 'messageContextInfo')

/** Content inside known wrappers, `maxDepth` deep; deeper stays wrapped = an ordinary message (a spurious wake beats a lost one). */
export function unwrapMessage(message: Rec, maxDepth = MAX_WRAPPER_DEPTH): Rec {
  let current = message
  for (let depth = 0; depth < maxDepth; depth++) {
    const keys = contentKeys(current)
    if (keys.length !== 1 || !WRAPPER_KEYS.has(keys[0]!)) return current
    const wrapper = current[keys[0]!]
    if (!isRecord(wrapper) || !isRecord(wrapper.message)) return current
    current = wrapper.message
  }
  return current
}

/** Edits: a top-level protocolMessage is control; editedMessage passes around ordinary content, not around control. */
function isControl(item: Rec): boolean {
  if (typeof item.messageType === 'string' && CONTROL_TYPES.has(item.messageType)) return true
  if (!isRecord(item.message)) return false
  const keys = contentKeys(unwrapMessage(item.message))
  return keys.length === 1 && CONTROL_TYPES.has(keys[0]!)
}

/**
 * One message of a `messages.upsert` that passed the ingress filters, as held
 * **in memory only** while the delivery is handled: `text` and `mentioned`
 * exist so wake mode can decide, and are never stored, logged or sent.
 */
export interface MessageItem {
  chatJid: string
  /** ms since epoch, clamped to now. */
  at: number
  fromMe: boolean
  /** `key.id`, to tell this app's own sends apart; absent if malformed. */
  id?: string
  text?: string
  /** `contextInfo.mentionedJid`, bare (`digits@server`). */
  mentioned: string[]
}

/**
 * The messages of an Evolution `messages.upsert` that may count, `fromMe` ones
 * included (wake mode decides about those); `undefined` for other events
 * (`messages.set` is history import, not news). Content, mentions and `key.id`
 * are read into the items for the trigger decision only; pushName and
 * remoteJidAlt never.
 */
export function extractMessageItems(payload: unknown, nowMs: number): { instance: string, items: MessageItem[] } | undefined {
  if (!isRecord(payload)) return undefined
  // Same normalisation as api/webhook/evolution.post.ts: dotted or underscored.
  const event = String(payload.event ?? '').toLowerCase().replace(/_/g, '.')
  if (event !== 'messages.upsert') return undefined
  const instance = typeof payload.instance === 'string' ? payload.instance.trim() : ''
  if (!instance) return undefined

  const raw = (Array.isArray(payload.data) ? payload.data : [payload.data]).slice(0, MAX_ITEMS)
  const items: MessageItem[] = []
  for (const item of raw) {
    if (!isRecord(item) || !isRecord(item.key)) continue
    const key = item.key
    const jid = key.remoteJid
    if (!isHintChatJid(jid)) continue
    // Outside the shapes already; kept so loosening them can't let these in.
    if (jid.endsWith('@broadcast') || jid.endsWith('@newsletter')) continue
    // Group stubs (created, member added, …): read-messages shows an empty row.
    if (item.messageStubType != null && !isRecord(item.message)) continue
    if (isControl(item)) continue

    const seconds = timestampSeconds(item.messageTimestamp)
    // Missing stamp = arriving now. A future stamp is clamped so one skewed
    // row can't push `until` ahead of what read-messages can see.
    const at = seconds === undefined ? nowMs : Math.min(seconds * 1000, nowMs)
    if (at < nowMs - STALE_MS) continue

    items.push({
      chatJid: jid,
      at,
      fromMe: key.fromMe === true,
      ...(typeof key.id === 'string' && key.id ? { id: key.id } : {}),
      ...textAndMentions(item),
    })
  }
  return { instance, items }
}

/** `all` mode's rule: everything but the account's own sends (an agent replying would wake itself). */
export const ALL_MODE_ACCEPTS = (item: MessageItem): boolean => !item.fromMe

/** One hint per chat over the items `accepts` takes; `count` = how many it took. */
export function hintsFrom(items: readonly MessageItem[], accepts: (item: MessageItem) => boolean): MessageHint[] {
  const byChat = new Map<string, { first: number, last: number, count: number }>()
  for (const item of items) {
    if (!accepts(item)) continue
    const seen = byChat.get(item.chatJid)
    if (!seen) {
      byChat.set(item.chatJid, { first: item.at, last: item.at, count: 1 })
      continue
    }
    seen.count += 1
    seen.first = Math.min(seen.first, item.at)
    seen.last = Math.max(seen.last, item.at)
  }

  const hints: MessageHint[] = []
  for (const [chatJid, s] of byChat) {
    hints.push({
      chatJid,
      firstMessageAt: new Date(s.first).toISOString(),
      messageAt: new Date(s.last).toISOString(),
      count: s.count,
    })
  }
  return hints
}

/**
 * `all` mode end to end: the chats an Evolution `messages.upsert` says have
 * news, one hint per chat, the account's own sends skipped.
 */
export function extractMessageHints(payload: unknown, nowMs: number): { instance: string, hints: MessageHint[] } | undefined {
  const extracted = extractMessageItems(payload, nowMs)
  if (!extracted) return undefined
  return { instance: extracted.instance, hints: hintsFrom(extracted.items, ALL_MODE_ACCEPTS) }
}

// ── wake mode ──────────────────────────────────────────────────────────────

export type TriggerMode = 'all' | 'wake'
export const TRIGGER_MODES: readonly TriggerMode[] = ['all', 'wake']
/** A new webhook's mode when none is given: 'all' would wake a bot on every message. Stored webhooks keep theirs. */
export const DEFAULT_TRIGGER_MODE: TriggerMode = 'wake'

/** A webhook's trigger settings. In `all` mode the other two are kept but unused. */
export interface WebhookTrigger {
  mode: TriggerMode
  wakeWords: readonly string[]
  mentionsMe: boolean
}

/** Used when a webhook switches to wake mode with no words given (owner's choice). */
export const DEFAULT_WAKE_WORDS: readonly string[] = ['mata']
export const MAX_WAKE_WORDS = 20
export const MAX_WAKE_WORD_LENGTH = 40

/** = DEBOUNCE_MS: the coalescing window is the shortest spacing there is. */
export const MIN_MIN_INTERVAL_SECONDS = DEBOUNCE_MS / 1000
export const MAX_MIN_INTERVAL_SECONDS = 86_400
/** A new webhook's spacing when none is given. Stored webhooks keep theirs. */
export const DEFAULT_MIN_INTERVAL_SECONDS = 300

/** Where a message's readable text sits, after unwrapping (captions of images and videos included). */
function textOf(content: Rec): string | undefined {
  const parts: string[] = []
  if (typeof content.conversation === 'string') parts.push(content.conversation)
  for (const [node, field] of [['extendedTextMessage', 'text'], ['imageMessage', 'caption'], ['videoMessage', 'caption']] as const) {
    const value = content[node]
    if (isRecord(value) && typeof value[field] === 'string') parts.push(value[field] as string)
  }
  return parts.length ? parts.join('\n') : undefined
}

/** `user@server` without a device suffix (`123:4@lid` → `123@lid`); lowercased. */
export function bareJid(jid: string): string {
  return jid.trim().toLowerCase().replace(/:\d+(?=@)/, '')
}

function mentionsIn(value: unknown, into: Set<string>): void {
  if (!isRecord(value) || !Array.isArray(value.mentionedJid)) return
  for (const jid of value.mentionedJid.slice(0, 256)) {
    if (typeof jid === 'string' && jid.includes('@')) into.add(bareJid(jid))
  }
}

/**
 * Text and mentions of one stored or delivered message: `message` after the
 * wrapper unwrapping, plus the row-level `contextInfo` Evolution keeps beside
 * it (2.3.7 rewrites extendedTextMessage into `conversation` and keeps the
 * mentions only there).
 */
export function textAndMentions(item: { message?: unknown, contextInfo?: unknown }): { text?: string, mentioned: string[] } {
  const mentioned = new Set<string>()
  mentionsIn(item.contextInfo, mentioned)
  let text: string | undefined
  if (isRecord(item.message)) {
    const content = unwrapMessage(item.message)
    text = textOf(content)
    for (const node of Object.values(content)) {
      if (isRecord(node)) mentionsIn(node.contextInfo, mentioned)
    }
  }
  return { ...(text !== undefined ? { text } : {}), mentioned: [...mentioned] }
}

/** Scripts written without spaces between words: there a word can't be found by its edges. */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u

/**
 * One compiled matcher for a list of wake words. Case-insensitive. A word
 * matches as a whole word (not inside a longer one: `mata` not in
 * `automata`), edges decided by Unicode letters, digits and `_`; a word
 * holding characters of an unspaced script (Chinese, Japanese, Korean, Thai, …)
 * and no Latin letter matches as a plain substring instead.
 */
export function wakeWordMatcher(words: readonly string[]): (text: string) => boolean {
  const substrings: string[] = []
  const bounded: string[] = []
  for (const raw of words) {
    const word = raw.normalize('NFC').trim()
    if (!word) continue
    if (UNSPACED.test(word) && !/\p{Script=Latin}/u.test(word)) substrings.push(word.toLowerCase())
    else bounded.push(word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  }
  const pattern = bounded.length
    ? new RegExp(`(?<![\\p{L}\\p{N}\\p{M}_])(?:${bounded.join('|')})(?![\\p{L}\\p{N}\\p{M}_])`, 'iu')
    : undefined
  return (text: string) => {
    const normalized = text.normalize('NFC')
    if (pattern?.test(normalized)) return true
    if (substrings.length === 0) return false
    const lower = normalized.toLowerCase()
    return substrings.some(word => lower.includes(word))
  }
}

/**
 * Whether one message counts toward a notice under `trigger`:
 *
 * - `all`: anything but the account's own sends.
 * - `wake`: a wake word in its text — the account's own messages included, so
 *   the owner can wake the bot from their phone, but never one this app sent
 *   (`sentByApp`: the bot's reply naming itself would wake it again) — or,
 *   with `mentionsMe`, a mention of the account (`ownJids`, bare) in a message
 *   someone else sent. `ownJids` undefined = unknown: mentions match nothing.
 */
export function messageTriggers(
  item: Pick<MessageItem, 'fromMe' | 'text' | 'mentioned'> & { sentByApp?: boolean },
  trigger: WebhookTrigger,
  matchWord: (text: string) => boolean,
  ownJids: ReadonlySet<string> | undefined,
): boolean {
  switch (trigger.mode) {
    case 'all':
      return !item.fromMe
    case 'wake':
      if (item.text !== undefined && !item.sentByApp && matchWord(item.text)) return true
      if (!trigger.mentionsMe || item.fromMe || !ownJids) return false
      return item.mentioned.some(jid => ownJids.has(jid))
    default:
      return assertNeverMode(trigger.mode)
  }
}

function assertNeverMode(mode: never): never {
  throw new TypeError(`unknown trigger mode ${String(mode)}`)
}

/** Whether a message with mentions could trigger only through `mentionsMe` — i.e. whether the account's own ids are worth reading. */
export function needsOwnJids(trigger: WebhookTrigger, items: readonly Pick<MessageItem, 'fromMe' | 'mentioned'>[]): boolean {
  return trigger.mode === 'wake' && trigger.mentionsMe && items.some(i => !i.fromMe && i.mentioned.length > 0)
}

/** The account's own ids (bare) as far as they are known. */
export interface OwnIds {
  jids: ReadonlySet<string>
  /** False while the number or the LID is still to be read: a mention matching none of `jids` may yet be the account's. */
  complete: boolean
}

/**
 * Whether a message's mentions can't be ruled out as the account's with what
 * is known so far. Enqueue keeps such a message and delivery decides, since a
 * hint not queued is lost for good. With the number known, only a LID is open.
 */
export function mentionUndecided(
  item: Pick<MessageItem, 'fromMe' | 'mentioned'>,
  trigger: WebhookTrigger,
  own: OwnIds | undefined,
): boolean {
  if (!needsOwnJids(trigger, [item]) || own?.complete) return false
  return !own || own.jids.size === 0 || item.mentioned.some(jid => jid.endsWith('@lid'))
}

/** Wake words as stored: trimmed, NFC, de-duplicated case-insensitively. Returns a problem or the list. */
export function validateWakeWords(list: readonly unknown[]): { words: string[] } | { problem: string } {
  const words: string[] = []
  const seen = new Set<string>()
  for (const raw of list) {
    if (typeof raw !== 'string') return { problem: 'each wake word must be text.' }
    // An unpaired surrogate (half an emoji): Postgres refuses it in jsonb.
    if (!raw.isWellFormed()) return { problem: 'a wake word is not valid text (it holds half of a character).' }
    const word = raw.normalize('NFC').trim()
    if (!word) continue
    const length = [...word].length
    if (length > MAX_WAKE_WORD_LENGTH) return { problem: `"${[...word].slice(0, 20).join('')}…" is longer than ${MAX_WAKE_WORD_LENGTH} characters.` }
    if (/[\u0000-\u001F\u007F-\u009F\u2028\u2029]/.test(word)) return { problem: 'a wake word may not contain line breaks or control characters.' }
    const key = word.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    words.push(word)
  }
  if (words.length > MAX_WAKE_WORDS) return { problem: `at most ${MAX_WAKE_WORDS} wake words.` }
  return { words }
}

/** A minimum interval as stored: whole seconds in [MIN_MIN_INTERVAL_SECONDS, MAX_MIN_INTERVAL_SECONDS]. */
export function validMinInterval(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value)
    && value >= MIN_MIN_INTERVAL_SECONDS && value <= MAX_MIN_INTERVAL_SECONDS
}

// ── Standard Webhooks signing (https://www.standardwebhooks.com) ───────────
//
// webhook-id / webhook-timestamp / webhook-signature, `v1,<base64>` of
// HMAC-SHA256 over `${id}.${timestamp}.${body}`, key = the base64 after
// `whsec_`. Chosen so receivers can verify with an off-the-shelf library.

function secretKey(secret: string): Buffer {
  return Buffer.from(secret.startsWith('whsec_') ? secret.slice(6) : secret, 'base64')
}

export function signWebhook(secret: string, id: string, timestampSec: number, body: string): string {
  const mac = createHmac('sha256', secretKey(secret)).update(`${id}.${timestampSec}.${body}`).digest('base64')
  return `v1,${mac}`
}

/** Receiver-side check, for tests and docs: replay window both ways; several space-separated signatures accepted (secret rotation). */
export function verifyWebhook(
  secret: string,
  headers: { id: string, timestamp: string, signature: string },
  body: string,
  nowSec: number,
  toleranceSec = 300,
): boolean {
  if (!/^\d+$/.test(headers.timestamp)) return false
  const ts = Number(headers.timestamp)
  if (Math.abs(nowSec - ts) > toleranceSec) return false
  const expected = Buffer.from(signWebhook(secret, headers.id, ts, body).slice(3), 'base64')
  for (const part of headers.signature.split(' ')) {
    if (!part.startsWith('v1,')) continue
    const given = Buffer.from(part.slice(3), 'base64')
    if (given.length === expected.length && timingSafeEqual(given, expected)) return true
  }
  return false
}

export function mintSigningSecret(): string {
  return `whsec_${randomBytes(32).toString('base64')}`
}

// ── retries ────────────────────────────────────────────────────────────────

/** Wait before retry `attempt` (1 = after the first failure): 15 s doubling, ±20% jitter, capped at 30 min. */
export function retryDelayMs(attempt: number, random: () => number = Math.random): number {
  const n = Math.max(1, Math.floor(attempt))
  const base = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** (n - 1))
  const jittered = base * (0.8 + 0.4 * random())
  return Math.round(Math.min(BACKOFF_CAP_MS, jittered))
}

/** Timeouts, rate limits, server errors. Other 4xx would be refused again; 3xx isn't followed (each hop needs the guard). */
export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500
}

// ── error text ─────────────────────────────────────────────────────────────
//
// last_error, the attempt log and process logs get fixed strings only: guard,
// DNS and socket messages carry the receiver's host:port (and net-guard's the
// resolved address), and the deliveries view is read by every manager.

export const GUARD_REFUSED = 'receiver address refused by the SSRF guard'
export const GUARD_UNRESOLVED = 'receiver name did not resolve'

export function guardRefusalText(error: unknown): string {
  const message = isRecord(error) && typeof error.message === 'string' ? error.message : ''
  return /does not resolve/.test(message) ? GUARD_UNRESOLVED : GUARD_REFUSED
}

const NETWORK_CODES: Readonly<Record<string, string>> = {
  ECONNREFUSED: 'connection refused',
  ECONNRESET: 'connection reset',
  ETIMEDOUT: 'connection timed out',
  ENOTFOUND: GUARD_UNRESOLVED,
  EAI_AGAIN: GUARD_UNRESOLVED,
  EHOSTUNREACH: 'host unreachable',
  ENETUNREACH: 'network unreachable',
  EPIPE: 'connection closed while sending',
  ECONNABORTED: 'connection aborted',
}

/** A socket/TLS failure by its code; the message is never read. */
export function networkErrorText(error: unknown): string {
  const code = isRecord(error) && typeof error.code === 'string' ? error.code : ''
  const known = NETWORK_CODES[code]
  if (known) return known
  // Node's TLS verify codes (CERT_HAS_EXPIRED, DEPTH_ZERO_SELF_SIGNED_CERT,
  // ERR_TLS_CERT_ALTNAME_INVALID, UNABLE_TO_VERIFY_LEAF_SIGNATURE, …).
  if (/CERT|SELF_SIGNED|UNABLE_TO_(GET|VERIFY)/.test(code)) return 'TLS certificate refused'
  if (code === 'EPROTO' || code.startsWith('ERR_SSL_') || code.startsWith('ERR_TLS_')) return 'TLS handshake failed'
  return 'connection error'
}

/** node:http refusing to build the request (a header stored before validHeader's rule). */
export function requestBuildErrorText(error: unknown): string {
  const code = isRecord(error) && typeof error.code === 'string' ? error.code : ''
  if (code === 'ERR_INVALID_CHAR' || code === 'ERR_INVALID_HTTP_TOKEN' || code === 'ERR_HTTP_INVALID_HEADER_VALUE') {
    return 'the request could not be built (invalid auth header)'
  }
  return 'the request could not be built'
}

// ── deadlock retry ─────────────────────────────────────────────────────────

/** Retries after the first try, for a statement Postgres picked as deadlock victim. */
export const DEADLOCK_RETRIES = 3
export const DEADLOCK_MAX_DELAY_MS = 50

export function isDeadlock(error: unknown): boolean {
  return isRecord(error) && error.code === '40P01'
}

/** Run `work`; retry on 40P01 up to `DEADLOCK_RETRIES` times after a jittered pause, while it ends before `deadlineMs`. Other errors throw. */
export async function retryOnDeadlock<T>(
  work: () => Promise<T>,
  deadlineMs: number,
  opts: { now?: () => number, random?: () => number, sleep?: (ms: number) => Promise<void> } = {},
): Promise<T> {
  const now = opts.now ?? Date.now
  const random = opts.random ?? Math.random
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)))
  for (let retry = 0; ; retry++) {
    try {
      return await work()
    }
    catch (error) {
      const delay = Math.round(DEADLOCK_MAX_DELAY_MS * (0.2 + 0.8 * random()))
      if (!isDeadlock(error) || retry >= DEADLOCK_RETRIES || now() + delay >= deadlineMs) throw error
      await sleep(delay)
    }
  }
}

// ── cancellation ───────────────────────────────────────────────────────────

/** Settle like `work`, or reject with the signal's reason on abort — for work that takes no signal (net-guard's DNS). The late outcome is swallowed. */
export function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    work.catch(() => {})
    return Promise.reject(signal.reason)
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

// ── body ───────────────────────────────────────────────────────────────────

/** Fixed text: nothing a stranger can write into a chat reaches the agent's prompt through it. */
export const HINT_TEXT = 'New WhatsApp messages arrived in this chat. Call read-messages with jid set to chatJid (and since, to read only the new ones) using the same connector token. This notification carries no message content.'

/**
 * Wake mode's fixed text. `since` is the first *triggering* message, so reading
 * from it would miss what people wrote before calling the bot.
 */
export const WAKE_HINT_TEXT = 'A message in this WhatsApp chat called for you: it contains one of your wake words or mentions this account. Call read-messages with jid set to chatJid, using the same connector token, and leave since out: it is only the time of the first message that called for you, and the messages before that one are usually its context. Read further pages until you have both. This notification carries no message content.'

function hintTextFor(mode: TriggerMode): string {
  switch (mode) {
    case 'all':
      return HINT_TEXT
    case 'wake':
      return WAKE_HINT_TEXT
    default:
      return assertNeverMode(mode)
  }
}

export function buildHintBody(e: {
  eventId: string
  connectionId: string
  chatJid: string
  since: string
  until: string
  count: number
  timestamp: number
  /** Picks the fixed hint text; not sent itself. */
  triggerMode: TriggerMode
}): string {
  // The chat id reaches the receiver's prompt; callers check first, this is the backstop.
  if (!isHintChatJid(e.chatJid)) throw new TypeError('hint chatJid is not a strict chat id')
  // Explicit fields, never a spread: a caller can't add content by passing more.
  return JSON.stringify({
    type: 'whatsapp.messages.new',
    eventId: e.eventId,
    connectionId: e.connectionId,
    chatJid: e.chatJid,
    since: e.since,
    until: e.until,
    count: e.count,
    timestamp: e.timestamp,
    hint: hintTextFor(e.triggerMode),
  })
}

// ── configuration checks ───────────────────────────────────────────────────

/**
 * The webhook's own chat list narrows what the token reaches, never widens it
 * (scope is re-checked on the literal chat at delivery). Literal match.
 */
export function allowlistAdmits(allowlist: string[] | undefined | null, chatJid: string): boolean {
  if (allowlist == null) return true
  return allowlist.includes(chatJid)
}

export type ChatAdmission =
  | { ok: true }
  | { ok: false, reason: 'scope' | 'partner-only' | 'allowlist' }

/**
 * Whether a hint about `chatJid` may go out. Scope stays literal on the event's
 * chat (a link never lets a token read the other half — expandChat), so
 * partner-in-scope-only is its own refusal. `partner` comes from the message
 * DB's LID links, never the payload; either id on the allowlist admits.
 */
export function admitChat(a: {
  chatJid: string
  partner: string | undefined
  inScope: (jid: string) => boolean
  allowlist: string[] | null
}): ChatAdmission {
  if (!a.inScope(a.chatJid)) {
    return { ok: false, reason: a.partner !== undefined && a.inScope(a.partner) ? 'partner-only' : 'scope' }
  }
  if (allowlistAdmits(a.allowlist, a.chatJid)) return { ok: true }
  if (a.partner !== undefined && allowlistAdmits(a.allowlist, a.partner)) return { ok: true }
  return { ok: false, reason: 'allowlist' }
}

const HEADER_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
/** Headers we set, or that would change how the request is framed or routed. */
const RESERVED_HEADERS = new Set([
  'host', 'content-length', 'content-type', 'transfer-encoding', 'connection',
  'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'upgrade',
  'webhook-id', 'webhook-timestamp', 'webhook-signature', 'user-agent',
])

export function validateHeaderName(name: string): string | undefined {
  if (!name) return 'Header name is empty.'
  if (name.length > 64) return 'Header name is longer than 64 characters.'
  if (!HEADER_TOKEN.test(name)) return 'Header name may contain only letters, digits and !#$%&\'*+-.^_`|~.'
  if (RESERVED_HEADERS.has(name.toLowerCase())) return `${name} is set by Automata and can't be used.`
  return undefined
}
