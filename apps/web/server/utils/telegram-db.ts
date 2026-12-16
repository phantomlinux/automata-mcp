import type { PendingQuery, Row, Sql } from 'postgres'
import type { AppInstance } from './app-db'
import type { McpScope } from './mcp-scope'
import type { SharedPool } from './pg-pool'
import type { TelegramTermKind } from './telegram-search'
import { assertNever } from '#shared/connection'
import { telegramBridgeDatabaseSetting, telegramBridgePoolKey } from './telegram-bridges'

/**
 * Read-only access to a Telegram bridge's database — every Telegram message this
 * app reads. The counterpart of `evolution-db.ts`, and bound by the same rules:
 *
 *   1. Every table is named with its schema, `telegram.<table>`. The bridge
 *      shares a database with Evolution, and nothing here may depend on a search
 *      path. Columns are named too: a restricted reader (`TELEGRAM_READER_ROLE`
 *      on the bridge) is granted `chats` and `users` column by column — never
 *      `access_hash` or `phone` — so `SELECT *` would fail for it.
 *   2. Every query carries `session_id = <this connection's bridge session>`.
 *      `sessionIdOf` throws rather than widening when a row has none.
 *   3. Chat scope is a predicate in the SQL for listing and searching, and an
 *      assertion before reading one chat. Out-of-scope rows never enter this
 *      process.
 *
 * What differs from WhatsApp is what the rows mean, because the bridge is ours:
 * one row per message (no dedupe), edits overwrite in place, deletions are
 * tombstones, reactions are not kept, and the chat row says how far back
 * sync reached. The read functions carry that honestly rather than hiding it.
 */

const STATEMENT_TIMEOUT_MS = 10_000
/**
 * How many of a chat window's newest rows its counts read (`chatWindowCounts`).
 * Below `MATCH_COUNT_CAP` on purpose: deleted and service status live in the
 * table, not the index, so each row is a table read — ~0.27 ms cold on
 * production (2.7 s for 10,001 rows of a large chat, against the 3 s count
 * timeout), under 0.03 ms warm.
 */
const CHAT_COUNT_CAP = 5_000
const CHAT_ID = /^-?\d{1,20}$/

export type TelegramChatType = 'private' | 'bot' | 'group' | 'supergroup' | 'channel'
export type TelegramBackfillStop = 'start' | 'days' | 'count' | 'skipped' | 'inaccessible'

/** How much of a chat sync holds. `complete` alone means its first message was reached. */
export type TelegramHistory = {
  complete: boolean
  /** Why older history stops where it does; absent while it is still being fetched. */
  stoppedBecause?: Exclude<TelegramBackfillStop, 'start'>
  oldestSyncedAt?: string
  /** Sync could not replay this chat's history around this time; edits or deletions may be missing. */
  gapSince?: string
}

export type TelegramChatSummary = {
  /** Marked id, always a string. Negative for groups and channels. */
  chatId: string
  type: TelegramChatType
  title?: string
  username?: string
  isForum: boolean
  participantCount?: number
  unreadCount: number
  lastMessageAt?: string
  archived: boolean
  /** A basic group upgraded to a supergroup; newer messages are in that chat. */
  migratedTo?: string
  history: TelegramHistory
}

export type TelegramMessage = {
  id: number
  /** Which chat the message is in. Only on an account-wide read, which spans several. */
  chatId?: string
  /** That chat's title, when it has one. Only on an account-wide read. */
  chatTitle?: string
  fromMe: boolean
  /** The sender's name. Absent for your own messages (see `fromMe`) and where it is unknown. */
  author?: string
  senderId?: string
  timestamp: string
  /** Set when the message was edited. The text is the current version; the original is not kept. */
  editedAt?: string
  text?: string
  /** What kind of media the message carries, when it carries any; `text` is then its caption. */
  media?: string
  replyTo?: number
  topicId?: number
  forwardedFrom?: { chatId?: string, name?: string, date?: string }
  /** A service message (join, pin, title change…): its action, and no text. */
  service?: Record<string, unknown>
  /** Messages sent together as an album share this. */
  albumId?: string
  /** Only when deleted messages were asked for: the message existed and was deleted. */
  deleted?: true
}

export type TelegramSearchHit = {
  chatId: string
  chatTitle?: string
  id: number
  fromMe: boolean
  author?: string
  timestamp: string
  editedAt?: string
  text: string
}

/**
 * The deployment bridges that have no reader URL for their database, by name.
 * The boot check announces them; with only the primary configured this is
 * `['default']` exactly when `NUXT_TELEGRAM_DATABASE_URL` is unset, as before.
 */
export function telegramBridgesWithoutDatabase(): string[] {
  return deploymentTelegramBridges().filter(bridge => !bridge.databaseUrl).map(bridge => bridge.name)
}

export function canReadTelegramMessages(instance: AppInstance): boolean {
  return telegramDbUrlFor(instance) !== undefined
}

/**
 * Which database this connection's chats are in. The only place the precedence
 * rule lives, mirroring `messageDbUrlFor`: the row's own URL wins and is
 * guarded; a connection on one of the deployment's bridges falls back to
 * **that bridge's** reader URL, unguarded because it is our own infrastructure
 * and `net-guard` would rightly refuse it; anything else has no answer.
 *
 * `pool` keys the shared pool per bridge (`telegramBridgePoolKey`).
 */
function telegramDbUrlFor(instance: AppInstance): { url: string, guard: boolean, pool: string } | undefined {
  if (instance.telegram_db_url) return { url: instance.telegram_db_url, guard: true, pool: `tg:${instance.id}` }
  const bridge = deploymentBridgeOf(instance)
  if (!bridge?.databaseUrl) return undefined
  return { url: bridge.databaseUrl, guard: false, pool: telegramBridgePoolKey(bridge) }
}

