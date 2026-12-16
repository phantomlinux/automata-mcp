import type postgres from 'postgres'
import type { Sql } from '../db.ts'
import type { ChatRow, ChatType, MessageRow, UserRow } from './convert.ts'
import { stubType } from './convert.ts'

/** A channel `getChannelDifference` can catch up, as `chats` stores it. */
export type TrackedChannel = { chat_id: string, access_hash: string, channel_pts: number }

/**
 * Every write sync makes, scoped to one session.
 *
 * Upserts are idempotent on purpose: the same message routinely arrives more
 * than once — from a live update, from teleproto's own difference fetch, from
 * ours, and from a backfill page — and the order is not guaranteed.
 *
 * **A tombstone is never resurrected.** Every message upsert is conditional on
 * `deleted_at IS NULL`, so a backfill page fetched a moment before a deletion
 * cannot put the deleted text back.
 *
 * **One session's writes run one at a time (#220).** The live queue, the channel
 * catch-up worker, the dialog pass, backfill and sends all write the same few
 * `chats` and `messages` rows, each in its own order, and Postgres answered two
 * of them overlapping with `deadlock detected` — losing a reconcile, or sending a
 * live batch down the one-at-a-time path. Every method here that writes `users`,
 * `chats` or `messages` goes through `serialized`, a per-session queue shared by
 * every SyncStore for that session in this process (a rebuilt client's syncer
 * and the old one's last write included). Sessions never share rows, so this
 * costs no concurrency between them. It is held only around database work —
 * never around a request to Telegram — and statement_timeout bounds each
 * statement under it. Reads take no lock.
 *
 * Two backstops for a writer outside this process (an overlapping deploy, a
 * repair script): every multi-row statement lists its rows in key order, so two
 * writers lock shared rows in the same order; and a transaction that still dies
 * with a deadlock or serialization failure is run once more before its caller
 * hears about it.
 */

type Db = Sql | postgres.TransactionSql

/**
 * One chat write, in the order the one-at-a-time path would have made it. Kept
 * as a list rather than folded by the caller because `refresh` depends on what
 * came before it: it touches a chat only if the chat exists by then.
 */
export type ChatOp =
  /** An entity that merely passed by: refreshes a chat this session has, never creates one. */
  | { op: 'refresh', row: ChatRow }
  /** The chat a stored message belongs to, with its entity. */
  | { op: 'upsert', row: ChatRow }
  /** The chat a stored message belongs to, whose entity has not arrived. */
  | { op: 'stub', chatId: string }

/** Everything one batch writes, each list in arrival order. */
export interface WriteBatch {
  users?: UserRow[]
  chats?: ChatOp[]
  messages?: MessageRow[]
  /** Per channel, the highest pts the batch's messages justify. Only moves forward. */
  channelPts?: Map<string, number>
  migrations?: { from: string, to: string }[]
}

export type BackfillStop = 'start' | 'days' | 'count' | 'skipped' | 'inaccessible'

export interface BackfillChat {
  chat_id: string
  type: ChatType
  access_hash: string | null
  backfill_cursor: string | null
  backfill_count: number
  /**
   * Raised by `extendBackfill`; null = the deployment's per-chat setting. Set on
   * a broadcast channel = its owner opted in to its history.
   */
  backfill_limit: number | null
}

export interface KnownChat {
  chat_id: string
  type: ChatType
  title: string | null
  username: string | null
  access_hash: string | null
  migrated_to: string | null
}

export interface ChatListing {
  chatId: string
  type: ChatType
  title: string | null
  username: string | null
  isForum: boolean
  participantCount: number | null
  unreadCount: number
  lastMessageAt: string | null
  archived: boolean
  migratedTo: string | null
  backfillComplete: boolean
  backfillStopped: BackfillStop | null
  oldestSyncedAt: string | null
}

const INT4 = 23
const INT8 = 20
const TIMESTAMPTZ = 1184

/**
 * Rows per statement in `wipe`. Deleting a row only marks it (the indexes are
 * cleaned by vacuum), so a batch this size takes a fraction of a second and
 * stays far inside the 15 s statement_timeout on a loaded database.
 */
const WIPE_BATCH_ROWS = 5_000

