import type { InstanceKind } from '#shared/connection'
import postgres from 'postgres'
import type { Sql, TransactionSql } from 'postgres'
import { APP_MIGRATIONS } from '../db/migrations'

/**
 * The app's own database: users, sessions, organizations, connections and their
 * credentials, connector tokens.
 *
 * One pool, in the `app` schema of the Postgres this deployment already runs for
 * Evolution (and the Telegram bridge, under `telegram`). Every query names
 * `app.<table>` explicitly rather than trusting a search path — the same rule
 * `telegram-db.ts` follows, for the same reason: the database is shared, and an
 * unqualified name that resolved into `public` would land among Evolution's
 * tables.
 *
 * **This credential is read-write and holds every secret the app has** — every
 * connection's Evolution key and DSN, every token hash, every password hash.
 * It is never handed to anything a user chose: `NUXT_DATABASE_URL` is in
 * net-guard's list of this deployment's own backends, so a user-supplied DSN
 * pointing at it is refused whatever `NUXT_ALLOW_PRIVATE_TARGETS` says.
 *
 * ── Failure semantics ───────────────────────────────────────────────────────
 *
 * A database that cannot be reached answers **503**, never 401, on both auth
 * surfaces. With PocketBase the hard part was telling "no such row" from "no
 * such collection" (both 404); here a query that finds nothing returns an empty
 * array and a fault throws, so the distinction comes for free. Keep it: any auth
 * read that catches a throw must turn it into `appDbUnavailable()`, never into
 * `undefined`.
 *
 * ── Row shape ───────────────────────────────────────────────────────────────
 *
 * Rows come back with `NULL` as `undefined` and timestamps as ISO strings, so
 * the `App*` types below can say `?: string` and mean it, and a row serialises to
 * JSON the way the UI has always received it.
 */

const SCHEMA = 'app'

/**
 * Something to run a query on: the pool, or a transaction a caller opened.
 * Functions that must stand or fall with their caller's other writes take one.
 */
export type Db = Sql | TransactionSql

/** `pg_advisory_xact_lock` key for migrations. Arbitrary, fixed, and unique to this app. */
const MIGRATE_LOCK = '7204118533901244'

/** How long a failed preparation is answered from memory before it is retried. */
const RETRY_AFTER_MS = 10_000

let pool: Sql | undefined
let ready: Promise<Sql> | undefined

/**
 * The pool, with the schema migrated.
 *
 * The first caller in a process prepares it; everyone else awaits the same
 * promise. A failure is kept for a few seconds and then forgotten, so the
 * process recovers on its own — a database that was still starting when Nuxt
 * booted is the ordinary case in compose — without every request in an outage
 * re-running the whole preparation.
 */
export function appDb(): Promise<Sql> {
  if (!ready) {
    ready = prepare().catch((cause) => {
      setTimeout(() => { ready = undefined }, RETRY_AFTER_MS).unref?.()
      throw cause
    })
  }
  return ready
}

async function prepare(): Promise<Sql> {
  const url = useRuntimeConfig().databaseUrl
  if (!url) {
    console.error('[app-db] NUXT_DATABASE_URL is not set. The app keeps its users, connections and tokens in Postgres and cannot run without it.')
    throw createError({ statusCode: 500, statusMessage: 'NUXT_DATABASE_URL is not set' })
  }

  pool ??= postgres(url, {
    max: 10,
    idle_timeout: 30,
    connect_timeout: 10,
    // A RAISE NOTICE has no business in the process log.
    onnotice: () => {},
    connection: { application_name: 'automata-web' },
    transform: {
      // Lets a write pass an object with optional fields straight through.
      undefined: null,
      value: {
        from: (value: unknown) => value === null ? undefined : value instanceof Date ? value.toISOString() : value,
      },
    },
  })

  try {
    const applied = await migrateAppDb(pool)
    if (applied.length) console.log(`[app-db] applied migrations: ${applied.join(', ')}`)
    if (applied.includes(MESSAGE_AUTOVACUUM_MIGRATION)) await reportMessageAutovacuum(pool)
  }
  catch (cause) {
    console.error(
      '[app-db] could not prepare the app database. Check NUXT_DATABASE_URL — the host, the port, '
      + 'and that its role may create the `app` schema (or that it already exists):',
      cause,
    )
    throw appDbUnavailable(cause)
  }

  return pool
}