async function telegramDbFor(instance: AppInstance): Promise<SharedPool & { dbKey: string }> {
  const resolved = telegramDbUrlFor(instance)
  if (!resolved) {
    if (onDeploymentBridge(instance)) {
      const setting = telegramBridgeDatabaseSetting(deploymentBridgeOf(instance))
      console.error(
        `[telegram-db] ${setting} is not set — Telegram chats cannot be listed, `
        + 'read or searched for connections on this deployment\'s bridge.',
      )
      throw createError({ statusCode: 500, statusMessage: `${setting} is not set` })
    }
    throw createError({
      statusCode: 501,
      statusMessage: 'This Telegram account\'s chats cannot be read yet. Add your Telegram '
        + 'bridge\'s database connection string to this connection to enable listing, reading and '
        + 'searching. Sending already works without it.',
    })
  }

  const sql = await keyedPool(
    resolved.pool,
    resolved.url,
    // JIT off, as on the Evolution pool: every full-text search plan costs past
    // the JIT threshold (the search functions' COST), and compiling it each time
    // buys nothing for queries that read a few thousand rows. No parallel
    // workers: a search's second step was planned parallel and started its
    // workers even when it never ran, and a parallel bitmap scan's shared memory
    // ran out on production (see `KeyedPoolOptions.parallel`).
    { guard: resolved.guard, max: 3, statementTimeoutMs: STATEMENT_TIMEOUT_MS, readOnly: true, jit: false, parallel: false },
  )
  // Shared by every connection on the same one of our bridges: one statement in
  // flight per connection, as `evolutionDbFor` (GHSA-fpmx-gmx5-84vc).
  return { ...sharedPoolFor(sql, !resolved.guard, `tg:${instance.id}`), dbKey: resolved.pool }
}

/** Keyed by the connection's message pool: one answer per database. Built on first use (a top-level call into another server/utils file is the #287 shape). */
let fullTextPresence: ReturnType<typeof staleWhileFailing<boolean>> | undefined
const fullTextMissingReported = new Set<string>()

/**
 * Whether this connection's Telegram database can serve full-text search: the
 * bridge's `messages_text_fts` index is valid and its functions exist (bridge
 * migration `0010`). Until then every search keeps the older trigram path — on
 * a bridge too old to have the migration, on a large database where the index
 * is still being built by hand, on each of a deployment's bridges separately.
 *
 * Per database (the pool key), cached ten minutes so an index finished while
 * the app runs is picked up without a restart; a failed check reads as "absent"
 * for a minute, which keeps the path that works everywhere. Absence is logged
 * once per database per process, naming the pool, never its URL.
 */
async function fullTextSearchReady(key: string, query: SharedPool['query']): Promise<boolean> {
  fullTextPresence ??= staleWhileFailing<boolean>({ ttlMs: 10 * 60_000, retryTtlMs: 60_000, empty: false })

  return await fullTextPresence(key, async () => {
    let ready: boolean
    try {
      const [row] = await query(sql => sql<Array<{ ready: boolean }>>`
        SELECT EXISTS (
                 SELECT 1 FROM pg_catalog.pg_index i
                 WHERE i.indexrelid = to_regclass('telegram.messages_text_fts')
                   AND i.indisvalid AND i.indisready)
               AND to_regprocedure('telegram.search_vector(text)') IS NOT NULL
               AND to_regprocedure('telegram.search_query(text)') IS NOT NULL AS ready`)
      ready = row?.ready === true
    }
    catch (error) {
      console.warn(`[telegram-db] could not check ${key} for the full-text search index; searching by trigram for now:`, error)
      return undefined
    }

    if (!ready && !fullTextMissingReported.has(key)) {
      fullTextMissingReported.add(key)
      console.warn(
        `[telegram-db] ${key} has no valid messages_text_fts index, so Telegram search there uses the older `
        + 'trigram index. Build it: see docs/telegram.md "Search index".',
      )
    }
    if (ready) fullTextMissingReported.delete(key)
    return ready
  })
}

type TelegramSearchPlan = ReadonlyArray<{ term: string, kind: Exclude<TelegramTermKind, 'refuse'> }>

/**
 * Every term's kind for a full-text search, decided before any SQL runs, so a
 * term nothing can find is refused with a reason rather than answered with an
 * empty page or a scan of the whole account.
 */
function telegramSearchPlan(terms: readonly string[], field: string): TelegramSearchPlan {
  return terms.map((term) => {
    const kind = classifyTelegramTerm(term)
    if (kind === 'refuse') {
      throw createError({
        statusCode: 400,
        message: `\`${field}\` word "${term}" is a single Chinese, Japanese, Korean or Thai character, which search `
          + 'cannot look up on its own. Use at least two characters in a row, or add another word.',
      })
    }
    return { term, kind }
  })
}

/**
 * A planned search split in two: `index`, the clauses `messages_text_fts` serves
 * (`telegram.search_vector(text) @@ …`, beside the index's own
 * `text IS NOT NULL`), and `rest`, the `ILIKE` checks no index serves (a lone CJK
 * character's recheck, terms with no letters or digits). `text` is the message
 * text column of whichever alias the caller reads from; the index serves the
 * expression only when the query spells it exactly so.
 */
function fullTextClauses(
  sql: Sql,
  text: PendingQuery<Row[]>,
  plan: TelegramSearchPlan,
): { index: PendingQuery<Row[]>, rest: PendingQuery<Row[]>, indexed: boolean, rechecked: boolean } {
  const indexed: string[] = []
  const checked: string[] = []
  for (const { term, kind } of plan) {
    switch (kind) {
      case 'index-recheck':
        checked.push(term)
        // falls through: the index finds it, the ILIKE confirms it
      case 'index':
        indexed.push(term)
        break
      case 'filter':
        checked.push(term)
        break
      default:
        assertNever(kind, 'search term kind')
    }
  }
  const index = indexed.reduce(
    (joined, term) => sql`${joined} AND telegram.search_vector(${text}) @@ telegram.search_query(${term})`,
    sql``,
  )
  return {
    index: indexed.length ? sql`AND ${text} IS NOT NULL ${index}` : sql``,
    rest: textMatchesAll(sql, text, checked),
    indexed: indexed.length > 0,
    rechecked: checked.length > 0,
  }
}

