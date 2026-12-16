import { z } from 'zod'
import type { AppInstance } from './app-db'
import type { McpAuth } from './mcp-auth'
import { assertChatAllowed, type McpScope } from './mcp-scope'
import type { SendFile } from './send-file'
import type { TelegramPollInput } from './telegram-poll'
import { findTelegramBridge, newSessionTelegramBridge, parseTelegramBridges, type DeploymentTelegramBridge } from './telegram-bridges'
import { assertNever, type ConnectionState } from '#shared/connection'

/**
 * The one client for a Telegram bridge (apps/telegram-bridge). The Telegram
 * counterpart of `evolution.ts`, with the same boundary:
 *
 *   admin     the bridge's global key. Creates and deletes sessions and nothing
 *             else. Two callers, both in telegram-instances.ts. Either the
 *             deployment's own key, or a key the user supplied for their own
 *             bridge — never cross-paired, see `telegramAdminCredentials`.
 *   session   the per-session key the bridge issued, on the row's `api_key`.
 *             Pairing, state, resolve and send — every call made on a user's
 *             behalf.
 *
 * And the same cut across both: a base URL that is none of this deployment's
 * bridges (`NUXT_TELEGRAM_URL`, plus `NUXT_TELEGRAM_EXTRA_BRIDGES` where set)
 * came from a user, so it is host-guarded on every request.
 *
 * Reading chats does not go through here. Messages are read from the bridge's
 * database, as `evolution-db.ts` reads Evolution's — see `telegram-db.ts`.
 */

export interface TelegramCredentials {
  baseUrl: string
  /** The bridge's per-session key. Opens only this session. */
  apiKey: string
  /** The bridge's id for this session (`instances.instance_id`). */
  sessionId: string
  /** True when `baseUrl` is none of this deployment's bridges (`deploymentTelegramBridges`). */
  userSupplied: boolean
}

export interface TelegramAdminCredentials {
  baseUrl: string
  adminKey: string
  userSupplied: boolean
}

let bridgesMemo: { key: string, bridges: DeploymentTelegramBridge[] } | undefined

/**
 * This deployment's Telegram bridges: `NUXT_TELEGRAM_URL` (named `default`),
 * then any in `NUXT_TELEGRAM_EXTRA_BRIDGES` — see telegram-bridges.ts for the
 * rules. Empty when no bridge is configured (bring-your-own only).
 *
 * Throws on a malformed extra list. `plugins/telegram-db-check.ts` calls this at
 * boot so that refusal stops the server before it serves anything; every later
 * call reads the memo. Memoised on the raw values rather than once, so nothing
 * reads runtimeConfig at module load (the TDZ trap, see CLAUDE.md).
 */
export function deploymentTelegramBridges(): DeploymentTelegramBridge[] {
  const config = useRuntimeConfig()
  // Nuxt parses a JSON-looking NUXT_* value before it lands here (destr), so a
  // well-formed list arrives as an array and only a malformed one as a string.
  // Back to text either way: one parser, one set of errors.
  const value: unknown = config.telegramExtraBridges
  const extra = typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value)
  const key = [config.telegramUrl, config.telegramAdminKey, config.telegramDatabaseUrl, extra].join('\u0000')
  if (bridgesMemo?.key !== key) {
    bridgesMemo = {
      key,
      bridges: parseTelegramBridges(
        { url: config.telegramUrl, adminKey: config.telegramAdminKey, databaseUrl: config.telegramDatabaseUrl },
        extra,
      ),
    }
  }
  return bridgesMemo.bridges
}

/**
 * The deployment bridge a connection is on, or undefined when it is on a
 * bring-your-own bridge (or none is configured).
 *
 * An empty `base_url` is the primary, as it always was: rows created before the
 * URL was stored point at whatever `NUXT_TELEGRAM_URL` is.
 */
export function deploymentBridgeOf(instance: Pick<AppInstance, 'admin_key' | 'base_url'>): DeploymentTelegramBridge | undefined {
  if (instance.admin_key) return undefined
  const bridges = deploymentTelegramBridges()
  if (!instance.base_url) return bridges[0]
  return findTelegramBridge(bridges, instance.base_url)
}

