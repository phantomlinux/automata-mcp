import QRCode from 'qrcode'
import { Api, Logger, TelegramClient, client as teleproto, sessions } from 'teleproto'
import type { BridgeConfig } from './config.ts'
import { digestsEqual, hashKey, mintKey, seal, sessionContext, unseal, webhookContext } from './crypto.ts'
import type { Sql } from './db.ts'
import { HttpError, describeError, telegramNotConfigured } from './http-error.ts'
import { SessionLocks } from './locks.ts'
import { type MediaInfo, downloadLocationOf, formatBytes, isFileReferenceError, mediaInfoOf } from './media.ts'
import { chatRow, entityId, inputPeerFor, markedId, usersOf } from './sync/convert.ts'
import { type BackfillStop, type ChatListing, SyncStore } from './sync/store.ts'
import { type BackfillOptions, SessionSync, type SyncStatus, heapMb } from './sync/syncer.ts'
import { deliverWebhook } from './webhook.ts'

/**
 * Every Telegram session this process runs.
 *
 * **State is read off the live client, never off a column.** The row says
 * whether a session *exists* (`session_enc`) and whether Telegram *revoked* it;
 * whether it is connected right now is only knowable from the client. That is
 * the lesson of the WhatsApp side, where a status column said "open" for a week
 * over a dead socket.
 *
 * A session moves through:
 *
 *   unlinked  no session_enc. `pair()` starts a QR flow.
 *   pairing   a QR flow is running (phase `qr`, then `password` if the account
 *             has two-step verification). Bounded by PAIRING_WINDOW_MS.
 *   linked    session_enc set; this process holds its lock, runs a client and
 *             syncs its chats (sync/syncer.ts).
 *   revoked   Telegram refused the session. session_enc is cleared; only a new
 *             pairing brings it back. Synced chats are kept for that pairing.
 *
 * Stopping the process disconnects clients and never logs them out: a redeploy
 * must not unlink anybody.
 */

export type ConnectionState = 'open' | 'connecting' | 'close' | 'unknown'

/** teleproto's LogLevel, reached through the exported Logger rather than a deep import. */
type LogLevel = NonNullable<ConstructorParameters<typeof Logger>[0]>

export interface SessionState {
  state: ConnectionState
  /** Linked, and the connection to Telegram is down. Reconnect, no scan. */
  sessionLost: boolean
  /** Telegram stopped accepting this session. Only pairing again fixes it. */
  revoked: boolean
  pairing?: 'qr' | 'password'
  /** Telegram's hint for the two-step verification password, if the account set one. */
  passwordHint?: string
  /** The last password submitted for this pairing was wrong. */
  passwordRejected?: boolean
  /** Another bridge process holds this session; this one cannot say how it is. */
  heldElsewhere: boolean
  me?: { id: string, username?: string, name?: string, phone?: string }
  lastError?: string
  /**
   * Absent when the caller asked for none (`?counts=0`) or when they could not
   * be read in time and none were read before — unknown, never 0 (#224).
   * `asOf` is when they were read: up to COUNTS_TTL_MS old, or older when the
   * latest read was slow or failed.
   */
  stats?: { chats: number, messages: number, asOf: string }
  sync: SyncStatus & {
    dialogsSyncedAt?: string
    /** Chats whose older history is still to be fetched. Absent with `stats`. */
    pendingBackfill?: number
    /**
     * How many days back this session's backfill reaches: the lower of the
     * deployment's `TELEGRAM_BACKFILL_DAYS` and the cap set when pairing started.
     * The app reads it to confirm a cap it asked for was applied.
     */
    backfillDays: number
    /**
     * Whether broadcast channels' older history is fetched without being asked
     * (`TELEGRAM_BACKFILL_BROADCAST`). False = only channels the owner opted in
     * to, one at a time (`extendBackfill` with `channel`).
     */
    channelHistory: boolean
  }
}

/** A poll to send, as the app validated it (`send-telegram-poll`). */
export interface SendPollInput {
  question: string
  options: string[]
  type: 'quiz' | 'regular'
  /** 0-based index into `options`; set exactly when `type` is `quiz`. */
  correctOptionIndex?: number
  /** Quiz only: shown on a wrong answer. */
  explanation?: string
  isAnonymous: boolean
  allowsMultipleAnswers: boolean
}

export interface BridgeLoad {
  /** Live updates received and not yet applied, across sessions. */
  pending: number
  /** The most any one session has waiting. */
  maxPending: number
  /** How long the oldest of them has waited. */
  oldestPendingSeconds: number
  /** Sessions skipping channel updates, to be fetched again by catch-up. */
  sheddingSessions: number
  /** Channels whose skipped updates are still to be fetched. */
  dirtyChannels: number
  heapUsedMb: number
}

interface SessionCounts {
  chats: number
  messages: number
  /** Chats whose older history is still to be fetched. */
  pending: number
}

interface ReadCounts {
  /** When the read started. */
  at: number
  value: SessionCounts
}

interface CountsEntry {
  /** The last counts read, kept past COUNTS_TTL_MS so a slow read can answer with them. */
  last?: ReadCounts
  /** The read in progress, shared by every caller. Never rejects. */
  pending?: Promise<ReadCounts | undefined>
  /** When a slow or failed read was last logged. */
  loggedAt?: number
}

/** What `state` does about counts: reuse within the TTL, read now, or skip them. */
export type CountsMode = 'cached' | 'fresh' | 'skip'

export interface PairingQr {
  /** `tg://login?token=…` — what the QR code encodes. As sensitive as the image. */
  url: string
  /** A PNG data URL of `url`. */
  dataUrl: string
  expiresAt: string
}

interface PairingFlow {
  abort: AbortController
  phase: 'qr' | 'password'
  qr?: PairingQr
  hint?: string
  passwordRejected: boolean
  /** Set while Telegram is waiting for the password; cleared once one is handed over. */
  submit?: (password: string) => void
}

interface Runtime {
  id: string
  client?: TelegramClient
  sync?: SessionSync
  /** The last probe of the client answered. */
  healthy: boolean
  revoked: boolean
  heldElsewhere: boolean
  pairing?: PairingFlow
  lastError?: string
  /** Signature of the last state sent to the webhook, to send each change once. */
  lastPublished?: string
  /** When the running client was first seen not answering. Cleared once it answers, and on dispose. */
  downSince?: number
  /** Connects in a row that failed since a probe last answered. Drives the back-off. */
  failures: number
  /** No new client is built before this (epoch ms). Unset: the next heartbeat may connect. */
  retryAt?: number
  /** A client being built. A second caller waits on it rather than building another. */
  connecting?: Promise<void>
  /** The heartbeat dropped a dead client; the next successful connect is logged. */
  rebuilding: boolean
}

interface SessionRow {
  id: string
  session_enc: string | null
  me_id: string | null
  me_username: string | null
  me_name: string | null
  me_phone: string | null
  revoked_at: Date | null
  webhook_url: string | null
  webhook_headers_enc: string | null
  update_pts: number | null
  update_qts: number | null
  update_date: number | null
  update_seq: number | null
  data_user_id: string | null
  dialogs_synced_at: Date | null
  backfill_days: number | null
}

const SESSION_COLUMNS = [
  'id', 'session_enc', 'me_id', 'me_username', 'me_name', 'me_phone', 'revoked_at', 'webhook_url',
  'webhook_headers_enc', 'update_pts', 'update_qts', 'update_date', 'update_seq', 'data_user_id',
  'dialogs_synced_at', 'backfill_days',
]

/** How long a QR flow may wait for a scan (and a password) before it is abandoned. */
const PAIRING_WINDOW_MS = 5 * 60_000
const HEARTBEAT_MS = 30_000
const PROBE_TIMEOUT_MS = 20_000
const DISPOSE_TIMEOUT_MS = 10_000
/**
 * How long `state` reuses a session's chat, message and backfill counts (#183,
 * #224). The message count reads the session's whole live-message index; on a
 * busy session it was the largest single source of reads on the database. Past
 * this the cached counts are still served while a read refreshes them in the
 * background. Five minutes, WhatsApp's figure.
 */
const COUNTS_TTL_MS = 5 * 60_000
/**
 * How long `state` waits for counts it has to read. Past it, `state` answers
 * with the last counts read, or none: a slow count must never fail, or hold up,
 * the status read (#224). The read itself carries on and fills the cache.
 */
const COUNTS_DEADLINE_MS = 2_000
/** A slow or failed count is logged at most this often per session. */
const COUNTS_LOG_INTERVAL_MS = 60_000
/**
 * A running client that has not answered for this long is dropped and built
 * again. Longer than teleproto's own retry budget (`connectionRetries: 5`, about
 * 50 s), so its reconnect gets the first go.
 */
