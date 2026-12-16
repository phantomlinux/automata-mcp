/**
 * @mentions on outgoing WhatsApp messages (#417). Imports only zod, so
 * `pnpm test:mentions` loads it directly.
 *
 * WhatsApp shows a tag when the message lists the person's JID in
 * `mentionedJid` **and** the text holds `@<their id's digits>`, which the
 * recipient's app then draws as their name. Evolution passes `mentioned`
 * through `createJid` (`@lid` and `@s.whatsapp.net` unchanged) and only for
 * group sends (`whatsapp.baileys.service.ts`, fork 3.6.3).
 *
 * Rules, all refusals rather than repairs:
 * - **Full person JIDs only**, `…@lid` or `…@s.whatsapp.net`, as
 *   get-whatsapp-group-info returns them. Validated, never built ("never
 *   normalise JIDs locally"); bare digits could be a LID read as a phone number.
 * - **Group chats only.** A mention in a 1:1 chat does nothing in WhatsApp, and a
 *   tool that silently drops it would read as a tag that failed.
 * - **The text must carry each `@<digits>`.** Inserting it ourselves would put a
 *   tag where the sentence doesn't have one; the caller knows where it goes.
 */
import { z } from 'zod'

/** A person JID as WhatsApp writes one in `mentionedJid`. */
const MENTION_JID_PATTERN = /^\d{5,20}@(?:lid|s\.whatsapp\.net)$/

/** Most people one message may tag. WhatsApp's own clients allow far more; a model needs no more. */
const MAX_MENTIONS = 50

export const mentionsSchema = z.array(
  z.string().regex(MENTION_JID_PATTERN, 'a member jid ending in @lid or @s.whatsapp.net, exactly as get-whatsapp-group-info returns it'),
).min(1).max(MAX_MENTIONS).optional().describe(
  'Group chats only: members to tag, as their full `jid` from get-whatsapp-group-info. The text must contain '
  + 'each one\'s `mention` text ("@" and the digits before the "@" of the jid) where the tag should appear.',
)

/** The `@<digits>` a mention of `jid` needs in the text; a device suffix (`123:4@…`) is not part of it. */
export function mentionTextOf(jid: string): string {
  return `@${jid.split(/[:@]/, 1)[0]}`
}

/**
 * Checks a send's mentions; answers the deduplicated list to hand Evolution, or
 * the reason it is refused (a 400 for the caller to fix). `undefined` or empty
 * means no mentions.
 */
export function checkMentions(
  chatJid: string,
  text: string | undefined,
  mentions: readonly string[] | undefined,
): { mentioned: string[] } | { refused: string } {
  if (!mentions?.length) return { mentioned: [] }
  if (!chatJid.endsWith('@g.us')) {
    return { refused: '`mentions` works in group chats only (a jid ending in @g.us). Nothing was sent.' }
  }
  const unique = [...new Set(mentions)]
  const bad = unique.find(jid => !MENTION_JID_PATTERN.test(jid))
  if (bad !== undefined) {
    return { refused: `${JSON.stringify(bad.slice(0, 60))} is not a member jid. Pass jids exactly as get-whatsapp-group-info returns them. Nothing was sent.` }
  }
  const body = text ?? ''
  const missing = unique.filter(jid => !containsMention(body, mentionTextOf(jid)))
  if (missing.length) {
    return {
      refused: `The text must contain ${missing.map(mentionTextOf).join(', ')} where each tag should appear `
        + '(WhatsApp shows it as the person\'s name). Nothing was sent.',
    }
  }
  return { mentioned: unique }
}

/** `@123` present, and not as the front of a longer number such as `@1234`. */
function containsMention(text: string, token: string): boolean {
  let from = 0
  for (;;) {
    const at = text.indexOf(token, from)
    if (at < 0) return false
    const next = text[at + token.length]
    if (next === undefined || next < '0' || next > '9') return true
    from = at + 1
  }
}