/**
 * Whether this connection lives on one of this deployment's bridges.
 *
 * The single test, as `onDeploymentServer` is for Evolution: a row carrying its
 * own admin key is definitively its own bridge, and so is one pointing anywhere
 * other than `NUXT_TELEGRAM_URL` or an entry of `NUXT_TELEGRAM_EXTRA_BRIDGES`.
 * Origins are compared the way `sameEvolutionServer` compares them, so a
 * trailing slash does not turn a deployment connection into a guarded one.
 *
 * With no bridge configured at all, a row without its own key still counts as
 * ours — unchanged from before there could be several.
 */
export function onDeploymentBridge(instance: Pick<AppInstance, 'admin_key' | 'base_url'>): boolean {
  if (instance.admin_key) return false
  if (deploymentTelegramBridges().length === 0) return true
  return deploymentBridgeOf(instance) !== undefined
}

/**
 * The bridge's global key, for creating and deleting a session — and only ever
 * paired with the URL it belongs to.
 *
 * A row that carries its own admin key is a bring-your-own bridge, and both
 * halves come from it. A row on one of our bridges gets **that** bridge's key,
 * never another of ours. A row naming a bridge that is none of ours, with no key
 * of its own, answers undefined rather than being completed from our
 * configuration: sending our admin key to a bridge a user chose would hand them
 * every session on ours. No row at all (creating a connection) means the bridge
 * that takes new connections.
 */
export function telegramAdminCredentials(
  server?: Pick<AppInstance, 'base_url' | 'admin_key'>,
): TelegramAdminCredentials | undefined {
  if (server?.admin_key) {
    if (!server.base_url) return undefined
    return { baseUrl: server.base_url, adminKey: server.admin_key, userSupplied: true }
  }

  const bridge = server ? deploymentBridgeOf(server) : newSessionTelegramBridge(deploymentTelegramBridges())
  if (!bridge?.url || !bridge.adminKey) return undefined
  return { baseUrl: bridge.url, adminKey: bridge.adminKey, userSupplied: false }
}

/**
 * Credentials for one Telegram connection.
 *
 * There is deliberately NO fallback to the bridge's admin key, and `admin_key`
 * is not in the picked type at all: that key creates and deletes every session
 * on its bridge, and a token holder must never be one missing field away from
 * it. A row without its session key or session id answers undefined, and the
 * caller refuses.
 */
export function telegramCredentialsForInstance(
  instance: Pick<AppInstance, 'base_url' | 'api_key' | 'instance_id'>,
): TelegramCredentials | undefined {
  const bridges = deploymentTelegramBridges()
  const baseUrl = instance.base_url || bridges[0]?.url
  if (!baseUrl || !instance.api_key || !instance.instance_id) return undefined
  return {
    baseUrl,
    apiKey: instance.api_key,
    sessionId: instance.instance_id,
    userSupplied: !findTelegramBridge(bridges, baseUrl),
  }
}

// Type aliases rather than interfaces throughout: a tool or route may return
// these, and an interface has no implicit index signature.

/** The bridge's `GET /sessions/:id/state`, as far as this app reads it. */
export type BridgeSessionState = {
  state: ConnectionState
  sessionLost: boolean
  revoked: boolean
  pairing?: 'qr' | 'password'
  passwordHint?: string
  passwordRejected?: boolean
  heldElsewhere: boolean
  me?: { id: string, username?: string, name?: string, phone?: string }
  lastError?: string
  /**
   * Absent when asked for none (`counts: 'skip'`) or when the bridge could not
   * read them in time and has none from before (#224). `asOf` is when they were
   * read; absent from an older bridge, which always sends counts.
   */
  stats?: { chats: number, messages: number, asOf?: string }
  /**
   * `backfillDays` is how far back the session's backfill reaches. Absent from a
   * bridge older than per-session caps, which is how `startTelegramPairing`
   * tells that a cap it needs would be ignored. `pendingBackfill` is absent
   * whenever `stats` is. `channelHistory`: whether broadcast channels' older
   * posts are fetched without being asked; absent from an older bridge.
   */
  sync: { backfilling: boolean, pausedUntil?: string, dialogsSyncedAt?: string, pendingBackfill?: number, backfillDays?: number, channelHistory?: boolean }
}

