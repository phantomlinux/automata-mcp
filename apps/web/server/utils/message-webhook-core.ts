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
/** Whole POST, body included (user-chosen server; same reason as deadline.ts). */
export const DELIVERY_DEADLINE_MS = 10_000
/** A claimed event's lease; longer than one delivery's deadline. */
export const LEASE_MS = 60_000
/** Tries per event before it is `failed`. */
export const MAX_DELIVERY_ATTEMPTS = 6

/** Messages per Evolution delivery looked at; the rest of a giant batch is dropped. */
const MAX_ITEMS = 500
/** Older than this = history-like replay, not news. */
const STALE_MS = 24 * 60 * 60 * 1000
// = CHAT_JID_PATTERN / MAX_CHAT_JID_LENGTH in chat-jid.ts, restated (no imports).
const JID_PATTERN = /^[^@\s]+@[^@\s]+$/
const MAX_JID_LENGTH = 200
/**
 * Control records read-messages drops (classifyContent in chats.ts): nothing
 * new to read, so no wake-up. Matched on the payload's keys as well as
 * `messageType`, which is Baileys' first-key guess and can be
 * `messageContextInfo` for a reaction.
 */
const CONTROL_TYPES = new Set(['protocolMessage', 'reactionMessage', 'senderKeyDistributionMessage'])

const BACKOFF_BASE_MS = 15_000
const BACKOFF_CAP_MS = 30 * 60 * 1000

export interface MessageHint {
  /** The literal `key.remoteJid` — what token scope and read-messages match. */
  chatJid: string
  /** `key.remoteJidAlt` (the chat's other addressing form), allowlist only. */
  chatJidAlt?: string
  /** Earliest message in the batch for this chat, ISO. */
  firstMessageAt: string
  /** Latest message in the batch for this chat, ISO. */
  messageAt: string
  count: number
}

type Rec = Record<string, unknown>

const isRecord = (value: unknown): value is Rec =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function validJid(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_JID_LENGTH && JID_PATTERN.test(value)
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

function isControl(item: Rec): boolean {
  if (typeof item.messageType === 'string' && CONTROL_TYPES.has(item.messageType)) return true
  if (!isRecord(item.message)) return false
  // messageContextInfo rides beside the content; it says nothing about what it is.
  const keys = Object.keys(item.message).filter(k => k !== 'messageContextInfo')
  return keys.length === 1 && CONTROL_TYPES.has(keys[0]!)
}

/**
 * The chats an Evolution `messages.upsert` delivery says have news, one hint
 * per chat. `undefined` for any other event — `messages.set` (history import
 * at pairing) explicitly, since a phone's whole history is not news.
 *
 * Payload = hint, as for connection.update: nothing here is trusted beyond
 * "look at this chat". Content, pushName and message ids are never read.
 */
export function extractMessageHints(payload: unknown, nowMs: number): { instance: string, hints: MessageHint[] } | undefined {
  if (!isRecord(payload)) return undefined
  // Same normalisation as api/webhook/evolution.post.ts: dotted or underscored.
  const event = String(payload.event ?? '').toLowerCase().replace(/_/g, '.')
  if (event !== 'messages.upsert') return undefined
  const instance = typeof payload.instance === 'string' ? payload.instance.trim() : ''
  if (!instance) return undefined

  const items = (Array.isArray(payload.data) ? payload.data : [payload.data]).slice(0, MAX_ITEMS)
  const byChat = new Map<string, { alt?: string, first: number, last: number, count: number }>()
  for (const item of items) {
    if (!isRecord(item) || !isRecord(item.key)) continue
    const key = item.key
    // The account's own sends: nothing new to read, and an agent replying
    // would wake itself.
    if (key.fromMe === true) continue
    const jid = key.remoteJid
    if (!validJid(jid)) continue
    // Status updates, broadcast lists and channels aren't conversations.
    if (jid.endsWith('@broadcast') || jid.endsWith('@newsletter')) continue
    if (isControl(item)) continue

    const seconds = timestampSeconds(item.messageTimestamp)
    // Missing stamp = arriving now. A future stamp is clamped so one skewed
    // row can't push `until` ahead of what read-messages can see.
    const at = seconds === undefined ? nowMs : Math.min(seconds * 1000, nowMs)
    if (at < nowMs - STALE_MS) continue

    const alt = validJid(key.remoteJidAlt) ? key.remoteJidAlt : undefined
    const seen = byChat.get(jid)
    if (!seen) {
      byChat.set(jid, { alt, first: at, last: at, count: 1 })
      continue
    }
    seen.count += 1
    seen.first = Math.min(seen.first, at)
    seen.last = Math.max(seen.last, at)
    seen.alt ??= alt
  }

  const hints: MessageHint[] = []
  for (const [chatJid, s] of byChat) {
    hints.push({
      chatJid,
      ...(s.alt ? { chatJidAlt: s.alt } : {}),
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
 * (scope is re-checked on the literal chat at delivery). Matches either
 * addressing form, since the owner may have picked the LID or the phone JID.
 */
export function allowlistAdmits(allowlist: string[] | undefined | null, chatJid: string, chatJidAlt?: string): boolean {
  if (allowlist == null) return true
  return allowlist.includes(chatJid) || (chatJidAlt !== undefined && allowlist.includes(chatJidAlt))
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