const STALLED_AFTER_MS = 2 * 60_000
/** Back-off between failed connects of one session: 30 s, 1 min, 2 min … */
const RETRY_BASE_MS = 30_000
const RETRY_CAP_MS = 10 * 60_000

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * RPC errors that mean the auth key is dead for good. Matched on the error code
 * rather than on teleproto's error classes, which a library bump can rename.
 *
 * AUTH_KEY_DUPLICATED belongs here: Telegram invalidates a key it saw used from
 * two connections at once, which is what the session locks exist to prevent.
 */
const REVOKED = new Set([
  'AUTH_KEY_UNREGISTERED',
  'AUTH_KEY_DUPLICATED',
  'SESSION_REVOKED',
  'SESSION_EXPIRED',
  'USER_DEACTIVATED',
  'USER_DEACTIVATED_BAN',
])

/** Telegram's answers meaning "no such user or chat", as opposed to "you may not". */
const NOT_FOUND = new Set(['USERNAME_NOT_OCCUPIED', 'USERNAME_INVALID', 'PHONE_NOT_OCCUPIED'])

export class SessionManager {
  /** Media downloads running now; see `media`. */
  private mediaInFlight = 0
  /**
   * Telegram requests a cut-off download stopped waiting for but which have not
   * settled yet. Each keeps its session's one place (`mediaBySession`) until it
   * settles, so cancelling over and over cannot pile up live requests; they no
   * longer count against the bridge-wide limit, which one account's abandoned
   * requests must not be able to fill.
   */
  private mediaAbandoned = 0
  /** Downloads running now per session, so one account cannot hold every slot. */
  private readonly mediaBySession = new Map<string, number>()
  private readonly sql: Sql
  private readonly config: BridgeConfig
  private readonly locks: SessionLocks
  private readonly runtimes = new Map<string, Runtime>()
  /** Per-session counts for `state`. See `sessionCounts`. */
  private readonly counts = new Map<string, CountsEntry>()
  private heartbeat: NodeJS.Timeout | undefined
  private ticking = false
  private stopping = false

  constructor(sql: Sql, config: BridgeConfig) {
    this.sql = sql
    this.config = config
    this.locks = new SessionLocks(config.databaseUrl, ids => this.onLocksLost(ids))
  }

  async start(): Promise<void> {
    this.locks.start()
    await this.tick()
    this.heartbeat = setInterval(() => { void this.tick() }, HEARTBEAT_MS)
  }

  async shutdown(): Promise<void> {
    this.stopping = true
    clearInterval(this.heartbeat)
    for (const rt of this.runtimes.values()) {
      rt.pairing?.abort.abort()
      await this.dispose(rt)
    }
    await this.locks.close()
  }

  /**
   * The live sync queues of every session this process runs, for `/health`:
   * totals and the worst session, never ids, since the route is public. Which
   * session it is shows in the bridge's log, once a minute while it has a backlog.
   */
  load(): BridgeLoad {
    let pending = 0
    let maxPending = 0
    let oldest: number | undefined
    let dirtyChannels = 0
    let shedding = 0
    for (const rt of this.runtimes.values()) {
      const load = rt.sync?.load()
      if (!load) continue
      pending += load.pending
      maxPending = Math.max(maxPending, load.pending)
      dirtyChannels += load.dirtyChannels
      if (load.shedding) shedding++
      if (load.oldestAt) oldest = Math.min(oldest ?? Infinity, Date.parse(load.oldestAt))
    }
    return {
      pending,
      maxPending,
      oldestPendingSeconds: oldest === undefined ? 0 : Math.round((Date.now() - oldest) / 1000),
      sheddingSessions: shedding,
      dirtyChannels,
      heapUsedMb: heapMb(),
    }
  }

  // ── requests ───────────────────────────────────────────────────────────────

  async create(name: string): Promise<{ id: string, name: string, apiKey: string }> {
    const apiKey = mintKey('tgs_')
    try {
      const [row] = await this.sql<{ id: string }[]>`
        INSERT INTO sessions (name, api_key_hash) VALUES (${name}, ${hashKey(apiKey)}) RETURNING id`
      return { id: row!.id, name, apiKey }
    }
    catch (error) {
      if ((error as { code?: string }).code === '23505') {
        throw new HttpError(409, 'A session with that name already exists.')
      }
      throw error
    }
  }

  /** Whether `presented` is this session's key. Unknown ids answer false, like wrong keys. */
  async authorize(id: string, presented: string | undefined): Promise<boolean> {
    if (!presented || !UUID.test(id)) return false
    const [row] = await this.sql<{ api_key_hash: string }[]>`SELECT api_key_hash FROM sessions WHERE id = ${id}`
    return row !== undefined && digestsEqual(row.api_key_hash, hashKey(presented))
  }

  /**
   * The session's state, everything but the counts read now. Counts per
   * `counts`: `cached` (default) may be older than COUNTS_TTL_MS, `fresh` reads
   * them now, `skip` leaves them out — health checks never use them. Either way
   * a slow or failed count only leaves `stats` stale or absent (#224).
   */
  async state(id: string, options: { counts?: CountsMode } = {}): Promise<SessionState> {
    const mode = options.counts ?? 'cached'
    const [row, counts] = await Promise.all([
      this.row(id),
      mode === 'skip' ? undefined : this.sessionCounts(id, mode === 'fresh'),
    ])
    const rt = this.runtime(id)
    return describe(rt, row, this.config.telegram !== undefined, counts, this.backfillFor(row).days, this.config.backfill.includeBroadcast)
  }

  /**
   * The QR code for a pairing in progress. Never starts one and never asks
   * Telegram for a token: a client polling this cannot turn into a stream of
   * login attempts, which is the failure the WhatsApp QR poll has to be kept
   * away from by hand.
   */
  async qr(id: string): Promise<{ state: SessionState, qr?: PairingQr }> {
    // Polled every two seconds by the pairing screen, which shows no counts.
    const state = await this.state(id, { counts: 'skip' })
    return { state, qr: this.runtimes.get(id)?.pairing?.qr }
  }

  /**
   * Start a QR flow. Idempotent while one is already running.
   *
   * `backfillDays` caps how far back this session's backfill reaches (null = the
   * deployment's setting), and is stored on every call, so the cap that applies
   * is the one given when the account was linked. It lowers the deployment's
   * setting, never raises it — see `backfillFor`.
   */
  async pair(id: string, backfillDays: number | null): Promise<SessionState> {
    const row = await this.row(id)
    const rt = this.runtime(id)
    if (row.session_enc && !rt.pairing) {
      throw new HttpError(409, 'This session is already linked to a Telegram account. Log it out before pairing again.')
    }
    await this.sql`UPDATE sessions SET backfill_days = ${backfillDays}, updated_at = now() WHERE id = ${id}`
    if (rt.pairing) return await this.state(id)

    if (!(await this.locks.acquire(id))) {
      rt.heldElsewhere = true
      throw new HttpError(409, 'Another bridge process holds this session. Only one process may run a session at a time.')
    }
    rt.heldElsewhere = false
    // Re-checked after the await: two requests can both get past the first check.
    if (rt.pairing) return await this.state(id)

    const flow: PairingFlow = { abort: new AbortController(), phase: 'qr', passwordRejected: false }
    rt.pairing = flow
    rt.revoked = false
    rt.lastError = undefined

    const timer = setTimeout(() => flow.abort.abort(), PAIRING_WINDOW_MS)
    timer.unref()
    void this.runPairing(rt, flow).finally(() => clearTimeout(timer))

    this.publish(rt)
    return await this.state(id)
  }

  /**
   * Hand the two-step verification password to the pairing waiting for it.
   *
   * It passes straight through to Telegram's SRP check: never stored, never
   * logged, and not kept on the flow after it is handed over.
   */
  async submitPassword(id: string, password: string): Promise<SessionState> {
    await this.row(id)
    const flow = this.runtimes.get(id)?.pairing
    const submit = flow?.phase === 'password' ? flow.submit : undefined
    if (!flow || !submit) {
      throw new HttpError(409, 'This session is not waiting for a two-step verification password.')
    }
    flow.submit = undefined
    flow.passwordRejected = false
    submit(password)
    return await this.state(id)
  }