/**
 * What the bridge's state read does about counts: reuse its cache (default),
 * read them now, or leave them out. A bridge older than #224 ignores `skip`
 * and sends them anyway, so callers that skip must not read them.
 */
export type BridgeCounts = 'cached' | 'fresh' | 'skip'

function stateQuery(counts: BridgeCounts): Record<string, string> | undefined {
  switch (counts) {
    case 'cached':
      return undefined
    case 'fresh':
      return { fresh: 'counts' }
    case 'skip':
      return { counts: '0' }
    default:
      return assertNever(counts)
  }
}

export type BridgeQr = {
  state: BridgeSessionState
  qr?: { url: string, dataUrl: string, expiresAt: string }
}

export type BridgeResolved = {
  chatId: string
  type: string
  title: string | null
  username: string | null
  known: boolean
}

/**
 * End-to-end deadline on one media request to the bridge, body included
 * (`applyRequestDeadline`). The bridge gives a download 120 s
 * (`MEDIA_DOWNLOAD_DEADLINE_MS` in apps/telegram-bridge/src/sessions.ts); this
 * allows that plus a margin, so a download the bridge would finish is never cut
 * by the app first, and one the bridge gives up on ends here with the bridge's
 * own answer. Change both together.
 */
const BRIDGE_MEDIA_DEADLINE_MS = 130_000

export type BridgeSent = {
  chatId: string
  messageId: number
  date: string
}

export type BridgeBackfill = {
  chatId: string
  /** Older messages fetched for this chat so far. */
  count: number
  /** How many it will fetch before stopping again, day limit permitting. */
  limit: number
}

const BRIDGE_REQUEST_DEADLINE_MS = 20_000

/**
 * Unlinking and deleting a session wipe everything synced for it, after a
 * Telegram-side logout the bridge allows 20 s to connect and 20 s to answer.
 * The wipe runs in batches (#303) and takes as long as the account's history
 * does — tens of seconds for a few million messages — so the ordinary deadline
 * would give up on a delete that was going to succeed. Cut short anyway, the
 * bridge carries on and the batches it committed stay done: a retry finishes it.
 */
const BRIDGE_SESSION_WIPE_DEADLINE_MS = 180_000

/**
 * A `$fetch` bound to one bridge and one bearer key. Same check-not-pin caveat
 * as `createEvolutionClient`: `$fetch` resolves DNS itself, so the guard narrows
 * the rebinding window rather than closing it.
 */
function bridgeFetch(baseUrl: string, key: string, userSupplied: boolean) {
  return $fetch.create({
    baseURL: baseUrl,
    headers: { authorization: `Bearer ${key}` },
    retry: 0,
    async onRequest({ options }) {
      // Request and body, not headers alone: ofetch's `timeout` stops at the
      // headers, so a bridge trickling its body would hold the caller for ever
      // (GHSA-g2cf-mx92-xc53). See deadline.ts.
      applyRequestDeadline(options, BRIDGE_REQUEST_DEADLINE_MS)
      if (!userSupplied) return
      await assertPublicUrl(baseUrl, 'Telegram bridge URL')
      options.redirect = 'error'
    },
  })
}

