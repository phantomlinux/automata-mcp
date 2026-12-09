import { assertNever } from '#shared/connection'
import { randomBytes } from 'node:crypto'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { hostname } from 'node:os'
import type { AppInstance, AppMcpToken, AppMessageWebhook, AppMessageWebhookEvent, Db, MessageWebhookEventStatus } from './app-db'
import { CHAT_JID_PATTERN, MAX_CHAT_JID_LENGTH } from './chat-jid'
import {
  allowlistAdmits,
  buildHintBody,
  DEBOUNCE_MS,
  DELIVERY_DEADLINE_MS,
  isRetryableStatus,
  LEASE_MS,
  MAX_DELIVERY_ATTEMPTS,
  type MessageHint,
  mintSigningSecret,
  retryDelayMs,
  signWebhook,
  validateHeaderName,
  WEBHOOK_RATE_PER_MINUTE,
} from './message-webhook-core'

/**
 * Outbound "new WhatsApp messages" webhooks (#381,
 * docs/plans/message-webhooks.md) — the I/O half; message-webhook-core.ts is
 * the pure half.
 *
 * One webhook per connector token. Evolution's `MESSAGES_UPSERT` reaches
 * api/webhook/evolution.post.ts, which turns it into hints and queues one
 * `pending` row per (webhook, chat) in `app.message_webhook_events` — later
 * messages in that chat fold into it until it is due. A per-process worker
 * claims due rows with `FOR UPDATE SKIP LOCKED` under a lease, so replicas
 * share the queue without delivering one row twice at once.
 *
 * **Payload = hint, live read = fact, twice over.** Evolution's delivery is
 * unsigned, so it only ever says "look at this chat"; and the POST we send
 * carries no content either — the agent it wakes reads with the same token
 * through read-messages. Before every POST the token is authorized again
 * (`authorizeToken`, the very decision `resolveMcpAuth` makes), plus the
 * limit refusal, `read-messages` in its tool scope and the literal chat in its
 * chat scope. Anything failing = the row is `dropped`, nothing sent: revoking,
 * unassigning or narrowing a token stops its webhook on the next delivery.
 *
 * **The receiver is a user-chosen address.** Checked by `assertPublicUrl` at
 * save and again at every delivery, dialled pinned to the approved address
 * (as send-image.ts does), never redirected, one deadline over the whole
 * exchange, response body read and thrown away up to a cap.
 *
 * Logs name event, webhook (= token) and chat ids only: never the URL, a
 * header value, the signing secret or anything from a message.
 */

/** Allowlist entries per webhook. */
const MAX_ALLOWLIST = 200
/** Auth header value length (= the column's CHECK). */
const MAX_HEADER_VALUE = 4096
/** Receiver URL length (= the column's CHECK). */
const MAX_URL = 2000
/** Response body read before the socket is dropped; we never look at it. */
const MAX_RESPONSE_BYTES = 64 * 1024
/** A delivery postponed by the rate cap waits this long; not an attempt. */
const RATE_RETRY_MS = 10_000
/** How long finished rows (and their attempts) stay for the deliveries view. */
const EVENT_RETENTION = '7 days'
/** Worker tick; enqueue kicks it as well, so this is only the floor. */
const WORKER_INTERVAL_MS = 2_000
/** Rows claimed per pass. */
const CLAIM_LIMIT = 20
/** Deliveries in flight per process. */
const DELIVERY_CONCURRENCY = 4
/**
 * One delivery's whole run: auth reads, the guard's DNS, the POST, the
 * finishing write. Below the lease, so a stuck item is let go before another
 * worker may claim its row.
 */
const DELIVERY_WORK_DEADLINE_MS = DELIVERY_DEADLINE_MS + 20_000
/** `last_error` column bound. */
const MAX_ERROR = 500

const interval = (ms: number) => `${ms} milliseconds`
const clip = (text: string) => text.length > MAX_ERROR ? `${text.slice(0, MAX_ERROR - 1)}…` : text
const log = (message: string, error?: unknown) =>
  error === undefined ? console.warn(`[message-webhooks] ${message}`) : console.error(`[message-webhooks] ${message}`, error)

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
 * approved. Either would only ever drop its hints.
 */