  /**
   * Unlink: log out on Telegram's side where possible, then forget the session
   * **and everything synced for it** — logging out is the owner saying this
   * account should no longer be reachable from here.
   *
   * Forgetting happens even if Telegram could not be reached. The alternative is
   * a session nobody can remove; what is left over is an entry in the account's
   * Telegram → Devices list, which the owner can terminate there.
   */
  async logout(id: string): Promise<SessionState> {
    const row = await this.row(id)
    const rt = this.runtime(id)
    rt.pairing?.abort.abort()

    if (row.session_enc) {
      if (!(await this.locks.acquire(id))) {
        rt.heldElsewhere = true
        throw new HttpError(409, 'Another bridge process holds this session. Log it out there.')
      }
      rt.heldElsewhere = false

      let saved: string | undefined
      if (!this.config.telegram) {
        // No credentials to reach Telegram with. What is left is an entry in the
        // account's Telegram → Devices, the same as any failed remote logout.
        console.error(`[sessions] ${id}: TELEGRAM_API_ID / TELEGRAM_API_HASH are not set, so it cannot be logged out on Telegram's side; forgetting it anyway`)
      }
      else {
        try {
          saved = rt.client ? undefined : this.openSession(id, row.session_enc)
        }
        catch {
          console.error(`[sessions] ${id}: the stored session could not be decrypted, so it cannot be logged out on Telegram's side; forgetting it anyway`)
        }
      }

      if (rt.client || saved !== undefined) {
        try {
          if (!rt.client) {
            rt.client = this.newClient(new sessions.StringSession(saved))
            await withTimeout(rt.client.connect(), PROBE_TIMEOUT_MS)
          }
          rt.sync?.stop()
          await withTimeout(rt.client.logOut(), PROBE_TIMEOUT_MS)
        }
        catch (error) {
          if (!isRevocation(error)) {
            console.error(`[sessions] ${id}: Telegram-side logout failed (${describeError(error)}); forgetting the session anyway`)
          }
        }
      }
    }

    await this.dispose(rt, { saveState: false })
    await new SyncStore(this.sql, id).wipe()
    this.counts.delete(id)
    await this.sql`
      UPDATE sessions
      SET session_enc = NULL, authorized_at = NULL, revoked_at = NULL,
          me_id = NULL, me_username = NULL, me_name = NULL, me_phone = NULL, updated_at = now()
      WHERE id = ${id}`
    rt.revoked = false
    rt.lastError = undefined
    await this.locks.release(id)
    this.publish(rt)
    return await this.state(id)
  }

  /**
   * Drop the client and connect again from the stored session. Answers at once;
   * the connection is made in the background and shows up in `state`.
   */
  async reconnect(id: string): Promise<SessionState> {
    const row = await this.row(id)
    const rt = this.runtime(id)
    if (!row.session_enc) {
      throw new HttpError(409, row.revoked_at
        ? 'Telegram no longer accepts this session. It has to be paired again.'
        : 'This session is not linked to a Telegram account.')
    }
    if (!(await this.locks.acquire(id))) {
      rt.heldElsewhere = true
      throw new HttpError(409, 'Another bridge process holds this session.')
    }
    rt.heldElsewhere = false

    // Whatever the heartbeat is connecting finishes first: two clients on one
    // auth key, even in one process, is what AUTH_KEY_DUPLICATED punishes.
    await rt.connecting?.catch(() => {})
    await this.dispose(rt)
    // Asked for by a person: no back-off.
    rt.retryAt = undefined
    // Reached by a request: a rejection here (lock or DB read failing) must be
    // logged, never left unhandled. The heartbeat retries.
    this.resume(rt, await this.row(id))
      .catch(error => console.error(`[sessions] ${id}: reconnect failed: ${describeError(error)}`))
      .finally(() => this.publish(rt))
    return await this.state(id)
  }

  /** Log out, then delete the row and everything synced for it. */
  async remove(id: string): Promise<void> {
    await this.row(id)
    try {
      await this.logout(id)
    }
    catch (error) {
      if (!(error instanceof HttpError)) throw error
      // Held by another process: it drops the client on its next heartbeat,
      // when it finds the row gone.
      console.error(`[sessions] ${id}: deleting without a Telegram-side logout: ${error.message}`)
    }
    await this.sql`DELETE FROM sessions WHERE id = ${id}`
    this.runtimes.delete(id)
    this.counts.delete(id)
  }

  async setWebhook(id: string, url: string | null, headers: Record<string, string>): Promise<void> {
    const previous = await this.row(id)
    const sealed = url && Object.keys(headers).length > 0
      ? seal(this.config.sealKey, JSON.stringify(headers), webhookContext(id))
      : null
    await this.sql`
      UPDATE sessions SET webhook_url = ${url}, webhook_headers_enc = ${sealed}, updated_at = now()
      WHERE id = ${id}`
    // A new destination gets the current state even if it has not changed. The
    // same destination does not: the app re-registers every hour, and a delivery
    // per re-registration would run a second health check beside its own sweep.
    if (previous.webhook_url === url) return
    const rt = this.runtime(id)
    rt.lastPublished = undefined
    this.publish(rt)
  }

  /** Synced chats, most recently active first. Served from the database; works while disconnected. */
  async chats(id: string, take: number, skip: number): Promise<{ chats: ChatListing[], hasMore: boolean }> {
    await this.row(id)
    return await new SyncStore(this.sql, id).listChats(take, skip)
  }

  /**
   * Find a chat by @username, t.me link or phone number.
   *
   * Resolving is not joining: a user found here is remembered (so a message can
   * be sent to them), but a chat row appears only once there are messages. A
   * phone number resolves only where that person's privacy settings allow it.
   */
  async resolve(id: string, query: string): Promise<{
    chatId: string
    type: string
    title: string | null
    username: string | null
    known: boolean
  }> {
    await this.row(id)
    const client = this.connectedClient(this.runtime(id))
    const target = parseResolveQuery(query)
    if (!target) throw new HttpError(400, 'Expected an @username, a t.me link, or a phone number.')

    let result: Api.contacts.ResolvedPeer
    try {
      result = await client.invoke('username' in target
        ? new Api.contacts.ResolveUsername({ username: target.username })
        : new Api.contacts.ResolvePhone({ phone: target.phone }))
    }
    catch (error) {
      throw toHttpError(error)
    }

    const store = new SyncStore(this.sql, id)
    const entities = [...result.users, ...result.chats]
    await store.upsertUsers(usersOf(entities))

    const chatId = markedId(result.peer)
    const row = chatRow(entities.find(entity => entityId(entity) === chatId))
    if (row) await store.refreshKnownChats([row])
    const known = await store.chat(chatId)

    return {
      chatId,
      type: row?.type ?? known?.type ?? 'private',
      title: row?.title ?? known?.title ?? null,
      username: row?.username ?? known?.username ?? null,
      known: known !== undefined,
    }
  }

  /**
   * Fetch up to another `TELEGRAM_BACKFILL_MAX_PER_CHAT` older messages for one
   * chat whose history stopped at that count. Stored, then picked up by the
   * session's backfill in its usual order and at its usual pace — no Telegram
   * request is made here, so it works while disconnected and resumes on connect.
   *
   * With `channel`, also a broadcast channel whose history was skipped
   * (`TELEGRAM_BACKFILL_BROADCAST` off): the owner opted in to this one channel,
   * and it is fetched like any other chat from then on.
   *
   * The day limit is untouched: a chat that reaches it stops there (`days`)
   * however much more it was given. Refusals carry a `code` the app branches on:
   * `chat_unknown`, `backfill_not_stopped` (still fetching, or stopped for a
   * reason more messages cannot lift — `stopped` says which).
   */
  async extendBackfill(id: string, request: { chatId: string, channel: boolean }): Promise<{ chatId: string, count: number, limit: number }> {
    const { chatId, channel } = request
    await this.row(id)
    const more = this.config.backfill.maxPerChat
    const result = await new SyncStore(this.sql, id).extendBackfill(chatId, more, channel)
    if (!result) throw new HttpError(404, 'This chat is not synced for this account.', 'chat_unknown')
    if (!result.extended) {
      throw new HttpError(409, extendRefusal(result.stopped), 'backfill_not_stopped')
    }
    this.runtimes.get(id)?.sync?.wakeBackfill()
    return { chatId, count: result.count, limit: result.limit ?? result.count + more }
  }

  /**
   * Send plain text. Formatting is **never** parsed: text written by a model goes
   * out exactly as written, not reinterpreted as Markdown.
   */
  async send(id: string, chatId: string, text: string): Promise<{ chatId: string, messageId: number, date: string }> {
    return this.sendTo(id, chatId, (client, peer) => client.sendMessage(peer, { message: text, parseMode: false }))
  }

  /**
   * One photo with an optional caption. The bytes were checked by the app
   * (JPEG or PNG, size-capped); the file name's extension is what makes
   * teleproto upload it as a photo rather than a document (`utils.isImage`).
   * The caption is never parsed for formatting, like a text send.
   */
  async sendPhoto(
    id: string,
    chatId: string,
    image: Buffer,
    mimeType: 'image/jpeg' | 'image/png',
    caption: string,
  ): Promise<{ chatId: string, messageId: number, date: string }> {
    const name = mimeType === 'image/png' ? 'image.png' : 'image.jpg'
    return this.sendTo(id, chatId, (client, peer) => client.sendFile(peer, {
      file: new teleproto.uploads.CustomFile(name, image.length, '', image),
      caption,
      parseMode: false,
      forceDocument: false,
    }))
  }