/** Postgres's answers for a transaction that lost to another and is worth running again. */
const RETRYABLE = new Set(['40P01', '40001'])

/** Per session: the tail of its write queue. Removed once the queue is empty. */
const writeQueues = new Map<string, Promise<void>>()

/**
 * Run `task` after every write already queued for `sessionId`, and before any
 * queued after it. A deadlock or serialization failure is retried once.
 */
async function serialized<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
  const previous = writeQueues.get(sessionId) ?? Promise.resolve()
  const run = previous.then(() => retryOnce(sessionId, task))
  const tail = run.then(() => {}, () => {})
  writeQueues.set(sessionId, tail)
  try {
    return await run
  }
  finally {
    if (writeQueues.get(sessionId) === tail) writeQueues.delete(sessionId)
  }
}

async function retryOnce<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
  try {
    return await task()
  }
  catch (error) {
    const code = (error as { code?: unknown } | undefined)?.code
    if (typeof code !== 'string' || !RETRYABLE.has(code)) throw error
    console.info(`[sync] ${sessionId}: a write lost to another (${code}); running it again`)
    return await task()
  }
}

export class SyncStore {
  private readonly sql: Sql
  private readonly sessionId: string

  constructor(sql: Sql, sessionId: string) {
    this.sql = sql
    this.sessionId = sessionId
  }

  /** Every write goes through here: see the note on serialisation above. */
  private write<T>(task: () => Promise<T>): Promise<T> {
    return serialized(this.sessionId, task)
  }

  async upsertUsers(rows: UserRow[]): Promise<void> {
    await this.write(async () => { await this.usersQuery(this.sql, rows) })
  }

  private usersQuery(db: Db, rows: UserRow[]) {
    const unique = mergeUsers(rows)
    if (unique.length === 0) return undefined
    return db`
      INSERT INTO users ${db(unique.map(row => ({ session_id: this.sessionId, ...row })))}
      ON CONFLICT (session_id, user_id) DO UPDATE SET
        first_name = COALESCE(EXCLUDED.first_name, users.first_name),
        last_name = EXCLUDED.last_name,
        username = EXCLUDED.username,
        phone = COALESCE(EXCLUDED.phone, users.phone),
        access_hash = COALESCE(EXCLUDED.access_hash, users.access_hash),
        is_bot = EXCLUDED.is_bot,
        updated_at = now()`
  }

  /** Chats that carry messages: created when new, refreshed when known. */
  async upsertChats(rows: ChatRow[]): Promise<void> {
    await this.write(async () => { await this.chatsQuery(this.sql, rows) })
  }

  private chatsQuery(db: Db, rows: ChatRow[]) {
    const unique = mergeChats(rows)
    if (unique.length === 0) return undefined
    return db`
      INSERT INTO chats ${db(unique.map(row => ({ session_id: this.sessionId, ...row })))}
      ON CONFLICT (session_id, chat_id) DO UPDATE SET
        type = EXCLUDED.type,
        title = COALESCE(EXCLUDED.title, chats.title),
        username = COALESCE(EXCLUDED.username, chats.username),
        access_hash = COALESCE(EXCLUDED.access_hash, chats.access_hash),
        is_forum = EXCLUDED.is_forum,
        participant_count = COALESCE(EXCLUDED.participant_count, chats.participant_count),
        migrated_to = COALESCE(EXCLUDED.migrated_to, chats.migrated_to),
        updated_at = now()`
  }

  /**
   * Refresh chats this session already has, from entities that merely passed by
   * (a forward's origin, a group member). Never creates one: a channel someone
   * forwarded from is not a chat of yours.
   */
  async refreshKnownChats(rows: ChatRow[]): Promise<void> {
    await this.write(async () => {
      const known = await this.existingChats(this.sql, rows.map(row => row.chat_id))
      await this.chatsQuery(this.sql, rows.filter(row => known.has(row.chat_id)))
    })
  }

  private async existingChats(db: Db, chatIds: string[]): Promise<Set<string>> {
    const unique = [...new Set(chatIds)]
    if (unique.length === 0) return new Set()
    const rows = await db<{ chat_id: string }[]>`
      SELECT chat_id FROM chats
      WHERE session_id = ${this.sessionId} AND chat_id = ANY(${db.array(unique, INT8)})`
    return new Set(rows.map(row => row.chat_id))
  }

