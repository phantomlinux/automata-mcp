import { assertNever } from '#shared/connection'
import { TOOL_CATEGORIES, TOOL_CATEGORY_COPY, type ToolCategory } from '#shared/tool-category'

export interface McpToolInfo {
  name: string
  title: string
  readOnly: boolean
  /** Not covered by "All actions": granted only when ticked by name (`optIn` on the server's `defineKindTool`). */
  optIn?: boolean
  /** Which group the setup screens list it in (`category` on `defineKindTool`). */
  category: ToolCategory
  /** One plain sentence for people (`summary` on `defineKindTool`). */
  summary: string
  /** Delivers a message and applies the send disclaimer (`sends` on `defineKindTool`). */
  sends?: boolean
  /** Still callable, offered only to a token that already names it. */
  deprecated?: boolean
  /** Registered only for a token with "All tables" (`allTablesOnly` on `defineKindTool`). */
  allTablesOnly?: boolean
}

export interface ScopedChat {
  jid: string
  /**
   * WhatsApp only: every JID this row stands for, when more than one — a person
   * stored under both a LID and a phone number. Picking the row picks all.
   */
  jids?: string[]
  name: string
  isGroup?: boolean
  /** Bare phone number of a 1:1 WhatsApp chat. Groups do not have one. */
  number?: string
  /**
   * WhatsApp LID chats only: the phone number behind the alias, when WhatsApp
   * revealed it on a live message. Absent means unknown, not "has none". The
   * chat is still the LID — scope and replies follow `jid`, not this.
   */
  phoneNumber?: string
  /** Telegram only: the chat's public @username, without the @. */
  username?: string
  /** IMAP only: emails synced in this folder. */
  messages?: number
  /** IMAP only: false for a folder that exists but is not synced (Junk, Trash, All Mail). */
  synced?: boolean
  /** Members in a group. Absent when the group lookup was skipped as unnecessary. */
  participantCount?: number
  profilePicUrl?: string
  /** Evolution's Chat row mtime, ISO 8601. A fallback when lastMessageAt is absent. */
  updatedAt?: string
  /** When the last message was sent, ISO 8601, when Evolution's row carries one. */
  lastMessageAt?: string
  /**
   * Telegram only: why older history stops short of the chat's start — `count`
   * (the per-chat message limit, which a manager can raise), `days` (the day
   * limit), `skipped`, `inaccessible`. Absent while still fetching, or complete.
   */
  historyStopped?: 'count' | 'days' | 'skipped' | 'inaccessible'
  /** Telegram only: the oldest message synced, when `historyStopped` is set. */
  historyFrom?: string
  /** Telegram only: the chat's kind — a `channel` is a broadcast channel. */
  telegramType?: 'private' | 'bot' | 'group' | 'supergroup' | 'channel'
}

/** One reachable Postgres relation, `schema.table`, case-sensitive. */
export interface ScopedTable {
  qname: string
  schema: string
  name: string
  kind: string
  comment?: string
  estimatedRows?: number | null
}

export interface TokenScope {
  all_tools: boolean
  tool_names: string[]
  all_chats: boolean
  chat_jids: string[]
  all_tables: boolean
  table_names: string[]
}

/** What a token on this kind of connection is scoped by, as the setup screens word it. */
export function reachNounOf(kind: InstanceKind): 'Chats' | 'Folders' | 'Tables' {
  switch (kind) {
    case 'whatsapp':
    case 'telegram':
      return 'Chats'
    case 'imap':
      return 'Folders'
    case 'postgres':
      return 'Tables'
    default:
      return assertNever(kind, 'connection kind')
  }
}

export function openScope(): TokenScope {
  return {
    all_tools: true,
    tool_names: [],
    all_chats: true,
    chat_jids: [],
    all_tables: true,
    table_names: [],
  }
}

/**
 * Initial scope for a new token on a Postgres or mailbox connection: every
 * read tool, no write tool.
 *
 * Read-only is the default because the cost of the two mistakes is not
 * symmetric — a token that turns out to need writes is one edit away, and a
 * token that turns out not to have needed them may already have made some.
 * The caller passes the read tools because only the server knows what they are.
 */
export function readOnlyScope(readToolNames: string[]): TokenScope {
  return {
    all_tools: false,
    tool_names: [...readToolNames],
    all_chats: true,
    chat_jids: [],
    all_tables: true,
    table_names: [],
  }
}