export function createTelegramBridge(creds: TelegramCredentials) {
  const client = bridgeFetch(creds.baseUrl, creds.apiKey, creds.userSupplied)
  const session = `/sessions/${encodeURIComponent(creds.sessionId)}`

  return {
    state: (counts: BridgeCounts = 'cached') => client<BridgeSessionState>(`${session}/state`, { query: stateQuery(counts) }),
    // `backfillDays` caps how far back this session's history is fetched; null
    // leaves the bridge's own setting. Stored by the bridge at every call.
    pair: (backfillDays: number | null) => client<BridgeSessionState>(`${session}/pair`, { method: 'POST', body: { backfillDays } }),
    qr: () => client<BridgeQr>(`${session}/qr`),
    // The password is in the body of this one request and nowhere else: not
    // logged here, and the bridge never stores it.
    password: (password: string) => client<BridgeSessionState>(`${session}/password`, { method: 'POST', body: { password } }),
    reconnect: () => client<BridgeSessionState>(`${session}/reconnect`, { method: 'POST' }),
    logout: () => client<BridgeSessionState>(`${session}/logout`, { method: 'POST', timeout: BRIDGE_SESSION_WIPE_DEADLINE_MS }),
    resolve: (query: string) => client<BridgeResolved>(`${session}/resolve`, { method: 'POST', body: { query } }),
    // More older history for one chat whose backfill stopped at its message
    // count — or, with `channel`, a broadcast channel's history the owner opted
    // in to. The bridge stores it and fetches at backfill's own pace.
    backfill: (chatId: string, channel: boolean) => client<BridgeBackfill>(`${session}/backfill`, { method: 'POST', body: { chatId, channel } }),
    send: (chatId: string, text: string) => client<BridgeSent>(`${session}/send`, { method: 'POST', body: { chatId, text } }),
    sendPoll: (chatId: string, poll: TelegramPollInput) => client<BridgeSent>(`${session}/send-poll`, {
      method: 'POST',
      body: { chatId, ...poll },
    }),
    // One photo as base64 in JSON, like every other bridge route; the bridge
    // caps this route's body to fit `MAX_SEND_PHOTO_BYTES`. Longer deadline:
    // the bridge answers only once Telegram has the upload.
    sendPhoto: (chatId: string, image: SendFile, caption: string) => client<BridgeSent>(`${session}/send-photo`, {
      method: 'POST',
      body: { chatId, caption, mimeType: image.mimeType, image: image.bytes.toString('base64') },
      timeout: 90_000,
    }),
    // One document (PDF, Office, text), same shape; the bridge caps the body
    // to fit `MAX_SEND_FILE_BYTES`. Older bridge = router 404 (no `code`).
    sendDocument: (chatId: string, file: SendFile, caption: string) => client<BridgeSent>(`${session}/send-document`, {
      method: 'POST',
      body: { chatId, caption, fileName: file.fileName, mimeType: file.mimeType, file: file.bytes.toString('base64') },
      timeout: 120_000,
    }),
    // The file as a byte stream, never read here: callers pipe it or read it
    // capped (telegram-media.ts). Metadata comes in the bridge's x-media-* headers.
    media: (chatId: string, messageId: number, maxBytes: number, signal?: AbortSignal) => openMediaStream(client, `${session}/media`, {
      query: { chatId, messageId, maxBytes },
      timeout: BRIDGE_MEDIA_DEADLINE_MS,
      ...(signal && { signal }),
    }),
    webhook: (url: string, headers: Record<string, string>) => client(`${session}/webhook`, { method: 'PUT', body: { url, headers } }),
  }
}

export type TelegramBridge = ReturnType<typeof createTelegramBridge>

/** For management routes, where the instance was read from the app database. */
export function telegramBridgeForInstance(instance: AppInstance): TelegramBridge {
  const creds = telegramCredentialsForInstance(instance)
  if (!creds) {
    throw createError({ statusCode: 409, statusMessage: 'This Telegram connection is not fully provisioned' })
  }
  return createTelegramBridge(creds)
}

export function createTelegramAdminBridge(creds: TelegramAdminCredentials) {
  const client = bridgeFetch(creds.baseUrl, creds.adminKey, creds.userSupplied)
  return {
    createSession: (name: string) => client<{ id: string, name: string, apiKey: string }>('/sessions', { method: 'POST', body: { name } }),
    deleteSession: (id: string) => client(`/sessions/${encodeURIComponent(id)}`, { method: 'DELETE', timeout: BRIDGE_SESSION_WIPE_DEADLINE_MS }),
  }
}

/**
 * For MCP tool handlers. Reads `event.context.mcpAuth` and nothing else, like
 * `useEvolutionClient()`, and fails closed on anything that is not a Telegram
 * connection.
 */
export function useTelegramBridge(): TelegramBridge {
  const event = useEvent()
  const auth = event.context.mcpAuth as McpAuth | undefined
  if (!auth || auth.kind !== 'telegram') {
    throw createError({ statusCode: 401, statusMessage: 'Unauthorized' })
  }
  return createTelegramBridge(auth.telegram)
}