  /** A placeholder row for a chat whose entity has not arrived, so its messages can be stored. */
  async ensureChats(chatIds: string[]): Promise<void> {
    await this.write(async () => { await this.stubsQuery(this.sql, chatIds) })
  }

  private stubsQuery(db: Db, chatIds: string[]) {
    const unique = [...new Set(chatIds)].sort(byId)
    if (unique.length === 0) return undefined
    return db`
      INSERT INTO chats ${db(unique.map(chatId => ({ session_id: this.sessionId, chat_id: chatId, type: stubType(chatId) })))}
      ON CONFLICT (session_id, chat_id) DO NOTHING`
  }

  async updateDialog(chatId: string, dialog: {
    topMessageId: number
    unreadCount: number
    lastMessageAt: Date | null
    archived: boolean
    pts: number | null
  }): Promise<void> {
    await this.write(() => this.sql`
      UPDATE chats SET
        top_message_id = GREATEST(top_message_id, ${dialog.topMessageId}),
        unread_count = ${dialog.unreadCount},
        last_message_at = GREATEST(last_message_at, ${dialog.lastMessageAt}),
        archived = ${dialog.archived},
        channel_pts = COALESCE(channel_pts, ${dialog.pts}),
        updated_at = now()
      WHERE session_id = ${this.sessionId} AND chat_id = ${chatId}`)
  }

  async upsertMessages(rows: MessageRow[]): Promise<void> {
    await this.write(async () => {
      for (const query of this.messagesQueries(this.sql, rows)) await query
    })
  }

  /**
   * The upsert, then the chats' latest-message bookkeeping. Run in this order.
   *
   * **A copy that changes nothing writes nothing (#351).** Re-deliveries are the
   * norm (live, catch-up, fill-forward, backfill overlap), and each rewrite of an
   * unchanged row left a dead tuple plus entries in every index, the text GIN
   * included — enough dead pages that every autovacuum ran its full index pass and
   * stalled other sessions' writes into statement_timeout. So the conflict clause
   * also requires the row to differ from what SET would write, over the same
   * columns. The two column lists mirror one another (and `mergeMessages`, should
   * a column ever fold other than last-wins); change them together. A column in
   * SET but missing from the comparison is silently not updated when it alone
   * changes. The rows that end up stored are the same either way; `latest` below
   * reads every incoming row, not the updated ones.
   *
   * Reactions are not stored (#355); migration 0009 dropped their column.
   */
  private messagesQueries(db: Db, rows: MessageRow[]) {
    const unique = mergeMessages(rows)
    if (unique.length === 0) return []
    const json = (value: unknown) => value === null ? null : db.json(value as postgres.JSONValue)

    const upsert = db`
      INSERT INTO messages ${db(unique.map(row => ({
        session_id: this.sessionId,
        chat_id: row.chat_id,
        message_id: row.message_id,
        in_channel: row.in_channel,
        sender_id: row.sender_id,
        from_me: row.from_me,
        date: row.date,
        edit_date: row.edit_date,
        text: row.text,
        media_type: row.media_type,
        entities: json(row.entities),
        mentioned_user_ids: db.array(row.mentioned_user_ids, INT8),
        reply_to_id: row.reply_to_id,
        topic_id: row.topic_id,
        fwd_from: json(row.fwd_from),
        service_action: json(row.service_action),
        grouped_id: row.grouped_id,
      })))}
      ON CONFLICT (session_id, chat_id, message_id) DO UPDATE SET
        sender_id = EXCLUDED.sender_id,
        from_me = EXCLUDED.from_me,
        date = EXCLUDED.date,
        edit_date = EXCLUDED.edit_date,
        text = EXCLUDED.text,
        media_type = EXCLUDED.media_type,
        entities = EXCLUDED.entities,
        mentioned_user_ids = EXCLUDED.mentioned_user_ids,
        reply_to_id = EXCLUDED.reply_to_id,
        topic_id = EXCLUDED.topic_id,
        fwd_from = EXCLUDED.fwd_from,
        service_action = EXCLUDED.service_action,
        grouped_id = EXCLUDED.grouped_id
      WHERE messages.deleted_at IS NULL
        AND (messages.sender_id, messages.from_me, messages.date, messages.edit_date,
             messages.text, messages.media_type, messages.entities, messages.mentioned_user_ids,
             messages.reply_to_id, messages.topic_id, messages.fwd_from, messages.service_action,
             messages.grouped_id)
          IS DISTINCT FROM
            (EXCLUDED.sender_id, EXCLUDED.from_me, EXCLUDED.date, EXCLUDED.edit_date,
             EXCLUDED.text, EXCLUDED.media_type, EXCLUDED.entities, EXCLUDED.mentioned_user_ids,
             EXCLUDED.reply_to_id, EXCLUDED.topic_id, EXCLUDED.fwd_from, EXCLUDED.service_action,
             EXCLUDED.grouped_id)`

    // Over every row, not the merged ones: GREATEST is what one write per row
    // would have arrived at, whichever copy of a message carried the larger value.
    // Grouped in chat order, so the chats are reached in that order.
    const latest = db`
      UPDATE chats SET
        last_message_at = GREATEST(chats.last_message_at, latest.date),
        top_message_id = GREATEST(chats.top_message_id, latest.message_id)
      FROM (
        SELECT chat_id, max(date) AS date, max(message_id) AS message_id
        FROM unnest(
          ${db.array(rows.map(row => row.chat_id), INT8)}::bigint[],
          ${db.array(rows.map(row => row.date.toISOString()), TIMESTAMPTZ)}::timestamptz[],
          ${db.array(rows.map(row => String(row.message_id)), INT8)}::bigint[]
        ) AS m (chat_id, date, message_id)
        GROUP BY chat_id
        ORDER BY chat_id
      ) AS latest
      WHERE chats.session_id = ${this.sessionId} AND chats.chat_id = latest.chat_id`

    return [upsert, latest]
  }