  /**
   * One file sent as a document (PDF, Office, plain text): `forceDocument`, so
   * teleproto never turns it into a photo or sticker whatever its name. The
   * bytes and name were checked by the app; the name is what recipients see,
   * and teleproto derives the MIME type from its extension (sendFile takes no
   * type), which the app forced to match the bytes. The caption is never
   * parsed for formatting.
   */
  async sendDocument(
    id: string,
    chatId: string,
    file: Buffer,
    fileName: string,
    caption: string,
  ): Promise<{ chatId: string, messageId: number, date: string }> {
    return this.sendTo(id, chatId, (client, peer) => client.sendFile(peer, {
      file: new teleproto.uploads.CustomFile(fileName, file.length, '', file),
      caption,
      parseMode: false,
      forceDocument: true,
      attributes: [new Api.DocumentAttributeFilename({ fileName })],
    }))
  }

  /**
   * One native poll. A quiz carries its correct answer in
   * `InputMediaPoll.correctAnswers` (0-based indexes), which is what makes
   * Telegram reveal it once a voter answers; `solution` is the explanation
   * shown on a wrong answer. Text is never parsed for formatting, like a
   * text send. teleproto's `sendPoll` builds that media and sends it.
   */
  async sendPoll(
    id: string,
    chatId: string,
    poll: SendPollInput,
  ): Promise<{ chatId: string, messageId: number, date: string }> {
    return this.sendTo(id, chatId, (client, peer) => client.sendPoll(peer, {
      question: poll.question,
      answers: poll.options,
      quiz: poll.type === 'quiz',
      correctAnswers: poll.correctOptionIndex === undefined ? undefined : [poll.correctOptionIndex],
      solution: poll.explanation,
      publicVoters: !poll.isAnonymous,
      multipleChoice: poll.allowsMultipleAnswers,
      parseMode: false,
    }))
  }

  /** Resolve a known chat to a peer, run one send, store the sent message. */
  private async sendTo(
    id: string,
    chatId: string,
    sendWith: (client: TelegramClient, peer: Api.TypeInputPeer) => Promise<Api.Message>,
  ): Promise<{ chatId: string, messageId: number, date: string }> {
    await this.row(id)
    const rt = this.runtime(id)
    const client = this.connectedClient(rt)
    const store = new SyncStore(this.sql, id)

    const { chat, peer } = await peerFor(store, chatId)
    if (chat?.migrated_to) {
      throw new HttpError(409, `This group was upgraded to a supergroup. Send to ${chat.migrated_to} instead.`)
    }

    let message: Api.Message
    try {
      message = await sendWith(client, peer)
    }
    catch (error) {
      throw toHttpError(error)
    }
    await rt.sync?.saveMessages([message])
    return { chatId, messageId: message.id, date: new Date(message.date * 1000).toISOString() }
  }

  /**
   * Stream the file one message carries, chunk by chunk, straight to the caller.
   * Nothing is written to disk or to the database, and the file is never held
   * whole: only the chunk in flight is in memory.
   *
   * The message is fetched **through the chat** and then checked to belong to
   * it: private chats and basic groups share one message-id counter per
   * account, so an id alone could name a message in another chat. A file over
   * `maxBytes` is refused from its reported size before anything is sent (413,
   * with the size), and cut off if the bytes pass it anyway.
   *
   * One signal bounds the whole operation from entry: the caller disconnecting
   * (already, or later), the deadline, or the cap. The download slot is held
   * until the stream ends or is cut off.
   */
  async media(id: string, chatId: string, messageId: number, maxBytes: number, signal: AbortSignal): Promise<{
    headers: Record<string, string>
    chunks: AsyncIterable<Buffer>
    signal: AbortSignal
  }> {
    // A download holds a Telegram connection's attention for its duration, in a
    // process every linked account shares: a few at a time, the rest refused.
    // Only live downloads count here. A request abandoned mid-download holds
    // its own session's place until it settles (`holdAbandoned`), but not the
    // bridge-wide one: otherwise a couple of accounts that keep cancelling
    // could block media for every account for up to ten minutes.
    if (this.mediaInFlight >= this.config.mediaDownloads) {
      throw new HttpError(429, 'Too many file downloads are in progress on the bridge. Try again in a few seconds.')
    }
    if ((this.mediaBySession.get(id) ?? 0) >= MEDIA_DOWNLOADS_PER_SESSION) {
      throw new HttpError(429, 'Another file download for this account is still in progress (a cancelled one may still be finishing). Try again shortly.')
    }
    this.mediaInFlight++
    this.mediaBySession.set(id, (this.mediaBySession.get(id) ?? 0) + 1)
    let released = false
    const release = () => {
      if (released) return
      released = true
      this.mediaInFlight--
      this.leaveSession(id)
    }
    let handedOff = false
    try {
      const overCap = new AbortController()
      const stop = AbortSignal.any([signal, AbortSignal.timeout(MEDIA_DOWNLOAD_DEADLINE_MS), overCap.signal])
      const stopped = () => overCap.signal.aborted
        ? new HttpError(413, `This file is over the ${formatBytes(maxBytes)} this connector fetches.`)
        : new HttpError(504, 'Downloading the file from Telegram took too long, or the caller went away.')
      const { client, message, info, refetch } = await this.locateMedia(id, chatId, messageId, maxBytes, stop, stopped)
      const abandon = (work: Promise<unknown>) => this.holdAbandoned(id, work, client)
      const located = downloadLocationOf(message)
      if (!located) throw new HttpError(422, 'This message carries no downloadable file.')

      const headers: Record<string, string> = {
        'content-type': info.mimeType,
        'x-media-type': info.mediaType,
        ...(info.fileName && { 'x-media-file-name': encodeURIComponent((info.fileName as string & { toWellFormed(): string }).toWellFormed()) }),
        ...(info.size !== undefined && { 'x-media-size': String(info.size) }),
      }
      const chunks = (async function* () {
        let sent = 0
        // teleproto checks `signal` only between chunk requests and gives a
        // chunk request no timeout of its own; one stalled request would
        // outlive the deadline and the caller. So every wait for a chunk is
        // bounded by `stop` too: on abort this stream ends at once, and the
        // request it stops waiting for keeps a place in the download limit
        // until it settles (`holdAbandoned`).
        let iterator: AsyncIterator<Buffer> | undefined
        let location = located
        // One refetch per download (#365): Telegram answers FILE_REFERENCE_*
        // when the reference in hand has gone stale — official clients fetch
        // the message again and retry. Only before any byte went out: a retry
        // after that would restart a stream the caller already holds part of.
        let refetched = false
        try {
          for (;;) {
            // Made inside the try, so even a synchronous failure here gives the slot back.
            iterator = client.iterDownload(location.location, { dcId: location.dcId, signal: stop, requestSize: 512 * 1024 })[Symbol.asyncIterator]()
            try {
              for (;;) {
                // Never start another Telegram request for a caller already gone.
                if (stop.aborted) throw stopped()
                const step = await untilAborted(iterator.next(), stop, stopped, abandon)
                if (step.done) break
                sent += step.value.length
                if (sent > maxBytes) {
                  overCap.abort()
                  throw stopped()
                }
                // Past an exact size is as wrong as short of it, and must fail
                // before the extra bytes go out, not after.
                if (info.size !== undefined && sent > info.size) {
                  throw new HttpError(502, 'Telegram sent more than the file\'s size.')
                }
                yield step.value
              }
              break
            }
            catch (error) {
              if (refetched || sent > 0 || stop.aborted || !isFileReferenceError(error)) throw error
              refetched = true
              iterator.return?.(undefined).catch(() => {})
              const fresh = downloadLocationOf(await refetch())
              if (!fresh) throw new HttpError(422, 'This message carries no downloadable file.')
              location = fresh
            }
          }
          // teleproto's loop may simply stop on an aborted signal rather than
          // throw: a stream cut short must never end as if the file were whole.
          if (stop.aborted) throw stopped()
          // Nor may a short read: teleproto takes any short chunk as the end of
          // the file. A document's size, and a photo size's, is exact: hold it to it.
          if (info.size !== undefined && sent !== info.size) {
            throw new HttpError(502, 'Telegram ended the file early.')
          }
        }
        catch (error) {
          if (stop.aborted) throw stopped()
          throw error instanceof HttpError ? error : toHttpError(error)
        }
        finally {
          release()
          // Not awaited: it queues behind a request that may still be pending.
          iterator?.return?.(undefined).catch(() => {})
        }
      })()
      handedOff = true
      return { headers, chunks, signal: stop }
    }
    finally {
      if (!handedOff) release()
    }
  }