/**
 * The bridge's refusal when it runs without Telegram's API credentials — the
 * one `code` in its error bodies, and the contract with `http-error.ts` there.
 *
 * Keyed on the code rather than the 503 it rides on: the status alone reads as
 * an outage, and this is a setting someone has to make.
 */
const TELEGRAM_NOT_CONFIGURED = 'telegram_not_configured'

export function isTelegramNotConfigured(error: unknown): boolean {
  return (error as { data?: { code?: unknown } } | undefined)?.data?.code === TELEGRAM_NOT_CONFIGURED
}

/**
 * The bridge's generic 404 for a route it does not have: no `code`. Every 404
 * a bridge route sends on purpose carries one, so this is a bridge older than
 * the route the app called — never "the thing you asked for is missing".
 */
export function isBridgeRouteMissing(error: unknown): boolean {
  return httpStatusOf(error) === 404
    && (error as { data?: { code?: unknown } } | undefined)?.data?.code === undefined
}

/**
 * A bridge older than the route the app called (`isBridgeRouteMissing`) =
 * 503 naming the update, logged; anything else returns for the caller to relay.
 * `action` reads after "too old to" ("send polls").
 */
export function refuseIfBridgeTooOld(error: unknown, action: string, sends: boolean): void {
  if (!isBridgeRouteMissing(error)) return
  console.error(`[telegram] the Telegram bridge cannot ${action}: it has no route for it and needs updating`)
  throw createError({
    statusCode: 503,
    message: `This connection's Telegram bridge is too old to ${action}; it needs updating.${sends ? ' Nothing was sent.' : ''}`,
  })
}

/** Written for whoever can act on it, which is whoever runs the bridge. */
export function telegramNotConfiguredMessage(action?: string): string {
  return `${action ? `Could not ${action}: ` : ''}Telegram is not set up on this deployment yet. `
    + 'Create an app at my.telegram.org (API development tools), set TELEGRAM_API_ID and '
    + 'TELEGRAM_API_HASH on the Telegram bridge service and redeploy it.'
}

/**
 * Whether this deployment's own bridge can serve Telegram, for the create page
 * to say so before anyone clicks.
 *
 * `absent` means no default bridge is configured at all; `unconfigured` means it
 * runs without API credentials. Only ever asks the deployment bridge that takes
 * new connections (`NUXT_TELEGRAM_URL`, unless an extra bridge has
 * `newSessions`) — a bridge a user supplied is probed when they create on it,
 * not from here — and only its public `/health`, so no key is sent. A bridge from before credentials became
 * optional answers `{ ok: true }` with no `telegram` field; it could not have
 * started without them, so that reads as ready.
 */
export type BridgeReadiness = 'absent' | 'ready' | 'unconfigured' | 'unreachable'

export async function deploymentBridgeReadiness(): Promise<BridgeReadiness> {
  const creds = telegramAdminCredentials()
  if (!creds) return 'absent'
  try {
    // A signal, not `timeout`, so the body is covered too — see deadline.ts.
    const health = await $fetch<{ telegram?: unknown }>('/health', { baseURL: creds.baseUrl, retry: 0, signal: AbortSignal.timeout(5_000) })
    return health?.telegram === 'unconfigured' ? 'unconfigured' : 'ready'
  }
  catch (error) {
    console.error(`[telegram] the deployment bridge for new connections (${newSessionTelegramBridge(deploymentTelegramBridges())?.name ?? 'unknown'}) did not answer /health: ${httpStatusOf(error) ?? (error as Error | undefined)?.message}`)
    return 'unreachable'
  }
}

/**
 * Turn a failed bridge call into an answer a caller can act on.
 *
 * The bridge's 4xx bodies are written for callers — "not connected", "send to
 * -100… instead", Telegram's own refusal code — so those pass through with their
 * status. Anything else, including a 401 that means this row's session key is
 * wrong, is this deployment's problem: logged, because a handled error is
 * invisible to Nitro, and answered as 503. Our own refusals thrown inside the
 * same `try` (a half-provisioned row, an app-database outage) are already shaped
 * for the browser and pass through unchanged.
 */
/**
 * Every Telegram send tool's recipient: exactly one of the two, which
 * `resolveTelegramSendTarget` enforces (zod can't say "one of" in a flat shape).
 */
