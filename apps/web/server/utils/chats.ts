import { assertNever } from '#shared/connection'
import type { AppInstance } from './app-db'
import type { EvolutionClient } from './evolution'
import type { MentionDirectory } from './mentions'
import { addSenderNames, applyMentions, authorName, contactsToDirectory, meaningfulName, mentionDirectory, mentionedJidsOf } from './mentions'
import { senderNames } from './sender-names'
import type { ChatActivityRow, MessageSender } from './evolution-db'
import { canReadMessages, lastMessagePayloads, listAccountMessagesPage, listChatActivity, listMessagesPage, senderOf, WRAPPER_KEYS } from './evolution-db'
import type { LidLinks } from './whatsapp-identity'
import { canonicalJid, lidLinks, linkedJidOf, phoneNumberBehind, phoneNumberOf } from './whatsapp-identity'
import type { GroupInfo } from './whatsapp-groups'
import { groupNamesFor } from './whatsapp-groups'
import { interactivePreview, viewOnceInteractive } from './whatsapp-interactive'
import { sharedCache } from './shared-cache'

/**
 * Reading conversations out of Evolution.
 *
 * Shared by the MCP tools and the UI's chat picker so both see the same shape
 * and the same caveats.
 */

export interface ChatSummary {
  /**
   * The conversation's id, to read or reply by. For a person stored under both
   * a LID and a phone-number JID (`whatsapp-identity.ts`), the LID.
   */
  jid: string
  /**
   * Every JID this row covers, present only when that is more than one: a
   * person WhatsApp stored under a LID and a phone number, folded into one row.
   * `read-messages` on `jid` reads all of them.
   */
  jids?: string[]
  name: string
  isGroup: boolean
  /**
   * Bare phone number of a 1:1 chat addressed by phone number. Groups and LID
   * chats (`…@lid`) do not have one — a LID's digits are not a phone number.
   */
  number?: string
  /**
   * The phone number behind a LID chat, bare digits — **present only when
   * WhatsApp has revealed it**, and absence means nothing more than that.
   *
   * Read from `key.remoteJidAlt` on this LID chat's own live messages, and only
   * when the link is one-to-one (`whatsapp-identity.ts`). History import never
   * carries it, a connection with no message database cannot read it, and
   * nothing else is consulted — never a contact name, never `pushName`, never
   * the LID's own digits. Kept apart from `number`, which names how the chat is
   * *addressed*: replying still goes to the LID `jid`, and a token scoped to
   * this chat is scoped to the LID, not to this number.
   */
  phoneNumber?: string
  /**
   * Members in a group, as of the last time WhatsApp was asked about it
   * (`whatsapp-groups.ts`: within about a week, longer while disconnected).
   * Absent when it never was — not zero.
   */
  participantCount?: number
  profilePicUrl?: string
  updatedAt?: string
  /**
   * When the last message in the chat was sent, ISO 8601.
   *
   * Preferred over `updatedAt`, which is the Chat row's mtime and so also moves
   * for a read receipt or an unread-count change. Absent if Evolution's chat row
   * carries no last message — fall back to `updatedAt` for display.
   */
  lastMessageAt?: string
  lastMessagePreview?: string
}

export interface ChatMessage {
  id?: string
  fromMe: boolean
  author?: string
  /**
   * A stable handle for the sender of a received group message: the same value
   * means the same person, named or not. Opaque — a LID's digits where known —
   * so never a phone number to quote or send to. Present even when `author` is,
   * so two people sharing a display name stay apart (#263).
   */
  authorId?: string
  timestamp?: string
  type?: string
  text?: string
  /**
   * The `id` of the message this one edits, when it is an edit.
   *
   * WhatsApp delivers an edit as its own record and never rewrites the original,
   * so history holds both: this row with the new text, and an earlier row that
   * still reads as it did before. Nothing merges the pair — read them as one
   * message that changed, not as two. The target may not be on this page.
   */
  editOf?: string
  /**
   * Content that exists and this server cannot render, named rather than left
   * blank. `text` is absent whenever this is set.
   */
  unreadable?: UnreadableReason
  /**
   * Set only on a message carrying a file — photo, video, voice note, audio,
   * document or sticker — so a caller knows what `download-whatsapp-media` can fetch.
   * Absent on everything else: these keys are additive and never `false`.
   */
  hasMedia?: true
  /** `image`, `video`, `video-note`, `audio`, `voice`, `document` or `sticker`. */
  mediaType?: string
  mimetype?: string
  /** A document's file name, as the sender gave it. */
  fileName?: string
  /** Bytes, as the sender's device reported them. */
  fileSize?: number
}

/**
 * Why a message came back with no text.
 *
 * Both values describe a `secretEncryptedMessage`, which is an *encrypted
 * message edit* — WhatsApp's newer replacement for a plaintext
 * `protocolMessage{type:14}`. Not a view-once, not a disappearing message: a
 * caller told only "encrypted" reports the wrong gap. The payload is AES-GCM
 * under a key derived from the *original* message's
 * `messageContextInfo.messageSecret`, which this row does not carry, so it is
 * unrecoverable from storage. Neither Baileys 7.0.0-rc.9 nor Evolution 2.3.7
 * decrypts it and neither does this app.
 *
 * Two values rather than one because proto3 omits a zero: an absent
 * `secretEncType` means `UNKNOWN = 0`, not `MESSAGE_EDIT`. Reporting an
 * unlabelled row as an edit would be a guess, in the one field whose whole
 * purpose is not to guess.
 */
export type UnreadableReason = 'encrypted-edit' | 'encrypted-content'

export interface ChatQuery {
  /** Page size. */
  take?: number
  /** Rows to skip in the cached listing. */
  skip?: number
}

/**
 * One page of the account's conversations.
 *
 * The envelope is here because the obvious completeness signal is a trap. The
 * dashboard's chat count is `_count.Chat` — rows in Evolution's `Chat` table —
 * while this listing is built from `"Message"`, one row per conversation with
 * messages. History sync writes a `Chat` row for every conversation the phone
 * lists but persists only the messages it actually delivered, so the listing is
 * legitimately shorter and no amount of paging closes the gap. Comparing the two
 * announces a truncation that is not there and offers a next page that comes
 * back empty.
 */
export interface ChatPage {
  chats: ChatSummary[]
  /**
   * There is another page behind this one.
   *
   * From the length of the whole cached listing this page was sliced from,
   * which is exact — never from `_count.Chat`, which counts a different
   * population entirely.
   */
  hasMore: boolean
}

/**
 * The most chats one listing will hold when it has to be searched or sorted by
 * name in memory. A ceiling on memory and response time, not a statement about
 * the account: going past it sets `truncated`, which the caller must report
 * rather than present as the end.
 */
const CHAT_LISTING_CAP = 10_000
/** One request to Evolution, on the fallback path only. Large on purpose. */
const FIND_CHATS_PAGE = 2000

/** A chat on its way out: the summary, plus where its preview still lives. */
interface ListedChat extends ChatSummary {
  /** `"Message".id` of the last message, when the listing came from SQL. */
  lastRowId?: string
}

interface ChatListing {
  /** The requested window of the listing, named but not yet previewed. */
  chats: ListedChat[]
  /** Chats in the whole listing, not in this window. */
  total: number
  /**
   * The fallback walk stopped at its cap: the account holds more than this.
   *
   * Deliberately separate from `failed` below — "more than I will hold" and "I
   * could not finish asking" need different words in front of a user.
   */
  truncated: boolean
  /** A read failed, so the listing may be short or empty. */
  failed: boolean
}

