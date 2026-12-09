import { assertNever } from '#shared/connection'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import type { AppInstance, AppMcpToken, AppMessageWebhook, AppMessageWebhookEvent, Db, MessageWebhookEventStatus } from './app-db'
import { CHAT_JID_PATTERN, MAX_CHAT_JID_LENGTH } from './chat-jid'
import {
  abortable,
  admitChat,
  allowlistAdmits,
  buildHintBody,
  CONNECTION_RATE_PER_MINUTE,
  DEBOUNCE_MS,
  DEFAULT_ENABLED_WEBHOOKS_PER_CONNECTION,
  DEFAULT_WEBHOOKS_PER_ORG,
  DELIVERY_DEADLINE_MS,
  DELIVERY_FINISH_MARGIN_MS,
  DELIVERY_WORK_DEADLINE_MS,
  GUARD_REFUSED,
  guardRefusalText,
  isHintChatJid,
  isRetryableStatus,
  LEASE_MS,
  MAX_DELIVERY_ATTEMPTS,
  type MessageHint,
  mintSigningSecret,
  networkErrorText,
  requestBuildErrorText,
  retryDelayMs,
  retryOnDeadlock,
  signWebhook,
  validateHeaderName,
  WEBHOOK_RATE_PER_MINUTE,
  webhookLimit,
} from './message-webhook-core'

/**
 * Outbound "new WhatsApp messages" webhooks (#381,
 * docs/plans/message-webhooks.md) — the I/O half; message-webhook-core.ts is
 * the pure half.
 *
 * One webhook per connector token. Evolution's `MESSAGES_UPSERT` reaches
 * api/webhook/evolution.post.ts, which turns it into hints and queues one
 * `pending` row per (webhook, chat) in `app.message_webhook_events` — later
 * messages in that chat fold into it until it is first claimed, never after
 * (a retry resends its id unchanged). A per-process worker
 * claims due rows under a lease — claims serialized across replicas by an
 * advisory lock, which is also where the per-webhook and per-connection rate
 * caps are spent — so
 * replicas share the queue without delivering one row twice at once.
 *
 * **Payload = hint, live read = fact, twice over.** Evolution's delivery is
 * unsigned, so it only ever says "look at this chat"; and the POST we send
 * carries no content either — the agent it wakes reads with the same token
 * through read-messages. Before every POST the token is authorized again
 * (`authorizeToken`, the very decision `resolveMcpAuth` makes), plus the
 * limit refusal, `read-messages` in its tool scope and the literal chat in its
 * chat scope (the allowlist also admits the chat's LID/phone partner, from the
 * message DB's links). Then the message DB must hold a received message in
 * that chat since the event's first one. Anything failing = the row is
 * `dropped`, nothing sent: revoking, unassigning or narrowing a token stops
 * its webhook on the next delivery.
 *
 * **The receiver is a user-chosen address.** Checked by `assertPublicUrl` at
 * save and again at every delivery, dialled pinned to the approved address
 * (as send-image.ts does), never redirected, one deadline over the whole
 * exchange, response body read and thrown away up to a cap.
 *
 * **Requires `NUXT_WEBHOOK_SECRET`, failing closed** (`messageWebhooksAvailable`):
 * without it nothing is enabled, subscribed, queued or delivered; rows already
 * queued are held, then dropped after 24 h.
 *
 * Logs, `last_error` and the attempt log carry event and webhook (= token) ids,
 * statuses and fixed texts only: never a chat id (a 1:1 chat is a phone
 * number), the URL or its host (guard, DNS and socket messages name it, so
 * they are mapped to fixed strings — message-webhook-core.ts), a header value,
 * the signing secret or anything from a message.
 */

/** Allowlist entries per webhook. */
const MAX_ALLOWLIST = 200
/** Auth header value length (= the column's CHECK). */
const MAX_HEADER_VALUE = 4096
/** Receiver URL length (= the column's CHECK). */
const MAX_URL = 2000
/** Response body read before the socket is dropped; we never look at it. */
const MAX_RESPONSE_BYTES = 64 * 1024
/**
 * `pg_advisory_xact_lock` key serializing claims across every replica, so the
 * per-webhook rate cap is read and spent by one claimer at a time. Arbitrary,
 * fixed, distinct from app-db.ts' migration key and signup-policy.ts' one.
 */
const CLAIM_LOCK = '7204118533901381'
/**
 * Namespace for the per-org `pg_advisory_xact_lock` around a save's cap
 * count + write: hashed with the org id, so orgs don't wait on each other.
 */
const ORG_LOCK_PREFIX = 'message-webhooks:org:'
/**
 * Evolution's `MESSAGES_UPSERT` delivery waits at most this long for the
 * enqueue. A stuck app DB must not hold Evolution's webhook call open: it
 * delivers its events one after another, so a hang here would stall every
 * later one (connection updates included).
 */
export const ENQUEUE_DEADLINE_MS = 3_000
/** How long finished rows (and their attempts) stay for the deliveries view. */
const EVENT_RETENTION = '7 days'
/** Worker tick; enqueue kicks it as well, so this is only the floor. */
const WORKER_INTERVAL_MS = 2_000
/**
 * Rows claimed per pass = deliveries in flight per process. Every claimed row
 * starts at once: its work deadline runs from the claim, so a row queued
 * behind slow ones would time out unstarted.
 */
const CLAIM_LIMIT = 4
/** `last_error` column bound. */
const MAX_ERROR = 500

const interval = (ms: number) => `${ms} milliseconds`
const clip = (text: string) => text.length > MAX_ERROR ? `${text.slice(0, MAX_ERROR - 1)}…` : text
const log = (message: string, error?: unknown) =>
  error === undefined ? console.warn(`[message-webhooks] ${message}`) : console.error(`[message-webhooks] ${message}`, error)

// ── availability ───────────────────────────────────────────────────────────

/** Shown by the 409 on enable and by the dialog's warning. */
export const WEBHOOK_SECRET_REQUIRED_MESSAGE
  = 'Message webhooks need NUXT_WEBHOOK_SECRET on this server. Ask the operator to set it.'
/** Pending rows held this long without the secret are dropped. */
const HELD_EXPIRY = '24 hours'
const HELD_EXPIRY_ERROR = 'held 24 h without NUXT_WEBHOOK_SECRET'
/** Expiry pass at most this often per process. */
const HELD_EXPIRY_EVERY_MS = 60_000

