/**
 * The pure half of outbound message webhooks (#381,
 * docs/plans/message-webhooks.md): which Evolution deliveries become hints,
 * how a hint body is signed and shaped, retry arithmetic, allowlist matching
 * and header validation. No imports but node:crypto, so `pnpm test:webhooks`
 * loads it in plain Node; message-webhooks.ts holds the I/O.
 *
 * A hint says *that* a chat has new messages, never *what* they say. The
 * receiver wakes an agent, which reads through read-messages with the same
 * token, so scope is decided there and nothing readable leaves in the body.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

/** Coalescing window: messages in one chat within it become one hint. */
export const DEBOUNCE_MS = 10_000
/** Per-webhook cap on deliveries, so a busy account can't flood a receiver. */
export const WEBHOOK_RATE_PER_MINUTE = 30
/**
 * Per-connection cap on deliveries, across every token's webhook on it: the
 * per-webhook cap alone multiplies with the number of tokens.
 */
export const CONNECTION_RATE_PER_MINUTE = WEBHOOK_RATE_PER_MINUTE
/** Default for `NUXT_MESSAGE_WEBHOOKS_PER_ORG`: webhooks per organization. */
export const DEFAULT_WEBHOOKS_PER_ORG = 10
/** Default for `NUXT_MESSAGE_WEBHOOKS_PER_CONNECTION`: enabled webhooks per connection. */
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
/** Whole POST, body included (user-chosen server; same reason as deadline.ts). */
export const DELIVERY_DEADLINE_MS = 10_000
/**
 * One claimed delivery's whole run — auth reads, the guard's DNS, the POST —
 * after which its AbortSignal fires and nothing more is dialled.
 */
export const DELIVERY_WORK_DEADLINE_MS = DELIVERY_DEADLINE_MS + 20_000
/**
 * Room after the work deadline for the closing write, before the outer
 * per-item net gives up waiting on it.
 */
export const DELIVERY_FINISH_MARGIN_MS = 10_000
/**
 * A claimed event's lease. Must exceed DELIVERY_WORK_DEADLINE_MS +
 * DELIVERY_FINISH_MARGIN_MS: a delivery is cancelled, and its closing write
 * attempted, while its claim is still the live one.
 */
export const LEASE_MS = 60_000
/** Tries per event before it is `failed`. */
export const MAX_DELIVERY_ATTEMPTS = 6

/** Messages per Evolution delivery looked at; the rest of a giant batch is dropped. */
const MAX_ITEMS = 500
/** Older than this = history-like replay, not news. */
const STALE_MS = 24 * 60 * 60 * 1000
/**
 * The only chat shapes a hint may name: phone chat, group (old
 * `creator-time` ids included) and LID chat. The chat id reaches a
 * receiver's prompt, so a forged or odd `remoteJid` is skipped, never passed on.
 */
const CHAT_JID_SHAPES = [
  /^\d{5,20}@s\.whatsapp\.net$/,
  /^\d{5,40}(-\d{5,20})?@g\.us$/,
  /^\d{5,40}@lid$/,
]
/**
 * Control records read-messages drops (classifyContent in chats.ts): nothing
 * new to read, so no wake-up. Decided on the unwrapped payload's keys;
 * `messageType` (Baileys' first-key guess) settles it only when it names one
 * of these — a wrapper type alone says nothing.
 */
const CONTROL_TYPES = new Set(['protocolMessage', 'reactionMessage', 'senderKeyDistributionMessage'])
/**
 * `{ message: Message }` wrappers: Baileys' normalizeMessageContent set plus
 * associatedChildMessage (WRAPPER_KEYS in chats.ts). A reaction or a
 * deletion can arrive inside any of them.
 */
const WRAPPER_KEYS: ReadonlySet<string> = new Set([
  'ephemeralMessage',
  'viewOnceMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension',
  'documentWithCaptionMessage',
  'editedMessage',
  'associatedChildMessage',
])

const BACKOFF_BASE_MS = 15_000
const BACKOFF_CAP_MS = 30 * 60 * 1000

export interface MessageHint {
  /** The literal `key.remoteJid` — what token scope and read-messages match. */
  chatJid: string
  /** Earliest message in the batch for this chat, ISO. */
  firstMessageAt: string
  /** Latest message in the batch for this chat, ISO. */
  messageAt: string
  count: number
}

type Rec = Record<string, unknown>

const isRecord = (value: unknown): value is Rec =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** One of the strict chat shapes a hint may name — the only ones it ever does. */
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

/**
 * The content inside known wrappers, at most `maxDepth` levels down. Deeper
 * nesting stays wrapped and so reads as an ordinary message: a spurious wake
 * is harmless, a lost one is not.
 */