const MESSAGE_AUTOVACUUM_MIGRATION = '0025_message_autovacuum'

/**
 * Say whether `0025_message_autovacuum` set Evolution's `"Message"` storage
 * parameters or skipped them. The migration swallows its own failure so a boot
 * is never held up by a table that isn't ours, and this pool silences notices,
 * so without this a skip would leave no trace. Best effort: a failed read here
 * says so and moves on.
 */
async function reportMessageAutovacuum(sql: Sql): Promise<void> {
  try {
    const [row] = await sql<{ exists: boolean, set: boolean }[]>`
      SELECT to_regclass('public."Message"') IS NOT NULL AS exists,
             COALESCE((SELECT reloptions @> ARRAY['autovacuum_vacuum_insert_scale_factor=0.01']
                       FROM pg_catalog.pg_class
                       WHERE oid = to_regclass('public."Message"')), false) AS set`
    if (row?.set) console.log('[app-db] "Message" autovacuum settings applied')
    else if (row?.exists) {
      console.warn('[app-db] "Message" autovacuum settings skipped (this role does not own the table, or its '
        + 'lock was busy). Apply them by hand: docs/whatsapp.md, "Vacuum \"Message\" more often".')
    }
    else {
      console.log('[app-db] no "Message" table in the app database, so its autovacuum settings were not '
        + 'applied. If Evolution uses a separate database, apply them there: docs/whatsapp.md.')
    }
  }
  catch (cause) {
    console.warn('[app-db] could not check "Message" autovacuum settings:', cause)
  }
}

/**
 * Apply every migration not yet recorded, in order, in one transaction.
 *
 * The advisory lock makes two replicas booting together take turns rather than
 * both creating the same table. Existence of the schema is tested before
 * creating it because `CREATE SCHEMA IF NOT EXISTS` still demands CREATE on the
 * database, which a restricted role may lack even when the schema is there.
 */
async function migrateAppDb(sql: Sql): Promise<string[]> {
  const [existing] = await sql`SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = ${SCHEMA}`
  if (!existing) await sql`CREATE SCHEMA IF NOT EXISTS ${sql(SCHEMA)}`

  return await sql.begin(async (tx) => {
    await tx`SET LOCAL statement_timeout = 0`
    await tx`SELECT pg_advisory_xact_lock(${MIGRATE_LOCK}::bigint)`
    await tx`CREATE TABLE IF NOT EXISTS app.migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`

    const done = new Set((await tx<{ name: string }[]>`SELECT name FROM app.migrations`).map(row => row.name))
    const applied: string[] = []

    for (const migration of APP_MIGRATIONS) {
      if (done.has(migration.name)) continue
      // This app's own SQL, several statements each, so the simple protocol is
      // the intent: nothing in these strings comes from a request.
      await tx.unsafe(migration.sql)
      await tx`INSERT INTO app.migrations (name) VALUES (${migration.name})`
      applied.push(migration.name)
    }
    return applied
  })
}

/**
 * The 503 for an app database fault on an auth path.
 *
 * A handled `createError` is not logged by Nitro, so a caller that turns a
 * fault into this must have logged the cause itself — `prepare()` does, and so
 * does every auth read that uses it.
 */
export function appDbUnavailable(cause: unknown) {
  return createError({ statusCode: 503, statusMessage: 'Auth backend unavailable', cause })
}

/** A unique index refused the write — a taken email address, a duplicate assignment. */
export function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '23505'
}

// ── small row helpers ──────────────────────────────────────────────────────
//
// Table names are a closed union and go through `sql(identifier)`; values are
// always bind parameters. Nothing here builds SQL text from a request.

type AppTable = 'users' | 'organizations' | 'memberships' | 'instances' | 'instance_assignments' | 'invitations' | 'mcp_tokens'

type Writable = Record<string, unknown>

/** One row by primary key, or `undefined`. */
export async function getRow<T extends object>(table: AppTable, id: string | undefined): Promise<T | undefined> {
  if (!id) return undefined
  const sql = await appDb()
  const [row] = await sql<T[]>`SELECT * FROM ${sql(SCHEMA)}.${sql(table)} WHERE id = ${id}`
  return row
}

export async function insertRow<T extends object>(table: AppTable, values: Writable): Promise<T> {
  const sql = await appDb()
  const [row] = await sql<T[]>`INSERT INTO ${sql(SCHEMA)}.${sql(table)} ${sql(values)} RETURNING *`
  return row!
}