  /**
   * A batch of sync writes in one transaction, one statement per table.
   *
   * Comes out the same as making each write in `batch` one at a time, in order:
   * rows are merged by key the way their `ON CONFLICT` would have folded them
   * (`mergeUsers`, `mergeChats`, `mergeMessages`), `refresh` ops are resolved
   * against the chats that exist at that point in the sequence, and pts only
   * moves forward, so the order of the pts writes does not matter.
   *
   * The caller decides what may share a batch. Anything whose effect depends on
   * its position relative to these upserts — a deletion, an exact pts — is not
   * expressible here and has to be applied on its own.
   *
   * After the one read `refresh` needs, the statements go out pipelined: on a
   * transaction's connection postgres.js sends them back to back and Postgres
   * runs them in order, so the batch costs a handful of round trips whatever
   * its size. All or nothing: pts advances only with the messages that justify it.
   */
  async writeBatch(batch: WriteBatch): Promise<void> {
    const ops = batch.chats ?? []
    const messages = batch.messages ?? []
    const migrations = batch.migrations ?? []
    const channelPts = [...(batch.channelPts ?? new Map<string, number>())].sort(([a], [b]) => byId(a, b))
    const refreshIds = ops.flatMap(op => op.op === 'refresh' ? [op.row.chat_id] : [])

    await this.write(() => this.sql.begin(async (tx) => {
      const { rows, stubs } = resolveChatOps(ops, await this.existingChats(tx, refreshIds))
      const queries = [
        this.usersQuery(tx, batch.users ?? []),
        // Stubs before the upserts: a chat stubbed and then upserted in the same
        // batch ends as the upsert over a stub, which is what it would have been.
        this.stubsQuery(tx, stubs),
        this.chatsQuery(tx, rows),
        ...this.messagesQueries(tx, messages),
        channelPts.length === 0 ? undefined : tx`
          UPDATE chats SET channel_pts = GREATEST(COALESCE(chats.channel_pts, 0), p.pts)
          FROM unnest(
            ${tx.array(channelPts.map(([chatId]) => chatId), INT8)}::bigint[],
            ${tx.array(channelPts.map(([, pts]) => pts), INT4)}::integer[]
          ) AS p (chat_id, pts)
          WHERE chats.session_id = ${this.sessionId} AND chats.chat_id = p.chat_id`,
        ...migrations.flatMap(({ from, to }) => [
          this.stubsQuery(tx, [from]),
          this.migratedQuery(tx, from, to),
        ]),
      ]
      await Promise.all(queries.filter(query => query !== undefined))
    }))
  }

