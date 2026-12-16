import { z } from 'zod'
import { chatJidSchema, messageIdSchema } from '~~/server/utils/chat-jid'

/**
 * Write tool: send read receipts for received messages. The ids are looked up
 * together, in one read, inside the requested chat only (`storedMessageKeys`);
 * one missing id refuses the whole call. Changes what the sender sees (blue
 * ticks), so it is opt-in: "All actions" does not include it.
 */
export default defineKindTool({
  name: 'mark-whatsapp-read',
  kind: 'whatsapp',
  category: 'send',
  summary: 'Marks received messages read; the sender may see blue ticks.',
  title: 'Mark WhatsApp messages read',
  optIn: true,
  description:
    'Mark received WhatsApp messages as read. The sender sees blue ticks when the account has read receipts on. '
    + 'Pass the chat `jid` and message ids exactly as read-messages returned them; messages the account sent '
    + 'are skipped. Only call this when the user asks. The account must be in the `open` state.',
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: {
    jid: chatJidSchema.describe('Chat identifier from list-chats or read-messages, exactly as returned'),
    messageIds: z.array(messageIdSchema).min(1).max(50),
  },
  handler: async ({ jid, messageIds }) => {
    const keys = await storedMessageKeys(jid, messageIds, '[mark-read]')
    const readMessages = keys.filter(key => !key.fromMe)
    if (!readMessages.length) return { marked: 0, note: 'Every message given was sent by this account, so there was nothing to mark.' }
    await sendWhatsApp('/chat/markMessageAsRead', readMessages[0]!.remoteJid, { readMessages })
    return { marked: readMessages.length }
  },
})