/**
 * Update one row and return it, or throw 404 if it is gone. `updated` is
 * stamped where the table has one.
 */
export async function updateRow<T extends object>(table: AppTable, id: string, values: Writable): Promise<T> {
  const sql = await appDb()
  const stamped = table === 'instance_assignments' ? values : { ...values, updated: new Date() }
  const [row] = await sql<T[]>`
    UPDATE ${sql(SCHEMA)}.${sql(table)} SET ${sql(stamped)} WHERE id = ${id} RETURNING *
  `
  if (!row) throw createError({ statusCode: 404, statusMessage: 'Not found' })
  return row
}

// ── row shapes ─────────────────────────────────────────────────────────────

/**
 * A user, as every caller sees one. The password hash is deliberately not on
 * this type: only `account.ts` selects it, and nothing else should be able to
 * pass it around by accident.
 */
export interface AppUser {
  id: string
  email: string
  name?: string
}

/** An organization. Everything a user can reach hangs off exactly one of these. */
export interface AppOrganization {
  id: string
  name: string
  created?: string
  /**
   * Whether members may create connections (admins always may). Read with the
   * membership in `loadActor`; absent on an object built without it, which
   * `membersMayCreateConnections` reads as on — the column default.
   */
  members_create_connections?: boolean
  /**
   * The user the first-run setup is for (the admin whose signup created the
   * organization), until they finish or skip it. Read with the membership in
   * `loadActor`. See server/utils/onboarding.ts.
   */
  onboarding_for?: string
}

/**
 * What an organization may hold. `undefined` is unlimited — every
 * organization on a self-hosted deployment. See entitlements.ts.
 */
export interface OrgLimits {
  max_connections?: number
  max_tokens?: number
  max_members?: number
  /**
   * Tool calls per calendar week (Monday 00:00 UTC), counted in
   * `app.mcp_weekly_usage`. See weekly-tool-calls.ts.
   */
  max_tool_calls_per_week?: number
  /**
   * Which version of the hosted Free plan the organization was born on (1 =
   * the original, kept for good). Only the cloud service reads it to decide
   * the numbers above; nothing in this app branches on it.
   */
  free_tier?: number
  /**
   * WhatsApp connections on the deployment's own Evolution server import only
   * the recent history WhatsApp sends any linked device, never the full one.
   * `false` (the column default) is no restriction. See `historyLimited`.
   */
  recent_history_only?: boolean
}

/**
 * What found a WhatsApp socket dead (`socket_dead_by`, socket-evidence.ts):
 * Baileys' own error on a call, or sends WhatsApp never acknowledged.
 */
export type SocketEvidenceKind = 'socket_error' | 'unacked_sends'

export type OrgRole = 'admin' | 'member'

/**
 * One user's place in one organization. A unique index on `user_id` is what
 * enforces one organization per user, and why accepting an invitation updates
 * this row.
 */
export interface AppMembership {
  id: string
  org: string
  user_id: string
  role: OrgRole
  created?: string
}

/**
 * A grant of "may use, not manage" over one connection, to one member.
 *
 * Admins reach every connection in their organization and hold no rows here, so
 * an empty result is not the same as no access — always consult the role first.
 */
export interface AppInstanceAssignment {
  id: string
  instance: string
  user_id: string
  created?: string
}

/** A pending or spent invitation. `code_hash` is the SHA-256 of the link code. */
export interface AppInvitation {
  id: string
  org: string
  email: string
  role: OrgRole
  code_hash: string
  invited_by?: string
  accepted_by?: string
  expires_at?: string
  accepted_at?: string
  revoked: boolean
  created?: string
}

/**
 * One connection. `kind` says what sort — the row's other fields are read
 * according to it, and it decides which MCP tools a token on this row can see.
 * Read it through `instanceKind()` in mcp-scope.ts rather than directly.
 *
 * Six fields are secrets — `api_key`, `admin_key`, `dsn`,
 * `evolution_db_url`, `telegram_db_url` and `imap_password`. They never leave the server:
 * `toPublicInstance()` is the only projection the UI receives. They sit in
 * clear in the database and in every backup of it.
 *
 * `api_key` is Evolution's per-instance token. `admin_key` is a *global* key for
 * a user-supplied Evolution server and can create and delete instances on it, so
 * it is a wider secret than anything else on the row: never let it reach
 * `credentialsForInstance()`. `dsn` is a user-supplied database connection
 * string. `evolution_db_url` is a read-only URL for a bring-your-own Evolution
 * server's own database, and reaches every account on that server rather than
 * only this one.
 *
 * Text columns are `NOT NULL DEFAULT ''`, so an unset one reads as `''`; the
 * optional markers below are for rows built in code before they are written.
 */