/**
 * One window of the account's conversations, most recent activity first.
 *
 * **One read per account per minute, shared by every page and caller (#174).**
 * `listChatActivity` answers with the whole listing — a loose index scan whose
 * cost follows the number of chats — and `chatActivityCache` keeps that answer
 * for `CHAT_ACTIVITY_TTL_MS`, in Redis when `NUXT_REDIS_URL` is set, else
 * in-process (`shared-cache.ts`). Pages are sliced out of it here, so paging
 * the dashboard dialog, the scope picker walking the list, and an agent calling
 * `list-chats` in a loop all reuse one read. The cost: a message sent a moment
 * ago can take up to that long to move its chat to the top. Before #174 this
 * was read live, as one aggregate over every message of the account per page,
 * and large accounts timed out.
 *
 * Only the window is named (`nameChats`): names come from their own caches —
 * `contactDirectory()` and the group listing — and naming thousands of chats
 * per page would be the cost this avoids.
 *
 * A connection with no message database (its own Evolution server, no
 * `evolution_db_url`) cannot run that query, so it keeps the old `findChats`
 * walk, uncached.
 *
 * A failure is reported, not thrown, and never cached: an empty first page is
 * already the honest answer for a freshly paired account and must not break
 * the scope picker. The callers decide what a failed later page means.
 */
async function chatListing(instance: AppInstance, window: { limit: number, offset: number }): Promise<ChatListing> {
  if (!canReadMessages(instance)) return walkFindChats(instance, window)

  let rows: ChatActivityRow[]
  try {
    rows = await chatActivityCache.get(instance.id, async () => {
      // Before the listing, so the fold happens in SQL and the listing counts
      // people. Never throws: a failed read serves the last good links, or none.
      const links = await lidLinks(instance)
      return await listChatActivity(instance, links.lidOf)
    })
  }
  catch (error) {
    // Also covers resolving the Evolution instance id, which can fail before
    // the query runs and logs nothing of its own.
    console.error('[chats] could not list conversations:', error)
    return { chats: [], total: 0, truncated: false, failed: true }
  }

  const chats = await nameChats(instance, rows.slice(window.offset, window.offset + window.limit).map(row => ({
    jid: row.jid,
    jids: row.jids,
    lastMessageAt: isoFromEpochSeconds(row.lastTimestamp),
    lastRowId: row.lastRowId ?? undefined,
  })))

  return { chats, total: rows.length, truncated: false, failed: false }
}

/**
 * How long one account's chat listing is served before it is read again.
 * Short, so "a new message moves its chat up" still holds within a minute.
 */
const CHAT_ACTIVITY_TTL_MS = 60_000

/**
 * The whole listing per connection id: JIDs, timestamps and row ids — never a
 * name, a preview or message content. Unscoped, like the read it caches: chat
 * scope is applied by the callers after slicing, as before.
 */
const chatActivityCache = sharedCache<ChatActivityRow[]>({ namespace: 'chat-activity', ttlMs: CHAT_ACTIVITY_TTL_MS })

/**
 * The fallback for a connection whose messages this app cannot read: walk
 * `findChats` to the end, name it, and slice the window out.
 *
 * The order is `updatedAt DESC`, which live traffic reshuffles between requests,
 * so pages are deduped by JID rather than trusted to be disjoint. Evolution's
 * `unreadCount` is dropped, as on the SQL path — see `listChatActivity`.
 */
async function walkFindChats(instance: AppInstance, window: { limit: number, offset: number }): Promise<ChatListing> {
  const evolution = evolutionClientForInstance(instance)

  const byJid = new Map<string, ChatDraft>()
  let truncated = false
  let failed = false

  for (let skip = 0; ; skip += FIND_CHATS_PAGE) {
    let rows: EvolutionChatRow[] | undefined
    try {
      rows = await evolution<EvolutionChatRow[]>(
        `/chat/findChats/${encodeURIComponent(instance.name)}`,
        { method: 'POST', body: { take: FIND_CHATS_PAGE, skip } },
      )
    }
    catch (error) {
      console.error('[chats] could not list conversations:', error)
      rows = undefined
    }

    if (!Array.isArray(rows)) {
      // Keep whatever earlier pages produced; the callers say what a short
      // listing means.
      failed = true
      break
    }

    for (const row of rows) {
      if (typeof row?.remoteJid !== 'string') continue
      const jid = row.remoteJid
      if (byJid.has(jid)) continue
      byJid.set(jid, {
        jid,
        chatName: meaningfulName(row.pushName, jid.split('@')[0]!),
        profilePicUrl: row.profilePicUrl ?? undefined,
        updatedAt: row.updatedAt ?? undefined,
        lastMessageAt: isoFromEpochSeconds(row.lastMessage?.messageTimestamp),
        // Unwrapped for the same reason the read path is: an album item or an
        // edited caption previews as blank otherwise.
        lastMessagePreview: chatPreviewOf(row.lastMessage?.message),
      })
    }

    if (rows.length < FIND_CHATS_PAGE) break
    if (byJid.size >= CHAT_LISTING_CAP) {
      truncated = true
      break
    }
  }

  const drafts = [...byJid.values()]
  return {
    chats: await nameChats(instance, drafts.slice(window.offset, window.offset + window.limit)),
    total: drafts.length,
    truncated,
    failed,
  }
}

/** What a listing knows about a chat before it is named. */
interface ChatDraft {
  jid: string
  /** Every stored JID folded into this row. Only the SQL path folds. */
  jids?: string[]
  /** A name the listing itself carried. Only the fallback walk has one. */
  chatName?: string
  profilePicUrl?: string
  updatedAt?: string
  lastMessageAt?: string
  lastMessagePreview?: string
  lastRowId?: string
}

/**
 * Name a window of chats from the contact and group caches.
 *
 * A group's subject is authoritative; for a person the saved contact name is
 * what they expect to read. Everything falls through to the bare id, which is
 * still a truthful label — just not a helpful one.
 */
async function nameChats(instance: AppInstance, drafts: ChatDraft[]): Promise<ListedChat[]> {
  if (!drafts.length) return []

  // Only touch the group cache when it can change an answer.
  const groupJids = drafts.filter(draft => draft.jid.endsWith('@g.us') && !draft.chatName).map(draft => draft.jid)
  const { groups, contacts, links } = await nameSources(instance, groupJids)

  return drafts.map((draft) => {
    const isGroup = draft.jid.endsWith('@g.us')
    const person = isGroup ? undefined : personOf(contacts, links, draft.jid)
    const contact = isGroup ? contacts.get(draft.jid) : person?.contact
    const group = groups.get(draft.jid)

    const name = isGroup
      ? group?.subject ?? draft.chatName ?? contact?.name ?? jidLabel(draft.jid)
      : contact?.name ?? draft.chatName ?? person!.fallback

    // The canonical id first, then whatever else was folded in.
    const others = (draft.jids ?? []).filter(jid => jid !== draft.jid)

    return {
      jid: draft.jid,
      ...(others.length > 0 && { jids: [draft.jid, ...others] }),
      name,
      isGroup,
      number: phoneNumberOf(draft.jid),
      // The number behind a LID, only as WhatsApp itself revealed it on this
      // account's messages (`whatsapp-identity.ts`). Keyed on the LID, so a
      // phone-number chat never gets one here.
      phoneNumber: phoneNumberBehind(links, draft.jid),
      participantCount: group?.size,
      profilePicUrl: draft.profilePicUrl ?? contact?.profilePicUrl,
      updatedAt: draft.updatedAt,
      lastMessageAt: draft.lastMessageAt,
      lastMessagePreview: draft.lastMessagePreview,
      lastRowId: draft.lastRowId,
    }
  })
}

/** A chat's bare id as a last-resort label: its local part, or the whole JID. */
function jidLabel(jid: string): string {
  return jid.split('@')[0] || jid
}

