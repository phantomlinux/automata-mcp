/**
 * What a failed `GET /group/findGroupInfos` says, from Evolution's error
 * answer alone. No imports, so `pnpm test:group-lookup` loads it directly;
 * `whatsapp-groups.ts` decides what each verdict costs.
 *
 * Two shapes, both still in use (bring-your-own servers may run stock):
 *
 *   - **Stock 2.3.7 and reforged ≤ 3.6.1**: every `groupMetadata` error alike
 *     is 404 `message: ['Error fetching group', String(error)]`. The second
 *     entry is Baileys' text — WhatsApp's `<error text=…>` as `Error: <text>`,
 *     or its own `Error: Connection Closed` / `Error: Timed Out`.
 *   - **reforged ≥ 3.6.2** (fork #116): WhatsApp's `forbidden` is 403
 *     `This account is not a participant of group "<jid>"`, `item-not-found`
 *     is 404 `Group "<jid>" not found`, and everything else is 500
 *     `Error fetching group info` with **no cause text**.
 *   - **reforged ≥ 3.6.3** (fork #120/#121): that 500 also carries
 *     `response.reason`, one of `rate-overlimit`, `connection-closed`,
 *     `timed-out`, `unknown` — chosen by Evolution from a fixed set, never its
 *     error text. Read only on a 500 and only from that set: `rate-overlimit`
 *     = throttled, `connection-closed` = dead-socket evidence, the rest (and
 *     anything else) = other. On 3.6.2 it is absent, and a rate limit or a dead
 *     socket reads as any other failure.
 *
 * **Gone only on an exact match**, status and text both: an unrecognised
 * answer must fail safe into the account's back-off, never skip it.
 */

export type GroupLookupKind = 'gone' | 'throttled' | 'other'

export interface GroupLookupVerdict {
  kind: GroupLookupKind
  /** For the log: Evolution's texts (WhatsApp's error condition, never personal data), else the request error. */
  reason: string
  /**
   * Baileys' own texts, from the 2.3.7 shape's entries after the first — what
   * `namesDeadSocket` is asked about. Empty for the 3.6.2 shape, whose texts
   * are Evolution's wording, not the cause.
   */
  causes: string[]
  /** Evolution named a dead socket itself (3.6.3 `reason: 'connection-closed'`). */
  deadSocket?: boolean
}

/** reforged ≥ 3.6.3's `response.reason` on a failed group query's 500. */
const REASONS = new Set(['rate-overlimit', 'connection-closed', 'timed-out', 'unknown'])

/** WhatsApp's answers meaning "the account is not in this group" — standard XMPP error conditions (2.3.7 shape). */
const NOT_A_MEMBER = /^(?:Error: )?(?:forbidden|item-not-found|not-authorized)$/i
const RATE_LIMITED = /rate-overlimit/i
/** Evolution's own first entry in the 2.3.7 shape. */
const STOCK_ENVELOPE = /^Error fetching group$/i
/** reforged ≥ 3.6.2: `forbidden` (403) and `item-not-found` (404), word for word. */
const NOT_A_PARTICIPANT = /^This account is not a participant of group "[^"]*"$/
const GROUP_NOT_FOUND = /^Group "[^"]*" not found$/

const MAX_REASON = 200

export function classifyGroupLookupFailure(
  status: number | undefined,
  entries: readonly unknown[],
  fallback: string,
  reasonField?: unknown,
): GroupLookupVerdict {
  const texts = entries.filter((e): e is string => typeof e === 'string').map(e => e.trim())
  const stock = texts.length > 1 && STOCK_ENVELOPE.test(texts[0]!)
  const causes = stock ? texts.slice(1) : []
  const reason = (stock ? causes.join('; ') : texts.length ? texts.join('; ') : fallback).slice(0, MAX_REASON)

  if (stock) {
    if (causes.some(text => RATE_LIMITED.test(text))) return { kind: 'throttled', reason, causes }
    if (status === 404 && causes.some(text => NOT_A_MEMBER.test(text))) return { kind: 'gone', reason, causes }
    return { kind: 'other', reason, causes }
  }

  if (texts.length === 1) {
    if (status === 403 && NOT_A_PARTICIPANT.test(texts[0]!)) return { kind: 'gone', reason, causes }
    if (status === 404 && GROUP_NOT_FOUND.test(texts[0]!)) return { kind: 'gone', reason, causes }
  }
  const named = status === 500 && typeof reasonField === 'string' && REASONS.has(reasonField) ? reasonField : undefined
  const logged = named ? `${reason} (${named})`.slice(0, MAX_REASON) : reason
  if (named === 'rate-overlimit') return { kind: 'throttled', reason: logged, causes }
  if (named === 'connection-closed') return { kind: 'other', reason: logged, causes, deadSocket: true }
  return { kind: 'other', reason: logged, causes }
}