/**
 * Message webhooks run only with `NUXT_WEBHOOK_SECRET` set: without it
 * /api/webhook/evolution is unauthenticated, and anyone knowing an instance
 * name could queue hints that wake a customer's agent. Connection events stay
 * survivable without it (payload = hint, live read decides); these don't.
 * Same accessor the route's check reads.
 */
export function messageWebhooksAvailable(): boolean {
  return Boolean(useRuntimeConfig().webhookSecret)
}

// ── configuration ──────────────────────────────────────────────────────────

/** What the UI sees. Never the signing secret, never the header's value. */
export interface PublicMessageWebhook {
  url: string
  /** Absent = no extra header. */
  authHeaderName?: string
  authHeaderSet: boolean
  /** `null` = every chat the token reaches. */
  chatAllowlist: string[] | null
  enabled: boolean
  created?: string
  updated?: string
}

export interface MessageWebhookInput {
  url: string
  /** `undefined` keeps the stored header; `null` clears it. */
  authHeader?: { name: string, value: string } | null
  /** `undefined` keeps the stored list; `null` = every chat the token reaches. */
  chatAllowlist?: string[] | null
  /** `undefined` keeps the stored switch (on, for a new webhook). */
  enabled?: boolean
  rotateSecret?: boolean
}

/** The stored list, or `null` for "every chat". Malformed entries are skipped. */
function allowlistOf(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  return value.filter((v): v is string => typeof v === 'string')
}

export function toPublicWebhook(row: AppMessageWebhook): PublicMessageWebhook {
  return {
    url: row.url,
    ...(row.auth_header_name ? { authHeaderName: row.auth_header_name } : {}),
    authHeaderSet: row.auth_header_name !== '' && row.auth_header_value !== '',
    chatAllowlist: allowlistOf(row.chat_allowlist),
    enabled: row.enabled,
    created: row.created,
    updated: row.updated,
  }
}

/**
 * 422 for a token that can't carry a webhook: revoked, or a request no manager
 * approved. Either would only ever drop its hints. With `enabling` (the save
 * leaves it on), also an expired token; turning one off stays allowed.
 */
export function assertTokenTakesWebhook(token: AppMcpToken, opts: { enabling?: boolean } = {}): void {
  if (token.revoked) invalid('This token is revoked; its webhook can no longer deliver.')
  if (isPendingRequest(token)) invalid('This token is still awaiting approval.')
  if (opts.enabling && token.expires_at && Date.parse(token.expires_at) <= Date.now()) {
    invalid('This token has expired.')
  }
}