/** `AND` clauses requiring every planned term in `text` — the full-text counterpart of `textMatchesAll`. */
function fullTextMatchesAll(sql: Sql, text: PendingQuery<Row[]>, plan: TelegramSearchPlan): PendingQuery<Row[]> {
  const { index, rest } = fullTextClauses(sql, text, plan)
  return sql`${index} ${rest}`
}

/**
 * The `hits` CTE of a full-text search: `(chat_id, message_id, date)` of the
 * matches a page can need, in two steps, each written so that only one plan
 * makes sense for it — no step depends on the planner's row estimates.
 *
 * 1. `recent`: the newest (or oldest) `TELEGRAM_SEARCH_WINDOW` messages under
 *    `window` alone, then every other filter and term on those rows. A common
 *    word fills the page here. `window` holds only what an ordered index answers
 *    — the session, one chat by `=`, a date range — so the inner `LIMIT` stops an
 *    ordered scan of `messages_session_date` or `messages_page` at the window. A
 *    chat list (`chat_id = ANY`) stays out of it: no index returns several chats
 *    in date order, and Postgres then read and sorted every row of the chats
 *    (303k rows, 5 s on production).
 * 2. `older`: only when `recent` came up short. The matches are collected by the
 *    session and the full-text clauses alone, in a `MATERIALIZED` step no other
 *    filter can enter, so `messages_text_fts` is the only way to them; chat,
 *    date and the rest are applied to what it returns. Given the chat and date
 *    range as well, Postgres underestimated a busy chat's month (22,747 rows
 *    estimated, 303,348 read) and walked it through `messages_page`, computing
 *    `search_vector()` on every row: 26–70 s, where the index alone answered in
 *    under a second (Nov 2026). Its cost is now the term's matches across the
 *    account. A plan with no index terms at all (emoji, punctuation) keeps the
 *    plain filtered read — there is nothing to fence.
 *
 * Never one ordered `LIMIT` query instead: Postgres estimates a prefix search
 * (`'invoice':*`) at a default ~0.5% of rows, decides a newest-first walk will
 * find a page quickly, and on a word matching nothing walks the whole account
 * computing `search_vector()` on every row — measured 5–148 s on a 948k-message
 * account, against ~160 ms this way.
 *
 * `need` is how many matches the page's `LIMIT`/`OFFSET` can consume
 * (offset + limit + 1). `where` holds the session predicate and every filter
 * that narrows the set, against alias `m`, naming only `session_id`, `chat_id`,
 * `message_id`, `date`, `deleted_at`, `service_action` and `from_me` — the
 * columns both steps carry; `window` is the subset of it an ordered index serves.
 */
function fullTextHits(
  sql: Sql,
  options: {
    sessionId: string
    window: PendingQuery<Row[]>
    where: PendingQuery<Row[]>
    plan: TelegramSearchPlan
    oldest: boolean
    need: number
  },
): PendingQuery<Row[]> {
  const direction = options.oldest ? sql`ASC` : sql`DESC`
  const { index, rest, indexed, rechecked } = fullTextClauses(sql, sql`m.text`, options.plan)
  const short = sql`(SELECT count(*) FROM recent) < ${options.need}`
  const columns = sql`m.session_id, m.chat_id, m.message_id, m.date, m.deleted_at, m.service_action, m.from_me`
  const older = indexed
    ? sql`
    matched AS MATERIALIZED (
      SELECT ${columns}${rechecked ? sql`, m.text` : sql``} FROM telegram.messages m
      WHERE ${short} AND m.session_id = ${options.sessionId} ${index}),
    older AS (
      SELECT m.chat_id, m.message_id, m.date FROM matched m
      WHERE ${options.where} ${rest}),`
    : sql`
    older AS MATERIALIZED (
      SELECT m.chat_id, m.message_id, m.date FROM telegram.messages m
      WHERE ${short} AND ${options.where} ${rest}),`
  return sql`
    recent AS MATERIALIZED (
      SELECT m.chat_id, m.message_id, m.date FROM (
        SELECT ${columns}, m.text FROM telegram.messages m
        WHERE ${options.window}
        ORDER BY m.date ${direction}, m.message_id ${direction}
        LIMIT ${TELEGRAM_SEARCH_WINDOW}) m
      WHERE ${options.where} ${index} ${rest}
      ORDER BY m.date ${direction}, m.message_id ${direction}
      LIMIT ${options.need}),
    ${older}
    hits AS (
      SELECT * FROM recent WHERE (SELECT count(*) FROM recent) >= ${options.need}
      UNION ALL
      SELECT * FROM older)`
}

function sessionIdOf(instance: AppInstance): string {
  if (!instance.instance_id) {
    throw createError({ statusCode: 409, statusMessage: 'This Telegram connection is not fully provisioned' })
  }
  return instance.instance_id
}

/** A chat id is a string of digits. Anything else is refused before it reaches SQL. */
export function assertTelegramChatId(value: string, field = 'chatId'): string {
  if (CHAT_ID.test(value)) return value
  throw createError({
    statusCode: 400,
    message: `\`${field}\` must be a Telegram chat id written as a string of digits, e.g. "-1001234567890".`,
  })
}

/**
 * The chats a token may reach, as ids safe to bind, or undefined for an
 * all-chats token.
 *
 * The column is `chat_jids` for both kinds: WhatsApp JIDs on a WhatsApp token,
 * marked ids on a Telegram one. A token is bound to one connection of one kind,
 * so the two never meet. A value that is not a marked id is a misconfigured
 * token, and is refused loudly rather than left to match nothing — an empty
 * listing reads as "this account has no chats".
 */
export function scopedTelegramChatIds(scope: McpScope): string[] | undefined {
  if (scope.allChats) return undefined
  if (scope.chatJids.every(id => CHAT_ID.test(id))) return scope.chatJids
  console.error('[telegram-db] a Telegram token\'s chat scope holds ids that are not Telegram chat ids')
  throw createError({
    statusCode: 409,
    message: 'This connector token\'s chat list contains entries that are not Telegram chats. '
      + 'Ask the account owner to choose the token\'s chats again.',
  })
}