  /** Deletions from private chats and basic groups arrive as bare ids; see messages_common_box_id. */
  async tombstoneCommon(messageIds: number[]): Promise<void> {
    if (messageIds.length === 0) return
    await this.write(() => this.sql`
      UPDATE messages SET text = NULL, entities = NULL, deleted_at = now()
      WHERE session_id = ${this.sessionId} AND NOT in_channel AND deleted_at IS NULL
        AND message_id = ANY(${this.sql.array(messageIds.map(String), INT8)})`)
  }

  async tombstoneInChat(chatId: string, messageIds: number[]): Promise<void> {
    if (messageIds.length === 0) return
    await this.write(() => this.sql`
      UPDATE messages SET text = NULL, entities = NULL, deleted_at = now()
      WHERE session_id = ${this.sessionId} AND chat_id = ${chatId} AND deleted_at IS NULL
        AND message_id = ANY(${this.sql.array(messageIds.map(String), INT8)})`)
  }

  private migratedQuery(db: Db, fromChatId: string, toChatId: string) {
    return db`
      UPDATE chats SET migrated_to = ${toChatId}, updated_at = now()
      WHERE session_id = ${this.sessionId} AND chat_id = ${fromChatId}`
  }

  /**
   * `exact` for a value from a difference, which is authoritative. Otherwise the
   * pts only moves forward: live updates can be applied out of order.
   */
  async setChannelPts(chatId: string, pts: number | null, exact: boolean): Promise<void> {
    if (exact) {
      await this.write(() => this.sql`UPDATE chats SET channel_pts = ${pts} WHERE session_id = ${this.sessionId} AND chat_id = ${chatId}`)
      return
    }
    await this.write(() => this.sql`
      UPDATE chats SET channel_pts = GREATEST(COALESCE(channel_pts, 0), ${pts})
      WHERE session_id = ${this.sessionId} AND chat_id = ${chatId}`)
  }

  async setGap(chatId: string): Promise<void> {
    await this.write(() => this.sql`
      UPDATE chats SET gap_since = COALESCE(gap_since, now())
      WHERE session_id = ${this.sessionId} AND chat_id = ${chatId}`)
  }

  async maxMessageId(chatId: string): Promise<number | null> {
    const [row] = await this.sql<{ max: string | null }[]>`
      SELECT max(message_id)::text AS max FROM messages
      WHERE session_id = ${this.sessionId} AND chat_id = ${chatId}`
    return row?.max ? Number(row.max) : null
  }

  async chat(chatId: string): Promise<KnownChat | undefined> {
    const [row] = await this.sql<KnownChat[]>`
      SELECT chat_id, type, title, username, access_hash, migrated_to FROM chats
      WHERE session_id = ${this.sessionId} AND chat_id = ${chatId}`
    return row
  }

  async userAccessHash(userId: string): Promise<string | null> {
    const [row] = await this.sql<{ access_hash: string | null }[]>`
      SELECT access_hash FROM users WHERE session_id = ${this.sessionId} AND user_id = ${userId}`
    return row?.access_hash ?? null
  }

  async nextBackfillChat(): Promise<BackfillChat | undefined> {
    const [row] = await this.sql<BackfillChat[]>`
      SELECT chat_id, type, access_hash, backfill_cursor, backfill_count, backfill_limit FROM chats
      WHERE session_id = ${this.sessionId} AND backfill_stopped IS NULL
      ORDER BY last_message_at DESC NULLS LAST, chat_id DESC
      LIMIT 1`
    return row
  }

  async recordBackfill(chatId: string, page: {
    cursor: number | null
    added: number
    oldest: Date | null
    stopped: BackfillStop | null
  }): Promise<void> {
    await this.write(() => this.sql`
      UPDATE chats SET
        backfill_cursor = COALESCE(${page.cursor}, backfill_cursor),
        backfill_count = backfill_count + ${page.added},
        oldest_synced_at = LEAST(oldest_synced_at, ${page.oldest}),
        backfill_stopped = ${page.stopped},
        backfill_complete = (${page.stopped}::text IS NOT DISTINCT FROM 'start'),
        updated_at = now()
      WHERE session_id = ${this.sessionId} AND chat_id = ${chatId}`)
  }