/**
 * The three caches a chat label is built from, loaded together. Group names
 * never wait on WhatsApp — see `groupNamesFor`; a cold cache waits only on two
 * database reads — and are skipped when no group needs a name. `groupJids` are
 * the groups about to be labelled.
 */
async function nameSources(instance: AppInstance, groupJids: readonly string[]) {
  const evolution = evolutionClientForInstance(instance)
  const [groups, contacts, links] = await Promise.all([
    groupJids.length ? groupNamesFor(instance, evolution, groupJids) : emptyGroups,
    contactDirectory(instance, evolution),
    lidLinks(instance),
  ])
  return { groups, contacts, links }
}

/**
 * Who a 1:1 chat is with, across both of their JIDs.
 *
 * The saved contact of the LID first, then of the phone-number JID — phone
 * contacts are far more common, and a person moved to LID addressing usually
 * has only that one. Resolved from the *canonical* id, so both halves of a
 * linked person get the same name wherever they are labelled. The fallback is
 * the phone number's digits when known (true, and what the owner recognises),
 * else the bare local part, as before.
 */
function personOf(
  contacts: Map<string, ContactInfo>,
  links: LidLinks,
  jid: string,
): { contact?: ContactInfo, fallback: string } {
  const canonical = canonicalJid(links, jid)
  const other = linkedJidOf(links, canonical)
  const own = contacts.get(canonical)
  const contact = own?.name ? own : (other && contacts.get(other)) || own
  return { contact, fallback: jidLabel(other ?? canonical) }
}

/**
 * Fill in the last-message preview for the chats actually being returned, and
 * drop the internal row id.
 *
 * Best effort: a failed payload read costs the preview, never the listing.
 */
async function withPreviews(instance: AppInstance, chats: ListedChat[]): Promise<ChatSummary[]> {
  const rowIds = chats.flatMap(chat => chat.lastRowId ? [chat.lastRowId] : [])

  let payloads = new Map<string, unknown>()
  if (rowIds.length) {
    try {
      payloads = await lastMessagePayloads(instance, rowIds)
    }
    catch (error) {
      console.error('[chats] could not read last-message previews:', error)
    }
  }

  return chats.map(({ lastRowId, ...chat }) => {
    if (!lastRowId) return chat
    const payload = payloads.get(lastRowId)
    return payload === undefined
      ? chat
      : { ...chat, lastMessagePreview: chatPreviewOf(payload) }
  })
}

/**
 * Recent conversations, newest activity first.
 *
 * For the token scope picker and the `list-chats` tool, which page with
 * `take`/`skip` in activity order — sliced out of the cached listing.
 */
export async function listChats(instance: AppInstance, query: ChatQuery = {}): Promise<ChatPage> {
  const { take = 200, skip = 0 } = query
  const { page, listing } = await activityPage(instance, take, skip)

  // An empty first page is already the honest answer for a freshly paired
  // account, and must not break the picker or the MCP tool. A page past the
  // first was asked for deliberately, and a short listing served there would
  // render as the end of the list instead.
  if (listing.failed && skip > 0) {
    throw createError({
      statusCode: 503,
      statusMessage: 'Listing conversations is temporarily unavailable',
    })
  }

  return page
}

/** One window of the listing in its own order, previewed. Shared by both listing entry points. */
async function activityPage(instance: AppInstance, limit: number, skip: number): Promise<{ page: ChatPage, listing: ChatListing }> {
  const listing = await chatListing(instance, { limit, offset: skip })
  return {
    page: { chats: await withPreviews(instance, listing.chats), hasMore: skip + limit < listing.total },
    listing,
  }
}

/**
 * Display names for a set of chats, without listing the account — for a caller
 * like `search-messages` that already knows which chats it needs labelled.
 * Falls back to the bare id, as the listing does.
 */
export async function chatLabels(instance: AppInstance, jids: string[]): Promise<Map<string, string>> {
  if (!jids.length) return new Map()
  const { chatName } = await accountNames(instance, jids)
  return new Map(jids.map(jid => [jid, chatName(jid)]))
}

/** Which column the chats table is ordered by. */
export type ChatSortKey = 'name' | 'number' | 'type' | 'last'

export interface ChatTableQuery {
  /** Matched against name, JID, number and a LID chat's revealed number. Case-insensitive, substring. */
  q?: string
  sort?: ChatSortKey
  dir?: 'asc' | 'desc'
  limit?: number
  /** 1-based. */
  page?: number
}

export interface ChatTablePage extends ChatPage {
  /** Conversations matching `q`, across the whole listing — not on this page. */
  total: number
  /**
   * The listing itself is capped — the account holds more than it will hold.
   *
   * Deliberately separate from `hasMore`: "there is another page of what I
   * have" and "there is more than I have" are different statements, and
   * collapsing them offers a next page that comes back empty.
   */
  truncated: boolean
  /**
   * The listing could not be read in full, so the table may be short.
   *
   * Not the same as the request failing — the page in hand is real. It is the
   * difference between "this is everything" and "this is what I could get".
   */
  incomplete: boolean
}

/**
 * One page of the chats table, searched, sorted and sliced over the whole
 * account, here rather than in the browser.
 *
 * The default view — newest activity first, no search — is exactly the
 * listing's order, so only the page is named. Anything that searches or sorts
 * by *name* has to name every chat first, and names are not in the database
 * this reads, so those name the whole listing (up to `CHAT_LISTING_CAP`) and
 * sort it here. Both slice the same cached listing (`chatListing`).
 */
export async function listChatsPage(instance: AppInstance, query: ChatTableQuery = {}): Promise<ChatTablePage> {
  const { q, sort = 'last', dir = sort === 'last' ? 'desc' : 'asc', limit = 100, page = 1 } = query
  const skip = (page - 1) * limit
  const needle = q?.trim().toLowerCase()

  if (!needle && sort === 'last' && dir === 'desc') {
    const { page, listing } = await activityPage(instance, limit, skip)
    return {
      ...page,
      total: listing.total,
      truncated: listing.truncated,
      incomplete: listing.failed,
    }
  }

  const listing = await chatListing(instance, { limit: CHAT_LISTING_CAP, offset: 0 })

  const matching = needle
    ? listing.chats.filter(chat =>
        chat.name.toLowerCase().includes(needle)
        || chat.jid.toLowerCase().includes(needle)
        || (chat.number?.toLowerCase().includes(needle) ?? false)
        || (chat.phoneNumber?.includes(needle) ?? false),
      )
    : listing.chats

  // `filter` and `nameChats` both return fresh arrays, so sorting in place is safe.
  const sorted = matching.sort(chatComparator(sort, dir))

  return {
    chats: await withPreviews(instance, sorted.slice(skip, skip + limit)),
    hasMore: skip + limit < sorted.length,
    total: sorted.length,
    truncated: listing.truncated || listing.total > CHAT_LISTING_CAP,
    incomplete: listing.failed,
  }
}

/**
 * Rows with nothing in the sorted column sink to the bottom in **both**
 * directions. Flipping the sort to bring the blanks to the top is never what
 * anyone wanted.
 */
function missingLast<T>(a: T | undefined, b: T | undefined, cmp: (x: T, y: T) => number, dir: number): number {
  if (a === undefined && b === undefined) return 0
  if (a === undefined) return 1
  if (b === undefined) return -1
  return dir * cmp(a, b)
}

/** Built once: `localeCompare` without a collator builds one per call, and a name sort makes ~140k calls on 10k chats. */
const nameCollator = new Intl.Collator()
const numberCollator = new Intl.Collator(undefined, { numeric: true })

