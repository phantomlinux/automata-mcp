import { z } from 'zod'
// Explicit, not auto-imported: spread at module top level (the TDZ rule).
import { telegramRecipientSchema } from '~~/server/utils/telegram'

/**
 * Write tool: up to five files, each its own Telegram message — photos (JPEG,
 * PNG) and documents (PDF, Office, text), from a URL, inline base64, or an
 * upload made through `create-upload-link` (#314). `send-telegram-image` stays
 * as a deprecated alias.
 *
 * Recipient handling is `send-telegram-message`'s, before any file is fetched.
 * Every file loaded and checked before the first goes out; partial runs are
 * reported, not thrown; caption + disclaimer on the first file only
 * (send-media.ts). Documents need a bridge with `send-document` (older = 503).
 */
export default defineKindTool({
  name: 'send-telegram-media',
  kind: 'telegram',
  category: 'send',
  summary: 'Sends up to 5 photos or documents.',
  sends: true,
  title: 'Send Telegram photos or files',
  expensive: true,
  description:
    'Send photos (JPEG, PNG) or documents (PDF, .docx, .xlsx, .pptx, plain text, CSV, Markdown) from the connected '
    + `Telegram account — up to ${MAX_SEND_MEDIA_ITEMS} files, each as its own message, in order. Give each file `
    + 'as `fileUrl` (a public link this server downloads), `fileBase64` (small files only: requests are capped at '
    + '2 MB) or `uploadId` (from create-upload-link, for a file the user has or anything larger). The caption is '
    + 'shown on the first file, sent exactly as written (at most 1024 characters). Address it like '
    + 'send-telegram-message: a `chatId` from list-telegram-chats or a `username`, exactly one. The account must be '
    + '`open` (get-telegram-status). Messages cannot be unsent from here. The account owner may have set a '
    + 'disclaimer line appended to the caption (it counts toward the limit); when one was, the response names it '
    + 'in `disclaimerAppended`. If a later file fails, the earlier ones were still sent — the response says which; '
    + 'do not resend those.',
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  inputSchema: {
    ...telegramRecipientSchema,
    items: sendMediaItemsSchema,
    caption: z.string().max(1024).optional()
      .describe('Text shown under the first file, sent exactly as written'),
  },
  handler: async ({ chatId, username, items, caption }) => {
    const { scope, sendDisclaimer } = useMcpAuth()

    const text = telegramCaption(caption, sendDisclaimer)

    const bridge = useTelegramBridge()
    // Before any download: a refused recipient costs no fetch.
    const target = await resolveTelegramSendTarget(bridge, scope, { chatId, username }, 'file')

    const files = await loadSendItems(items)
    const outcome = await sendFilesInOrder(files, (file, index) => sendTelegramFile(bridge, target, file, index === 0 ? text : ''))
    return filesSentResult(files, outcome, sendDisclaimer)
  },
})