  /**
   * Keep a place in the download limit for work nobody waits for any more,
   * until it settles — so repeated cancels cannot pile up live requests. The
   * account's own place is kept too, so cancelling cannot let one account hold
   * every slot. The place is only ever given back by the work settling, never
   * on a timer: releasing it while the work runs is the pile-up this prevents.
   *
   * A Telegram request (`telegram`, given the client it was made on) normally
   * settles: teleproto ends every pending request with Telegram's answer, or,
   * when the connection drops, rejects it (reconnect failed) or sends it again
   * (reconnected) to be answered then. One Telegram leaves unanswered on a
   * connection that stays up gets a **hard ceiling on its life**:
   * - logged after `MEDIA_ABANDONED_WARN_MS`;
   * - after `MEDIA_ABANDONED_CEILING_MS`, the client it was made on is torn
   *   down — through `reconnect` while the session still runs it (state saved,
   *   session resumed), or directly when it does not or that path fails before
   *   reaching it (a lock or database read): teleproto's `disconnect` closes
   *   every sender of the client and rejects their pending requests, which
   *   settles this one and gives the place back;
   * - still pending `MEDIA_ABANDONED_TEARDOWN_GRACE_MS` after that, it is
   *   logged as an error and keeps its place: the bridge fails closed rather
   *   than lose count of a live request (a restart clears it).
   * Other work (a database read while locating the message) is only logged:
   * reconnecting Telegram cannot end it, and the database's own timeouts do.
   */
  private holdAbandoned(sessionId: string, work: Promise<unknown>, telegram?: TelegramClient): void {
    this.mediaAbandoned++
    this.mediaBySession.set(sessionId, (this.mediaBySession.get(sessionId) ?? 0) + 1)
    const timers: NodeJS.Timeout[] = []
    const after = (ms: number, run: () => void) => {
      const timer = setTimeout(run, ms)
      timer.unref?.()
      timers.push(timer)
    }
    let held = true
    const free = () => {
      if (!held) return
      held = false
      for (const timer of timers) clearTimeout(timer)
      this.mediaAbandoned--
      this.leaveSession(sessionId)
    }
    after(MEDIA_ABANDONED_WARN_MS, () => {
      console.warn(`[media] ${sessionId}: an abandoned download ${telegram ? 'request to Telegram' : 'step'} has been pending for ${MEDIA_ABANDONED_WARN_MS / 1000}s; it keeps its place in the download limit until it settles`)
    })
    if (telegram) {
      after(MEDIA_ABANDONED_CEILING_MS, () => {
        console.error(`[media] ${sessionId}: an abandoned Telegram download request is still unanswered after ${MEDIA_ABANDONED_CEILING_MS / 60_000} min; tearing down its client to end it`)
        this.endClientRequests(sessionId, telegram, () => held)
          .catch(error => console.error(`[media] ${sessionId}: ending an unanswered download request failed: ${describeError(error)}`))
          // Counted from when the teardown attempt is over, however long it took.
          .finally(() => {
            if (!held) return
            after(MEDIA_ABANDONED_TEARDOWN_GRACE_MS, () => {
              if (held) console.error(`[media] ${sessionId}: an abandoned Telegram download request is still pending after its client was torn down; it keeps its place in the download limit (restart the bridge to clear it)`)
            })
          })
      })
    }
    work.then(free, free)
  }

  /**
   * Tear down `client`, which rejects every request pending on it. While the
   * session still runs it, through `reconnect` first, so state is saved and the
   * session comes back — but given only `MEDIA_TEARDOWN_RECONNECT_MS`, since
   * that path waits on a lock, database reads and any connect in progress, any
   * of which can stall. Then, while the request is still pending (`stillHeld`),
   * `client.disconnect()` directly, whatever `reconnect` did: it needs no
   * database, closes every sender of the client (other data centres' too, which
   * a dispose that timed out may have left), and is safe to repeat. A
   * `reconnect` still running carries on and resumes the session.
   */
  private async endClientRequests(sessionId: string, client: TelegramClient, stillHeld: () => boolean): Promise<void> {
    if (this.runtimes.get(sessionId)?.client === client) {
      let timer: NodeJS.Timeout | undefined
      const outcome = await Promise.race([
        this.reconnect(sessionId).then(() => 'reconnected' as const, (error: unknown) => {
          console.error(`[media] ${sessionId}: reconnect to end an unanswered download request failed: ${describeError(error)}`)
          return 'failed' as const
        }),
        new Promise<'slow'>((resolve) => {
          timer = setTimeout(() => resolve('slow'), MEDIA_TEARDOWN_RECONNECT_MS)
          timer.unref?.()
        }),
      ])
      clearTimeout(timer)
      if (outcome === 'slow') console.error(`[media] ${sessionId}: reconnect to end an unanswered download request is taking over ${MEDIA_TEARDOWN_RECONNECT_MS / 1000}s; disconnecting the client directly`)
    }
    if (stillHeld()) {
      // Bounded like `destroyClient`, so a hung disconnect still lets the
      // caller arm its "still pending after teardown" log.
      await withTimeout(client.disconnect(), DISPOSE_TIMEOUT_MS)
        .catch(error => console.error(`[media] ${sessionId}: disconnecting the client failed: ${describeError(error)}`))
    }
  }

  private leaveSession(sessionId: string): void {
    const left = (this.mediaBySession.get(sessionId) ?? 1) - 1
    if (left > 0) this.mediaBySession.set(sessionId, left)
    else this.mediaBySession.delete(sessionId)
  }

  /** The message and its media, found through the chat, every await bounded by `stop`. */
  private async locateMedia(
    id: string,
    chatId: string,
    messageId: number,
    maxBytes: number,
    stop: AbortSignal,
    stopped: () => Error,
  ): Promise<{ client: TelegramClient, message: Api.Message, info: MediaInfo, refetch: () => Promise<Api.Message> }> {
    // A database read only holds its place; a Telegram request also gets the
    // ceiling that tears its client down (`holdAbandoned`).
    const bounded = <T>(work: Promise<T>): Promise<T> => untilAborted(work, stop, stopped, w => this.holdAbandoned(id, w))

    await bounded(this.row(id))
    const rt = this.runtime(id)
    const client = this.connectedClient(rt)
    const store = new SyncStore(this.sql, id)
    const boundedTelegram = <T>(work: Promise<T>): Promise<T> => untilAborted(work, stop, stopped, w => this.holdAbandoned(id, w, client))

    const { peer } = await peerFor(store, chatId, bounded)

    // Fetched through the chat's peer and refused unless it is that chat's:
    // private chats and basic groups share one message-id counter per account.
    const fetchMessage = async (): Promise<Api.Message> => {
      let found: Api.Message | undefined
      try {
        const [first] = await boundedTelegram(client.getMessages(peer, { ids: [messageId] }))
        found = first instanceof Api.Message ? first : undefined
      }
      catch (error) {
        if (error instanceof HttpError) throw error
        throw toHttpError(error)
      }
      if (!found || markedId(found.peerId) !== chatId) {
        throw new HttpError(404, 'No message with this id in this chat.', 'message_not_found')
      }
      return found
    }
    const message = await fetchMessage()

    const info = mediaInfoOf(message.media)
    if (!info) {
      throw new HttpError(422, 'This message carries no downloadable file (self-destructing media is not downloadable).')
    }
    if (info.size !== undefined && info.size > maxBytes) {
      throw new HttpError(413, `This file is ${formatBytes(info.size)}, over the ${formatBytes(maxBytes)} this connector fetches.`, undefined, { size: info.size })
    }
    if (stop.aborted) throw stopped()
    return { client, message, info, refetch: fetchMessage }
  }

  // ── lifecycle ──────────────────────────────────────────────────────────────