function chatComparator(sort: ChatSortKey, dir: 'asc' | 'desc'): (a: ChatSummary, b: ChatSummary) => number {
  const sign = dir === 'asc' ? 1 : -1
  const byName = (a: ChatSummary, b: ChatSummary) => nameCollator.compare(a.name, b.name)
  // Parsed once per chat, not twice per comparison.
  const parsed = new Map<ChatSummary, number | undefined>()
  const activity = (chat: ChatSummary) => {
    if (parsed.has(chat)) return parsed.get(chat)
    const iso = chat.lastMessageAt ?? chat.updatedAt
    const ms = iso ? Date.parse(iso) : Number.NaN
    const value = Number.isNaN(ms) ? undefined : ms
    parsed.set(chat, value)
    return value
  }

  switch (sort) {
    case 'name':
      return (a, b) => sign * byName(a, b)
    case 'number':
      // Sorted by what the column shows, which for a LID chat is the revealed number.
      return (a, b) => missingLast(a.number ?? a.phoneNumber, b.number ?? b.phoneNumber, numberCollator.compare, sign) || byName(a, b)
    case 'type':
      return (a, b) => sign * (Number(a.isGroup) - Number(b.isGroup)) || byName(a, b)
    case 'last':
      return (a, b) => missingLast(activity(a), activity(b), (x, y) => x - y, sign) || byName(a, b)
  }
}

export interface MessageQuery {
  /** Page size. Evolution calls this `offset`, confusingly. */
  limit?: number
  /** 1-based. Paging is how you reach anything older than `limit` messages. */
  page?: number
  /** Inclusive lower bound, ISO 8601. */
  since?: string
  /** Inclusive upper bound, ISO 8601. */
  until?: string
  /**
   * Keep reaction messages in the result.
   *
   * Defaults to true, which is what this helper has always done — nothing
   * changes without an explicit argument. The MCP tool is the thing that opts
   * out; see `read-messages`.
   */
  includeReactions?: boolean
  /** Only messages strictly after this one, oldest first (`listMessagesPage`'s `after`). */
  after?: { ts: number, id: string }
}

/**
 * One page of a chat's history.
 *
 * The envelope matters as much as the rows. Evolution answers newest-first and
 * caps the response at the page size, so truncating a `since`-bounded window
 * drops the *old* end — precisely the part a caller who named a date range asked
 * for, while keeping the part they would have got without asking. A page that
 * does not say it is a page reads as a complete answer, and a summary written
 * from it has a hole in it. `searchMessages` in `evolution-db.ts` carries a
 * `truncated` flag for the same reason.
 */
export interface MessagePage {
  messages: ChatMessage[]
  /**
   * There may be another page behind this one.
   *
   * Derived from "the page came back full", never from `total`: a count that is
   * wrong upstream must not be able to drive a caller into paging forever. Being
   * wrong this way is wrong in the safe direction — an exactly-full final page
   * costs one extra call that returns nothing, and a page with more behind it is
   * never reported as complete.
   */
  hasMore: boolean
  /**
   * The newest stored row this page covered, control records included (they
   * are read and dropped every time otherwise), for the read cursor (#273).
   * Absent when the page is empty.
   */
  newest?: { ts: number, id: string }
  /**
   * Distinct messages in the range, counted over the same deduplicated set the
   * page was cut from — so it counts the range asked for, not the chat, and not
   * the rows Evolution happens to hold for it.
   *
   * Reported as a number, never as a decision: `hasMore` does not read it. Absent
   * for a page past the end of the range, where there was nothing to count from.
   *
   * It does **not** exclude the control records dropped below: the query counts
   * the deduplicated set before this module reads a payload, so across a range it
   * can exceed the number of messages actually handed back.
   */
  total?: number
  /**
   * Control records dropped from this page — see `classifyContent`.
   *
   * Reported rather than silently subtracted, for the same reason `hasMore`
   * exists: a page that quietly loses a class of row reads as a complete one.
   * Required, not optional, so a new caller has to decide what to do with it
   * instead of reaching for `?? 0`.
   */
  protocolMessagesExcluded: number
}

/**
 * Message history for one chat, newest first.
 *
 * Reads Evolution's database rather than its API, which is not a preference: one
 * message is stored two or three times over a re-pair, and only SQL can collapse
 * those before the page is cut. `listMessagesPage` in `evolution-db.ts` explains
 * the duplicates and what the query does about them.
 *
 * What is left here is the shaping: a payload becomes a line of text, a sender
 * becomes a name. Both need the same name directory, so it is built once and used
 * for the authors and the @-mentions alike.
 *
 * There is no text search on this path — `searchMessages` is that — and no
 * `where` to widen: the range bounds are ordinary SQL predicates, so a one-sided
 * range means one predicate, and `read-messages` pins its own `until` only so
 * that paging a window is repeatable, not because a missing bound is ignored.
 */
export async function listMessages(
  instance: AppInstance,
  chat: readonly [string, ...string[]],
  query: MessageQuery = {},
): Promise<MessagePage> {
  const { limit = 50, page = 1, since, until, includeReactions = true, after } = query

  const { records, hasMore, total } = await listMessagesPage(instance, {
    jids: chat,
    limit,
    page,
    since,
    until,
    includeReactions,
    after,
  })
  // Newest first, or oldest first after a cursor.
  const newestRow = after ? records[records.length - 1] : records[0]
  const newest = newestRow?.key?.id && typeof newestRow.messageTimestamp === 'number'
    ? { ts: newestRow.messageTimestamp, id: newestRow.key.id }
    : undefined

  // What is in the payload at all, which the SQL cannot ask: see
  // `classifyContent`. The reaction filter has no second layer here — the query
  // reads `message->'reactionMessage'`, which is the payload the old
  // `isReaction` existed to consult.
  const classified = records.map(row => ({
    row,
    content: classifyContent(row.message, row.messageType ?? undefined),
  }))
  const protocolMessagesExcluded = classified.filter(({ content }) => content.noise).length

  const drafts = classified
    .filter(({ content }) => !content.noise)
    .map(({ row, content }) => ({
      id: row.key?.id,
      fromMe: Boolean(row.key?.fromMe),
      sender: senderOf(row),
      timestamp: isoFromEpochSeconds(row.messageTimestamp),
      type: content.type ?? undefined,
      text: previewOf(content.payload),
      editOf: content.editOf,
      unreadable: content.unreadable,
      media: mediaOfNode(mediaNodeOf(content.payload)),
      // The `contextInfo` column stays authoritative — see `MessageRow.mentioned`
      // in `evolution-db.ts`. But 2.3.7's `extendedTextMessage` rewrite only
      // touches the *top level*, so a message nested inside an edit or a wrapper
      // keeps its own `contextInfo` while the column may hold nothing. Those are
      // exactly the rows the classifier just surfaced for the first time, and
      // without the fallback their @-mentions read as raw LIDs.
      mentioned: row.mentioned?.length
        ? mentionedJidsOf(row.mentioned)
        : mentionedJidsOf(nestedContextInfo(content.payload)),
    }))

  const directory = await nameDirectory(instance, chat[0], drafts)

  return {
    messages: drafts.map(draft => ({
      id: draft.id,
      fromMe: draft.fromMe,
      author: authorName({ fromMe: draft.fromMe, ...draft.sender }, directory),
      ...(!draft.fromMe && draft.sender.id && { authorId: draft.sender.id }),
      timestamp: draft.timestamp,
      type: draft.type,
      text: directory ? applyMentions(draft.text, draft.mentioned, directory) : draft.text,
      ...(draft.editOf && { editOf: draft.editOf }),
      ...(draft.unreadable && { unreadable: draft.unreadable }),
      ...(draft.media && {
        hasMedia: true as const,
        mediaType: draft.media.mediaType,
        ...(draft.media.mimetype && { mimetype: draft.media.mimetype }),
        ...(draft.media.fileName && { fileName: draft.media.fileName }),
        ...(draft.media.fileSize !== undefined && { fileSize: draft.media.fileSize }),
      }),
    })),
    // Comes from the query's over-fetch, and is measured on the deduplicated rows
    // it returned — never on `drafts`. Measuring the list after the control
    // records were dropped would report a bookkeeping-heavy page as the end of
    // the conversation. Deliberately not computed from `total` either, exact
    // though that now is; see `MessagePage`.
    hasMore,
    ...(newest && { newest }),
    total,
    protocolMessagesExcluded,
  }
}