interface ChatDbRow {
  chat_id: string
  type: TelegramChatType
  title: string | null
  username: string | null
  is_forum: boolean
  participant_count: number | null
  unread_count: number
  last_message_at: Date | null
  archived: boolean
  migrated_to: string | null
  backfill_complete: boolean
  backfill_stopped: TelegramBackfillStop | null
  oldest_synced_at: Date | null
  gap_since: Date | null
}

function chatColumns(sql: Sql) {
  return sql`
    chat_id::text AS chat_id, type, title, username, is_forum, participant_count, unread_count,
    last_message_at, archived, migrated_to::text AS migrated_to, backfill_complete, backfill_stopped,
    oldest_synced_at, gap_since`
}

function toChatSummary(row: ChatDbRow): TelegramChatSummary {
  return {
    chatId: row.chat_id,
    type: row.type,
    ...(row.title && { title: row.title }),
    ...(row.username && { username: row.username }),
    isForum: row.is_forum,
    ...(row.participant_count !== null && { participantCount: row.participant_count }),
    unreadCount: row.unread_count,
    ...(row.last_message_at && { lastMessageAt: row.last_message_at.toISOString() }),
    archived: row.archived,
    ...(row.migrated_to && { migratedTo: row.migrated_to }),
    history: {
      complete: row.backfill_complete,
      ...(row.backfill_stopped && row.backfill_stopped !== 'start' && {
        stoppedBecause: row.backfill_stopped as Exclude<TelegramBackfillStop, 'start'>,
      }),
      ...(row.oldest_synced_at && { oldestSyncedAt: row.oldest_synced_at.toISOString() }),
      ...(row.gap_since && { gapSince: row.gap_since.toISOString() }),
    },
  }
}

/** Which column the chats table is ordered by. Named for the shared UI, not for the schema. */
export type TelegramChatSortKey = 'name' | 'number' | 'type' | 'last'

export interface TelegramChatListOptions {
  take: number
  skip: number
  allowedChatIds?: string[]
  /** Matched against title, username and id. A predicate in the SQL, never a post-filter. */
  q?: string
  sort?: TelegramChatSortKey
  dir?: 'asc' | 'desc'
}

/**
 * Synced chats, most recently active first by default.
 *
 * `hasMore` comes from over-fetching one row, never from a count, like every
 * other listing here — `total` rides along beside it for a table that wants to
 * say how many matched, and is absent for a page past the end.
 *
 * Search and ordering are predicates in this query rather than work done on rows
 * already read: the same rule chat scope follows, and what lets a page be one
 * page of the whole account rather than of whatever happened to be fetched.
 */
export async function listTelegramChats(
  instance: AppInstance,
  options: TelegramChatListOptions,
): Promise<{ chats: TelegramChatSummary[], hasMore: boolean, total?: number }> {
  const { query } = await telegramDbFor(instance)
  const sessionId = sessionIdOf(instance)

  const needle = options.q?.trim()
  const pattern = needle ? `%${escapeLike(needle)}%` : undefined

  const rows = await guarded('list chats', () => query(sql => sql<Array<ChatDbRow & { total: string }>>`
    SELECT ${chatColumns(sql)}, COUNT(*) OVER () AS total
    FROM telegram.chats
    WHERE session_id = ${sessionId}
      ${options.allowedChatIds ? sql`AND chat_id = ANY(${options.allowedChatIds}::bigint[])` : sql``}
      ${pattern === undefined
        ? sql``
        : sql`AND (title ILIKE ${pattern} OR username ILIKE ${pattern} OR chat_id::text ILIKE ${pattern})`}
    ORDER BY ${telegramChatOrdering(sql, options.sort, options.dir)}
    LIMIT ${options.take + 1} OFFSET ${options.skip}`))

  const total = Number(rows[0]?.total)

  return {
    chats: rows.slice(0, options.take).map(toChatSummary),
    hasMore: rows.length > options.take,
    total: Number.isFinite(total) ? total : undefined,
  }
}

/**
 * The ORDER BY for the chats table.
 *
 * `NULLS LAST` in **both** directions on purpose: a row with nothing in the
 * sorted column sinks either way, because flipping a sort to bring the blanks to
 * the top is never what anyone wanted. The `chat_id` tiebreaker is what stops a
 * row sharing a sort value from landing on two pages or on neither.
 */
function telegramChatOrdering(sql: Sql, sort: TelegramChatSortKey = 'last', dir: 'asc' | 'desc' = sort === 'last' ? 'desc' : 'asc') {
  const direction = dir === 'asc' ? sql`ASC` : sql`DESC`

  switch (sort) {
    case 'name':
      // The displayed name, not the column: the picker falls back to the
      // username and then to the id, and sorting on a bare title would scatter
      // every untitled chat away from where it is shown.
      return sql`lower(coalesce(title, username, chat_id::text)) ${direction} NULLS LAST, chat_id DESC`
    case 'number':
      return sql`username ${direction} NULLS LAST, chat_id DESC`
    case 'type':
      return sql`(type NOT IN ('private', 'bot')) ${direction} NULLS LAST, chat_id DESC`
    case 'last':
      return sql`last_message_at ${direction} NULLS LAST, chat_id DESC`
  }
}

/** One synced chat, or undefined. The caller has already checked scope. */
export async function telegramChat(instance: AppInstance, chatId: string): Promise<TelegramChatSummary | undefined> {
  assertTelegramChatId(chatId)
  const { query } = await telegramDbFor(instance)
  const sessionId = sessionIdOf(instance)
  const [row] = await guarded('read a chat', () => query(sql => sql<ChatDbRow[]>`
    SELECT ${chatColumns(sql)} FROM telegram.chats WHERE session_id = ${sessionId} AND chat_id = ${chatId}`))
  return row ? toChatSummary(row) : undefined
}

/**
 * The media kind of one synced message in one chat (`photo`, `document`, …), or
 * `null` for a message without media; undefined when no such live message is
 * synced in that chat. For `download-telegram-media` to answer clearly before
 * asking the bridge; the bridge re-checks the message against the chat itself.
 */