  private async runPairing(rt: Runtime, flow: PairingFlow): Promise<void> {
    const session = new sessions.StringSession('')
    const client = this.newClient(session)
    const { signal } = flow.abort

    try {
      await client.connect()
      const user = await client.signInUserWithQrCode(
        this.credentials(),
        {
          abortSignal: signal,
          qrCode: async ({ token, expires }) => {
            const url = `tg://login?token=${token.toString('base64url')}`
            flow.qr = {
              url,
              dataUrl: await QRCode.toDataURL(url, { errorCorrectionLevel: 'M', margin: 1, width: 320 }),
              expiresAt: new Date(expires * 1000).toISOString(),
            }
            flow.phase = 'qr'
          },
          password: hint => new Promise<string>((resolve, reject) => {
            if (signal.aborted) return reject(abortError())
            flow.phase = 'password'
            flow.qr = undefined
            flow.hint = hint || undefined
            flow.submit = resolve
            signal.addEventListener('abort', () => reject(abortError()), { once: true })
            this.publish(rt)
          }),
          // Called for failures inside the password step. A wrong password is
          // retried (teleproto asks for it again); anything else ends the flow.
          onError: async (error) => {
            if (describeError(error) === 'PASSWORD_HASH_INVALID') {
              flow.passwordRejected = true
              return false
            }
            return true
          },
        },
      )
      if (signal.aborted) throw abortError()

      await this.sql`
        UPDATE sessions
        SET session_enc = ${seal(this.config.sealKey, session.save(), sessionContext(rt.id))},
            authorized_at = now(), revoked_at = NULL, updated_at = now()
        WHERE id = ${rt.id}`
      const meId = await this.recordMe(rt.id, user)
      await this.claimData(rt.id, meId)

      const linked = await this.findRow(rt.id)
      const sync = new SessionSync(client, this.sql, rt.id, meId, this.backfillFor(linked ?? { backfill_days: null }))
      sync.attach()
      rt.client = client
      rt.sync = sync
      rt.healthy = true
      rt.revoked = false
      rt.lastError = undefined
      clearRetry(rt)
      // Counts read before the link (0 / 0, from the dashboard shown while the
      // connection sat unlinked) would otherwise be served for COUNTS_TTL_MS
      // while sync fills the tables (#363). The next `state` waits for a read.
      this.counts.delete(rt.id)
      console.info(`[sessions] ${rt.id}: linked`)
      void sync.start()
    }
    catch (error) {
      await destroyClient(client)
      rt.lastError = signal.aborted
        ? 'Pairing was not completed in time, or was cancelled. Start it again to get a new QR code.'
        : describeError(error)
      if (!signal.aborted) console.error(`[sessions] ${rt.id}: pairing failed: ${rt.lastError}`)
      await this.locks.release(rt.id)
    }
    finally {
      rt.pairing = undefined
      this.publish(rt)
    }
  }

  /**
   * Connect a linked session from its stored string, and resume syncing it.
   * One build per session at a time: a caller arriving while one runs waits on it.
   */
  private resume(rt: Runtime, row: SessionRow): Promise<void> {
    rt.connecting ??= this.connectClient(rt, row).finally(() => { rt.connecting = undefined })
    return rt.connecting
  }

  private async connectClient(rt: Runtime, row: SessionRow): Promise<void> {
    if (rt.client || rt.pairing || !row.session_enc || this.stopping) return
    // Linked earlier, and the credentials have since been removed. Nothing to
    // connect with; `describe` reports it as closed, with the reason.
    if (!this.config.telegram) return
    // Backing off after failed connects (see `scheduleRetry`).
    if (rt.retryAt !== undefined && Date.now() < rt.retryAt) return
    // The lock is checked on every connect, so a session another process has
    // taken meanwhile is never connected twice.
    if (!(await this.locks.acquire(rt.id))) {
      rt.heldElsewhere = true
      return
    }
    rt.heldElsewhere = false
    // Re-checked after the await.
    if (rt.client || rt.pairing || this.stopping) return

    let saved: string
    try {
      saved = this.openSession(rt.id, row.session_enc)
    }
    catch {
      rt.lastError = 'The stored session could not be decrypted. Has TELEGRAM_SESSION_ENCRYPTION_KEY changed?'
      console.error(`[sessions] ${rt.id}: ${rt.lastError}`)
      return
    }

    const client = this.newClient(new sessions.StringSession(saved))
    // Seeded before connect: teleproto fetches a fresh state on connect only when
    // it has none, and a fresh state would skip everything missed while down.
    if (row.update_pts !== null && row.update_qts !== null && row.update_date !== null && row.update_seq !== null) {
      client.updateManager.refreshFromState({
        pts: row.update_pts,
        qts: row.update_qts,
        date: row.update_date,
        seq: row.update_seq,
      })
    }
    // Attached before connect, so the catch-up difference has somewhere to go.
    const sync = new SessionSync(client, this.sql, rt.id, row.me_id, this.backfillFor(row))
    sync.attach()
    rt.client = client
    rt.sync = sync

    try {
      await withTimeout(client.connect(), PROBE_TIMEOUT_MS)
      const me = await withTimeout(client.getMe(), PROBE_TIMEOUT_MS)
      rt.healthy = true
      rt.lastError = undefined
      if (rt.rebuilding || rt.failures > 0) console.info(`[sessions] ${rt.id}: connected again`)
      rt.rebuilding = false
      await this.recordMe(rt.id, me)
      void sync.start()
    }
    catch (error) {
      if (isRevocation(error)) {
        await this.markRevoked(rt, error)
        return
      }
      // Transient. Drop the client but keep the lock: a later heartbeat tries
      // again, and this process is still the one entitled to.
      rt.lastError = describeError(error)
      const delay = scheduleRetry(rt)
      console.error(`[sessions] ${rt.id}: could not connect: ${rt.lastError}; next attempt in ${Math.round(delay / 1000)}s`)
      await this.dispose(rt, { saveState: false })
    }
  }

  private async probe(rt: Runtime): Promise<void> {
    const client = rt.client
    if (!client || rt.pairing) return
    try {
      await withTimeout(client.invoke(new Api.updates.GetState()), PROBE_TIMEOUT_MS)
      rt.healthy = true
      rt.lastError = undefined
      clearRetry(rt)
      await this.saveUpdateState(rt)
    }
    catch (error) {
      if (isRevocation(error)) return await this.markRevoked(rt, error)
      rt.healthy = false
      rt.lastError = describeError(error)
    }
  }

  /**
   * Whether the running client is past saving: teleproto gave up reconnecting it
   * (its sender is `dead`, and stays so — teleproto never tries again), or it has
   * not answered for STALLED_AFTER_MS. Called after `probe`, which has already
   * routed a revocation to `markRevoked`; a revoked session never gets here.
   */
  private stalled(rt: Runtime): boolean {
    const client = rt.client
    if (!client || rt.pairing) return false
    if (rt.healthy && client.connected) {
      rt.downSince = undefined
      return false
    }
    rt.downSince ??= Date.now()
    return client._sender?.lifecycle === 'dead' || Date.now() - rt.downSince >= STALLED_AFTER_MS
  }

  /**
   * Drop a client that stopped reconnecting and build a new one. Without this a
   * network drop longer than teleproto's retry budget left the session offline
   * until a restart (#187): the heartbeat probed the dead client for ever.
   */
  private async rebuild(rt: Runtime): Promise<void> {
    console.error(`[sessions] ${rt.id}: client stopped reconnecting (${rt.lastError ?? 'not connected'}); rebuilding`)
    rt.rebuilding = true
    // Saves the update state first, so catch-up resumes from there, and finishes
    // destroying the old client before `resume` builds the next one.
    await this.dispose(rt)
    // Read again: the row the heartbeat started with holds the state from before
    // `dispose` saved it. A failed read leaves no client, which the next
    // heartbeat connects from its own read.
    const row = await this.findRow(rt.id).catch(() => undefined)
    if (row) await this.resume(rt, row)
  }

  private async markRevoked(rt: Runtime, error: unknown): Promise<void> {
    const reason = describeError(error)
    console.error(`[sessions] ${rt.id}: Telegram no longer accepts this session (${reason}); it must be paired again`)
    clearRetry(rt)
    await this.dispose(rt, { saveState: false })
    await this.sql`UPDATE sessions SET session_enc = NULL, revoked_at = now(), updated_at = now() WHERE id = ${rt.id}`
    rt.revoked = true
    rt.lastError = reason
    await this.locks.release(rt.id)
    this.publish(rt)
  }

  /**
   * The heartbeat: converge what this process runs on what the table says.
   * Connects linked sessions it does not run yet (including ones another process
   * released), probes the ones it does, and drops clients whose row went away.
   */
  private async tick(): Promise<void> {
    if (this.ticking || this.stopping) return
    this.ticking = true
    try {
      const rows = await this.sql<SessionRow[]>`SELECT ${this.sql(SESSION_COLUMNS)} FROM sessions`
      const byId = new Map(rows.map(row => [row.id, row]))

      for (const rt of [...this.runtimes.values()]) {
        const row = byId.get(rt.id)
        if (row?.session_enc || rt.pairing) continue
        // Deleted, or logged out by another process.
        if (rt.client) await this.dispose(rt, { saveState: false })
        await this.locks.release(rt.id)
        if (!row) this.runtimes.delete(rt.id)
      }

      for (const row of rows) {
        const rt = this.runtime(row.id)
        if (row.revoked_at) rt.revoked = true
        if (rt.client) {
          await this.probe(rt)
          if (this.stalled(rt)) await this.rebuild(rt)
        }
        else await this.resume(rt, row)
        this.publish(rt)
      }
    }
    catch (error) {
      console.error(`[sessions] heartbeat failed: ${describeError(error)}`)
    }
    finally {
      this.ticking = false
    }
  }