/** One message on the account-wide table, carrying the chat it belongs to. */
export interface AccountMessage extends ChatMessage {
  chatJid: string
  chatName: string
}

export interface AccountMessageQuery {
  /** Page size. */
  limit?: number
  /** 1-based, counting back from the newest. */
  page?: number
  /** Every term must appear in the body. Matched in SQL, across the account. */
  terms?: string[]
  /** Which end to start from. The only ordering this table offers — see below. */
  order?: 'newest' | 'oldest'
}

export interface AccountMessagePage {
  messages: AccountMessage[]
  hasMore: boolean
  /**
   * Exact on the last page. Before it, only with search terms, and then capped
   * (`MATCH_COUNT_CAP`): exact below the cap, `totalAtLeast` at it, absent when
   * the count ran out of time. Without terms the dashboard shows the account's
   * cached count instead (`listAccountMessagesPage`).
   */
  total?: number
  totalAtLeast?: boolean
  protocolMessagesExcluded: number
  /** Always true. Stated rather than assumed — see `listAccountMessages`. */
  reactionsExcluded: boolean
}

/**
 * Every message on the account, newest first, as one searchable page.
 *
 * The dashboard's table. Search and paging are SQL, across the whole account —
 * a message table can hold six figures of rows, so neither can be done over a
 * loaded pool. Ordering is by time only, and that is a limit rather than an
 * omission: a sender's and a chat's *name* are resolved after the query, from
 * Evolution's contact table and its group subjects, so an ORDER BY can only
 * reach the raw JID and a name sort would quietly order one page.
 *
 * Reactions are left out, as the read tools leave them out: Evolution stores
 * every emoji as its own `Message` row, and in an active account they are a
 * large share of the table and almost never what someone is looking for. Said
 * out loud in `reactionsExcluded`, because a table that silently drops a class
 * of row reads as a complete one.
 *
 * Naming is best effort and deliberately cheap: contacts, group subjects and
 * senders' own push names (`sender-names.ts`), all already memoised, and
 * **no** per-group participant lookup. A page of a
 * hundred rows can span a hundred groups, and `search-messages` already
 * documents that pass as the expensive one. An unresolved sender falls back to
 * `pushName` through `authorName`, which still refuses a number or a JID as a
 * name.
 *
 * Read through `listAccountMessagesPage`, not the chat read: its cost is the
 * page rather than the account, and its total is capped or absent — see there.
 */
export async function listAccountMessages(
  instance: AppInstance,
  query: AccountMessageQuery = {},
): Promise<AccountMessagePage> {
  const { limit = 100, page = 1, terms, order = 'newest' } = query

  const { records, hasMore, total, totalAtLeast } = await listAccountMessagesPage(instance, {
    limit,
    page,
    terms,
    order,
  })

  const classified = records.map(row => ({
    row,
    content: classifyContent(row.message, row.messageType ?? undefined),
  }))
  const protocolMessagesExcluded = classified.filter(({ content }) => content.noise).length

  const drafts = classified
    .filter(({ content }) => !content.noise)
    .map(({ row, content }) => ({
      id: row.key?.id,
      chatJid: row.key?.remoteJid ?? '',
      fromMe: Boolean(row.key?.fromMe),
      sender: senderOf(row),
      timestamp: isoFromEpochSeconds(row.messageTimestamp),
      type: content.type ?? undefined,
      text: previewOf(content.payload),
      editOf: content.editOf,
      unreadable: content.unreadable,
      mentioned: row.mentioned?.length
        ? mentionedJidsOf(row.mentioned)
        : mentionedJidsOf(nestedContextInfo(content.payload)),
    }))

  const names = await accountNames(instance, drafts.map(draft => draft.chatJid), drafts.flatMap(draft => [
    ...draft.mentioned,
    ...(!draft.fromMe && draft.sender.identity ? [draft.sender.identity] : []),
  ]))

  return {
    messages: drafts.map(draft => ({
      id: draft.id,
      chatJid: draft.chatJid,
      chatName: names.chatName(draft.chatJid),
      fromMe: draft.fromMe,
      author: authorName({ fromMe: draft.fromMe, ...draft.sender }, names.directory),
      ...(!draft.fromMe && draft.sender.id && { authorId: draft.sender.id }),
      timestamp: draft.timestamp,
      type: draft.type,
      text: names.directory ? applyMentions(draft.text, draft.mentioned, names.directory) : draft.text,
      ...(draft.editOf && { editOf: draft.editOf }),
      ...(draft.unreadable && { unreadable: draft.unreadable }),
    })),
    hasMore,
    total,
    ...(totalAtLeast && { totalAtLeast }),
    protocolMessagesExcluded,
    reactionsExcluded: true,
  }
}

/**
 * Chat labels and a mention directory for a page that spans many chats.
 *
 * Both halves come from caches this account already keeps warm, and both
 * degrade: a disconnected account resolves nothing and must still return its
 * messages, with a bare JID as the label. A raw id is honest; a wrong name is
 * the failure `mentions.ts` exists to prevent.
 */
async function accountNames(
  instance: AppInstance,
  chatJids: string[],
  /** Senders and mentions on the page, for the gaps sender names fill. None: chat labels only. */
  needed: string[] = [],
): Promise<{ chatName: (jid: string) => string, directory?: MentionDirectory }> {
  try {
    const groupJids = [...new Set(chatJids.filter(jid => jid.endsWith('@g.us')))]
    const [{ groups, contacts, links }, fromMessages] = await Promise.all([
      nameSources(instance, groupJids),
      needed.length ? senderNames(instance) : undefined,
    ])
    const directory = contactsToDirectory(contacts)
    addSenderNames(directory, fromMessages, needed)

    return {
      directory,
      // Same precedence as `listChats`: a group's subject is authoritative, a
      // person's saved contact name is what they expect to read — and the same
      // name for both JIDs of a linked person, so one conversation is never
      // labelled as two.
      chatName: (jid) => {
        if (jid.endsWith('@g.us')) return groups.get(jid)?.subject ?? contacts.get(jid)?.name ?? jidLabel(jid)
        const person = personOf(contacts, links, jid)
        return person.contact?.name ?? person.fallback
      },
    }
  }
  catch (error) {
    console.error('[messages] could not resolve names:', error)
    return { chatName: jidLabel }
  }
}

/**
 * Names for everyone a page refers to — senders and mentions together.
 *
 * One chat means one participant lookup, so unlike `search-messages` there is
 * nothing to ration here. It is skipped entirely when the page needs no names at
 * all: a 1:1 chat of your own messages resolves nobody.
 *
 * Best effort by design. Group membership needs a live socket, so a disconnected
 * account resolves nothing — and must still return its messages, with authors
 * falling back to whatever `pushName` was stored.
 */