export async function telegramMessageMedia(
  instance: AppInstance,
  chatId: string,
  messageId: number,
): Promise<string | null | undefined> {
  assertTelegramChatId(chatId)
  const { query } = await telegramDbFor(instance)
  const sessionId = sessionIdOf(instance)
  const [row] = await guarded('read a message', () => query(sql => sql<Array<{ media_type: string | null }>>`
    SELECT media_type FROM telegram.messages
    WHERE session_id = ${sessionId} AND chat_id = ${chatId} AND message_id = ${messageId}
      AND deleted_at IS NULL
    LIMIT 1`))
  return row ? row.media_type : undefined
}

/**
 * One chat as the token scope picker and the chats dialog render it — the shape
 * they already use for WhatsApp, with the Telegram chat id in `jid`. One shape
 * rather than a second pair of components that drift apart.
 */
export type TelegramPickerChat = {
  jid: string
  name: string
  isGroup: boolean
  username?: string
  participantCount?: number
  lastMessageAt?: string
  telegramType: TelegramChatType
  /** Why older history stops where it does; absent while it is still being fetched or complete. */
  historyStopped?: Exclude<TelegramBackfillStop, 'start'>
  /** The oldest message synced, when older history has stopped short of the chat's start. */
  historyFrom?: string
}

export async function listTelegramChatsForPicker(
  instance: AppInstance,
  options: TelegramChatListOptions,
): Promise<{ chats: TelegramPickerChat[], hasMore: boolean, total?: number }> {
  const { chats, hasMore, total } = await listTelegramChats(instance, options)
  return {
    hasMore,
    total,
    chats: chats.map(chat => ({
      jid: chat.chatId,
      name: chat.title || (chat.username ? `@${chat.username}` : chat.chatId),
      isGroup: chat.type !== 'private' && chat.type !== 'bot',
      ...(chat.username && { username: chat.username }),
      ...(chat.participantCount !== undefined && { participantCount: chat.participantCount }),
      ...(chat.lastMessageAt && { lastMessageAt: chat.lastMessageAt }),
      telegramType: chat.type,
      ...(chat.history.stoppedBecause && { historyStopped: chat.history.stoppedBecause }),
      ...(chat.history.stoppedBecause && chat.history.oldestSyncedAt && { historyFrom: chat.history.oldestSyncedAt }),
    })),
  }
}

export interface TelegramPageOptions {
  /**
   * The one chat to read. Required: every synced chat at once is
   * `listTelegramAccountMessages`, the **session** surface's own query (the
   * dashboard's message table). Every MCP tool passes one: `chat_id` is the
   * scope predicate, and a token scoped to a set of chats resolves them through
   * `scopedTelegramChatIds` before it gets here.
   */
  chatId: string
  /** The only chats this token may reach. Omit for an all-chats token. */
  allowedChatIds?: string[]
  limit: number
  /** 1-based, counting back from the newest. */
  page: number
  since?: string
  until?: string
  topicId?: number
  includeDeleted: boolean
  includeService: boolean
  /**
   * Only messages strictly after this one in `(date, message_id)` order,
   * **oldest first**, no counts (#273's cursor; `page` is then ignored). An
   * edit keeps its place (Telegram edits in place), so it is not returned again.
   */
  after?: { ts: number, id: string }
}

interface MessageDbRow {
  message_id: string
  chat_id?: string
  chat_title?: string | null
  sender_id: string | null
  from_me: boolean
  date: Date
  edit_date: Date | null
  text: string | null
  media_type: string | null
  reply_to_id: string | null
  topic_id: string | null
  fwd_from: { fromId?: string | null, fromName?: string | null, date?: string } | null
  service_action: Record<string, unknown> | null
  grouped_id: string | null
  deleted_at: Date | null
  first_name: string | null
  last_name: string | null
  user_username: string | null
  sender_chat_title: string | null
}

/**
 * One page of a chat's synced history, newest first.
 *
 * Deleted and service messages are excluded **in SQL** unless asked for, so the
 * page boundaries, `hasMore` and `total` all describe the same set; how many of
 * each the window holds is counted and reported, because a page that quietly
 * loses a class of message reads as a complete one.
 *
 * Counts cost at most `CHAT_COUNT_CAP` rows and `MATCH_COUNT_TIMEOUT_MS`, and
 * never fail the page (`chatWindowCounts`): exact for a window up to the cap,
 * lower bounds past it (`totalAtLeast`, `excluded.atLeast`), absent when the
 * count timed out. The last page's `total` is exact either way.
 */