export interface AppInstance {
  id: string
  /**
   * The owning organization. Authorization is decided against this and never
   * against `created_by`.
   */
  org: string
  /**
   * Who created the connection. Grants nothing on its own: a member who created
   * it manages it only while they also reach it (`managesInstance`). Reach is
   * never decided from this column. It is
   * empty on a row whose creator has since been removed.
   */
  created_by?: string
  kind: InstanceKind
  name: string
  instance_id?: string
  api_key?: string
  admin_key?: string
  base_url?: string
  evolution_db_url?: string
  /**
   * Telegram only: a read-only URL for a bring-your-own bridge's database. Empty
   * means NUXT_TELEGRAM_DATABASE_URL, for a connection on the deployment's bridge.
   * See `telegramDbUrlFor` in telegram-db.ts.
   */
  telegram_db_url?: string
  /**
   * A database connection's connection string, shared by every SQL kind — the
   * name says nothing about an engine, and each engine's parser refuses the
   * others' schemes, so a DSN reaching the wrong reader fails at parse rather
   * than attempting a connection.
   */
  dsn?: string
  /**
   * Display-only mirrors of what `dsn` points at, so the dashboard and the
   * connection list can say where a connection goes without reading the secret.
   * Written once when the DSN is accepted; never consulted to connect.
   */
  db_host?: string
  db_port?: number
  db_database?: string
  /**
   * IMAP only: the mailbox. `imap_password` is a secret like `dsn`; the other
   * four are what the dashboard shows. Read only by imap-client.ts.
   */
  imap_host?: string
  imap_port?: number
  imap_security?: '' | 'tls' | 'starttls' | 'none'
  imap_user?: string
  imap_password?: string
  label?: string
  created?: string
  /**
   * Outage state, written only by server/utils/alerts.ts. `down_since` empty
   * means healthy; `alerted_at` set means the current outage has already been
   * mailed.
   */
  down_since?: string
  alerted_at?: string
  /**
   * WhatsApp only: how long Evolution has been reopening this account's socket
   * over and over. Written only by server/utils/alerts.ts, read through
   * `rowChurn()` in instances.ts.
   */
  row_churn_since?: string
  row_churn_seen_at?: string
  /**
   * WhatsApp only: the deployment's operator has been mailed about the current
   * stuck session — a reconnect loop (`flapping`) or a dead socket under a live
   * `open` (`stalled`) — (`NUXT_OPS_ALERT_EMAIL`). Written only by
   * server/utils/alerts.ts; empty means nothing reported to them.
   */
  ops_alerted_at?: string
  /**
   * WhatsApp only: when a send or a group lookup last failed because
   * Evolution's socket for the account is dead (`Connection Closed`), whatever
   * its in-memory state said. Written and cleared only by socket-evidence.ts;
   * judged by `socketStalled()` in instances.ts. Never from a webhook payload.
   */
  socket_dead_seen_at?: string
  /**
   * WhatsApp only: what recorded `socket_dead_seen_at` — Baileys' dead-socket
   * error on a call, or sends WhatsApp never acknowledged. Words the operator
   * mail; never part of the `stalled` verdict. Empty for evidence recorded
   * before it existed. Written and cleared with it by socket-evidence.ts.
   */
  socket_dead_by?: SocketEvidenceKind
  /**
   * WhatsApp only: when this app first saw the account linked. Never cleared —
   * a logout does not make a paired connection an unfinished one. Written by
   * `notePaired` in instances.ts; a connection still without it an hour after
   * `created` is deleted by `reapUnpairedConnections`.
   */
  paired_at?: string
  /**
   * WhatsApp only: when this app logged the account out (Log out, Import full
   * history). Set by `logoutInstance`, cleared by `noteRelinked` once a live
   * read sees `open` again — both in instances.ts. While set and not `open`,
   * the alerts read the connection as deliberately unlinked, not down (#260).
   * Millisecond precision, so the clear can be conditional on the value read.
   */
  logged_out_at?: string
  /** That task's claim on this row, so two replicas never both delete it. */
  reap_lease_until?: string
  /**
   * WhatsApp only: until when nothing may ask Evolution to connect this
   * account — see `claimConnect` in instances.ts, its only writer.
   */
  connect_hold_until?: string
}