export function assertTokenTakesWebhook(token: AppMcpToken): void {
  if (token.revoked) invalid('This token is revoked; its webhook can no longer deliver.')
  if (isPendingRequest(token)) invalid('This token is still awaiting approval.')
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
 * manage) and refused revoked and pending ones.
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

  const url = await validUrl(input.url)
  const header = input.authHeader ? validHeader(input.authHeader) : input.authHeader
  // A stored header value goes only to the URL it was entered for: moving the
  // webhook elsewhere without re-entering it would hand the old receiver's
  // credential to whoever runs the new one — possibly a co-manager who could
  // never read that value.
  if (header === undefined) {
    const existing = await getMessageWebhook(token.id)
    if (existing && existing.auth_header_value !== '' && existing.url !== url) {
      invalid('Auth header: enter the header value again when changing the URL, or remove the header.')
    }
  }
  const allowlist = input.chatAllowlist ? validAllowlist(input.chatAllowlist) : input.chatAllowlist
  const secret = mintSigningSecret()

  const sql = await appDb()
  // One statement, so two saves racing on a new webhook can't both insert.
  // `xmax = 0` is true only for a row this statement inserted.
  const [row] = await sql<(AppMessageWebhook & { inserted: boolean })[]>`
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
 * may still answer — what decides `MESSAGES_UPSERT` in
 * `registerConnectionWebhook`. Throws on a read failure.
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
 * row is `pending` later messages fold into it and `due_at` stays put, so a
 * hint goes out at most `DEBOUNCE_MS` after the first message it covers. A new
 * row is never due before `DEBOUNCE_MS` after the chat's last claim either
 * (`claimed_at`), so one chat yields at most one hint per window even while the
 * previous hint is still in flight.
 *
 * Scope is not decided here — delivery re-reads it — but webhooks on revoked
 * or expired tokens are skipped so they don't queue rows only to drop them.
 *
 * Never throws: Evolution gets its 200 whatever happens. Returns rows touched.
 */
export async function enqueueMessageHints(instanceName: string, hints: MessageHint[]): Promise<number> {
  if (hints.length === 0) return 0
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
  for (const hint of hints) {
    const alt = hint.chatJidAlt ?? null
    try {
      const result = await sql`
        INSERT INTO app.message_webhook_events AS e
          (webhook, chat_jid, chat_jid_alt, first_message_at, last_message_at, message_count, due_at)
        SELECT w.token_id, ${hint.chatJid}::text, ${alt}::text,
               ${hint.firstMessageAt}::timestamptz, ${hint.messageAt}::timestamptz, ${hint.count}::integer,
               greatest(
                 now() + ${debounce}::interval,
                 (SELECT max(d.claimed_at) FROM app.message_webhook_events d
                  WHERE d.webhook = w.token_id AND d.chat_jid = ${hint.chatJid}
                    AND d.claimed_at > now() - ${debounce}::interval) + ${debounce}::interval
               )
        FROM app.message_webhooks w
        JOIN app.instances i ON i.id = w.instance
        JOIN app.mcp_tokens t ON t.id = w.token_id
        WHERE i.name = ${instanceName} AND i.kind = 'whatsapp' AND w.enabled
          AND NOT t.revoked AND (t.expires_at IS NULL OR t.expires_at > now())
          AND (w.chat_allowlist IS NULL
            OR w.chat_allowlist ? ${hint.chatJid}::text
            OR w.chat_allowlist ? ${alt}::text)
        ON CONFLICT (webhook, chat_jid) WHERE status = 'pending' DO UPDATE SET
          message_count = e.message_count + excluded.message_count,
          first_message_at = least(e.first_message_at, excluded.first_message_at),
          last_message_at = greatest(e.last_message_at, excluded.last_message_at),
          chat_jid_alt = coalesce(e.chat_jid_alt, excluded.chat_jid_alt)
      `
      touched += result.count
    }
    catch (error) {
      log(`could not queue a hint for chat ${hint.chatJid}:`, error)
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
 * Close a claimed row. Fenced on the lease: a worker whose lease lapsed (and
 * whose row another worker reclaimed) writes nothing.
 */
async function finish(owner: string, id: string, f: Finish): Promise<boolean> {
  const sql = await appDb()
  const result = await sql`
    UPDATE app.message_webhook_events SET
      status = ${f.status},
      last_status = coalesce(${f.lastStatus ?? null}::integer, last_status),
      last_error = ${f.lastError === undefined ? null : clip(f.lastError)},
      delivered_at = CASE WHEN ${f.status === 'delivered'}::boolean THEN now() ELSE delivered_at END,
      lease_until = NULL, lease_owner = NULL
    WHERE id = ${id} AND lease_owner = ${owner} AND status = 'delivering'
  `
  return result.count > 0
}

/**
 * Put a claimed row back in the queue — a retry, or postponed by the rate cap
 * (`refund`: not an attempt). The chat may have a new `pending` row by now
 * (enqueue starts one while this was `delivering`), and the partial unique
 * index allows one: then this row folds into that one and is `dropped` as
 * merged, one transaction. An enqueue landing between the read and the write
 * raises 23505; the next pass sees its row and merges.
 */
async function backToPending(
  owner: string,
  e: AppMessageWebhookEvent,
  delayMs: number,
  opts: { refund?: boolean, lastStatus?: number, lastError?: string } = {},
): Promise<void> {
  const sql = await appDb()
  const lastError = opts.lastError === undefined ? null : clip(opts.lastError)
  for (let pass = 0; pass < 3; pass++) {
    try {
      await sql.begin(async (tx) => {
        const [other] = await tx<{ id: string }[]>`
          SELECT id FROM app.message_webhook_events
          WHERE webhook = ${e.webhook} AND chat_jid = ${e.chat_jid} AND status = 'pending'
          FOR UPDATE
        `
        if (other) {
          const [mine] = await tx<Pick<AppMessageWebhookEvent, 'message_count' | 'first_message_at' | 'last_message_at' | 'chat_jid_alt'>[]>`
            UPDATE app.message_webhook_events SET
              status = 'dropped', last_error = ${`merged into ${other.id}`},
              last_status = coalesce(${opts.lastStatus ?? null}::integer, last_status),
              lease_until = NULL, lease_owner = NULL
            WHERE id = ${e.id} AND lease_owner = ${owner} AND status = 'delivering'
            RETURNING message_count, first_message_at, last_message_at, chat_jid_alt
          `
          if (!mine) return
          await tx`
            UPDATE app.message_webhook_events SET
              message_count = message_count + ${mine.message_count},
              first_message_at = least(first_message_at, ${mine.first_message_at}::timestamptz),
              last_message_at = greatest(last_message_at, ${mine.last_message_at}::timestamptz),
              chat_jid_alt = coalesce(chat_jid_alt, ${mine.chat_jid_alt ?? null}::text)
            WHERE id = ${other.id}
          `
          return
        }
        await tx`
          UPDATE app.message_webhook_events SET
            status = 'pending',
            due_at = now() + ${interval(delayMs)}::interval,
            attempts = CASE WHEN ${opts.refund === true}::boolean THEN greatest(attempts - 1, 0) ELSE attempts END,
            last_status = coalesce(${opts.lastStatus ?? null}::integer, last_status),
            last_error = coalesce(${lastError}::text, last_error),
            lease_until = NULL, lease_owner = NULL
          WHERE id = ${e.id} AND lease_owner = ${owner} AND status = 'delivering'
        `
      })
      return
    }
    catch (error) {
      if (!isUniqueViolation(error) || pass === 2) throw error
    }
  }
}

async function recordAttempt(
  e: AppMessageWebhookEvent,
  outcome: { statusCode?: number, error?: string, durationMs: number },
): Promise<void> {
  const sql = await appDb()
  await sql`
    INSERT INTO app.message_webhook_attempts (event, attempt, status_code, error, duration_ms)
    VALUES (${e.id}, ${e.attempts}, ${outcome.statusCode ?? null},
            ${outcome.error === undefined ? null : clip(outcome.error)}, ${Math.round(outcome.durationMs)})
  `.catch((error) => {
    // History only; the row's own status is what matters.
    log(`could not record an attempt for event ${e.id}:`, error)
  })
}

/** Why a token no longer gets hints, or `undefined` when it does. */
async function refusalFor(webhook: AppMessageWebhook, e: AppMessageWebhookEvent): Promise<string | undefined> {
  // Throws on a read failure: retried, never dropped (an outage is not a revocation).
  const auth = await authorizeToken(webhook.token_id)
  if (!auth) return 'the token no longer authorizes (revoked, expired, or its holder lost access)'
  if (auth.kind !== 'whatsapp') return 'the token is not for a WhatsApp connection'
  if (auth.instance.id !== webhook.instance) return 'the token is bound to a different connection'
  if (await mcpLimitRefusal(auth.instance.org, auth.tokenId, auth.limits)) {
    return 'the organization is over its plan limits and this token is beyond them'
  }
  // The tool the woken agent calls; the same check as its `enabled` gate.
  if (!scopeGrantsTool(auth.scope, 'read-messages')) return 'the token may not call read-messages'
  // Literal, as read-messages matches it.
  if (!isChatAllowed(auth.scope, e.chat_jid)) return 'the chat is outside the token\'s scope'
  if (!allowlistAdmits(allowlistOf(webhook.chat_allowlist), e.chat_jid, e.chat_jid_alt)) {
    return 'the chat is not on the webhook\'s list'
  }
  return undefined
}

type PostOutcome =
  | { kind: 'answered', status: number }
  | { kind: 'refused', error: string }
  | { kind: 'network', error: string }

/**
 * One POST, dialled at the address the guard approved just now — the same
 * pinning as send-image.ts' `getPinned`, so nothing can rebind between check
 * and dial. Redirects are not followed. The answer's body is read (so the
 * connection can finish) and discarded, up to `MAX_RESPONSE_BYTES`.
 */
async function postPinned(rawUrl: string, headers: Record<string, string>, body: string): Promise<PostOutcome> {
  let address: string
  try {
    ;({ address } = await assertPublicUrl(rawUrl, 'Webhook URL'))
  }
  catch (error) {
    return { kind: 'refused', error: (error as { message?: string }).message ?? 'address refused' }
  }
  const url = new URL(rawUrl)
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const secure = url.protocol === 'https:'
  const request = secure ? httpsRequest : httpRequest
  const signal = AbortSignal.timeout(DELIVERY_DEADLINE_MS)

  return await new Promise<PostOutcome>((resolve) => {
    const failed = (error: Error) => resolve(signal.aborted
      ? { kind: 'network', error: `no answer within ${DELIVERY_DEADLINE_MS / 1000} s` }
      : { kind: 'network', error: `could not be reached (${(error as NodeJS.ErrnoException).code ?? error.message})` })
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
      const status = response.statusCode ?? 0
      let seen = 0
      const done = () => {
        response.destroy()
        resolve({ kind: 'answered', status })
      }
      response.on('data', (chunk: Buffer) => {
        seen += chunk.length
        if (seen > MAX_RESPONSE_BYTES) done()
      })
      response.on('end', done)
      // The status line is what counts; a body cut off after it changes nothing.
      response.on('error', done)
      response.on('aborted', done)
    })
    req.on('error', failed)
    req.end(body)
  }).catch((error: Error) => ({
    // node:http validates headers synchronously, inside the executor above. A
    // row saved before validHeader learnt its current rule must still close as
    // a readable failure, not loop on lease expiry.
    kind: 'refused' as const,
    error: `the request could not be built (${(error as NodeJS.ErrnoException).code ?? error.message})`,
  }))
}

/** Deliver one claimed row and close it. Throws only when it could not even close it. */
async function deliverEvent(owner: string, e: AppMessageWebhookEvent): Promise<void> {
  const sql = await appDb()
  const [webhook] = await sql<AppMessageWebhook[]>`
    SELECT * FROM app.message_webhooks WHERE token_id = ${e.webhook}
  `
  // Deleted meanwhile: the row went with it (cascade).
  if (!webhook) return
  const what = `event ${e.id} (webhook ${webhook.token_id}, chat ${e.chat_jid})`

  // A row reclaimed after crashes keeps counting attempts; stop it somewhere.
  if (e.attempts > MAX_DELIVERY_ATTEMPTS) {
    await finish(owner, e.id, { status: 'failed', lastError: 'gave up: delivery never finished' })
    return
  }
  if (!webhook.enabled) {
    await finish(owner, e.id, { status: 'dropped', lastError: 'the webhook is turned off' })
    return
  }

  // Per-webhook cap, so a busy account can't flood its receiver. Postponed,
  // not spent: the wait is ours, not the receiver's failure.
  const [rate] = await sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM app.message_webhook_events
    WHERE webhook = ${webhook.token_id} AND delivered_at > now() - interval '60 seconds'
  `
  if ((rate?.n ?? 0) >= WEBHOOK_RATE_PER_MINUTE) {
    await backToPending(owner, e, RATE_RETRY_MS, { refund: true })
    return
  }

  let refusal: string | undefined
  try {
    refusal = await refusalFor(webhook, e)
  }
  catch (error) {
    log(`${what}: could not authorize the token, will retry:`, error)
    await retryOrFail(owner, e, { lastError: 'could not check the token (app database unavailable)' })
    return
  }
  if (refusal) {
    console.info(`[message-webhooks] ${what} dropped: ${refusal}`)
    await finish(owner, e.id, { status: 'dropped', lastError: refusal })
    return
  }

  const timestamp = Math.floor(Date.now() / 1000)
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

  const started = performance.now()
  const outcome = await postPinned(webhook.url, headers, body)
  const durationMs = performance.now() - started

  switch (outcome.kind) {
    case 'refused':
      // The address now resolves somewhere the guard refuses. Not retried:
      // the owner has to change the URL (or their DNS).
      await recordAttempt(e, { error: outcome.error, durationMs })
      log(`${what} failed: ${outcome.error}`)
      await finish(owner, e.id, { status: 'failed', lastError: outcome.error })
      return
    case 'network':
      await recordAttempt(e, { error: outcome.error, durationMs })
      await retryOrFail(owner, e, { lastError: outcome.error })
      return
    case 'answered': {
      const status = outcome.status
      await recordAttempt(e, { statusCode: status, durationMs })
      if (status >= 200 && status < 300) {
        await finish(owner, e.id, { status: 'delivered', lastStatus: status })
        return
      }
      if (status >= 300 && status < 400) {
        await finish(owner, e.id, { status: 'failed', lastStatus: status, lastError: 'redirects are not followed' })
        return
      }
      if (isRetryableStatus(status)) {
        await retryOrFail(owner, e, { lastStatus: status, lastError: `answered ${status}` })
        return
      }
      await finish(owner, e.id, { status: 'failed', lastStatus: status, lastError: `answered ${status}` })
      return
    }
    default:
      return assertNever(outcome, 'delivery outcome')
  }
}