export async function listTelegramMessagesPage(
  instance: AppInstance,
  options: TelegramPageOptions,
): Promise<{
  messages: TelegramMessage[]
  hasMore: boolean
  total?: number
  totalAtLeast?: true
  excluded?: { deleted: number, service: number, atLeast?: true }
  /** The newest message on this page, for the read cursor. */
  newest?: { ts: number, id: string }
}> {
  assertTelegramChatId(options.chatId)
  const { query } = await telegramDbFor(instance)
  const sessionId = sessionIdOf(instance)
  const since = parseDateBound(options.since, 'since')
  const until = parseDateBound(options.until, 'until')

  // Everything that bounds the set, shared by the page and the counts so the
  // two describe the same window — the scope predicates included, because a
  // count taken over a wider set than the page is a number about someone else's
  // messages.
  const window = (sql: Sql) => sql`
    AND m.chat_id = ${options.chatId}
    ${options.allowedChatIds ? sql`AND m.chat_id = ANY(${options.allowedChatIds}::bigint[])` : sql``}
    ${since ? sql`AND m.date >= ${since}` : sql``}
    ${until ? sql`AND m.date <= ${until}` : sql``}
    ${options.topicId === undefined ? sql`` : sql`AND m.topic_id = ${options.topicId}`}`

  // The page alone: `messages_page` in order, stopped by the LIMIT. No count
  // rides on it — `COUNT(*) OVER ()` made Postgres read every row of the window
  // before returning any, and a 300k-message chat ran the whole page past the
  // statement timeout (production, Nov 2026).
  const after = options.after
  const skip = after ? 0 : (options.page - 1) * options.limit
  const rows = await guarded('read messages', () => query(sql => sql<MessageDbRow[]>`
    SELECT m.chat_id::text AS chat_id, c.title AS chat_title,
           m.message_id::text AS message_id, m.sender_id::text AS sender_id, m.from_me, m.date, m.edit_date,
           m.text, m.media_type, m.reply_to_id::text AS reply_to_id, m.topic_id::text AS topic_id,
           m.fwd_from, m.service_action, m.grouped_id::text AS grouped_id, m.deleted_at,
           u.first_name, u.last_name, u.username AS user_username, sc.title AS sender_chat_title
    FROM telegram.messages m
    LEFT JOIN telegram.chats c ON c.session_id = m.session_id AND c.chat_id = m.chat_id
    LEFT JOIN telegram.users u ON u.session_id = m.session_id AND u.user_id = m.sender_id
    LEFT JOIN telegram.chats sc ON sc.session_id = m.session_id AND sc.chat_id = m.sender_id AND m.sender_id < 0
    WHERE m.session_id = ${sessionId}
      ${window(sql)}
      ${options.includeDeleted ? sql`` : sql`AND m.deleted_at IS NULL`}
      ${options.includeService ? sql`` : sql`AND m.service_action IS NULL`}
      ${after ? sql`AND (m.date, m.message_id) > (to_timestamp(${after.ts}), ${after.id}::bigint)` : sql``}
    -- The tiebreaker puts a row sharing a timestamp on exactly one page.
    ORDER BY ${after ? sql`m.date ASC, m.message_id ASC` : sql`m.date DESC, m.message_id DESC`}
    LIMIT ${options.limit + 1} OFFSET ${skip}`))
  const hasMore = rows.length > options.limit
  const page = rows.slice(0, options.limit)
  const newestRow = after ? page[page.length - 1] : page[0]
  const newest = newestRow ? { ts: Math.floor(newestRow.date.getTime() / 1000), id: newestRow.message_id } : undefined

  // Forward from a cursor: a poll, not a range — no counts.
  if (after) return { messages: page.map(toMessage), hasMore, ...(newest && { newest }) }

  // Nothing to count on the last page when nothing is excluded: the total is
  // free and both excluded counts are zero.
  const counts = !hasMore && options.includeDeleted && options.includeService ? undefined : await chatWindowCounts(query, instance, sql => sql`
    SELECT count(*)::int AS scanned,
           count(*) FILTER (WHERE ${options.includeDeleted ? sql`TRUE` : sql`w.deleted_at IS NULL`}
                              AND ${options.includeService ? sql`TRUE` : sql`w.service_action IS NULL`})::int AS matching,
           count(*) FILTER (WHERE w.deleted_at IS NOT NULL)::int AS deleted,
           count(*) FILTER (WHERE w.deleted_at IS NULL AND w.service_action IS NOT NULL)::int AS service
    FROM (
      SELECT m.deleted_at, m.service_action FROM telegram.messages m
      WHERE m.session_id = ${sessionId} ${window(sql)}
      -- Ordered, so the LIMIT stops a messages_page scan. Unordered, Postgres
      -- took a bitmap of every row of the chat first (4.2 s cold).
      ORDER BY m.date DESC, m.message_id DESC
      LIMIT ${CHAT_COUNT_CAP + 1}) w`)
  const wholeWindow = counts !== undefined && counts.scanned <= CHAT_COUNT_CAP

  // The last page knows its total for free; a page past the end carries none —
  // "not measured" and "none" are different answers. Before the last page the
  // count gives it: exact when it read the whole window, a lower bound when it
  // stopped at the cap.
  const total = !hasMore
    ? (page.length > 0 || options.page === 1 ? skip + page.length : undefined)
    : counts === undefined
      ? undefined
      : wholeWindow ? counts.matching : Math.max(counts.matching, skip + page.length + 1)

  return {
    messages: page.map(toMessage),
    hasMore,
    ...(newest && { newest }),
    ...(total !== undefined && { total }),
    ...(hasMore && counts !== undefined && !wholeWindow && { totalAtLeast: true as const }),
    ...(counts !== undefined && {
      excluded: {
        deleted: options.includeDeleted ? 0 : counts.deleted,
        service: options.includeService ? 0 : counts.service,
        ...(!wholeWindow && { atLeast: true as const }),
      },
    }),
  }
}

/**
 * How many rows of a chat window there are, and of which kinds, read from at
 * most its newest `CHAT_COUNT_CAP + 1` rows: `scanned` past the cap means every
 * other number is a lower bound. In its own read-only transaction under
 * `MATCH_COUNT_TIMEOUT_MS`, after the page, so a slow count is "not measured"
 * (undefined, logged) rather than a failed read. Deleted and service rows are
 * counted among the same rows, never by a scan of their own: no index finds
 * them, so counting all of a window's deleted rows means reading the window.
 */
async function chatWindowCounts(
  query: SharedPool['query'],
  instance: AppInstance,
  build: (sql: Sql) => PendingQuery<Row[]>,
): Promise<{ scanned: number, matching: number, deleted: number, service: number } | undefined> {
  try {
    const [row] = await query(sql => sql.begin('read only', async (tx) => {
      await tx`SELECT set_config('statement_timeout', ${String(MATCH_COUNT_TIMEOUT_MS)}, true)`
      return await tx<Array<{ scanned: number, matching: number, deleted: number, service: number }>>`${build(sql)}`
    }))
    return row
  }
  catch (error) {
    console.error(`[telegram-db] chat message count for connection ${instance.id} skipped: ${(error as Error).message}`)
    return undefined
  }
}

export interface TelegramAccountPageOptions {
  limit: number
  /** 1-based, counting back from the newest (or forward from the oldest). */
  page: number
  /** Every term must appear in the text. Already split, not yet escaped. */
  terms?: string[]
  order?: 'newest' | 'oldest'
}