export interface AppMcpToken {
  id: string
  /**
   * The member this token was issued to. It authenticates only while that user
   * is still a member of the instance's organization and still reaches the
   * instance — see `resolveMcpAuth`.
   */
  assigned_to: string
  /** Who minted it. Provenance only; it confers nothing. */
  created_by?: string
  instance: string
  token_hash: string
  label?: string
  last_used_at?: string
  expires_at?: string
  revoked: boolean
  created?: string
  // Scope. See server/utils/mcp-scope.ts.
  all_chats: boolean
  chat_jids: unknown
  all_tables: boolean
  table_names: unknown
  all_tools: boolean
  tool_names: unknown
  /** Appended to every message the send tools send with this token. Absent = off. */
  send_disclaimer?: string
  /**
   * Set when a member asked for this token rather than a manager minting it.
   * Pending while `approved_at` is absent: `resolveMcpAuth` refuses it, and
   * rotation refuses it. See token-requests.ts.
   */
  requested_at?: string
  approved_at?: string
  approved_by?: string
  /** The expiry preset the request asked for; `expires_at` is written at approval. */
  requested_expiry?: string
  /**
   * Whether the holder has ever been shown a working secret. False for an
   * approved request until they rotate ("Get token").
   */
  secret_issued: boolean
}

/** One recorded MCP tool call. See tool-calls.ts. */
export interface AppMcpToolCall {
  id: string
  token_id: string
  instance: string
  tool: string
  ok: boolean
  reason?: string
  user_agent?: string
  at: string
}

/**
 * One MCP client that started a session with a token, as it described itself
 * in `initialize`. Client-chosen text throughout. See server/utils/mcp-clients.ts.
 */
export interface AppMcpTokenClient {
  token_id: string
  client_name: string
  client_version: string
  protocol_version?: string
  user_agent?: string
  first_seen: string
  last_seen: string
  sessions: number
}

/**
 * A token's outbound "new messages" webhook (#381). One per token: delivery
 * re-runs that token's MCP authorization, so scope and revocation decide.
 * `auth_header_value` and `signing_secret` are secrets — plain columns like
 * `instances.api_key`, never projected to the UI after creation. See
 * message-webhook-core.ts. Not in `AppTable`: keyed on `token_id`, no `id`.
 */
export interface AppMessageWebhook {
  token_id: string
  instance: string
  url: string
  /** `''` = no extra header. */
  auth_header_name: string
  auth_header_value: string
  signing_secret: string
  /** Absent (NULL) = every chat the token reaches; a list only narrows. */
  chat_allowlist?: unknown
  enabled: boolean
  /** jsonb array of strings. */
  wake_words: unknown
  mentions_me: boolean
  /** Spacing between a chat's notices, seconds (10 = the coalescing window). */
  min_interval_seconds: number
  created_by?: string
  created?: string
  updated?: string
}

export type MessageWebhookEventStatus = 'pending' | 'delivering' | 'delivered' | 'failed' | 'dropped'

/**
 * One hint about one chat, coalesced while `pending`. `id` is the event id the
 * receiver dedupes on. `lease_until` absent = free; `lease_owner` fences the
 * finishing write. Not in `AppTable`: no `updated` column for `updateRow`.
 */
export interface AppMessageWebhookEvent {
  id: string
  webhook: string
  chat_jid: string
  first_message_at: string
  last_message_at: string
  message_count: number
  status: MessageWebhookEventStatus
  attempts: number
  due_at: string
  lease_until?: string
  lease_owner?: string
  last_status?: number
  last_error?: string
  delivered_at?: string
  /** Last claim by a worker; enqueue spaces the chat's next hint after it. */
  claimed_at?: string
  /** First claim; the chat's next notice waits `min_interval_seconds` after it. */
  first_claimed_at?: string
  created?: string
}

/** One POST tried for an event. `status_code` absent = no answer. */
export interface AppMessageWebhookAttempt {
  /** bigint identity; postgres.js returns int8 as a string. */
  id: string
  event: string
  /** The event's webhook (= token id), for the claim's per-minute count. */
  webhook: string
  attempt: number
  at: string
  status_code?: number
  error?: string
  duration_ms?: number
}