  async stopBackfill(chatId: string, reason: BackfillStop): Promise<void> {
    await this.recordBackfill(chatId, { cursor: null, added: 0, oldest: null, stopped: reason })
  }

  /**
   * Let a chat whose backfill stopped at its message count fetch `more` older
   * messages, from where it stopped (the cursor is kept). With `channel`, also a
   * broadcast channel that was `skipped`: the owner opted in to that one
   * channel's history, and the `backfill_limit` this sets is what lets
   * `backfillPage` fetch it past `TELEGRAM_BACKFILL_BROADCAST`.
   *
   * Only a chat stopped by `count` (or `skipped`, with `channel`): one still
   * fetching has nothing to extend, and `days`, `start` and `inaccessible` are
   * not lifted by fetching more — the day limit in particular is the plan's, and
   * stays. Conditional on the stop in the same statement, so two requests racing
   * extend once. Answers the chat's state either way; `extended` says whether
   * this call did it.
   */
  async extendBackfill(chatId: string, more: number, channel: boolean): Promise<{
    extended: boolean
    stopped: BackfillStop | null
    count: number
    limit: number | null
  } | undefined> {
    return await this.write(async () => {
      const [updated] = await this.sql<{ backfill_stopped: BackfillStop | null, backfill_count: number, backfill_limit: number | null }[]>`
        UPDATE chats SET backfill_limit = backfill_count + ${more}, backfill_stopped = NULL,
          backfill_complete = false, updated_at = now()
        WHERE session_id = ${this.sessionId} AND chat_id = ${chatId}
          AND (backfill_stopped = 'count' OR (${channel}::boolean AND backfill_stopped = 'skipped'))
        RETURNING backfill_stopped, backfill_count, backfill_limit`
      if (updated) {
        return { extended: true, stopped: updated.backfill_stopped, count: updated.backfill_count, limit: updated.backfill_limit }
      }
      const [row] = await this.sql<{ backfill_stopped: BackfillStop | null, backfill_count: number, backfill_limit: number | null }[]>`
        SELECT backfill_stopped, backfill_count, backfill_limit FROM chats
        WHERE session_id = ${this.sessionId} AND chat_id = ${chatId}`
      return row && { extended: false, stopped: row.backfill_stopped, count: row.backfill_count, limit: row.backfill_limit }
    })
  }

  /** Every channel that can be caught up, most recently active first. */
  async channelsForCatchUp(): Promise<TrackedChannel[]> {
    return await this.sql<TrackedChannel[]>`
      SELECT chat_id, access_hash, channel_pts FROM chats
      WHERE ${this.catchUpEligible()}
      ORDER BY last_message_at DESC NULLS LAST`
  }

  /** One channel, if it can be caught up. */
  async channelForCatchUp(chatId: string): Promise<TrackedChannel | undefined> {
    const [row] = await this.sql<TrackedChannel[]>`
      SELECT chat_id, access_hash, channel_pts FROM chats
      WHERE ${this.catchUpEligible()} AND chat_id = ${chatId}`
    return row
  }

  /** The one rule for which chats `getChannelDifference` can catch up. */
  private catchUpEligible() {
    return this.sql`session_id = ${this.sessionId} AND chat_id <= -1000000000000
        AND channel_pts IS NOT NULL AND access_hash IS NOT NULL AND migrated_to IS NULL`
  }

  async markDialogsSynced(): Promise<void> {
    await this.sql`UPDATE sessions SET dialogs_synced_at = now() WHERE id = ${this.sessionId}`
  }

  async saveUpdateState(state: { pts: number, qts: number, date: number, seq: number }): Promise<void> {
    await this.sql`
      UPDATE sessions SET update_pts = ${state.pts}, update_qts = ${state.qts},
        update_date = ${state.date}, update_seq = ${state.seq}
      WHERE id = ${this.sessionId}`
  }