export function unwrapMessage(message: Rec, maxDepth = 4): Rec {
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

/**
 * Edits: a top-level protocolMessage (type-14 edit included) is filtered like
 * any control record; an editedMessage wrapper passes around ordinary content
 * and is filtered around a control record.
 */
function isControl(item: Rec): boolean {
  if (typeof item.messageType === 'string' && CONTROL_TYPES.has(item.messageType)) return true
  if (!isRecord(item.message)) return false
  const keys = contentKeys(unwrapMessage(item.message))
  return keys.length === 1 && CONTROL_TYPES.has(keys[0]!)
}

/**
 * The chats an Evolution `messages.upsert` delivery says have news, one hint
 * per chat. `undefined` for any other event — `messages.set` (history import
 * at pairing) explicitly, since a phone's whole history is not news.
 *
 * Payload = hint, as for connection.update: nothing here is trusted beyond
 * "look at this chat". Content, pushName, message ids and remoteJidAlt are
 * never read — LID ↔ phone is the message DB's answer, not the payload's.
 */
export function extractMessageHints(payload: unknown, nowMs: number): { instance: string, hints: MessageHint[] } | undefined {
  if (!isRecord(payload)) return undefined
  // Same normalisation as api/webhook/evolution.post.ts: dotted or underscored.
  const event = String(payload.event ?? '').toLowerCase().replace(/_/g, '.')
  if (event !== 'messages.upsert') return undefined
  const instance = typeof payload.instance === 'string' ? payload.instance.trim() : ''
  if (!instance) return undefined

  const items = (Array.isArray(payload.data) ? payload.data : [payload.data]).slice(0, MAX_ITEMS)
  const byChat = new Map<string, { first: number, last: number, count: number }>()
  for (const item of items) {
    if (!isRecord(item) || !isRecord(item.key)) continue
    const key = item.key
    // The account's own sends: nothing new to read, and an agent replying
    // would wake itself.
    if (key.fromMe === true) continue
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

    const seen = byChat.get(jid)
    if (!seen) {
      byChat.set(jid, { first: at, last: at, count: 1 })
      continue
    }
    seen.count += 1
    seen.first = Math.min(seen.first, at)
    seen.last = Math.max(seen.last, at)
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
  return { instance, hints }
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

/**
 * Receiver-side check, here for tests and docs. Timestamp outside `toleranceSec`
 * either way = false (replay). Several space-separated signatures accepted —
 * how a sender rotates secrets.
 */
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

/** Shown once at creation, stored plain like other connection secrets. */
export function mintSigningSecret(): string {
  return `whsec_${randomBytes(32).toString('base64')}`
}

// ── retries ────────────────────────────────────────────────────────────────

/**
 * Wait before retry number `attempt` (1 = after the first failure): 15 s
 * doubling, ±20% jitter so a receiver's outage doesn't end in a stampede,
 * never above 30 min.
 */
export function retryDelayMs(attempt: number, random: () => number = Math.random): number {
  const n = Math.max(1, Math.floor(attempt))
  const base = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** (n - 1))
  const jittered = base * (0.8 + 0.4 * random())
  return Math.round(Math.min(BACKOFF_CAP_MS, jittered))
}

/**
 * Worth trying again: timeouts, rate limits, server errors. Other 4xx = the
 * receiver refused this request and would refuse it again; 3xx = we don't
 * follow redirects (each hop would need the address guard again).
 */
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

/** A delivery-time `assertPublicUrl` refusal, by net-guard's known phrase. */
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

/**
 * Run `work`, again up to `DEADLOCK_RETRIES` times when it fails with 40P01
 * after a jittered pause ≤ `DEADLOCK_MAX_DELAY_MS`, while a pause would still
 * end before `deadlineMs` (epoch ms). Any other error, or the last deadlock,
 * is thrown as is.
 */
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

/**
 * Settle like `work`, or reject with the signal's reason as soon as it aborts.
 * For work that takes no signal itself (net-guard's DNS lookup has no
 * timeout): the waiting stops, the work is abandoned and its late outcome
 * swallowed. The abort listener is removed once settled either way.
 */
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

/**
 * Fixed text, never interpolated: nothing from a payload — which a stranger
 * can write into a chat — reaches the agent's prompt through it.
 */
export const HINT_TEXT = 'New WhatsApp messages arrived in this chat. Call read-messages with jid set to chatJid (and since, to read only the new ones) using the same connector token. This notification carries no message content.'

export function buildHintBody(e: {
  eventId: string
  connectionId: string
  chatJid: string
  since: string
  until: string
  count: number
  timestamp: number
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
    hint: HINT_TEXT,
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
 * Whether a hint about `chatJid` may go out, given the token's literal chat
 * scope, the webhook's allowlist and `partner` — the same person's other id
 * from the message DB's LID links (whatsapp-identity.ts), never the payload.
 *
 * Scope stays literal on the event's chat: its new rows are stored under it,
 * and read-messages returns them only when it is in scope (a link never lets
 * a token read the other half — expandChat). Partner in scope, chat not = the
 * agent would wake to nothing it can read: `partner-only`, its own reason.
 * The allowlist is the owner's narrowing of one person: either id admits.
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

/** The owner's auth header name: an error to show, or `undefined` when fine. */
export function validateHeaderName(name: string): string | undefined {
  if (!name) return 'Header name is empty.'
  if (name.length > 64) return 'Header name is longer than 64 characters.'
  if (!HEADER_TOKEN.test(name)) return 'Header name may contain only letters, digits and !#$%&\'*+-.^_`|~.'
  if (RESERVED_HEADERS.has(name.toLowerCase())) return `${name} is set by Automata and can't be used.`
  return undefined
}