async function retryOrFail(
  owner: string,
  e: AppMessageWebhookEvent,
  opts: { lastStatus?: number, lastError: string },
): Promise<void> {
  if (e.attempts >= MAX_DELIVERY_ATTEMPTS) {
    await finish(owner, e.id, { status: 'failed', ...opts })
    return
  }
  await backToPending(owner, e, retryDelayMs(e.attempts), opts)
}

/**
 * One pass: claim up to `limit` due rows — pending ones, and delivering ones
 * whose lease lapsed (a worker that died mid-delivery) — and deliver them.
 * The claim is one statement with `SKIP LOCKED`, so replicas never claim one
 * row together. Returns rows claimed.
 */
export async function runMessageWebhookWorker(owner: string, limit = CLAIM_LIMIT): Promise<number> {
  const sql = await appDb()
  const claimed = await sql<AppMessageWebhookEvent[]>`
    UPDATE app.message_webhook_events e SET
      status = 'delivering',
      lease_until = now() + ${interval(LEASE_MS)}::interval,
      lease_owner = ${owner},
      claimed_at = now(),
      attempts = e.attempts + 1
    FROM (
      SELECT id FROM app.message_webhook_events
      WHERE (status = 'pending' AND due_at <= now())
         OR (status = 'delivering' AND lease_until < now())
      ORDER BY due_at
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    ) c
    WHERE e.id = c.id
    RETURNING e.*
  `
  if (claimed.length === 0) return 0

  await forEachBounded(claimed, {
    concurrency: DELIVERY_CONCURRENCY,
    deadlineMs: DELIVERY_WORK_DEADLINE_MS,
    what: e => `message webhook event ${e.id}`,
    // The row stays `delivering` until its lease lapses, then it is claimed
    // again and the attempt counts.
    onError: (e, error) => log(`event ${e.id} (webhook ${e.webhook}, chat ${e.chat_jid}) did not finish:`, error),
  }, e => deliverEvent(owner, e))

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

const OWNER = `${hostname()}:${process.pid}:${randomBytes(4).toString('hex')}`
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
      if (await runMessageWebhookWorker(OWNER) >= CLAIM_LIMIT) again = true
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