  private onLocksLost(ids: string[]): void {
    for (const id of ids) {
      const rt = this.runtimes.get(id)
      if (!rt) continue
      console.error(`[sessions] ${id}: lost its session lock; disconnecting until it is taken again`)
      rt.pairing?.abort.abort()
      void this.dispose(rt).then(() => this.publish(rt))
    }
  }

  // ── helpers ────────────────────────────────────────────────────────────────

  private runtime(id: string): Runtime {
    let rt = this.runtimes.get(id)
    if (!rt) {
      rt = { id, healthy: false, revoked: false, heldElsewhere: false, failures: 0, rebuilding: false }
      this.runtimes.set(id, rt)
    }
    return rt
  }

  private async row(id: string): Promise<SessionRow> {
    const row = await this.findRow(id)
    if (!row) throw new HttpError(404, 'No such session.', 'session_unknown')
    return row
  }

  private async findRow(id: string): Promise<SessionRow | undefined> {
    if (!UUID.test(id)) return undefined
    return (await this.sql<SessionRow[]>`SELECT ${this.sql(SESSION_COLUMNS)} FROM sessions WHERE id = ${id}`)[0]
  }

  private connectedClient(rt: Runtime): TelegramClient {
    if (!rt.client?.connected || !rt.healthy) {
      throw new HttpError(409, 'This session is not connected to Telegram right now.')
    }
    return rt.client
  }

  private openSession(id: string, sealed: string): string {
    return unseal(this.config.sealKey, sealed, sessionContext(id))
  }

  /**
   * Telegram's app credentials, or the not-configured refusal. The HTTP layer
   * already refuses the routes that would get here; this is what stops any other
   * path building a client without them.
   */
  private credentials(): { apiId: number, apiHash: string } {
    if (!this.config.telegram) throw telegramNotConfigured()
    return this.config.telegram
  }

  private newClient(session: sessions.StringSession): TelegramClient {
    const logger = new Logger('warn' as LogLevel)
    logger.handler = (record) => {
      const level = String(record.level)
      if (level !== 'error' && level !== 'warn') return
      const message = String(record.message)
      // teleproto's own polls (channel differences, every minute per channel)
      // failing on a disconnected client: the consequence, not the news. The
      // heartbeat reports the disconnection once and rebuilds the client.
      if (message.includes('Cannot send requests while disconnected')) return
      console.error(`[teleproto] ${level}: ${message.slice(0, 300)}`)
    }
    const { apiId, apiHash } = this.credentials()
    return new TelegramClient(session, apiId, apiHash, {
      connectionRetries: 5,
      autoReconnect: true,
      floodSleepThreshold: 60,
      testServers: this.config.testServers,
      baseLogger: logger,
      deviceModel: 'Automata MCP',
      systemVersion: 'bridge',
      appVersion: '1.0',
    })
  }

  /**
   * Stop syncing and drop the client. The update state is saved first by default,
   * so the next connect catches up from here rather than from the last heartbeat.
   */
  private async dispose(rt: Runtime, options: { saveState?: boolean } = {}): Promise<void> {
    const client = rt.client
    const sync = rt.sync
    if (options.saveState !== false) await this.saveUpdateState(rt)
    rt.client = undefined
    rt.sync = undefined
    rt.healthy = false
    rt.downSince = undefined
    sync?.stop()
    if (client) await destroyClient(client)
  }

  /**
   * Chats, live messages and chats still backfilling, for `state`.
   *
   * Within COUNTS_TTL_MS the last read is served. Past it the last read is
   * still served, and a read starts in the background (stale-while-revalidate).
   * With nothing read yet, or `fresh`, the caller waits for a read — at most
   * COUNTS_DEADLINE_MS, then gets the last read or nothing. One read per
   * session at a time, shared by every caller; a failed read is logged (at most
   * once a minute) and keeps the last good one. Dropped wherever synced data
   * is wiped, so a logout never reports the previous account's numbers — a
   * read still running then writes into the dropped entry, not the new one —
   * and when linking completes, so pre-link zeros are not served while sync
   * fills the tables (#363).
   *
   * The message count is an index-only scan on `messages_live_by_session`
   * (migration 0003) while the visibility map is current (#208); before it,
   * every call read each of the session's rows.
   */
  private async sessionCounts(id: string, fresh: boolean): Promise<ReadCounts | undefined> {
    let entry = this.counts.get(id)
    if (!entry) {
      entry = {}
      this.counts.set(id, entry)
    }
    const last = entry.last
    if (!fresh && last && Date.now() - last.at < COUNTS_TTL_MS) return last

    const read = this.readCounts(id, entry)
    if (!fresh && last) return last

    // `readCounts` never rejects, so a rejection here is the deadline.
    const answer = await withTimeout(read, COUNTS_DEADLINE_MS).catch(() => 'slow' as const)
    if (answer === 'slow') {
      this.logCounts(id, entry, `counts took longer than ${COUNTS_DEADLINE_MS} ms; answering ${entry.last ? 'with older ones' : 'without them'}`)
      return entry.last
    }
    return answer ?? entry.last
  }

  /** Start a count read for `entry`, or join the one running. */
  private readCounts(id: string, entry: CountsEntry): Promise<ReadCounts | undefined> {
    if (entry.pending) return entry.pending
    const at = Date.now()
    const pending: Promise<ReadCounts | undefined> = this.sql<{ chats: string, messages: string, pending: string }[]>`
      SELECT (SELECT count(*) FROM chats WHERE session_id = ${id}) AS chats,
             (SELECT count(*) FROM messages WHERE session_id = ${id} AND deleted_at IS NULL) AS messages,
             (SELECT count(*) FROM chats WHERE session_id = ${id} AND backfill_stopped IS NULL) AS pending`
      .then(([row]) => {
        const read: ReadCounts = {
          at,
          value: {
            chats: Number(row?.chats ?? 0),
            messages: Number(row?.messages ?? 0),
            pending: Number(row?.pending ?? 0),
          },
        }
        entry.last = read
        return read
      })
      .catch((error: unknown) => {
        this.logCounts(id, entry, `could not read counts: ${describeError(error)}`)
        return undefined
      })
      .finally(() => {
        if (entry.pending === pending) entry.pending = undefined
      })
    entry.pending = pending
    return pending
  }

  private logCounts(id: string, entry: CountsEntry, message: string): void {
    const now = Date.now()
    if (entry.loggedAt !== undefined && now - entry.loggedAt < COUNTS_LOG_INTERVAL_MS) return
    entry.loggedAt = now
    console.warn(`[sessions] ${id}: ${message}`)
  }

  private async saveUpdateState(rt: Runtime): Promise<void> {
    const state = rt.sync?.updateState()
    if (!state) return
    await new SyncStore(this.sql, rt.id).saveUpdateState(state)
      .catch(error => console.error(`[sessions] ${rt.id}: could not save update state: ${describeError(error)}`))
  }

  private async recordMe(id: string, user: unknown): Promise<string | null> {
    if (!(user instanceof Api.User)) return null
    const name = [user.firstName, user.lastName].filter(Boolean).join(' ') || null
    const meId = user.id.toString()
    await this.sql`
      UPDATE sessions
      SET me_id = ${meId}, me_username = ${user.username ?? null},
          me_name = ${name}, me_phone = ${user.phone ?? null}, updated_at = now()
      WHERE id = ${id}`
    return meId
  }

  /**
   * Chats synced for one Telegram account are that account's. Linking a
   * different one discards them instead of mixing two people's chats under one
   * connection. The same account scanning again (after a revocation) keeps them.
   */
  private async claimData(id: string, meId: string | null): Promise<void> {
    const [row] = await this.sql<{ data_user_id: string | null }[]>`SELECT data_user_id FROM sessions WHERE id = ${id}`
    if (row?.data_user_id && row.data_user_id !== meId) {
      console.info(`[sessions] ${id}: a different Telegram account was linked; discarding the chats synced for the previous one`)
      await new SyncStore(this.sql, id).wipe()
      this.counts.delete(id)
    }
    await this.sql`
      UPDATE sessions SET data_user_id = ${meId},
        update_pts = NULL, update_qts = NULL, update_date = NULL, update_seq = NULL
      WHERE id = ${id}`
  }

  /**
   * This session's backfill options: the deployment's, with `days` lowered to
   * the session's own cap when it has one. The lower always wins, so a cap set
   * by the app can hold a session below the operator's setting but a session
   * row can never lift it above.
   */
  private backfillFor(row: Pick<SessionRow, 'backfill_days'>): BackfillOptions {
    const days = row.backfill_days === null
      ? this.config.backfill.days
      : Math.min(this.config.backfill.days, row.backfill_days)
    return { ...this.config.backfill, days }
  }