async function nameDirectory(
  instance: AppInstance,
  remoteJid: string,
  drafts: Array<{ fromMe: boolean, sender: MessageSender, mentioned: string[] }>,
): Promise<MentionDirectory | undefined> {
  const needed = drafts.flatMap(draft => [
    ...draft.mentioned,
    ...(!draft.fromMe && draft.sender.identity ? [draft.sender.identity] : []),
  ])
  if (!needed.length) return undefined

  try {
    const evolution = evolutionClientForInstance(instance)
    const [contacts, fromMessages] = await Promise.all([contactDirectory(instance, evolution), senderNames(instance)])
    return await mentionDirectory({ instance, evolution, chatJids: [remoteJid], contacts, needed, senderNames: fromMessages })
  }
  catch (error) {
    console.error('[read] could not resolve names:', error)
    return undefined
  }
}

// ── naming ─────────────────────────────────────────────────────────────────

/**
 * `fetchContacts`, memoised per account.
 *
 * The endpoint has no JID-list filter, so naming anything costs the whole contact
 * table — and it was previously paid again on every `listChats` call, i.e. once
 * per page while walking `skip`, plus once more for every mention lookup. Contact
 * names change on a human timescale, so a short TTL removes almost all of that
 * without anyone noticing a stale name.
 *
 * Failures are deliberately **not** cached here: unlike the group and participant
 * lookups this is a plain database read on Evolution's side that answers even
 * while the account is disconnected, so a failure is a real fault worth retrying
 * rather than an expected offline state to back off from.
 */
const CONTACT_CACHE_TTL_MS = 5 * 60_000
const contactCache = new Map<string, { expiresAt: number, contacts: Map<string, ContactInfo> }>()
const contactFetches = new Map<string, Promise<Map<string, ContactInfo>>>()

export async function contactDirectory(
  instance: AppInstance,
  evolution: EvolutionClient,
): Promise<Map<string, ContactInfo>> {
  const cached = contactCache.get(instance.id)
  if (cached && Date.now() < cached.expiresAt) return cached.contacts

  // Concurrent callers share one fetch, as `appDb()` does. A search
  // labels its chats and resolves its mentions at the same time, so a cold cache
  // would otherwise pull the entire contact table twice for one request.
  const inFlight = contactFetches.get(instance.id)
  if (inFlight) return inFlight

  const fetching = fetchContacts(instance, evolution)
    .then((contacts) => {
      if (contacts.size) {
        contactCache.set(instance.id, { expiresAt: Date.now() + CONTACT_CACHE_TTL_MS, contacts })
      }
      return contacts
    })
    .finally(() => contactFetches.delete(instance.id))

  contactFetches.set(instance.id, fetching)
  return fetching
}

/** One row of the contacts table. */
export interface ContactSummary {
  jid: string
  name: string
  /** Bare phone number of a personal contact. Groups and LIDs do not have one. */
  number?: string
  isGroup: boolean
  profilePicUrl?: string
}

export type ContactSortKey = 'name' | 'number'

export interface ContactTableQuery {
  /** Matched against name, JID and number. Case-insensitive, substring. */
  q?: string
  sort?: ContactSortKey
  dir?: 'asc' | 'desc'
  limit?: number
  /** 1-based. */
  page?: number
}

export interface ContactTablePage {
  contacts: ContactSummary[]
  hasMore: boolean
  /** Contacts matching `q`, across the whole table — not on this page. */
  total: number
}

/**
 * One page of the account's contacts: searched, sorted and sliced over the
 * whole table.
 *
 * `findContacts` has no filter for a set of JIDs and no ordering, so it returns
 * everything or nothing — which is why `contactDirectory()` memoises it, and why
 * searching and sorting happen here. No second fetch path: this reads the same
 * cached map every name lookup in the app already reads.
 *
 * Unlike the chats listing, the number on the dashboard card and this table count
 * the same Evolution table, so a shortfall here is not expected and is not
 * explained away.
 */
export async function listContacts(
  instance: AppInstance,
  query: ContactTableQuery = {},
): Promise<ContactTablePage> {
  const { q, sort = 'name', dir = 'asc', limit = 100, page = 1 } = query

  const evolution = evolutionClientForInstance(instance)
  const contacts = await contactDirectory(instance, evolution)

  const rows: ContactSummary[] = [...contacts].map(([jid, info]) => {
    return {
      jid,
      name: info.name ?? jidLabel(jid),
      number: phoneNumberOf(jid),
      isGroup: jid.endsWith('@g.us'),
      profilePicUrl: info.profilePicUrl,
    }
  })

  const needle = q?.trim().toLowerCase()
  const matching = needle
    ? rows.filter(row =>
        row.name.toLowerCase().includes(needle)
        || row.jid.toLowerCase().includes(needle)
        || (row.number?.includes(needle) ?? false),
      )
    : rows

  const sign = dir === 'asc' ? 1 : -1
  const byName = (a: ContactSummary, b: ContactSummary) => a.name.localeCompare(b.name)
  const sorted = [...matching].sort((a, b) =>
    sort === 'number'
      ? missingLast(a.number, b.number, (x, y) => x.localeCompare(y, undefined, { numeric: true }), sign) || byName(a, b)
      : sign * byName(a, b),
  )

  const skip = (page - 1) * limit

  return {
    contacts: sorted.slice(skip, skip + limit),
    hasMore: skip + limit < sorted.length,
    total: sorted.length,
  }
}

/**
 * Evolution's contact table, keyed by JID.
 *
 * Cheap: a plain database read on Evolution's side, so it answers even while the
 * account is disconnected. Its `pushName` is `contact.name || verifiedName ||
 * <bare number>` — the saved address-book name whenever there is one, which is
 * what a person expects to read.
 *
 * There is no way to filter this to a set of JIDs (the endpoint's `where` takes
 * one `remoteJid`, not a list), so it returns the whole table and we index it.
 */
async function fetchContacts(instance: AppInstance, evolution: EvolutionClient): Promise<Map<string, ContactInfo>> {
  const byJid = new Map<string, ContactInfo>()

  const rows = await evolution<EvolutionContactRow[]>(
    `/chat/findContacts/${encodeURIComponent(instance.name)}`,
    { method: 'POST', body: {} },
  ).catch(() => [] as EvolutionContactRow[])

  if (!Array.isArray(rows)) return byJid

  for (const row of rows) {
    if (typeof row?.remoteJid !== 'string') continue
    byJid.set(row.remoteJid, {
      name: meaningfulName(row.pushName, row.remoteJid.split('@')[0]!),
      profilePicUrl: row.profilePicUrl ?? undefined,
    })
  }

  return byJid
}

// ── internals ──────────────────────────────────────────────────────────────

/**
 * What `POST /chat/findChats` actually returns. Read only by `walkFindChats`,
 * the fallback for a connection with no message database.
 *
 * `pushName` is **not** the sender's push name, despite the key. Evolution 2.3.7
 * builds this row with a raw query that aliases two different columns as
 * `pushName` — a CASE over the contact and message names, and then `Chat.name` —
 * and the second silently wins when the row is deserialised. `Chat.name` is
 * written when the row is inserted (a group's subject at that moment, never
 * updated on a rename — see `whatsapp-groups.ts`) and afterwards only from an
 * inbound 1:1 message's push name, so it is empty or stale for many rows. That
 * upstream bug is why names are enriched above rather than read from here.
 */
interface EvolutionChatRow {
  remoteJid?: string
  pushName?: string
  profilePicUrl?: string
  updatedAt?: string
  lastMessage?: { message?: unknown, messageTimestamp?: number | string }
}

interface EvolutionContactRow {
  remoteJid?: string
  pushName?: string
  profilePicUrl?: string
}

interface ContactInfo {
  name?: string
  profilePicUrl?: string
}

/** `ProtocolMessage.Type.MESSAGE_EDIT` — the only subtype carrying readable content. */
const PROTOCOL_MESSAGE_EDIT = 14