/**
 * One-line summary for the tokens table.
 *
 * Only the axis that applies to this connection's kind is mentioned: a Postgres
 * token leaves `all_chats` at its default `true`, and reporting "All chats" for
 * a database would be noise at best.
 *
 * `tools` is the connection's tool catalogue, for its opt-in actions: "All
 * actions" leaves those out, so a token without them is not "Full access".
 * Without it, opt-in names held under "All actions" are counted, unnamed.
 */
export function describeScope(scope: TokenScope, kind: InstanceKind, tools?: readonly McpToolInfo[]): string {
  let dataOpen: boolean
  let data: string
  switch (kind) {
    case 'postgres':
      dataOpen = scope.all_tables
      data = scope.all_tables ? 'All tables' : plural(scope.table_names.length, 'table')
      break
    case 'whatsapp':
    case 'telegram':
      dataOpen = scope.all_chats
      data = scope.all_chats ? 'All chats' : plural(scope.chat_jids.length, 'chat')
      break
    // Folders ride the chat axis (`chat_jids` holds paths on a mail token).
    case 'imap':
      dataOpen = scope.all_chats
      data = scope.all_chats ? 'All folders' : plural(scope.chat_jids.length, 'folder')
      break
    default:
      return assertNever(kind, 'connection kind')
  }

  if (!scope.all_tools) return [data, plural(scope.tool_names.length, 'action')].join(' · ')

  // Under "All actions" the names held are opt-in actions (`scopeForSubmit`).
  const optIn = tools?.filter(tool => tool.optIn)
  const granted = optIn ? optIn.filter(tool => scope.tool_names.includes(tool.name)) : []
  const withheld = optIn ? optIn.length - granted.length : 0
  if (dataOpen && optIn && withheld === 0) return 'Full access'
  const actions = !optIn
    ? (scope.tool_names.length ? `all actions + ${plural(scope.tool_names.length, 'opt-in action')}` : 'all actions')
    : granted.length
      ? `all actions + ${granted.map(tool => tool.title).join(', ')}`
      : withheld ? 'all actions except opt-in ones' : 'all actions'
  return [data, actions].join(' · ')
}

/**
 * The scope as it is sent to the server. Under "All actions" only opt-in names
 * are kept: they are the only ones that grant anything there, and the ordinary
 * names left over from "Only selected actions" would otherwise be stored and
 * counted. Without the catalogue it is sent as it is; the server's gate decides
 * either way.
 */
export function scopeForSubmit<T extends TokenScope>(scope: T, tools?: readonly McpToolInfo[]): T {
  if (!scope.all_tools || !tools) return scope
  const optIn = new Set(tools.filter(tool => tool.optIn).map(tool => tool.name))
  return { ...scope, tool_names: scope.tool_names.filter(name => optIn.has(name)) }
}

/** What the disclaimer field holds when an admin turns it on. Editable from there. */
export const DEFAULT_SEND_DISCLAIMER = 'Sent using Automata'

/**
 * Whether a token with this scope may send messages from the account.
 *
 * Read from the catalogue's `sends` flag, which each send tool declares on the
 * server, so a new send tool cannot be left out of the disclaimer field. A send
 * tool marked opt-in is granted by name only, "All actions" or not.
 *
 * Without the catalogue (still loading, or failed) a messaging connection whose
 * scope grants anything counts as able to send. Erring that way keeps the
 * disclaimer: the other way, `disclaimerToSubmit` would drop it on save and the
 * token would send without the line the owner set.
 */
export function allowsSending(scope: TokenScope, kind: InstanceKind, catalogue?: readonly McpToolInfo[]): boolean {
  switch (kind) {
    case 'whatsapp':
    case 'telegram':
      break
    case 'postgres':
    case 'imap':
      return false
    default:
      return assertNever(kind, 'connection kind')
  }
  if (!catalogue || catalogue.length === 0) return scope.all_tools || scope.tool_names.length > 0
  return catalogue.some(tool => tool.sends && grantsTool(scope, tool))
}

/**
 * The `send_disclaimer` to submit. A token that cannot send stores none, so
 * turning sending off and back on later does not revive a disclaimer nobody
 * could see while it was hidden; a blank field is off, not an empty line.
 */
export function disclaimerToSubmit(
  scope: TokenScope,
  kind: InstanceKind,
  disclaimer: string | null,
  catalogue?: readonly McpToolInfo[],
): string | null {
  if (!allowsSending(scope, kind, catalogue)) return null
  return disclaimer?.trim() || null
}

