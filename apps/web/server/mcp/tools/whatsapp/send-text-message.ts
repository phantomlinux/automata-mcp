import { z } from 'zod'
import { whatsappRecipientSchema } from '~~/server/utils/chat-jid'
import { checkMentions, mentionsSchema } from '~~/server/utils/whatsapp-mentions'

/**
 * Example WRITE tool.
 *
 * On the hints: `destructiveHint` is false because sending adds a message rather
 * than destroying existing state — that is the MCP definition, not a judgement
 * about how consequential the call is. A tool that ends a paired session
 * (`/instance/logout/{instance}`, which forces a fresh QR scan) is what
 * `destructiveHint: true` is for. `idempotentHint` is false: calling this twice
 * sends two messages.
 *
 * **`number` takes a phone number or a chat's full JID.** Many 1:1 chats are
 * addressed by a LID (`…@lid`), WhatsApp's privacy alias for a person, and for
 * those the model has no phone number at all — a description asking only for
 * one left it unable to reply in a chat it could read. Evolution's `createJid()`
 * passes any value containing `@lid` or `@s.whatsapp.net` through unchanged, and
 * a send to `<lid>@lid` was confirmed on a real account (#114): it lands in the
 * existing conversation, stored under the LID. Nothing here rewrites the value;
 * Evolution decides, as everywhere ("never normalise JIDs locally").
 *
 * The description steers hard away from the one dangerous reading: a LID's
 * digits passed as a phone number reach whoever owns that number, if anyone.
 * `assertNotBareLid` (lid-guard.ts) is the check under it: digits this account
 * has seen as a LID are refused with the full JID to use instead (#113).
 */
export default defineKindTool({
  name: 'send-text-message',
  kind: 'whatsapp',
  category: 'send',
  summary: 'Sends a text message, with @mentions in groups.',
  sends: true,
  title: 'Send WhatsApp message',
  description:
    'Send a plain-text WhatsApp message from the connected account. To reply in '
    + 'an existing conversation, pass its `jid` from list-chats or read-messages '
    + 'as `number`, exactly as returned. A chat whose jid ends in `@lid` is '
    + 'addressed by a WhatsApp privacy alias: its digits are not a phone number, '
    + 'so never strip the suffix or send to the digits alone — that would reach '
    + 'whoever owns that number, if anyone. The account '
    + 'must be in the `open` state — check with get-connection-status first. '
    + 'Messages cannot be unsent once delivered. The account owner may have set a '
    + 'disclaimer line that is appended to every message automatically; when one was, '
    + 'the response names it in `disclaimerAppended`. Do not add a sign-off of your own. '
    + 'To tag group members so they get WhatsApp\'s mention alert, pass their jids from '
    + 'get-whatsapp-group-info in `mentions` and write each one\'s `mention` text (e.g. "@79972425314508") '
    + 'in `text`; a plain "@Name" tags nobody.',
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  inputSchema: {
    number: whatsappRecipientSchema,
    text: z.string().min(1).describe('Message body'),
    mentions: mentionsSchema,
  },
  handler: async ({ number, text, mentions }) => {
    const { instance, scope, sendDisclaimer } = useMcpAuth()

    // Before any lookup: a mention the text can't show is the caller's to fix.
    const checked = checkMentions(number, text, mentions)
    if ('refused' in checked) throw createError({ statusCode: 400, message: checked.refused })

    // LID guard, then scope, before anything leaves (send-common.ts).
    await assertSendRecipient(instance, scope, number)

    // A 200 means Evolution queued the message, not that WhatsApp took it: on
    // a wedged account sends keep answering 200 and stay PENDING. So it clears
    // no dead-socket evidence; the ack, read back later, decides (#239).
    const result = await sendWhatsappText(number, withSendDisclaimer(text, sendDisclaimer), checked.mentioned)
    return sendResult(result, sendDisclaimer)
  },
})