/**
 * Bounded rather than recursive. The payload is always JSON-derived, so a cycle
 * is not reachable and no visited-set is needed; this only caps an absurdly
 * nested one. Falling out of the loop still wrapped leaves the row reading
 * exactly as it did before this existed: wrapper type, no text.
 */
const MAX_UNWRAP_DEPTH = 4

interface NormalizedMessage {
  /** WhatsApp control plane. Drop the row and count it. */
  noise: boolean
  payload?: Record<string, any>
  type?: string
  editOf?: string
  unreadable?: UnreadableReason
}

/**
 * A row's `type` as read-messages reports it: the stored type, or, for a
 * wrapped row (an edit, an album item), the type of what it wraps. Search
 * calls this so the same message never carries two types (#282).
 */
export function messageTypeOf(message: unknown, messageType?: string): string | undefined {
  return classifyContent(message, messageType).type ?? undefined
}

/**
 * The text of a plain text message (`conversation` / `extendedTextMessage`),
 * after the same unwrapping read-messages does — an edit forwards its new
 * text. Undefined for anything else: media, control records, encrypted edits.
 */
export function plainTextOf(message: unknown): string | undefined {
  const content = classifyContent(message)
  if (content.noise || content.unreadable || !content.payload) return undefined
  const { conversation, extendedTextMessage } = content.payload
  if (typeof conversation === 'string' && conversation !== '') return conversation
  if (typeof extendedTextMessage?.text === 'string' && extendedTextMessage.text !== '') return extendedTextMessage.text
  return undefined
}

/**
 * What is actually in a message payload, once the wrappers are off.
 *
 * Three types arrive with nothing readable at the level the extractors look at,
 * and they need three different answers:
 *
 * - `protocolMessage` is the control plane — a deletion, a disappearing-message
 *   timer, a key exchange, a history-sync notification. No body, nothing a
 *   caller can act on, so it is dropped and counted. The exception is
 *   `type: 14` (MESSAGE_EDIT), which nests the whole edited message. That one
 *   must survive: Evolution's live path skips top-level protocol messages
 *   entirely, so these rows come only from history sync, where nothing patches
 *   the original — the edit row is the *only* copy of the new text.
 * - `associatedChildMessage` wraps a real message (see `WRAPPER_KEYS`). Unwrap
 *   it; filtering it would delete album media and captioned video outright.
 * - `secretEncryptedMessage` is an encrypted edit and stays, labelled — see
 *   `UnreadableReason`.
 *
 * Takes the payload *and* the type hint, and trusts the payload: `messageType` is
 * `getContentType()` verbatim and describes the outermost key, so it names the
 * wrapper rather than the content.
 *
 * None of this can move into the query, which is why the drop is local. Filtering
 * on `messageType` would be filtering on the wrapper — and even reading the
 * payload in SQL, excluding `protocolMessage` there would delete every edit along
 * with the bookkeeping, while `associatedChildMessage` has to be kept outright.
 * So `total` counts rows this function then discards, and the count is reported
 * rather than subtracted — see `MessagePage`.
 */
function classifyContent(message: unknown, messageType?: string): NormalizedMessage {
  let payload = asRecord(message)

  // Nothing to read: the type hint is all there is, and the only hint meaning
  // "control record" is this one.
  if (!payload) return { noise: messageType === 'protocolMessage', type: messageType }

  let unwrapped = false
  let editOf: string | undefined

  for (let depth = 0; depth < MAX_UNWRAP_DEPTH; depth++) {
    const protocol = asRecord(payload.protocolMessage)
    if (protocol) {
      const edited = protocolSubtype(protocol) === PROTOCOL_MESSAGE_EDIT
        ? asRecord(protocol.editedMessage)
        : undefined
      if (!edited) return { noise: true }
      editOf = idOf(protocol.key) ?? editOf
      payload = edited
      unwrapped = true
      continue
    }

    // A view-once wrapper is looked through only around an interactive message,
    // where bots use it as a carrier — see `viewOnceInteractive`.
    const wrapped: Record<string, any> | undefined = firstWrapped(payload) ?? viewOnceInteractive(payload)
    if (!wrapped) break
    payload = wrapped
    unwrapped = true
  }

  const secret = asRecord(payload.secretEncryptedMessage)

  return {
    noise: false,
    payload,
    // Recomputed only when something was unwrapped. For an ordinary row the
    // stored `messageType` is Evolution's own answer; recomputing it locally
    // would risk disagreeing with it over key ordering, for no gain.
    type: unwrapped ? contentTypeOf(payload) ?? messageType : messageType,
    ...(secret
      ? { editOf: idOf(secret.targetMessageKey) ?? editOf, unreadable: secretEncReason(secret.secretEncType) }
      : { editOf }),
  }
}

/** A file a WhatsApp message carries, as its payload describes it. */
export interface WhatsappMediaInfo {
  mediaType: string
  mimetype?: string
  fileName?: string
  fileSize?: number
}

/** Payload key → the `mediaType` callers see. Baileys' media message types. */
const MEDIA_KINDS = [
  ['imageMessage', 'image'],
  ['videoMessage', 'video'],
  ['ptvMessage', 'video-note'],
  ['audioMessage', 'audio'],
  ['documentMessage', 'document'],
  ['stickerMessage', 'sticker'],
] as const

/** A media node's kind. A voice note is `audio` here; `mediaOfNode` tells the two apart. */
export type WhatsappMediaKind = typeof MEDIA_KINDS[number][1]

/** The media node a payload carries: its payload key, its kind, and the node itself. */
export interface WhatsappMediaNode {
  key: string
  kind: WhatsappMediaKind
  node: Record<string, any>
  /** The sender marked it view-once, on the node itself rather than with a wrapper. */
  viewOnce: boolean
}

/**
 * The media node in a payload `classifyContent` already unwrapped, plus one
 * level of `ephemeralMessage` — a disappearing-chat message is still the photo
 * it wraps, and only the media fields are read through it (its `type` stays as
 * it was). The `viewOnceMessage*` family is deliberately not looked into, for
 * the reason `WRAPPER_KEYS` gives.
 */
function mediaNodeOf(payload: Record<string, any> | undefined): WhatsappMediaNode | undefined {
  const inner = asRecord(asRecord(payload?.ephemeralMessage)?.message) ?? payload
  if (!inner) return undefined
  for (const [key, kind] of MEDIA_KINDS) {
    const node = asRecord(inner[key])
    if (node) return { key, kind, node, viewOnce: node.viewOnce === true }
  }
  return undefined
}

/**
 * The file a WhatsApp message carries, or undefined.
 *
 * Only a node that can be downloaded counts: one with a `mediaKey` (a caption
 * edit nests an `imageMessage` without one) and a place to fetch it from
 * (`mediaLocated`), that is not view-once — newer clients flag view-once on the
 * node itself as well as with a wrapper, and a view-once photo presented as an
 * ordinary downloadable one is not what the sender chose.
 *
 * Every value is the sender's claim — `fileLength` included — so it describes,
 * and the download re-checks the bytes.
 */
function mediaOfNode(media: WhatsappMediaNode | undefined): WhatsappMediaInfo | undefined {
  if (!media || media.viewOnce || !media.node.mediaKey || !mediaLocated(media.node)) return undefined
  const { key, kind, node } = media
  const mimetype = typeof node.mimetype === 'string' ? cleanMimeType(node.mimetype) : undefined
  const fileName = key === 'documentMessage' ? cleanFileName(node.fileName) : undefined
  const fileSize = fileLengthOf(node.fileLength)
  return {
    mediaType: key === 'audioMessage' && node.ptt === true ? 'voice' : kind,
    ...(mimetype && mimetype !== 'application/octet-stream' && { mimetype }),
    ...(fileName && { fileName }),
    ...(fileSize !== undefined && { fileSize }),
  }
}