  /**
   * Everything synced for this session.
   *
   * **Messages and users go first, in batches (#303).** One `DELETE FROM chats`
   * cascading to every message ran as a single statement under the pool's 15 s
   * `statement_timeout`, and on an account with a lot of history it ran out —
   * the connection could not be deleted. Each batch is its own statement and
   * commits on its own, so no statement holds the timeout however large the
   * account, and a wipe cut short (the database going away) is finished by the
   * caller's retry rather than started over. What is left for the closing
   * transaction is the chat rows and whatever arrived meanwhile.
   *
   * **Each batch starts after the last one's key**, never from the start of the
   * session's range: deleted rows stay in the index until vacuum, so a batch
   * asking for "the first N" walks past every row deleted before it — measured
   * on 1.5M messages, batches grew from ~50 ms to ~130 ms by the end, so the
   * whole wipe was quadratic in the account's size; from the last key they stay
   * flat (~35 ms).
   *
   * Still one `write`: nothing else of this session's writes in between, and
   * a batch never meets a live upsert for the same rows (#220).
   */
  async wipe(): Promise<void> {
    await this.write(async () => {
      let message: { chat_id: string, message_id: string } | undefined
      for (;;) {
        const [batch] = await this.sql<{ n: number, chat_id: string | null, message_id: string | null }[]>`
          WITH batch AS (
            SELECT chat_id, message_id FROM messages
            WHERE session_id = ${this.sessionId}
              ${message ? this.sql`AND (chat_id, message_id) > (${message.chat_id}, ${message.message_id})` : this.sql``}
            ORDER BY chat_id, message_id
            LIMIT ${WIPE_BATCH_ROWS}
          ), gone AS (
            DELETE FROM messages m USING batch b
            WHERE m.session_id = ${this.sessionId} AND m.chat_id = b.chat_id AND m.message_id = b.message_id
          ), last AS (
            SELECT chat_id, message_id FROM batch ORDER BY chat_id DESC, message_id DESC LIMIT 1
          )
          SELECT (SELECT count(*)::int FROM batch) AS n, last.chat_id, last.message_id
          FROM (SELECT 1) one LEFT JOIN last ON true`
        if (!batch || batch.n < WIPE_BATCH_ROWS || batch.chat_id === null || batch.message_id === null) break
        message = { chat_id: batch.chat_id, message_id: batch.message_id }
      }

      let user: string | undefined
      for (;;) {
        const [batch] = await this.sql<{ n: number, user_id: string | null }[]>`
          WITH batch AS (
            SELECT user_id FROM users
            WHERE session_id = ${this.sessionId} ${user ? this.sql`AND user_id > ${user}` : this.sql``}
            ORDER BY user_id
            LIMIT ${WIPE_BATCH_ROWS}
          ), gone AS (
            DELETE FROM users u USING batch b
            WHERE u.session_id = ${this.sessionId} AND u.user_id = b.user_id
          )
          SELECT (SELECT count(*)::int FROM batch) AS n, (SELECT max(user_id) FROM batch) AS user_id`
        if (!batch || batch.n < WIPE_BATCH_ROWS || batch.user_id === null) break
        user = batch.user_id
      }

      await this.sql.begin(async (tx) => {
        await tx`DELETE FROM chats WHERE session_id = ${this.sessionId}`
        await tx`DELETE FROM users WHERE session_id = ${this.sessionId}`
        await tx`
          UPDATE sessions SET data_user_id = NULL, dialogs_synced_at = NULL,
            update_pts = NULL, update_qts = NULL, update_date = NULL, update_seq = NULL
          WHERE id = ${this.sessionId}`
      })
    })
  }

  async listChats(take: number, skip: number): Promise<{ chats: ChatListing[], hasMore: boolean }> {
    const rows = await this.sql<{
      chat_id: string
      type: ChatType
      title: string | null
      username: string | null
      is_forum: boolean
      participant_count: number | null
      unread_count: number
      last_message_at: Date | null
      archived: boolean
      migrated_to: string | null
      backfill_complete: boolean
      backfill_stopped: BackfillStop | null
      oldest_synced_at: Date | null
    }[]>`
      SELECT chat_id, type, title, username, is_forum, participant_count, unread_count, last_message_at,
             archived, migrated_to, backfill_complete, backfill_stopped, oldest_synced_at
      FROM chats WHERE session_id = ${this.sessionId}
      ORDER BY last_message_at DESC NULLS LAST, chat_id DESC
      LIMIT ${take + 1} OFFSET ${skip}`

    return {
      hasMore: rows.length > take,
      chats: rows.slice(0, take).map(row => ({
        chatId: row.chat_id,
        type: row.type,
        title: row.title,
        username: row.username,
        isForum: row.is_forum,
        participantCount: row.participant_count,
        unreadCount: row.unread_count,
        lastMessageAt: row.last_message_at?.toISOString() ?? null,
        archived: row.archived,
        migratedTo: row.migrated_to,
        backfillComplete: row.backfill_complete,
        backfillStopped: row.backfill_stopped,
        oldestSyncedAt: row.oldest_synced_at?.toISOString() ?? null,
      })),
    }
  }
}

