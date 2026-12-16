/**
 * The `jid` of a read, search or media-download call: a full chat id as
 * list-chats returns it, with its domain part (`5511999999999@s.whatsapp.net`,
 * `79972425314508@lid`, `120363000000000000@g.us`). Imports only zod, so
 * `pnpm test:jid` loads it directly.
 *
 * A bare run of digits is refused, not completed. Evolution resolves a bare
 * number when sending, but a read or search keyed on one finds no chat and
 * answers with an empty result, which reads as "this conversation is empty";
 * a media download keyed on one blames the message id instead.
 * Bare digits may also be a LID with its domain stripped (see `assertNotBareLid`),
 * so the id is never normalised here (see `mcp-scope.ts`).
 */
import { z } from 'zod'

export const CHAT_JID_PATTERN = /^[^@\s]+@[^@\s]+$/

export const CHAT_JID_MESSAGE
  = '`jid` must be a full chat id from list-chats, such as 5511999999999@s.whatsapp.net or 79972425314508@lid'

/** Longest `jid` accepted; real ids are far shorter. */
export const MAX_CHAT_JID_LENGTH = 200

/** The tools' `jid` field: every tool taking a chat id builds on this, so none can skip a check. */
export const chatJidSchema = z.string().max(MAX_CHAT_JID_LENGTH).regex(CHAT_JID_PATTERN, CHAT_JID_MESSAGE)

/** A WhatsApp group id. What Evolution's `groupJidSchema` accepts too. */
export const GROUP_JID = /^[\d-]+@g\.us$/

/** The tools' message id field: WhatsApp's `key.id`, as the read tools return it. */
export const messageIdSchema = z.string().min(1).max(200).regex(/^[A-Za-z0-9_-]+$/, 'a WhatsApp message id')

/**
 * The send tools' `number` field. Looser than `chatJidSchema` on purpose: a
 * phone number is valid here, and bare LID digits are refused by
 * `assertNotBareLid`, which can name the full jid to use instead.
 */
export const whatsappRecipientSchema = z.string().min(1).describe(
  'Recipient: a chat\'s full jid exactly as list-chats or read-messages return it '
  + '(e.g. 79972425314508@lid or 5511999999999@s.whatsapp.net), or, for someone with '
  + 'no existing chat, a phone number in international format — country code '
  + 'included, digits only, no "+", spaces or dashes, e.g. 5511999999999',
)