/**
 * Whether a media node says where its file is: a non-empty `directPath` or
 * `url`. Some stored nodes carry a `mediaKey` and neither — seen on messages
 * from WhatsApp's own account (`0@s.whatsapp.net`) — and nothing can fetch
 * those, so they are not marked `hasMedia`. Whether a location is *safe* to
 * fetch is a separate check, at download time (`mediaReferenceIsSafe`).
 */
export function mediaLocated(node: Record<string, unknown>): boolean {
  const filled = (value: unknown) => typeof value === 'string' && value.length > 0
  return filled(node.directPath) || filled(node.url)
}

/**
 * The media a stored WhatsApp message carries, through the same unwrapping
 * `read-messages` applies: `info` when it is downloadable, and the raw `node`
 * either way (undefined for a control record or a message with no file).
 */
export function whatsappMediaOf(message: unknown, messageType?: string): { info?: WhatsappMediaInfo, node?: WhatsappMediaNode } {
  const content = classifyContent(message, messageType)
  if (content.noise) return {}
  const node = mediaNodeOf(content.payload)
  return { info: mediaOfNode(node), node }
}

/**
 * `fileLength` is a protobuf uint64: a number, a digit string, or a Long
 * `{ low, high }` depending on how the row was serialised. Undefined for
 * anything else, never a guess.
 */
function fileLengthOf(raw: unknown): number | undefined {
  if (typeof raw === 'number') return Number.isSafeInteger(raw) && raw >= 0 ? raw : undefined
  if (typeof raw === 'string') return /^\d{1,15}$/.test(raw) ? Number(raw) : undefined
  const long = asRecord(raw)
  if (long && typeof long.low === 'number' && typeof long.high === 'number') {
    const value = (long.high >>> 0) * 2 ** 32 + (long.low >>> 0)
    return Number.isSafeInteger(value) ? value : undefined
  }
  return undefined
}

function asRecord(value: unknown): Record<string, any> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, any>
    : undefined
}

function idOf(key: unknown): string | undefined {
  const id = asRecord(key)?.id
  return typeof id === 'string' && id ? id : undefined
}

function firstWrapped(payload: Record<string, any>): Record<string, any> | undefined {
  for (const key of WRAPPER_KEYS) {
    const inner = asRecord(asRecord(payload[key])?.message)
    if (inner) return inner
  }
  return undefined
}

/**
 * Baileys' `getContentType`, for an already-decoded payload: the first own key
 * that is `conversation` or *contains* `Message`, minus the one it excludes.
 * `messageContextInfo` deliberately does not match — no capital `M` — which is
 * why a sibling context never shadows real content.
 */
function contentTypeOf(payload: Record<string, any>): string | undefined {
  return Object.keys(payload).find(key =>
    (key === 'conversation' || key.includes('Message')) && key !== 'senderKeyDistributionMessage')
}

/**
 * `protocolMessage.type`, as a number.
 *
 * An absent value means **REVOKE**, not "keep": proto3 omits a zero on the wire,
 * so a deletion arrives carrying no `type` at all. Reading that as "unknown, so
 * keep it" would surface every deletion as an empty message — the bug this
 * exists to fix, restored.
 *
 * It is an integer because Evolution's `deserializeMessageBuffers` rebuilds
 * every nested object as a plain object and so discards protobufjs' name-
 * emitting `toJSON`. The string branch is defensive: a tag bump that restored it
 * would otherwise silently reclassify every edit as noise.
 */
function protocolSubtype(protocol: Record<string, any>): number {
  const raw = protocol.type
  if (raw === undefined || raw === null) return 0
  if (typeof raw === 'number') return raw
  if (typeof raw === 'string') {
    if (/^\d+$/.test(raw)) return Number(raw)
    return raw === 'MESSAGE_EDIT' ? PROTOCOL_MESSAGE_EDIT : -1
  }
  return -1
}

/**
 * `SecretEncType`: 1 EVENT_EDIT, 2 MESSAGE_EDIT, 0 or absent UNKNOWN. Absent is
 * UNKNOWN and not MESSAGE_EDIT — proto3 omits a zero here too — so an unlabelled
 * one is reported as encrypted content rather than as an edit we cannot show it
 * is.
 */
function secretEncReason(raw: unknown): UnreadableReason {
  const value = typeof raw === 'string'
    ? ({ EVENT_EDIT: 1, MESSAGE_EDIT: 2 } as Record<string, number>)[raw] ?? Number(raw)
    : raw
  return value === 1 || value === 2 ? 'encrypted-edit' : 'encrypted-content'
}

/**
 * The `contextInfo` of an unwrapped payload, for the mention fallback in
 * `listMessages`. Display-only, like everything in `mentions.ts` — no JID is
 * constructed from it.
 */
function nestedContextInfo(payload: Record<string, any> | undefined): unknown {
  if (!payload) return undefined
  const key = contentTypeOf(payload)
  return asRecord(payload.extendedTextMessage)?.contextInfo
    ?? (key ? asRecord(payload[key])?.contextInfo : undefined)
}

/**
 * WhatsApp timestamps are epoch **seconds**, and arrive as a number or a string
 * depending on where in Evolution's response they sit. Returns undefined rather
 * than an "Invalid Date" for anything that does not parse — the callers all treat
 * a missing timestamp as a thing to render as a dash, not as an error.
 */
export function isoFromEpochSeconds(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const seconds = Number(value)
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined
  return new Date(seconds * 1000).toISOString()
}

/**
 * A chat listing's last-message preview. An encrypted edit (or other
 * encrypted content) has nothing readable, and a blank preview reads as a
 * broken or empty message (#277): it gets a marker instead. Never the
 * pre-edit text — that is not what the message says now.
 */
function chatPreviewOf(message: unknown): string | undefined {
  const content = classifyContent(message)
  switch (content.unreadable) {
    case 'encrypted-edit': return '[edited message]'
    case 'encrypted-content': return '[encrypted message]'
    case undefined: return previewOf(content.payload)
    default: return assertNever(content.unreadable)
  }
}

/**
 * WhatsApp message payloads are a union of a few dozen shapes. Pull out the text
 * ones and describe the rest rather than dumping raw protobuf JSON at the model.
 */
function previewOf(message: unknown): string | undefined {
  if (!message || typeof message !== 'object') return undefined
  const m = message as Record<string, any>

  if (typeof m.conversation === 'string') return m.conversation
  if (typeof m.extendedTextMessage?.text === 'string') return m.extendedTextMessage.text
  if (typeof m.imageMessage?.caption === 'string') return `[image] ${m.imageMessage.caption}`
  if (m.imageMessage) return '[image]'
  // Captions on video and on a document were readable by `searchMessages` long
  // before they were readable here, so a message could be found by text this
  // function then rendered as a bare `[video]`. Unwrapping album items made that
  // the common case rather than an oddity.
  if (typeof m.videoMessage?.caption === 'string') return `[video] ${m.videoMessage.caption}`
  if (m.videoMessage) return '[video]'
  if (m.audioMessage) return '[voice message]'
  if (m.documentMessage) return `[document] ${m.documentMessage.fileName ?? m.documentMessage.caption ?? ''}`.trim()
  if (m.stickerMessage) return '[sticker]'
  if (typeof m.reactionMessage?.text === 'string') return `[reaction] ${m.reactionMessage.text}`

  // Buttons, lists, templates and the replies to them — see `whatsapp-interactive.ts`.
  return interactivePreview(m)
}