/**
 * One page of **every** synced chat — the dashboard's message table — built so
 * its cost is the page, not the session.
 *
 * Counting the whole window, as the chat read once did (`COUNT(*) OVER ()`),
 * is millions of rows across a session, and with no index leading on
 * `(session_id, date)` the page itself was a sequential scan of the whole
 * table, every tenant's rows, sorted — production timed out at 10 s. Here:
 *
 * - **Ordered off `messages_session_date`** (bridge migration `0007`,
 *   `(session_id, date DESC, message_id DESC) WHERE deleted_at IS NULL`), so the
 *   `LIMIT` stops the scan. A bridge older than that migration still answers,
 *   only slowly.
 * - **No exact total.** Without terms there is none: the dashboard shows the
 *   session's cached message count beside the table, labelled approximate.
 *   The last page knows its total for free. With terms and more pages, a
 *   capped count (`MATCH_COUNT_CAP`) after the page, under its own short timeout
 *   (`MATCH_COUNT_TIMEOUT_MS`): exact below the cap, `totalAtLeast` at it. A
 *   failed count leaves `total` absent, never fails the page.
 * - **Deleted and service messages left out, not counted.** Counting them means
 *   reading every row of the session again (no index finds deleted rows);
 *   `messages.get.ts` names both classes as excluded instead, so the table
 *   still says it is not the whole store.
 */