export const telegramRecipientSchema = {
  chatId: z.string().regex(/^-?\d{1,20}$/, 'a chat id written as a string of digits').optional()
    .describe('Chat id from list-telegram-chats, as a string'),
  username: z.string().min(1).max(64).optional()
    .describe('Instead of chatId: a public @username, a t.me link, or a phone number'),
}

/**
 * The chat a send goes to, checked against the token's scope. A username is
 * resolved through the bridge **before** the check, so a scoped token cannot
 * reach by name a chat it could not reach by id; a bridge that cannot answer
 * refuses the send rather than skipping the check. `what` words the refusal.
 */
export async function resolveTelegramSendTarget(
  bridge: TelegramBridge,
  scope: McpScope,
  recipient: { chatId?: string, username?: string },
  what: 'message' | 'image' | 'file' | 'poll',
): Promise<string> {
  if (Boolean(recipient.chatId) === Boolean(recipient.username)) {
    throw createError({ statusCode: 400, message: 'Pass exactly one of `chatId` or `username`.' })
  }
  let target: string
  if (recipient.chatId) {
    target = recipient.chatId
  }
  else {
    try {
      target = (await bridge.resolve(recipient.username!)).chatId
    }
    catch (error) {
      relayBridgeError(error, `look up that recipient, so the ${what} was not sent`)
    }
  }
  assertChatAllowed(scope, target)
  return target
}

export function relayBridgeError(error: unknown, action: string): never {
  if (isError(error)) throw error
  const status = httpStatusOf(error)
  if (isTelegramNotConfigured(error)) {
    console.error(`[telegram] could not ${action}: the bridge has no TELEGRAM_API_ID / TELEGRAM_API_HASH`)
    throw createError({ statusCode: 503, message: telegramNotConfiguredMessage(action) })
  }
  const message = (error as { data?: { error?: unknown } } | undefined)?.data?.error
  if (status !== undefined && [400, 404, 409, 422, 429].includes(status) && typeof message === 'string') {
    throw createError({ statusCode: status, message })
  }
  console.error(`[telegram] could not ${action}: bridge answered ${status ?? (error as Error | undefined)?.message ?? 'nothing'}`)
  throw createError({
    statusCode: 503,
    message: `Could not ${action}: the Telegram bridge for this connection did not answer.`,
  })
}

export type TelegramStatus = {
  /** The bridge's live client state, never a stored column. */
  state: ConnectionState
  /** Linked, and the connection to Telegram dropped. Reconnect; no scan. */
  sessionLost?: boolean
  /** Telegram ended the session (Telegram → Devices, or the account). Link again by QR. */
  revoked?: boolean
  pairing?: 'qr' | 'password'
  /** Another bridge process holds this session, so this one cannot say how it is. */
  heldElsewhere?: boolean
  telegramUserId?: string
  profileName?: string
  username?: string
  number?: string
  error?: string
  /**
   * Synced chats and messages. Absent when they could not be read — the bridge
   * unreachable, or its count too slow with nothing read before — which means
   * unknown, never 0 (#224, the rule WhatsApp follows since #156). `asOf`: when
   * the bridge read them.
   */
  stats?: { messages: number, chats: number, asOf?: string }
  /**
   * `historyDays`: how far back this account's history is fetched, in days.
   * Absent from an older bridge. `pendingBackfill` is absent whenever `stats` is.
   * `channelHistory`: false = broadcast channels' older posts are not imported
   * unless asked for one channel at a time; absent from an older bridge.
   */
  sync?: { backfilling: boolean, pendingBackfill?: number, dialogsSyncedAt?: string, pausedUntil?: string, historyDays?: number, channelHistory?: boolean }
}

/** `TelegramStatus` without counts — what health checks read. */
export type TelegramHealth = Omit<TelegramStatus, 'stats' | 'sync'>

/**
 * A Telegram connection's state, from its bridge. Never throws: a bridge that
 * cannot be asked is `unknown` — not `close`, which reads as "not linked" and is
 * the wrong instruction — so the listing and the dashboard always render.
 *
 * `freshCounts` asks the bridge to read the counts now rather than from its
 * cache. A slow count leaves `stats` out (or older, per `asOf`), never fails.
 */
