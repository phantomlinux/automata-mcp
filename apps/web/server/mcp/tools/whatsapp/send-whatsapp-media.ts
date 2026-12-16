import { z } from 'zod'
// Explicit, not auto-imported: read at module top level (the TDZ rule).
import { whatsappRecipientSchema } from '~~/server/utils/chat-jid'

/**
 * Write tool: up to five files, each its own WhatsApp message — photos (JPEG,
 * PNG) and documents (PDF, Office, text), from a URL, inline base64, or an
 * upload made through `create-upload-link`. Replaces `send-whatsapp-image`,
 * which stays as a deprecated alias for tokens that name it (#314).
 *
 * Same recipient rules as `send-text-message` (LID guard, then scope), checked
 * before any file is fetched. Every file loaded and checked before the first
 * goes out; partial runs are reported, not thrown (send-media.ts). The caption
 * (with the disclaimer) goes on the first file only, so a five-photo send
 * doesn't repeat it five times; `mentions` tag on that caption.
 *
 * `expensive`: moves up to 32 MB through Evolution to WhatsApp.
 */
export default defineKindTool({
  name: 'send-whatsapp-media',
  kind: 'whatsapp',
  category: 'send',
  summary: 'Sends up to 5 photos or documents.',
  sends: true,
  title: 'Send WhatsApp photos or files',
  expensive: true,
  description:
    'Send photos (JPEG, PNG) or documents (PDF, .docx, .xlsx, .pptx, plain text, CSV, Markdown) from the connected '
    + `WhatsApp account — up to ${MAX_SEND_MEDIA_ITEMS} files, each as its own message, in order. Give each file `
    + 'as `fileUrl` (a public link this server downloads), `fileBase64` (small files only: requests are capped at '
    + '2 MB) or `uploadId` (from create-upload-link, for a file the user has or anything larger). The caption is '
    + 'shown on the first file. Recipient rules are those of send-text-message: pass a chat\'s `jid` exactly as '
    + 'returned; never strip an `@lid` suffix. The account must be `open` (get-connection-status). Messages cannot '
    + 'be unsent. The account owner may have set a disclaimer line appended to the caption; when one was, the '
    + 'response names it in `disclaimerAppended`. If a later file fails, the earlier ones were still sent — the '
    + 'response says which; do not resend those.',
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  inputSchema: {
    number: whatsappRecipientSchema,
    items: sendMediaItemsSchema,
    caption: z.string().max(4096).optional().describe('Text shown under the first file'),
    mentions: mentionsSchema.optional().describe(
      'Group chats only: member jids to tag in the caption, as get-whatsapp-group-info returns them. '
      + 'The caption must contain each one\'s `mention` text (e.g. @123456789) where the tag should appear.',
    ),
  },
  handler: async ({ number, items, caption, mentions }) => {
    const { instance, scope, sendDisclaimer } = useMcpAuth()

    const checked = checkMentions(number, caption, mentions)
    if ('refused' in checked) throw createError({ statusCode: 400, message: checked.refused })

    // Recipient checks before any download: a refused recipient costs no fetch.
    await assertSendRecipient(instance, scope, number)

    const files = await loadSendItems(items)
    const text = captionWithDisclaimer(caption, sendDisclaimer)

    const outcome = await sendFilesInOrder(files, async (file, index) => sendResult(await sendWhatsappFile(
      number,
      file,
      index === 0 ? text : undefined,
      index === 0 ? checked.mentioned : [],
    )))
    return filesSentResult(files, outcome, sendDisclaimer)
  },
})