/** Configured caps; 0 = none. */
function webhookCaps(): { perOrg: number, perConnection: number } {
  const config = useRuntimeConfig()
  return {
    perOrg: webhookLimit(config.messageWebhooksPerOrg, DEFAULT_WEBHOOKS_PER_ORG),
    perConnection: webhookLimit(config.messageWebhooksPerConnection, DEFAULT_ENABLED_WEBHOOKS_PER_CONNECTION),
  }
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

/**
 * The caps, read and decided inside the caller's transaction after it took the
 * org lock, so two saves can't both pass at limit − 1. Counted over webhooks on
 * live tokens only: a revoked or expired token's webhook can never deliver or
 * be turned on again, and must not hold a slot.
 */
async function assertWithinCaps(
  tx: Db,
  token: AppMcpToken,
  instance: AppInstance,
  input: MessageWebhookInput,
): Promise<void> {
  const caps = webhookCaps()
  const [existing] = await tx<{ enabled: boolean }[]>`
    SELECT enabled FROM app.message_webhooks WHERE token_id = ${token.id}
  `
  if (!existing && caps.perOrg > 0) {
    const [row] = await tx<{ n: number }[]>`
      SELECT count(*)::integer AS n
      FROM app.message_webhooks w
      JOIN app.instances i ON i.id = w.instance
      JOIN app.mcp_tokens t ON t.id = w.token_id
      WHERE i.org = ${instance.org}
        AND NOT t.revoked AND (t.expires_at IS NULL OR t.expires_at > now())
    `
    if ((row?.n ?? 0) >= caps.perOrg) {
      invalid(`This organization already has ${plural(caps.perOrg, 'message webhook')} (the limit). Remove one first.`)
    }
  }
  const turningOn = (input.enabled ?? existing?.enabled ?? true) && !existing?.enabled
  if (turningOn && caps.perConnection > 0) {
    const [row] = await tx<{ n: number }[]>`
      SELECT count(*)::integer AS n
      FROM app.message_webhooks w
      JOIN app.mcp_tokens t ON t.id = w.token_id
      WHERE w.instance = ${instance.id} AND w.enabled AND w.token_id <> ${token.id}
        AND NOT t.revoked AND (t.expires_at IS NULL OR t.expires_at > now())
    `
    if ((row?.n ?? 0) >= caps.perConnection) {
      invalid(`This connection already has ${plural(caps.perConnection, 'webhook')} turned on (the limit). Turn one off first.`)
    }
  }
}

export async function getMessageWebhook(tokenId: string): Promise<AppMessageWebhook | undefined> {
  const sql = await appDb()
  const [row] = await sql<AppMessageWebhook[]>`
    SELECT * FROM app.message_webhooks WHERE token_id = ${tokenId}
  `
  return row
}

function invalid(message: string): never {
  throw createError({ statusCode: 422, message })
}

async function validUrl(raw: string): Promise<string> {
  const url = raw.trim()
  if (!url) invalid('Webhook URL: enter the address to notify.')
  if (url.length > MAX_URL) invalid(`Webhook URL: longer than ${MAX_URL} characters.`)
  // http(s), public, not our own infrastructure; its 422 names the label.
  await assertPublicUrl(url, 'Webhook URL')
  // Credentials in the URL would ride in every log a proxy keeps; the auth
  // header is the place for them.
  const parsed = new URL(url)
  if (parsed.username || parsed.password) {
    invalid('Webhook URL: put credentials in the auth header, not in the URL.')
  }
  return url
}

function validHeader(header: { name: string, value: string }): { name: string, value: string } {
  const name = header.name.trim()
  const problem = validateHeaderName(name)
  if (problem) invalid(`Auth header: ${problem}`)
  const value = header.value
  if (!value) invalid('Auth header: the value is empty.')
  if (value.length > MAX_HEADER_VALUE) invalid(`Auth header: the value is longer than ${MAX_HEADER_VALUE} characters.`)
  // Exactly what node:http accepts in a header value (tab, visible ASCII, space,
  // Latin-1). Anything else would pass here and then throw inside every delivery.
  if (/[^\t\x20-\x7E\x80-\xFF]/.test(value)) {
    invalid('Auth header: the value may contain only printable characters, without line breaks.')
  }
  return { name, value }
}

function validAllowlist(list: string[]): string[] {
  const unique = [...new Set(list.map(jid => jid.trim()))]
  if (unique.length === 0) {
    invalid('Chats: an empty list would deliver nothing. Turn the webhook off instead, or choose every chat.')
  }
  if (unique.length > MAX_ALLOWLIST) invalid(`Chats: at most ${MAX_ALLOWLIST}.`)
  for (const jid of unique) {
    if (jid.length > MAX_CHAT_JID_LENGTH || !CHAT_JID_PATTERN.test(jid)) {
      invalid(`Chats: ${jid.slice(0, 60)} is not a full chat id (such as 5511999999999@s.whatsapp.net).`)
    }
  }
  return unique
}

/**
 * Re-subscribe the connection's Evolution instance, so `MESSAGES_UPSERT` is
 * delivered exactly while some webhook on it is on. Never fails the caller:
 * the hourly `alerts:register-webhooks` heals a registration missed here.
 */
function reregister(instanceId: string): void {
  void getRow<AppInstance>('instances', instanceId)
    .then(instance => instance && registerConnectionWebhook(instance))
    .catch((error) => {
      log(`could not re-register the Evolution webhook for connection ${instanceId}:`, error)
    })
}

/**
 * Create or change a token's webhook. The signing secret is returned only when
 * it was minted here — a new webhook, or `rotateSecret` — and is never
 * readable again. The caller has resolved the token (`resolveTokenForActor`,
 * manage). Refuses revoked and pending tokens, expired ones when left on, and
 * saves over the per-org or per-connection cap (422).
 */
export async function upsertMessageWebhook(
  token: AppMcpToken,
  input: MessageWebhookInput,
  actorId: string,
): Promise<{ webhook: PublicMessageWebhook, signingSecret?: string }> {
  const instance = await getRow<AppInstance>('instances', token.instance)
  if (!instance) throw createError({ statusCode: 404, statusMessage: 'Not found' })
  // Only WhatsApp has hints to send today; a kind this build can't read is
  // refused by instanceKind (logged there).
  let kind: InstanceKind | undefined
  try {
    kind = instanceKind(instance)
  }
  catch {
    kind = undefined
  }
  if (kind !== 'whatsapp') invalid('Message webhooks are available for WhatsApp connections only.')

  const needsExisting = input.enabled === undefined || input.authHeader === undefined
  const existing = needsExisting ? await getMessageWebhook(token.id) : undefined
  // Absent `enabled` keeps the stored switch (rotation stays possible), or
  // turns a new one on.
  const enabling = input.enabled ?? !existing
  assertTokenTakesWebhook(token, { enabling })
  // Fail closed: nothing turns on without the secret.
  if (enabling && !messageWebhooksAvailable()) {
    throw createError({ statusCode: 409, statusMessage: WEBHOOK_SECRET_REQUIRED_MESSAGE })
  }

  const url = await validUrl(input.url)
  const header = input.authHeader ? validHeader(input.authHeader) : input.authHeader
  // A stored header value goes only to the URL it was entered for: moving the
  // webhook elsewhere without re-entering it would hand the old receiver's
  // credential to whoever runs the new one — possibly a co-manager who could
  // never read that value.
  if (header === undefined) {
    if (existing && existing.auth_header_value !== '' && existing.url !== url) {
      invalid('Auth header: enter the header value again when changing the URL, or remove the header.')
    }
  }
  const allowlist = input.chatAllowlist ? validAllowlist(input.chatAllowlist) : input.chatAllowlist
  const secret = mintSigningSecret()

  const sql = await appDb()
  const row = await sql.begin(async (tx) => {
    // Every save in the org takes this lock, so the cap counts below see every
    // earlier save committed. One lock covers both caps: a connection's org is
    // fixed, so there is no second lock to order.
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${ORG_LOCK_PREFIX + instance.org}, 0))`
    await assertWithinCaps(tx, token, instance, input)
    // `xmax = 0` is true only for a row this statement inserted.
    const [upserted] = await tx<(AppMessageWebhook & { inserted: boolean })[]>`
      INSERT INTO app.message_webhooks AS w
        (token_id, instance, url, auth_header_name, auth_header_value, signing_secret,
         chat_allowlist, enabled, created_by)
      VALUES (
        ${token.id}, ${instance.id}, ${url}, ${header?.name ?? ''}, ${header?.value ?? ''}, ${secret},
        ${allowlist ?? null}, ${input.enabled ?? true}, ${actorId}
      )
      ON CONFLICT (token_id) DO UPDATE SET
        url = excluded.url,
        auth_header_name = CASE WHEN ${header === undefined}::boolean
          THEN w.auth_header_name ELSE excluded.auth_header_name END,
        auth_header_value = CASE WHEN ${header === undefined}::boolean
          THEN w.auth_header_value ELSE excluded.auth_header_value END,
        chat_allowlist = CASE WHEN ${allowlist === undefined}::boolean
          THEN w.chat_allowlist ELSE excluded.chat_allowlist END,
        enabled = CASE WHEN ${input.enabled === undefined}::boolean
          THEN w.enabled ELSE excluded.enabled END,
        signing_secret = CASE WHEN ${input.rotateSecret === true}::boolean
          THEN excluded.signing_secret ELSE w.signing_secret END,
        updated = now()
      RETURNING w.*, (xmax = 0) AS inserted
    `
    return upserted
  })
  if (!row) throw createError({ statusCode: 503, statusMessage: 'Could not save the webhook' })

  reregister(instance.id)

  const { inserted, ...stored } = row
  return {
    webhook: toPublicWebhook(stored),
    ...(inserted || input.rotateSecret === true ? { signingSecret: stored.signing_secret } : {}),
  }
}

/** Remove a token's webhook and its delivery history (cascade). */
export async function deleteMessageWebhook(tokenId: string): Promise<boolean> {
  const sql = await appDb()
  const [row] = await sql<{ instance: string }[]>`
    DELETE FROM app.message_webhooks WHERE token_id = ${tokenId} RETURNING instance
  `
  if (!row) return false
  reregister(row.instance)
  return true
}

/**
 * Whether any webhook on this connection is on and belongs to a token that
 * may still answer — with `messageWebhooksAvailable()`, what decides
 * `MESSAGES_UPSERT` in `registerConnectionWebhook`. Throws on a read failure.
 */
export async function instanceHasMessageWebhook(instanceId: string, db?: Db): Promise<boolean> {
  const sql = db ?? await appDb()
  const [row] = await sql<{ present: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM app.message_webhooks w
      JOIN app.mcp_tokens t ON t.id = w.token_id
      WHERE w.instance = ${instanceId} AND w.enabled
        AND NOT t.revoked AND (t.expires_at IS NULL OR t.expires_at > now())
    ) AS present
  `
  return Boolean(row?.present)
}

export type MessageWebhookEventView = Pick<AppMessageWebhookEvent,
  'id' | 'status' | 'attempts' | 'message_count' | 'chat_jid' | 'last_status' | 'last_error' | 'delivered_at' | 'created'>

/** The deliveries view: newest first. */
export async function listMessageWebhookEvents(tokenId: string, limit = 50): Promise<MessageWebhookEventView[]> {
  const sql = await appDb()
  return await sql<MessageWebhookEventView[]>`
    SELECT id, status, attempts, message_count, chat_jid, last_status, last_error, delivered_at, created
    FROM app.message_webhook_events
    WHERE webhook = ${tokenId}
    ORDER BY created DESC
    LIMIT ${limit}
  `
}

// ── enqueue ────────────────────────────────────────────────────────────────

/**
 * Queue hints from one Evolution delivery: one statement per chat, fanning out
 * to every webhook on the connection whose allowlist admits it. While a chat's
 * row is `pending` and never claimed (`attempts = 0`), later messages fold into
 * it and `due_at` stays put, so a hint goes out at most `DEBOUNCE_MS` after the
 * first message it covers.
 *
 * A row that was claimed is never folded into: the receiver may already have
 * its id (attempt 1 arrived, our side saw a timeout) and would drop the resend
 * as a duplicate, so new messages there would never wake it. They start a new
 * row, new id, which is never due before `DEBOUNCE_MS` after the chat's last
 * claim (`claimed_at`) — one hint per window per chat even while one is in
 * flight — nor before the chat's retrying row, so it can't overtake that row's
 * back-off and hit a failing receiver on a second timer.
 *
 * Scope is not decided here — delivery re-reads it — but webhooks on revoked
 * or expired tokens are skipped so they don't queue rows only to drop them.
 *
 * Never throws: Evolution gets its 200 whatever happens. Returns rows touched.
 * Without the secret queues nothing (the route is then unauthenticated).
 */
export async function enqueueMessageHints(instanceName: string, hints: MessageHint[]): Promise<number> {
  if (hints.length === 0 || !messageWebhooksAvailable()) return 0
  let touched = 0
  let sql: Awaited<ReturnType<typeof appDb>>
  try {
    sql = await appDb()
  }
  catch (error) {
    log('could not queue message hints: app database unavailable', error)
    return 0
  }
  const debounce = interval(DEBOUNCE_MS)
  // Retries stay inside the route's wait; past it the hint is lost anyway.
  const deadline = Date.now() + ENQUEUE_DEADLINE_MS
  for (const hint of hints) {
    try {
      // With >= 2 webhooks on a chat this can deadlock against a claim's
      // UPDATE; as the victim, the hint would be lost for every webhook.
      const result = await retryOnDeadlock(() => sql`
        INSERT INTO app.message_webhook_events AS e
          (webhook, chat_jid, first_message_at, last_message_at, message_count, due_at)
        SELECT w.token_id, ${hint.chatJid}::text,
               ${hint.firstMessageAt}::timestamptz, ${hint.messageAt}::timestamptz, ${hint.count}::integer,
               greatest(
                 now() + ${debounce}::interval,
                 (SELECT max(d.claimed_at) FROM app.message_webhook_events d
                  WHERE d.webhook = w.token_id AND d.chat_jid = ${hint.chatJid}
                    AND d.claimed_at > now() - ${debounce}::interval) + ${debounce}::interval,
                 -- claimed_at IS NOT NULL: implied (attempts >= 1), lets the
                 -- partial index on claims serve it.
                 (SELECT max(r.due_at) FROM app.message_webhook_events r
                  WHERE r.webhook = w.token_id AND r.chat_jid = ${hint.chatJid}
                    AND r.status = 'pending' AND r.attempts >= 1 AND r.claimed_at IS NOT NULL)
               )
        FROM app.message_webhooks w
        JOIN app.instances i ON i.id = w.instance
        JOIN app.mcp_tokens t ON t.id = w.token_id
        WHERE i.name = ${instanceName} AND i.kind = 'whatsapp' AND w.enabled
          AND NOT t.revoked AND (t.expires_at IS NULL OR t.expires_at > now())
          -- Pre-filter only, deciding nothing: a LID on either side may be the
          -- other's phone chat, which delivery's allowlist check settles.
          AND (w.chat_allowlist IS NULL
            OR w.chat_allowlist ? ${hint.chatJid}::text
            OR ${hint.chatJid}::text LIKE '%@lid'
            OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(w.chat_allowlist) a WHERE a LIKE '%@lid'))
        ON CONFLICT (webhook, chat_jid) WHERE status = 'pending' AND attempts = 0 DO UPDATE SET
          message_count = e.message_count + excluded.message_count,
          first_message_at = least(e.first_message_at, excluded.first_message_at),
          last_message_at = greatest(e.last_message_at, excluded.last_message_at)
      `, deadline)
      touched += result.count
    }
    catch (error) {
      log('could not queue a message hint:', error)
    }
  }
  if (touched > 0) kickMessageWebhookWorker()
  return touched
}

// ── delivery ───────────────────────────────────────────────────────────────

type Finish = {
  status: Extract<MessageWebhookEventStatus, 'delivered' | 'failed' | 'dropped'>
  lastStatus?: number
  lastError?: string
}

/**
 * A row as one claim took it. `lease_owner` is minted per claim and `attempts`
 * moves with every claim, so together they name this claim and no other:
 * every write closing the row is fenced on both.
 */
export interface ClaimedEvent extends AppMessageWebhookEvent {
  lease_owner: string
}

/** A fenced write matched nothing: the row was reclaimed, or finished, meanwhile. */
function claimLost(e: ClaimedEvent): void {
  log(`event ${e.id}: claim lost, nothing written`)
}

/** Close a claimed row, fenced on the claim. */
async function finish(e: ClaimedEvent, f: Finish): Promise<void> {
  const sql = await appDb()
  const result = await sql`
    UPDATE app.message_webhook_events SET
      status = ${f.status},
      last_status = coalesce(${f.lastStatus ?? null}::integer, last_status),
      last_error = ${f.lastError === undefined ? null : clip(f.lastError)},
      delivered_at = CASE WHEN ${f.status === 'delivered'}::boolean THEN now() ELSE delivered_at END,
      lease_until = NULL, lease_owner = NULL
    WHERE id = ${e.id} AND status = 'delivering'
      AND lease_owner = ${e.lease_owner} AND attempts = ${e.attempts}
  `
  if (result.count === 0) claimLost(e)
}

/**
 * The last check before dialling: this claim still holds the row and its
 * lease has not lapsed (by the DB's clock, which the claim used too).
 */
async function claimStillLive(e: ClaimedEvent): Promise<boolean> {
  const sql = await appDb()
  const rows = await sql`
    UPDATE app.message_webhook_events SET lease_until = lease_until
    WHERE id = ${e.id} AND status = 'delivering'
      AND lease_owner = ${e.lease_owner} AND attempts = ${e.attempts}
      AND lease_until > clock_timestamp()
    RETURNING 1
  `
  return rows.length > 0
}

/**
 * Put a claimed row back in the queue for a retry after `delayMs`, id and
 * content unchanged: the receiver may already hold this `webhook-id`, so nothing
 * new may ride on it. Messages that arrived meanwhile have their own row (with
 * `attempts >= 1` this one is outside the coalescing index). Fenced on the claim.
 */
async function backToPending(
  e: ClaimedEvent,
  delayMs: number,
  opts: { lastStatus?: number, lastError?: string } = {},
): Promise<void> {
  const sql = await appDb()
  const lastError = opts.lastError === undefined ? null : clip(opts.lastError)
  const result = await sql`
    UPDATE app.message_webhook_events SET
      status = 'pending',
      due_at = now() + ${interval(delayMs)}::interval,
      last_status = coalesce(${opts.lastStatus ?? null}::integer, last_status),
      last_error = coalesce(${lastError}::text, last_error),
      lease_until = NULL, lease_owner = NULL
    WHERE id = ${e.id} AND status = 'delivering'
      AND lease_owner = ${e.lease_owner} AND attempts = ${e.attempts}
  `
  if (result.count === 0) claimLost(e)
}

async function recordAttempt(
  e: AppMessageWebhookEvent,
  outcome: { statusCode?: number, error?: string, durationMs: number },
): Promise<void> {
  const sql = await appDb()
  // Also what the claim counts for the per-webhook rate cap.
  await sql`
    INSERT INTO app.message_webhook_attempts (event, webhook, attempt, status_code, error, duration_ms)
    VALUES (${e.id}, ${e.webhook}, ${e.attempts}, ${outcome.statusCode ?? null},
            ${outcome.error === undefined ? null : clip(outcome.error)}, ${Math.round(outcome.durationMs)})
  `.catch((error) => {
    // History only; the row's own status is what matters.
    log(`could not record an attempt for event ${e.id}:`, error)
  })
}

const MESSAGE_DB_UNAVAILABLE = 'message database not available'

/**
 * Why a token no longer gets hints, or the connection to read for the live
 * check when it does. Throws on a read failure: retried, never dropped (an
 * outage is not a revocation).
 */
async function refusalFor(
  webhook: AppMessageWebhook,
  e: AppMessageWebhookEvent,
): Promise<{ refusal: string } | { instance: AppInstance }> {
  const auth = await authorizeToken(webhook.token_id)
  if (!auth) return { refusal: 'the token no longer authorizes (revoked, expired, or its holder lost access)' }
  if (auth.kind !== 'whatsapp') return { refusal: 'the token is not for a WhatsApp connection' }
  if (auth.instance.id !== webhook.instance) return { refusal: 'the token is bound to a different connection' }
  if (await mcpLimitRefusal(auth.instance.org, auth.tokenId, auth.limits)) {
    return { refusal: 'the organization is over its plan limits and this token is beyond them' }
  }
  // The tool the woken agent calls; the same check as its `enabled` gate.
  if (!scopeGrantsTool(auth.scope, 'read-messages')) return { refusal: 'the token may not call read-messages' }

  const inScope = (jid: string) => isChatAllowed(auth.scope, jid)
  const allowlist = allowlistOf(webhook.chat_allowlist)
  // Common path: literal on both, no link read.
  if (inScope(e.chat_jid) && allowlistAdmits(allowlist, e.chat_jid)) return { instance: auth.instance }

  // Links from this account's rows, never the payload's remoteJidAlt.
  if (!canReadMessages(auth.instance)) return { refusal: MESSAGE_DB_UNAVAILABLE }
  const links = await lidLinks(auth.instance)
  // Read failed with nothing cached: "could not check", not "not linked".
  if (!links.available) throw new Error('LID links could not be read')
  const admission = admitChat({ chatJid: e.chat_jid, partner: linkedJidOf(links, e.chat_jid), inScope, allowlist })
  if (admission.ok) return { instance: auth.instance }
  switch (admission.reason) {
    case 'scope':
      return { refusal: 'the chat is outside the token\'s scope' }
    case 'partner-only':
      return { refusal: 'the chat is outside the token\'s scope (its linked id is in scope, but read-messages would not return these messages)' }
    case 'allowlist':
      return { refusal: 'the chat is not on the webhook\'s list' }
    default:
      return assertNever(admission.reason, 'chat admission')
  }
}

/** Slack on the live read's lower bound: `first_message_at` came from seconds, clamped to now. */
const LIVE_READ_SLACK_S = 1

/**
 * Payload = hint, live read = fact: the event's chat holds a received message
 * stamped at or after the event's first one. Delivery is ≥ DEBOUNCE_MS after
 * the upsert Evolution sent once the row was written, so one miss is a real miss.
 *
 * Reads the event's own chat only: that is where Evolution stored what it
 * reported, `refusalFor` has required it in scope (so read-messages on it
 * returns those rows), and the partner's rows can't confirm a hint about it.
 */
async function liveReadFinding(
  instance: AppInstance,
  e: AppMessageWebhookEvent,
  signal: AbortSignal,
): Promise<{ drop: string } | { confirmed: true }> {
  if (!canReadMessages(instance)) return { drop: MESSAGE_DB_UNAVAILABLE }
  const sinceMs = Date.parse(e.first_message_at)
  const found = await hasInboundSince(instance, [e.chat_jid], Math.floor(sinceMs / 1000) - LIVE_READ_SLACK_S, signal)
  if (found) return { confirmed: true }
  return { drop: `no new message in the chat since ${new Date(sinceMs).toISOString()}; hint not confirmed` }
}

type PostOutcome =
  | { kind: 'answered', status: number }
  | { kind: 'refused', error: string }
  | { kind: 'network', error: string }

const workDeadlineError = `delivery ran past its ${DELIVERY_WORK_DEADLINE_MS / 1000} s deadline`

/**
 * One POST, dialled at `address` — the one the guard approved for this
 * delivery — the same pinning as send-image.ts' `getPinned`, so nothing can
 * rebind between check and dial. Redirects are not followed.
 *
 * Not async: the request is created synchronously, so a caller that has just
 * passed its claim fence dials with nothing awaited in between.
 *
 * The status line is the answer: the outcome resolves as soon as the response
 * headers arrive, so a 2xx whose body trickles is a delivery, not a timeout.
 * The body is then drained in the background (so the exchange can finish),
 * discarded, cut at `MAX_RESPONSE_BYTES` or by either deadline's abort, and
 * the socket destroyed; anything going wrong after that is ignored.
 */
function postPinned(
  rawUrl: string,
  address: string,
  headers: Record<string, string>,
  body: string,
  work: AbortSignal,
): Promise<PostOutcome> {
  const url = new URL(rawUrl)
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const secure = url.protocol === 'https:'
  const request = secure ? httpsRequest : httpRequest
  // The claim's work deadline destroys the request too, not only the POST's own.
  const signal = AbortSignal.any([work, AbortSignal.timeout(DELIVERY_DEADLINE_MS)])

  return new Promise<PostOutcome>((resolve) => {
    const failed = (error: Error) => resolve(
      work.aborted
        ? { kind: 'network', error: workDeadlineError }
        : signal.aborted
          ? { kind: 'network', error: `no answer within ${DELIVERY_DEADLINE_MS / 1000} s` }
          : { kind: 'network', error: `could not be reached (${networkErrorText(error)})` })
    const req = request({
      method: 'POST',
      hostname: address,
      port: Number(url.port) || (secure ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      // Certificate checked against the name, not the address we dial.
      ...(secure && !isIP(host) && { servername: host }),
      headers: {
        ...headers,
        'host': url.host,
        'content-length': String(Buffer.byteLength(body)),
      },
      signal,
      agent: false,
    }, (response: IncomingMessage) => {
      resolve({ kind: 'answered', status: response.statusCode ?? 0 })
      // Background drain. The deadline's signal still bounds it: on abort the
      // request and response emit errors, both listened to below, and the
      // settled promise ignores the `failed` the request's handler calls.
      let seen = 0
      const drop = () => response.destroy()
      response.on('data', (chunk: Buffer) => {
        seen += chunk.length
        if (seen > MAX_RESPONSE_BYTES) drop()
      })
      response.on('end', drop)
      response.on('error', () => {})
      response.on('aborted', () => {})
    })
    // Before the answer: the failure. After it: a no-op (a promise settles
    // once), but the listener stays so a late socket error is never unhandled.
    req.on('error', failed)
    req.end(body)
  }).catch((error: Error) => ({
    // node:http validates headers synchronously, inside the executor above. A
    // row saved before validHeader learnt its current rule must still close as
    // a readable failure, not loop on lease expiry.
    kind: 'refused' as const,
    error: requestBuildErrorText(error),
  }))
}

/**
 * Deliver one claimed row and close it. `signal` fires at the claim's work
 * deadline: from then on nothing is dialled and the row is closed as a
 * retryable timeout (fenced, so a claim already lost writes nothing). Throws
 * only when it could not even close it.
 *
 * Order matters: the slow, unbounded part (the guard's DNS) runs first, then
 * the token and chat are authorized, then the message DB confirms the hint,
 * then the claim is fenced, then the dial — so a revocation or a reclaim that
 * happened while DNS stalled is seen before anything is sent.
 */
export async function deliverEvent(e: ClaimedEvent, signal: AbortSignal): Promise<void> {
  const sql = await appDb()
  const [webhook] = await sql<AppMessageWebhook[]>`
    SELECT * FROM app.message_webhooks WHERE token_id = ${e.webhook}
  `
  // Deleted meanwhile: the row went with it (cascade).
  if (!webhook) return
  const what = `event ${e.id} (webhook ${webhook.token_id})`
  const timedOut = () => retryOrFail(e, { lastError: `${workDeadlineError}, nothing sent` })

  // A row reclaimed after crashes keeps counting attempts; stop it somewhere.
  if (e.attempts > MAX_DELIVERY_ATTEMPTS) {
    await finish(e, { status: 'failed', lastError: 'gave up: delivery never finished' })
    return
  }
  if (!webhook.enabled) {
    await finish(e, { status: 'dropped', lastError: 'the webhook is turned off' })
    return
  }

  // 1. Where to dial. A refusal is acted on only after authorization, so a
  // dead token still ends `dropped`, not `failed`.
  const guardStarted = performance.now()
  let address: string | undefined
  let guardRefusal: string | undefined
  try {
    ;({ address } = await abortable(assertPublicUrl(webhook.url, 'Webhook URL'), signal))
  }
  catch (error) {
    if (!signal.aborted) guardRefusal = guardRefusalText(error)
  }
  if (signal.aborted) {
    await timedOut()
    return
  }

  // 2. Authorize, now — after the wait above. The per-webhook rate cap was
  // spent at claim time (claimMessageWebhookEvents).
  let decision: Awaited<ReturnType<typeof refusalFor>>
  try {
    decision = await refusalFor(webhook, e)
  }
  catch (error) {
    log(`${what}: could not authorize the token, will retry:`, error)
    await retryOrFail(e, { lastError: 'could not check the token or the chat\'s links (database unavailable)' })
    return
  }
  if ('refusal' in decision) {
    console.info(`[message-webhooks] ${what} dropped: ${decision.refusal}`)
    await finish(e, { status: 'dropped', lastError: decision.refusal })
    return
  }
  if (signal.aborted) {
    await timedOut()
    return
  }

  // 3. Live read: the message DB confirms the hint before anything is sent.
  let finding: Awaited<ReturnType<typeof liveReadFinding>>
  try {
    finding = await liveReadFinding(decision.instance, e, signal)
  }
  catch (error) {
    if (signal.aborted) {
      await timedOut()
      return
    }
    log(`${what}: could not confirm the hint in the message database, will retry:`, error)
    await retryOrFail(e, { lastError: 'could not confirm the new message (message database unavailable)' })
    return
  }
  if ('drop' in finding) {
    console.info(`[message-webhooks] ${what} dropped: ${finding.drop}`)
    await finish(e, { status: 'dropped', lastError: finding.drop })
    return
  }
  if (address === undefined) {
    // The address now resolves somewhere the guard refuses. Not retried:
    // the owner has to change the URL (or their DNS).
    const error = guardRefusal ?? GUARD_REFUSED
    await recordAttempt(e, { error, durationMs: performance.now() - guardStarted })
    log(`${what} failed: ${error}`)
    await finish(e, { status: 'failed', lastError: error })
    return
  }

  // A row queued before the extractor's strict shapes: never into a prompt.
  if (!isHintChatJid(e.chat_jid)) {
    await finish(e, { status: 'dropped', lastError: 'the chat id is not a strict WhatsApp chat id' })
    return
  }

  const timestamp = Math.floor(Date.now() / 1000)
  // Our own row's values only: ids, the validated chat id, times, count.
  const body = buildHintBody({
    eventId: e.id,
    connectionId: webhook.instance,
    chatJid: e.chat_jid,
    since: e.first_message_at,
    until: e.last_message_at,
    count: e.message_count,
    timestamp,
  })
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'user-agent': 'Automata-Webhook/1.0',
    'webhook-id': e.id,
    'webhook-timestamp': String(timestamp),
    'webhook-signature': signWebhook(webhook.signing_secret, e.id, timestamp, body),
  }
  if (webhook.auth_header_name && webhook.auth_header_value) {
    headers[webhook.auth_header_name] = webhook.auth_header_value
  }

  // 4. Fence: still our claim, lease not lapsed, not past the work deadline.
  let live: boolean
  try {
    live = await claimStillLive(e)
  }
  catch (error) {
    log(`${what}: could not check the claim, will retry:`, error)
    await retryOrFail(e, { lastError: 'could not check the claim (app database unavailable)' })
    return
  }
  if (signal.aborted) {
    await timedOut()
    return
  }
  if (!live) {
    claimLost(e)
    return
  }

  // 5. Dial — nothing awaited since the fence; postPinned creates the request synchronously.
  const started = performance.now()
  const outcome = await postPinned(webhook.url, address, headers, body, signal)
  const durationMs = performance.now() - started

  switch (outcome.kind) {
    case 'refused':
      // node:http rejected the request as built (a header value stored before
      // validHeader's current rule). Retrying would build it the same way.
      await recordAttempt(e, { error: outcome.error, durationMs })
      log(`${what} failed: ${outcome.error}`)
      await finish(e, { status: 'failed', lastError: outcome.error })
      return
    case 'network':
      await recordAttempt(e, { error: outcome.error, durationMs })
      await retryOrFail(e, { lastError: outcome.error })
      return
    case 'answered': {
      const status = outcome.status
      await recordAttempt(e, { statusCode: status, durationMs })
      if (status >= 200 && status < 300) {
        await finish(e, { status: 'delivered', lastStatus: status })
        return
      }
      if (status >= 300 && status < 400) {
        await finish(e, { status: 'failed', lastStatus: status, lastError: 'redirects are not followed' })
        return
      }
      if (isRetryableStatus(status)) {
        await retryOrFail(e, { lastStatus: status, lastError: `answered ${status}` })
        return
      }
      await finish(e, { status: 'failed', lastStatus: status, lastError: `answered ${status}` })
      return
    }
    default:
      return assertNever(outcome, 'delivery outcome')
  }
}

async function retryOrFail(
  e: ClaimedEvent,
  opts: { lastStatus?: number, lastError: string },
): Promise<void> {
  if (e.attempts >= MAX_DELIVERY_ATTEMPTS) {
    await finish(e, { status: 'failed', ...opts })
    return
  }
  await backToPending(e, retryDelayMs(e.attempts), opts)
}

/**
 * Claim up to `limit` due rows — pending ones, and delivering ones whose lease
 * lapsed (a worker that died or stalled mid-delivery). Each claim mints its
 * own `lease_owner`, so a stalled run's fenced writes can't match a later
 * claim of the same row, even in the same process.
 *
 * **The per-webhook rate cap is spent here**, so a busy account can't flood its
 * receiver: a webhook gets at most `WEBHOOK_RATE_PER_MINUTE` minus its POSTs in
 * the last minute (`message_webhook_attempts`) minus its rows in flight (live
 * lease — claimed, not yet recorded). Rows beyond that stay `pending` for a
 * later pass; waiting is ours, not the receiver's failure, so it costs no
 * attempt. **So is the per-connection cap** (`CONNECTION_RATE_PER_MINUTE`, same
 * arithmetic over every webhook on the connection): per-webhook alone let N
 * tokens on one connection send N × 30/min. Checking per delivery instead let concurrent deliveries — in one
 * process or across replicas — read the same count and all go.
 *
 * Claims are serialized by a transaction-scoped advisory lock, every replica
 * on one key: each claimer reads the counts in a fresh snapshot taken after the
 * previous claim committed. The window query takes no row locks (they can't
 * mix with window functions, and the lock already excludes other claimers);
 * the outer UPDATE re-checks the due/lapsed condition, so a row finished or
 * re-queued meanwhile by a delivery is re-evaluated (EvalPlanQual) and left
 * alone. A row reclaimed after crashes keeps counting attempts, and
 * deliverEvent fails it past `MAX_DELIVERY_ATTEMPTS`, so a lapsed lease can't
 * loop for ever.
 *
 * `lease_until` and `claimed_at` take `clock_timestamp()`, not `now()`: `now()`
 * is the transaction's start, before the advisory-lock wait, and would hand
 * out a lease already partly spent.
 */
export async function claimMessageWebhookEvents(limit = CLAIM_LIMIT): Promise<ClaimedEvent[]> {
  const sql = await appDb()
  return await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(${CLAIM_LOCK}::bigint)`
    return await tx<ClaimedEvent[]>`
      WITH candidates AS (
        SELECT e.id, e.webhook, w.instance, e.due_at
        FROM app.message_webhook_events e
        JOIN app.message_webhooks w ON w.token_id = e.webhook
        WHERE (e.status = 'pending' AND e.due_at <= now())
           OR (e.status = 'delivering' AND e.lease_until < now())
      ),
      budget AS (
        SELECT w.webhook,
               ${WEBHOOK_RATE_PER_MINUTE}::integer
               - (SELECT count(*) FROM app.message_webhook_attempts a
                  WHERE a.webhook = w.webhook AND a.at > now() - interval '60 seconds')
               - (SELECT count(*) FROM app.message_webhook_events d
                  WHERE d.webhook = w.webhook AND d.status = 'delivering' AND d.lease_until >= now())
               AS remaining
        FROM (SELECT DISTINCT webhook FROM candidates) w
      ),
      -- Same arithmetic per connection, over every webhook on it (disabled
      -- ones too: their attempts were real POSTs from this connection).
      connection_budget AS (
        SELECT c.instance,
               ${CONNECTION_RATE_PER_MINUTE}::integer
               - (SELECT count(*) FROM app.message_webhook_attempts a
                  JOIN app.message_webhooks cw ON cw.token_id = a.webhook
                  WHERE cw.instance = c.instance AND a.at > now() - interval '60 seconds')
               - (SELECT count(*) FROM app.message_webhook_events d
                  JOIN app.message_webhooks cw ON cw.token_id = d.webhook
                  WHERE cw.instance = c.instance AND d.status = 'delivering' AND d.lease_until >= now())
               AS remaining
        FROM (SELECT DISTINCT instance FROM candidates) c
      ),
      ranked AS (
        SELECT c.id, c.webhook, c.instance, c.due_at,
               row_number() OVER (PARTITION BY c.webhook ORDER BY c.due_at, c.id) AS n
        FROM candidates c
      ),
      -- Per-connection ranking only over rows the webhook's own cap lets
      -- through, so one webhook's backlog can't spend another's share.
      within_webhook AS (
        SELECT r.id, r.instance, r.due_at,
               row_number() OVER (PARTITION BY r.instance ORDER BY r.due_at, r.id) AS n
        FROM ranked r
        JOIN budget b ON b.webhook = r.webhook
        WHERE r.n <= b.remaining
      ),
      picked AS (
        SELECT ww.id FROM within_webhook ww
        JOIN connection_budget cb ON cb.instance = ww.instance
        WHERE ww.n <= cb.remaining
        ORDER BY ww.due_at
        LIMIT ${limit}
      )
      UPDATE app.message_webhook_events e SET
        status = 'delivering',
        lease_until = clock_timestamp() + ${interval(LEASE_MS)}::interval,
        lease_owner = gen_random_uuid()::text,
        claimed_at = clock_timestamp(),
        attempts = e.attempts + 1
      FROM picked p
      WHERE e.id = p.id
        AND ((e.status = 'pending' AND e.due_at <= now())
          OR (e.status = 'delivering' AND e.lease_until < now()))
      RETURNING e.*
    `
  })
}

let heldExpiredAt = 0

/** For tests: forget the last expiry pass, so the next call runs. */
export function resetHeldExpiryThrottleForTests(): void {
  heldExpiredAt = 0
}

/**
 * Without the secret: drop rows held past `HELD_EXPIRY`, one UPDATE, at most
 * once a minute per process. Held rather than dropped at once, so a secret set
 * at the next deploy loses nothing; a day bounds it, since a hint that old is
 * stale anyway (the extractor refuses payloads > 24 h old). Also takes rows a
 * previous process left `delivering` — nothing reclaims them while unavailable.
 * Rides `message_webhook_events_due` (pending/delivering only). Returns rows dropped.
 */
export async function expireHeldMessageWebhookEvents(): Promise<number> {
  const now = Date.now()
  if (now - heldExpiredAt < HELD_EXPIRY_EVERY_MS) return 0
  heldExpiredAt = now
  const sql = await appDb()
  const result = await sql`
    UPDATE app.message_webhook_events SET
      status = 'dropped', last_error = ${HELD_EXPIRY_ERROR},
      lease_until = NULL, lease_owner = NULL
    WHERE (status = 'pending' OR (status = 'delivering' AND lease_until < now()))
      AND created < now() - ${HELD_EXPIRY}::interval
  `
  if (result.count > 0) log(`dropped ${result.count} event(s) held 24 h without NUXT_WEBHOOK_SECRET`)
  return result.count
}

/**
 * One pass: claim due rows and deliver them. Returns rows claimed. Without
 * the secret nothing is claimed or sent; held rows only expire.
 */
export async function runMessageWebhookWorker(limit = CLAIM_LIMIT): Promise<number> {
  if (!messageWebhooksAvailable()) {
    await expireHeldMessageWebhookEvents()
    return 0
  }
  const claimed = await claimMessageWebhookEvents(limit)
  if (claimed.length === 0) return 0
  // Armed as the claim returns, i.e. just after its lease began.
  const work = claimed.map(e => ({ e, signal: AbortSignal.timeout(DELIVERY_WORK_DEADLINE_MS) }))

  // The signal is what stops a delivery; this outer bound only stops waiting
  // on one whose closing write hangs, and is still inside the lease.
  await forEachBounded(work, {
    concurrency: work.length,
    deadlineMs: DELIVERY_WORK_DEADLINE_MS + DELIVERY_FINISH_MARGIN_MS,
    what: ({ e }) => `message webhook event ${e.id}`,
    // The row stays `delivering` until its lease lapses, then it is claimed
    // again and the attempt counts.
    onError: ({ e }, error) => log(`event ${e.id} (webhook ${e.webhook}) did not finish:`, error),
  }, ({ e, signal }) => deliverEvent(e, signal))

  return claimed.length
}

/** Daily: finished rows past retention, their attempts by cascade. Idempotent. */
export async function pruneMessageWebhookEvents(): Promise<number> {
  const sql = await appDb()
  const result = await sql`
    DELETE FROM app.message_webhook_events
    WHERE status IN ('delivered', 'failed', 'dropped')
      AND created < now() - ${EVENT_RETENTION}::interval
  `
  return result.count
}

// ── the per-process loop ───────────────────────────────────────────────────

let timer: ReturnType<typeof setInterval> | undefined
let running = false
let again = false

/**
 * Run passes until the queue holds nothing due. One run at a time per
 * process: a kick during a run only asks for one more pass after it.
 */
async function drive(): Promise<void> {
  if (running) {
    again = true
    return
  }
  running = true
  try {
    do {
      again = false
      // A full batch probably left more behind.
      if (await runMessageWebhookWorker() >= CLAIM_LIMIT) again = true
    } while (again && timer)
  }
  catch (error) {
    // The next tick tries again; a DB outage costs a log line per tick at most.
    log('worker pass failed:', error)
  }
  finally {
    running = false
  }
}

/** Deliver now rather than at the next tick. No-op until the worker started. */
export function kickMessageWebhookWorker(): void {
  if (timer) void drive()
}

export function startMessageWebhookWorker(): void {
  if (timer) return
  timer = setInterval(() => void drive(), WORKER_INTERVAL_MS)
  timer.unref()
}

export function stopMessageWebhookWorker(): void {
  if (timer) clearInterval(timer)
  timer = undefined
}