/**
 * Which chat rows a batch upserts and which chats it stubs, from its ops in order.
 * `existing` = the chats a `refresh` names that exist before the batch.
 */
function resolveChatOps(ops: ChatOp[], existing: Set<string>): { rows: ChatRow[], stubs: string[] } {
  const exists = new Set(existing)
  const rows: ChatRow[] = []
  const stubs: string[] = []
  for (const op of ops) {
    if (op.op === 'refresh') {
      if (exists.has(op.row.chat_id)) rows.push(op.row)
    }
    else if (op.op === 'upsert') {
      rows.push(op.row)
      exists.add(op.row.chat_id)
    }
    else if (!exists.has(op.chatId)) {
      // A chat that existed before the batch but no `refresh` asked about lands
      // here too; the stub insert does nothing to it.
      stubs.push(op.chatId)
      exists.add(op.chatId)
    }
  }
  return { rows, stubs }
}

/*
 * Postgres refuses an upsert that touches one row twice, so rows sharing a key
 * are folded first — and folded the way their `ON CONFLICT` clause would have
 * folded them had each been written on its own: a COALESCE column keeps the last
 * non-null value, every other column takes the last row's. Last-wins alone would
 * drop an earlier non-null `phone` or `title` that one write per row
 * keeps. Each merge mirrors the SET list of its statement above; change both.
 */

function mergeUsers(rows: UserRow[]): UserRow[] {
  return fold(rows, row => row.user_id, (a, b) => byId(a.user_id, b.user_id), (prev, row) => ({
    ...row,
    first_name: row.first_name ?? prev.first_name,
    phone: row.phone ?? prev.phone,
    access_hash: row.access_hash ?? prev.access_hash,
  }))
}

function mergeChats(rows: ChatRow[]): ChatRow[] {
  return fold(rows, row => row.chat_id, (a, b) => byId(a.chat_id, b.chat_id), (prev, row) => ({
    ...row,
    title: row.title ?? prev.title,
    username: row.username ?? prev.username,
    access_hash: row.access_hash ?? prev.access_hash,
    participant_count: row.participant_count ?? prev.participant_count,
    migrated_to: row.migrated_to ?? prev.migrated_to,
  }))
}

function mergeMessages(rows: MessageRow[]): MessageRow[] {
  const order = (a: MessageRow, b: MessageRow) => byId(a.chat_id, b.chat_id) || a.message_id - b.message_id
  // Every column takes the last copy's value, as the SET list does.
  return fold(rows, row => `${row.chat_id}:${row.message_id}`, order, (_prev, row) => row)
}

/**
 * One row per key, combined in arrival order, then put in key order (`order`):
 * a statement takes its rows' locks in the order it lists them, so two writers
 * sharing rows meet them in the same order. Sorting after the fold leaves
 * folding as it was; rows with distinct keys write the same in any order.
 */
function fold<T>(rows: T[], key: (row: T) => string, order: (a: T, b: T) => number, combine: (prev: T, row: T) => T): T[] {
  const byKey = new Map<string, T>()
  for (const row of rows) {
    const k = key(row)
    const prev = byKey.get(k)
    byKey.set(k, prev === undefined ? row : combine(prev, row))
  }
  return [...byKey.values()].sort(order)
}

/** Numeric order of two bigint ids held as decimal strings. */
function byId(a: string, b: string): number {
  const x = BigInt(a)
  const y = BigInt(b)
  return x < y ? -1 : x > y ? 1 : 0
}
