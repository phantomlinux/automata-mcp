import type { ImapFlow, SearchObject } from 'imapflow'
import { parseEsearchResponse } from 'imapflow/lib/commands/esearch-parser.js'
import { searchCompiler } from 'imapflow/lib/search-compiler.js'
import { getMessageLimit } from 'imapflow/lib/tools.js'

/**
 * UID SEARCH with a ceiling on what the server may answer. The only way
 * anything here searches a mailbox: never `client.search()`.
 *
 * The mail server is user-chosen, and its answer is expanded in the process
 * every tenant shares. imapflow stops at 2^24 numbers per search, or at the
 * mailbox's EXISTS count, which is the server's own claim too. That is over
 * half a gigabyte and half a second of blocked event loop, per search, from the
 * 30-byte line `* ESEARCH UID ALL 1:16777216` (GHSA-45v7-j48h-hc52; measured on
 * 2.15.0. 2.5.5 took twice that, and a line repeating one range held the event
 * loop for minutes, where no watchdog can fire).
 *
 * Rules easy to undo:
 *
 * - **The budget counts numbers read, not numbers kept.** Duplicates, invalid
 *   entries and UIDs outside the asked range all spend it.
 * - **Over budget fails the search and closes the connection.** Never answer
 *   the part that fitted: the expunge pass deletes every row whose UID is
 *   missing from the answer. Same for a line that could not be parsed, and for
 *   a server saying it searched only part of the folder.
 * - No app imports, so test/imap-uid-search.test.mjs loads it in plain Node
 *   against a real imapflow client.
 */

/**
 * Numbers one search may answer. The client's 1 MiB line cap (imap-client.ts)
 * already holds a one-line answer to about this many, so no server answering
 * that way is refused for it; the sync asks in windows of 50,000.
 */
export const SEARCH_MAX_UIDS = 150_000

export interface UidRange {
  low: number
  high: number
}

/** Collects the UIDs of one search's untagged answers, within a budget. */
export class UidCollector {
  private readonly found = new Set<number>()
  private readonly range: UidRange | undefined
  private left: number
  overflowed = false

  constructor(range: UidRange | undefined, limit: number) {
    this.range = range
    this.left = limit
  }

  /** One number the server sent. Answers false once over budget. */
  add(value: unknown): boolean {
    if (!this.spend()) return false
    const uid = parseUid(value)
    if (uid !== undefined && (!this.range || (uid >= this.range.low && uid <= this.range.high))) this.found.add(uid)
    return true
  }

  /** A compact set from an ESEARCH answer (`1:50,60`), clamped to the range before it is walked. */
  addSet(set: string): boolean {
    // Split no further than the budget reaches.
    for (const part of set.split(',', this.left + 1)) {
      const colon = part.indexOf(':')
      if (colon < 0) {
        if (!this.add(part)) return false
        continue
      }
      if (!this.spend()) return false
      const first = parseUid(part.slice(0, colon))
      const second = parseUid(part.slice(colon + 1))
      if (first === undefined || second === undefined) continue
      const low = Math.max(Math.min(first, second), this.range?.low ?? 1)
      const high = Math.min(Math.max(first, second), this.range?.high ?? Infinity)
      for (let uid = low; uid <= high; uid++) {
        if (!this.spend()) return false
        this.found.add(uid)
      }
    }
    return true
  }

  /** Ascending. */
  uids(): number[] {
    return [...this.found].sort((a, b) => a - b)
  }

  private spend(): boolean {
    if (this.left <= 0) this.overflowed = true
    else this.left--
    return !this.overflowed
  }
}

function parseUid(value: unknown): number | undefined {
  const uid = typeof value === 'number' ? value : typeof value === 'string' && /^\d{1,10}$/.test(value) ? Number(value) : 0
  return Number.isInteger(uid) && uid > 0 && uid <= 0xFFFFFFFF ? uid : undefined
}

type Attribute = { type?: string, value?: unknown } | Attribute[] | null

interface Untagged {
  attributes?: Attribute[]
  /**
   * A SEARCH line of plain numbers, which imapflow reads without tokenizing
   * (since 2.5.6); any other SEARCH line is in `attributes`. Reading only one
   * of the two turns real answers into "no UIDs", and the expunge pass into
   * deleting the folder.
   */
  numbers?: number[]
}

/**
 * `exec` is what every imapflow command is built on, but it is left out of the
 * package's types. An imapflow bump re-checks it, the `imapflow/lib` imports
 * above and the shape of an untagged answer; the test covers them all.
 */
interface ImapExec {
  exec(
    command: string,
    attributes: unknown[],
    options: {
      untagged: Record<string, (untagged: Untagged) => Promise<void>>
      /** An untagged line that did not parse was skipped. */
      onUnparsedResponse: () => void
    },
  ): Promise<{ response: Parameters<typeof getMessageLimit>[0], next: () => void }>
}

/**
 * The UIDs matching `query`, ascending; with `range`, asked of and kept to
 * those UIDs only. Throws on any failure: an empty answer always means the
 * server said nothing matches.
 */
export async function boundedUidSearch(
  client: ImapFlow,
  query: SearchObject,
  range?: UidRange,
  limit: number = SEARCH_MAX_UIDS,
): Promise<number[]> {
  const collector = new UidCollector(range, limit)
  const collect = (fits: boolean) => {
    // Nothing the server goes on to send is read, and the command is rejected.
    if (!fits) client.close()
  }

  /** Why the answer is not the whole answer, if it is not. */
  let incomplete: string | undefined
  const attributes = searchCompiler(client, range ? { ...query, uid: `${range.low}:${range.high}` } : query)
  try {
    const response = await (client as unknown as ImapExec).exec('UID SEARCH', attributes, {
      onUnparsedResponse: () => {
        incomplete = 'a line of it could not be read'
      },
      untagged: {
        SEARCH: async ({ numbers, attributes = [] }) => {
          collect(numbers
            ? numbers.every(number => collector.add(number))
            : attributes.every(attribute => collector.add(valueOf(attribute))))
        },
        // What an IMAP4rev2 server answers, and any server may.
        ESEARCH: async ({ attributes = [] }) => {
          const { all } = parseEsearchResponse(esearchResults(attributes) as Parameters<typeof parseEsearchResponse>[0])
          if (all) collect(collector.addSet(all))
        },
      },
    })
    // RFC 9738: an OK that covers only the messages with the highest UIDs.
    if (getMessageLimit(response.response)) incomplete = 'the server searched only part of the folder'
    // Releases the connection for the next command.
    response.next()
  }
  catch (cause) {
    if (!collector.overflowed) throw cause
  }
  if (collector.overflowed) {
    // Coded as imapflow codes its own size limits: describeImapError reads it as `too_large`.
    throw Object.assign(new Error(`The mail server answered a search with more than ${limit} numbers`), { code: 'ResponseTooLarge' })
  }
  if (incomplete) throw new Error(`The mail server's search answer is incomplete: ${incomplete}`)
  return collector.uids()
}

function valueOf(attribute: Attribute | undefined): unknown {
  return attribute && !Array.isArray(attribute) ? attribute.value : undefined
}

/** An ESEARCH answer without its leading `(TAG "x")` and `UID`. */
function esearchResults(attributes: Attribute[]): Attribute[] {
  let start = Array.isArray(attributes[0]) ? 1 : 0
  const keyword = valueOf(attributes[start])
  if (typeof keyword === 'string' && keyword.toUpperCase() === 'UID') start++
  return attributes.slice(start)
}