export async function getTelegramStatus(instance: AppInstance, options: { freshCounts?: boolean } = {}): Promise<TelegramStatus> {
  return await readTelegramStatus(instance, options.freshCounts ? 'fresh' : 'cached')
}

/**
 * The state alone, for the alert sweep and the webhook: they run per connection
 * every five minutes and read none of the counts, so they must not cause one to
 * be computed (#224) — the counterpart of WhatsApp's `getInstanceHealth`. An
 * older bridge ignores `counts=0` and sends counts anyway; they are dropped.
 */
export async function getTelegramHealth(instance: AppInstance): Promise<TelegramHealth> {
  const { stats: _stats, sync: _sync, ...health } = await readTelegramStatus(instance, 'skip')
  return health
}

async function readTelegramStatus(instance: AppInstance, counts: BridgeCounts): Promise<TelegramStatus> {
  const creds = telegramCredentialsForInstance(instance)
  if (!creds) {
    return { state: 'unknown', error: 'This Telegram connection is not fully provisioned.' }
  }

  let bridge: BridgeSessionState
  try {
    bridge = await createTelegramBridge(creds).state(counts)
  }
  catch (error) {
    console.error(`[telegram] could not read connection ${instance.id} from its bridge: ${httpStatusOf(error) ?? (error as Error | undefined)?.message}`)
    return { state: 'unknown', error: 'Could not reach the Telegram bridge for this connection.' }
  }

  return {
    state: bridge.state,
    ...(bridge.sessionLost && { sessionLost: true }),
    ...(bridge.revoked && { revoked: true }),
    ...(bridge.pairing && { pairing: bridge.pairing }),
    ...(bridge.heldElsewhere && { heldElsewhere: true }),
    ...(bridge.me && {
      telegramUserId: bridge.me.id,
      profileName: bridge.me.name,
      username: bridge.me.username,
      number: bridge.me.phone,
    }),
    ...(bridge.lastError && { error: bridge.lastError }),
    ...(bridge.stats && {
      stats: {
        messages: bridge.stats.messages,
        chats: bridge.stats.chats,
        ...(bridge.stats.asOf && { asOf: bridge.stats.asOf }),
      },
    }),
    sync: {
      backfilling: bridge.sync.backfilling,
      ...(typeof bridge.sync.pendingBackfill === 'number' && { pendingBackfill: bridge.sync.pendingBackfill }),
      ...(bridge.sync.dialogsSyncedAt && { dialogsSyncedAt: bridge.sync.dialogsSyncedAt }),
      ...(bridge.sync.pausedUntil && { pausedUntil: bridge.sync.pausedUntil }),
      ...(typeof bridge.sync.backfillDays === 'number' && { historyDays: bridge.sync.backfillDays }),
      ...(typeof bridge.sync.channelHistory === 'boolean' && { channelHistory: bridge.sync.channelHistory }),
    },
  }
}

/**
 * What the pairing screen needs from the bridge, and nothing else.
 *
 * The QR's image is passed on and its `tg://login` URL is not: the page renders
 * the image, and the URL is exactly as much of a login credential as the image
 * is, so it has no reason to travel further than it must.
 */
export type TelegramPairingView = {
  state: ConnectionState
  pairing?: 'qr' | 'password'
  passwordHint?: string
  passwordRejected?: boolean
  sessionLost?: boolean
  revoked?: boolean
  error?: string
  qr?: { dataUrl: string, expiresAt: string }
}

export function pairingView(bridge: BridgeSessionState, qr?: BridgeQr['qr']): TelegramPairingView {
  return {
    state: bridge.state,
    ...(bridge.pairing && { pairing: bridge.pairing }),
    ...(bridge.passwordHint && { passwordHint: bridge.passwordHint }),
    ...(bridge.passwordRejected && { passwordRejected: true }),
    ...(bridge.sessionLost && { sessionLost: true }),
    ...(bridge.revoked && { revoked: true }),
    ...(bridge.lastError && { error: bridge.lastError }),
    ...(qr && { qr: { dataUrl: qr.dataUrl, expiresAt: qr.expiresAt } }),
  }
}
