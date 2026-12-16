import { z } from 'zod'
import { chatJidSchema, messageIdSchema } from '~~/server/utils/chat-jid'

const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' })

/**
 * One emoji, as WhatsApp renders a reaction: a single grapheme that is
 * pictographic (ZWJ sequences, skin tones and flags count as one). Anything
 * else is accepted by the server and then never shows, so it is refused here.
 */
function isSingleEmoji(value: string): boolean {
  return [...graphemes.segment(value)].length === 1 && /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(value)
}

/**
 * Write tool: react to one stored message. The message is looked up inside the
 * requested chat only (`storedMessageKeys`), and its stored key, including
 * `participant` in a group, is what Evolution reacts to.
 *
 * Not `sends`: a reaction is one emoji with nowhere to put the disclaimer, so it
 * is exempt by decision. Based on #380 by Kush Patel.
 */
export default defineKindTool({
  name: 'send-whatsapp-reaction',
  kind: 'whatsapp',
  category: 'send',
  summary: 'Reacts to a message with an emoji, or removes a reaction.',
  title: 'React to WhatsApp message',
  description:
    'React to a WhatsApp message with an emoji, as the connected account. Pass the chat `jid` and the '
    + 'message `id` exactly as read-messages or search-messages returned them. An empty `emoji` removes the '
    + 'account\'s reaction. The account must be in the `open` state. Everyone in the chat sees the reaction.',
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: {
    jid: chatJidSchema.describe('Chat identifier from list-chats or read-messages, exactly as returned'),
    messageId: messageIdSchema.describe('The message `id` from read-messages'),
    emoji: z.string().max(64).refine(value => value === '' || isSingleEmoji(value), 'one emoji, or an empty string to remove the reaction')
      .describe('One emoji, or an empty string to remove the reaction'),
  },
  handler: async ({ jid, messageId, emoji }) => {
    const [key] = await storedMessageKeys(jid, [messageId], '[reaction]')
    const result = await sendWhatsApp('/message/sendReaction', key!.remoteJid, { key, reaction: emoji })
    return sendResult(result)
  },
})