export async function listTelegramAccountMessages(
  instance: AppInstance,
  options: TelegramAccountPageOptions,
): Promise<{ messages: TelegramMessage[], hasMore: boolean, total?: number, totalAtLeast?: boolean }> {
  if (options.terms) assertSearchTerms(options.terms)
  const { query, dbKey } = await telegramDbFor(instance)
  const sessionId = sessionIdOf(instance)
  const terms = options.terms?.length ? options.terms : undefined
  const oldest = options.order === 'oldest'
  const plan = terms && await fullTextSearchReady(dbKey, query) ? telegramSearchPlan(terms, 'q') : undefined

  // The ordered window (`messages_session_date`), then the service filter.
  const window = (sql: Sql) => sql`
    m.session_id = ${sessionId}
    AND m.deleted_at IS NULL`
  const where = (sql: Sql) => sql`
    ${window(sql)}
    AND m.service_action IS NULL`
  const match = (sql: Sql, text: PendingQuery<Row[]>) => {
    if (plan) return fullTextMatchesAll(sql, text, plan)
    return terms === undefined ? sql`` : textMatchesAll(sql, text, terms)
  }

  const direction = (sql: Sql) => oldest ? sql`ASC` : sql`DESC`
  const columns = (sql: Sql) => sql`
    m.chat_id::text AS chat_id, c.title AS chat_title,
    m.message_id::text AS message_id, m.sender_id::text AS sender_id, m.from_me, m.date, m.edit_date,
    m.text, m.media_type, m.reply_to_id::text AS reply_to_id, m.topic_id::text AS topic_id,
    m.fwd_from, m.service_action, m.grouped_id::text AS grouped_id, m.deleted_at,
    u.first_name, u.last_name, u.username AS user_username, sc.title AS sender_chat_title`
  const names = (sql: Sql) => sql`
    LEFT JOIN telegram.chats c ON c.session_id = m.session_id AND c.chat_id = m.chat_id
    LEFT JOIN telegram.users u ON u.session_id = m.session_id AND u.user_id = m.sender_id
    LEFT JOIN telegram.chats sc ON sc.session_id = m.session_id AND sc.chat_id = m.sender_id AND m.sender_id < 0`

  const skip = (options.page - 1) * options.limit
  const rows = await guarded('read messages', () => query(sql => plan
    // Full-text search: the matches first (fullTextHits), then the page's rows.
    ? sql<MessageDbRow[]>`
      WITH ${fullTextHits(sql, { sessionId, window: window(sql), where: where(sql), plan, oldest, need: skip + options.limit + 1 })}
      SELECT ${columns(sql)}
      FROM hits h
      JOIN telegram.messages m ON m.session_id = ${sessionId} AND m.chat_id = h.chat_id AND m.message_id = h.message_id
      ${names(sql)}
      ORDER BY h.date ${direction(sql)}, h.message_id ${direction(sql)}
      LIMIT ${options.limit + 1} OFFSET ${skip}`
    : sql<MessageDbRow[]>`
      SELECT ${columns(sql)}
      FROM telegram.messages m
      ${names(sql)}
      WHERE ${where(sql)} ${match(sql, sql`m.text`)}
      ORDER BY m.date ${direction(sql)}, m.message_id ${direction(sql)}
      LIMIT ${options.limit + 1} OFFSET ${skip}`))

  const hasMore = rows.length > options.limit
  const page = rows.slice(0, options.limit)

  // The capped count stays one query on either path: with no ORDER BY there is
  // no newest-first walk to tempt the planner, and on a copy of production every
  // full-text count went through the index (worst 43 ms).
  const totals = await pageTotal(
    { page: options.page, skip, length: page.length, hasMore, searching: terms !== undefined },
    query,
    (tx, sql, limit) => tx<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM (
        SELECT 1 FROM telegram.messages m WHERE ${where(sql)} ${match(sql, sql`m.text`)} LIMIT ${limit}
      ) matched`,
    `[telegram-db] account message count for connection ${instance.id}`,
  )

  return { messages: page.map(toMessage), hasMore, ...totals }
}

export interface TelegramSearchOptions {
  /** Every term must appear in the message text. Already split, not yet escaped. */
  terms: string[]
  chatId?: string
  /** The only chats this token may reach. Omit for an all-chats token. */
  allowedChatIds?: string[]
  since?: string
  until?: string
  fromMe?: boolean
  limit: number
}

/**
 * Messages whose current text (or media caption) contains every term, newest
 * first. Deleted messages have no text left to match. An edit is matched on its
 * current wording only — the earlier one is not kept.
 */
export async function searchTelegramMessages(
  instance: AppInstance,
  options: TelegramSearchOptions,
): Promise<{ hits: TelegramSearchHit[], truncated: boolean }> {
  if (options.chatId) assertTelegramChatId(options.chatId)
  const { query, dbKey } = await telegramDbFor(instance)
  const sessionId = sessionIdOf(instance)
  const since = parseDateBound(options.since, 'since')
  const until = parseDateBound(options.until, 'until')
  assertSearchTerms(options.terms)
  const plan = await fullTextSearchReady(dbKey, query) ? telegramSearchPlan(options.terms, 'query') : undefined

  // The full-text path's recent window takes what an ordered index answers —
  // the session, one chat by `=` (`messages_page`), the date range — so a
  // chat-scoped search reads that chat's newest messages. A list of chats stays
  // a filter (see `fullTextHits`).
  const oneChat = options.chatId
    ?? (options.allowedChatIds?.length === 1 ? options.allowedChatIds[0] : undefined)
  const window = (sql: Sql) => sql`
    m.session_id = ${sessionId}
    AND m.deleted_at IS NULL
    ${oneChat ? sql`AND m.chat_id = ${oneChat}` : sql``}
    ${since ? sql`AND m.date >= ${since}` : sql``}
    ${until ? sql`AND m.date <= ${until}` : sql``}`
  const where = (sql: Sql) => sql`
    ${window(sql)}
    ${options.allowedChatIds ? sql`AND m.chat_id = ANY(${options.allowedChatIds}::bigint[])` : sql``}
    ${options.fromMe === undefined ? sql`` : sql`AND m.from_me = ${options.fromMe}`}`
  const columns = (sql: Sql) => sql`
    m.chat_id::text AS chat_id, c.title AS chat_title,
    m.message_id::text AS message_id, m.sender_id::text AS sender_id, m.from_me, m.date, m.edit_date,
    m.text, u.first_name, u.last_name, u.username AS user_username, sc.title AS sender_chat_title`
  const names = (sql: Sql) => sql`
    JOIN telegram.chats c ON c.session_id = m.session_id AND c.chat_id = m.chat_id
    LEFT JOIN telegram.users u ON u.session_id = m.session_id AND u.user_id = m.sender_id
    LEFT JOIN telegram.chats sc ON sc.session_id = m.session_id AND sc.chat_id = m.sender_id AND m.sender_id < 0`

  type Hit = MessageDbRow & { chat_id: string, chat_title: string | null }
  const rows = await guarded('search messages', () => query(sql => plan
    // Full-text search: the matches first (fullTextHits), then their rows.
    ? sql<Hit[]>`
      WITH ${fullTextHits(sql, { sessionId, window: window(sql), where: where(sql), plan, oldest: false, need: options.limit + 1 })}
      SELECT ${columns(sql)}
      FROM hits h
      JOIN telegram.messages m ON m.session_id = ${sessionId} AND m.chat_id = h.chat_id AND m.message_id = h.message_id
      ${names(sql)}
      ORDER BY h.date DESC, h.message_id DESC
      LIMIT ${options.limit + 1}`
    : sql<Hit[]>`
      SELECT ${columns(sql)}
      FROM telegram.messages m
      ${names(sql)}
      WHERE ${where(sql)} ${textMatchesAll(sql, sql`m.text`, options.terms)}
      ORDER BY m.date DESC, m.message_id DESC
      LIMIT ${options.limit + 1}`))

  return {
    truncated: rows.length > options.limit,
    hits: rows.slice(0, options.limit).map(row => ({
      chatId: row.chat_id,
      ...(row.chat_title && { chatTitle: row.chat_title }),
      id: Number(row.message_id),
      fromMe: row.from_me,
      ...authorOf(row),
      timestamp: row.date.toISOString(),
      ...(row.edit_date && { editedAt: row.edit_date.toISOString() }),
      text: row.text ?? '',
    })),
  }
}

function toMessage(row: MessageDbRow): TelegramMessage {
  const forward = row.fwd_from
  return {
    id: Number(row.message_id),
    // Only the account-wide read selects these; one chat's page already knows
    // which chat it asked for and does not repeat it on every row.
    ...(row.chat_id && { chatId: row.chat_id }),
    ...(row.chat_title && { chatTitle: row.chat_title }),
    fromMe: row.from_me,
    ...authorOf(row),
    ...(row.sender_id && { senderId: row.sender_id }),
    timestamp: row.date.toISOString(),
    ...(row.edit_date && { editedAt: row.edit_date.toISOString() }),
    ...(row.text !== null && { text: row.text }),
    ...(row.media_type && { media: row.media_type }),
    ...(row.reply_to_id && { replyTo: Number(row.reply_to_id) }),
    ...(row.topic_id && { topicId: Number(row.topic_id) }),
    ...(forward && {
      forwardedFrom: {
        ...(forward.fromId && { chatId: forward.fromId }),
        ...(forward.fromName && { name: forward.fromName }),
        ...(forward.date && { date: forward.date }),
      },
    }),
    ...(row.service_action && { service: row.service_action }),
    ...(row.grouped_id && { albumId: row.grouped_id }),
    ...(row.deleted_at && { deleted: true as const }),
  }
}

/**
 * The sender's name: the user's first and last name, their @username, or — for a
 * message posted as a channel or anonymous admin — that chat's title. Never for a
 * message you sent, which `fromMe` already describes.
 */
function authorOf(row: Pick<MessageDbRow, 'from_me' | 'first_name' | 'last_name' | 'user_username' | 'sender_chat_title'>): { author?: string } {
  if (row.from_me) return {}
  const name = [row.first_name, row.last_name].filter(Boolean).join(' ')
    || (row.user_username ? `@${row.user_username}` : '')
    || row.sender_chat_title
  return name ? { author: name } : {}
}

/** A database failure becomes a logged 503 — a handled error leaves nothing in Nitro's log. */
async function guarded<T>(what: string, query: () => Promise<T>): Promise<T> {
  try {
    return await query()
  }
  catch (error) {
    if ((error as { statusCode?: number })?.statusCode) throw error
    console.error(`[telegram-db] could not ${what}:`, error)
    throw createError({ statusCode: 503, statusMessage: 'Reading Telegram chats is temporarily unavailable', cause: error })
  }
}