  /** Send a state change to the session's webhook, once per change. Never throws. */
  private publish(rt: Runtime): void {
    void (async () => {
      try {
        const row = await this.findRow(rt.id)
        if (!row?.webhook_url) return

        const state = describe(rt, row, this.config.telegram !== undefined, undefined, this.backfillFor(row).days, this.config.backfill.includeBroadcast)
        const signature = [state.state, state.sessionLost, state.revoked, state.pairing ?? ''].join('|')
        if (signature === rt.lastPublished) return
        rt.lastPublished = signature

        const headers = row.webhook_headers_enc
          ? JSON.parse(unseal(this.config.sealKey, row.webhook_headers_enc, webhookContext(rt.id))) as Record<string, string>
          : {}
        await deliverWebhook(row.webhook_url, headers, {
          event: 'connection.update',
          sessionId: rt.id,
          state: state.state,
          sessionLost: state.sessionLost,
          revoked: state.revoked,
        })
      }
      catch (error) {
        console.error(`[webhook] ${rt.id}: ${describeError(error)}`)
      }
    })()
  }
}

/**
 * Count a failed connect and set when the next may be tried: 30 s, 1 min, 2 min …
 * capped at 10 min, plus up to a fifth more so sessions that dropped together do
 * not all reconnect together. A long Telegram outage must not become a connect
 * storm across every session. Returns the delay.
 */
function scheduleRetry(rt: Runtime): number {
  rt.failures += 1
  const base = Math.min(RETRY_BASE_MS * 2 ** Math.min(rt.failures - 1, 10), RETRY_CAP_MS)
  const delay = Math.round(base * (1 + Math.random() * 0.2))
  rt.retryAt = Date.now() + delay
  return delay
}

/** The session answered (or starts afresh): no back-off. */
function clearRetry(rt: Runtime): void {
  rt.failures = 0
  rt.retryAt = undefined
}

function describe(rt: Runtime, row: SessionRow, telegramConfigured: boolean, counts: ReadCounts | undefined, backfillDays: number, channelHistory: boolean): SessionState {
  const base = {
    sessionLost: false,
    revoked: rt.revoked || row.revoked_at !== null,
    heldElsewhere: rt.heldElsewhere,
    lastError: rt.lastError,
    stats: counts && {
      chats: counts.value.chats,
      messages: counts.value.messages,
      asOf: new Date(counts.at).toISOString(),
    },
    sync: {
      ...(rt.sync?.status() ?? { backfilling: false }),
      dialogsSyncedAt: row.dialogs_synced_at?.toISOString(),
      pendingBackfill: counts?.value.pending,
      backfillDays,
      channelHistory,
    },
    me: row.me_id
      ? {
          id: row.me_id,
          username: row.me_username ?? undefined,
          name: row.me_name ?? undefined,
          phone: row.me_phone ?? undefined,
        }
      : undefined,
  }

  if (rt.pairing) {
    return {
      ...base,
      state: 'connecting',
      pairing: rt.pairing.phase,
      passwordHint: rt.pairing.phase === 'password' ? rt.pairing.hint : undefined,
      passwordRejected: rt.pairing.passwordRejected || undefined,
    }
  }
  if (!row.session_enc) return { ...base, state: 'close' }
  // Linked, and the bridge has since lost its credentials: closed, not a dropped
  // connection that a Reconnect could fix.
  if (!telegramConfigured) return { ...base, state: 'close', lastError: telegramNotConfigured().message }
  if (rt.heldElsewhere) return { ...base, state: 'unknown' }
  if (rt.client?.connected && rt.healthy) return { ...base, state: 'open' }
  return { ...base, state: 'connecting', sessionLost: true }
}

/** `@name`, `name`, `t.me/name` (with or without https://), or a phone number. */
function parseResolveQuery(query: string): { username: string } | { phone: string } | undefined {
  const value = query.trim()
  const link = /^(?:https?:\/\/)?(?:t\.me|telegram\.me)\/([A-Za-z][A-Za-z0-9_]{3,31})\/?$/i.exec(value)
  if (link?.[1]) return { username: link[1] }
  const username = /^@?([A-Za-z][A-Za-z0-9_]{3,31})$/.exec(value)
  if (username?.[1]) return { username: username[1] }
  const phone = /^\+?(\d[\d\s-]{5,20}\d)$/.exec(value)
  if (phone?.[1]) return { phone: phone[1].replace(/\D/g, '') }
  return undefined
}

/**
 * A known chat's stored row (when it has one) and the input peer to reach it:
 * a chat row, or for a private chat the user's stored access hash. Neither =
 * a chat this bridge has never seen, refused with `chat_unknown` (the app
 * reads a 404 without a code as "bridge too old"). `wrap` bounds the database
 * reads, for callers that hold a deadline.
 */
async function peerFor(
  store: SyncStore,
  chatId: string,
  wrap: <T>(work: Promise<T>) => Promise<T> = work => work,
): Promise<{ chat: Awaited<ReturnType<SyncStore['chat']>>, peer: Api.TypeInputPeer }> {
  const chat = await wrap(store.chat(chatId))
  const accessHash = chat?.access_hash ?? (BigInt(chatId) > 0n ? await wrap(store.userAccessHash(chatId)) : null)
  const peer = chat || accessHash ? inputPeerFor(chatId, accessHash) : undefined
  if (!peer) {
    throw new HttpError(404, 'This chat is not known to the bridge. List chats, or resolve the user first.', 'chat_unknown')
  }
  return { chat, peer }
}

/**
 * `work`, or the error `stopped()` makes as soon as `signal` aborts — including
 * when it already has. The work itself runs on; this only stops waiting for it,
 * and hands it to `abandon` when it is still pending at that point.
 */
function untilAborted<T>(
  work: Promise<T>,
  signal: AbortSignal,
  stopped: () => Error,
  abandon: (work: Promise<unknown>) => void,
): Promise<T> {
  let settled = false
  const watched = work.finally(() => { settled = true })
  // The work has started and will settle on its own; its rejection must not go
  // unhandled once nobody awaits it (that would take the whole bridge down).
  watched.catch(() => {})
  const giveUp = () => {
    if (!settled) abandon(watched)
    return stopped()
  }
  if (signal.aborted) return Promise.reject(giveUp())
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(giveUp())
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value) },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error) },
    )
  })
}

/** Media downloads one linked account runs at once. */
const MEDIA_DOWNLOADS_PER_SESSION = 1
/** One download's deadline. The app allows this plus a margin (`BRIDGE_MEDIA_DEADLINE_MS` in apps/web/server/utils/telegram.ts): change both. */
const MEDIA_DOWNLOAD_DEADLINE_MS = 120_000
/** When an abandoned Telegram request still pending is logged. */
const MEDIA_ABANDONED_WARN_MS = 120_000
/** When the client of an abandoned request Telegram never answered is torn down to end it. */
const MEDIA_ABANDONED_CEILING_MS = 10 * 60_000
/** How long after that teardown a request still pending is reported (it keeps its place). */
const MEDIA_ABANDONED_TEARDOWN_GRACE_MS = 60_000
/** How long the teardown waits on `reconnect` before disconnecting the client directly. */
const MEDIA_TEARDOWN_RECONNECT_MS = 30_000

/**
 * A Telegram RPC failure as an HTTP answer the caller can act on: 429 for a flood
 * wait, 404 for "no such user", 422 for any other refusal, carrying Telegram's
 * code. Anything that is not an RPC error is rethrown and becomes a 500.
 */
function toHttpError(error: unknown): HttpError {
  const code = describeError(error)
  if (/^FLOOD_(PREMIUM_)?WAIT/.test(code)) {
    return new HttpError(429, `Telegram asked to slow down (${code}). Try again later.`)
  }
  if (NOT_FOUND.has(code)) return new HttpError(404, `Telegram found nothing for that (${code}).`, 'not_found')
  if (/^[A-Z][A-Z0-9_]+$/.test(code)) return new HttpError(422, `Telegram refused the request: ${code}.`)
  throw error
}

function isRevocation(error: unknown): boolean {
  return REVOKED.has(describeError(error))
}

function abortError(): Error {
  const error = new Error('pairing aborted')
  error.name = 'AbortError'
  return error
}

async function destroyClient(client: TelegramClient): Promise<void> {
  await withTimeout(client.destroy(), DISPOSE_TIMEOUT_MS).catch(() => {})
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms)
      }),
    ])
  }
  finally {
    clearTimeout(timer)
  }
}

/** Why a chat's history cannot be extended, for the caller to show. */
function extendRefusal(stopped: BackfillStop | null): string {
  switch (stopped) {
    case null: return 'Older history for this chat is still being fetched.'
    case 'start': return 'All of this chat\'s history is already synced.'
    case 'days': return 'This chat\'s history already reaches back as far as this account syncs.'
    case 'skipped': return 'Older posts are not fetched for broadcast channels unless you import this channel\'s history.'
    case 'inaccessible': return 'Telegram does not allow this account to read this chat\'s older history.'
    case 'count': return 'Older history for this chat is already being fetched.'
  }
}