/**
 * The starting points the Actions step offers. `custom` is what any other
 * selection reads as; picking it keeps what is ticked.
 *
 * No preset ticks an opt-in action: each is granted by name, deliberately, and
 * a preset that ticked one would grant it to everyone who took the shortcut.
 * Opt-in names already held survive a preset change. Deprecated aliases are
 * never ticked either — their replacements are.
 */
export type ToolPreset = 'read' | 'readSend' | 'all' | 'custom'

/** Actions a preset or "Check all" may tick: neither opt-in nor deprecated. */
export function isOrdinaryTool(tool: McpToolInfo): boolean {
  return !tool.optIn && !tool.deprecated
}

function readPresetTools(catalogue: readonly McpToolInfo[]): string[] {
  return catalogue.filter(tool => isOrdinaryTool(tool) && tool.readOnly).map(tool => tool.name)
}

/** Read, plus sending and what sending a file needs (the upload link). */
function readSendPresetTools(catalogue: readonly McpToolInfo[]): string[] {
  return catalogue
    .filter(tool => isOrdinaryTool(tool) && (tool.readOnly || tool.sends || tool.category === 'send' || tool.category === 'media'))
    .map(tool => tool.name)
}

/** Which presets this catalogue has: "Read and send" only where something sends. */
export function presetsFor(catalogue: readonly McpToolInfo[]): ToolPreset[] {
  return catalogue.some(tool => tool.sends)
    ? ['read', 'readSend', 'all', 'custom']
    : ['read', 'all', 'custom']
}

/** The preset a scope matches, else `custom`. */
export function presetOf(scope: TokenScope, catalogue: readonly McpToolInfo[]): ToolPreset {
  if (scope.all_tools) return 'all'
  const optIn = new Set(catalogue.filter(tool => tool.optIn).map(tool => tool.name))
  const held = new Set(scope.tool_names.filter(name => !optIn.has(name)))
  const same = (names: string[]) => names.length === held.size && names.every(name => held.has(name))
  if (same(readPresetTools(catalogue))) return 'read'
  if (presetsFor(catalogue).includes('readSend') && same(readSendPresetTools(catalogue))) return 'readSend'
  return 'custom'
}

/**
 * The scope with `preset` applied to its actions; chats and tables untouched.
 * `custom` from "All actions" ticks every ordinary action, so switching to it
 * starts from what the token had rather than from nothing.
 */
export function applyPreset(scope: TokenScope, preset: ToolPreset, catalogue: readonly McpToolInfo[]): TokenScope {
  const optIn = new Set(catalogue.filter(tool => tool.optIn).map(tool => tool.name))
  const heldOptIn = scope.tool_names.filter(name => optIn.has(name))
  switch (preset) {
    case 'all':
      return { ...scope, all_tools: true, tool_names: heldOptIn }
    case 'read':
      return { ...scope, all_tools: false, tool_names: [...readPresetTools(catalogue), ...heldOptIn] }
    case 'readSend':
      return { ...scope, all_tools: false, tool_names: [...readSendPresetTools(catalogue), ...heldOptIn] }
    case 'custom':
      return scope.all_tools
        ? { ...scope, all_tools: false, tool_names: [...catalogue.filter(isOrdinaryTool).map(tool => tool.name), ...heldOptIn] }
        : scope
    default:
      return assertNever(preset, 'tool preset')
  }
}

/** Whether this scope grants `tool`: by name, or under "All actions" unless it is opt-in. */
export function grantsTool(scope: TokenScope, tool: McpToolInfo): boolean {
  return scope.tool_names.includes(tool.name) || (scope.all_tools && !tool.optIn)
}

/**
 * Actions grouped by their `category`, in `TOOL_CATEGORIES` order, empty groups
 * dropped. A deprecated alias is listed only while the token names it, so it
 * can be unticked; nobody is offered it fresh.
 */
export function toolsByCategory(tools: readonly McpToolInfo[], scope: TokenScope) {
  return TOOL_CATEGORIES
    .map((category: ToolCategory) => ({
      category,
      ...TOOL_CATEGORY_COPY[category],
      tools: tools.filter(tool => tool.category === category
        && (!tool.deprecated || scope.tool_names.includes(tool.name))),
    }))
    .filter(group => group.tools.length > 0)
}

function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`
}
