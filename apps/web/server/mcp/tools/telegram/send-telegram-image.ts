import { z } from 'zod'
// Explicit, not auto-imported: spread at module top level (the TDZ rule).
import { telegramRecipientSchema } from '~~/server/utils/telegram'

/**
 * Deprecated alias of `send-telegram-media` (#314), kept because tokens store
 * tool names: renaming it would silently take image sends away from every
 * token that names it. Same arguments as before, plus `uploadId`; one photo,
 * through the same helpers as the media tool (send-media.ts).
 *
 * Recipient handling is `send-telegram-message`'s — a `username` is resolved
 * through the bridge before the scope check, failing closed. The bridge
 * receives bytes we fetched and checked, never a URL.
 */
export default defineKindTool({
  name: 'send-telegram-image',
  kind: 'telegram',
  category: 'send',
  summary: 'Sends one photo. Replaced by Send Telegram photos or files.',
  sends: true,
  deprecated: true,
  title: 'Send Telegram image (deprecated)',
  expensive: true,
  description:
    'Deprecated: use send-telegram-media, which also sends documents and several files. '
    + 'Send one image (JPEG or PNG, at most 5 MB) as a photo from the connected Telegram account, '
    + 'with an optional caption (Telegram\'s limit is 1024 characters). Pass the image as `imageUrl` '
    + '(a public link this server downloads), `imageBase64`, or `uploadId` from create-upload-link — '
    + 'exactly one. Address it like send-telegram-message: a `chatId` from list-telegram-chats or a '
    + '`username`, exactly one of the two. The caption is sent exactly as written. The account must be '
    + 'in the `open` state; check with get-telegram-status first. Messages cannot be unsent from here. '
    + 'The account owner may have set a disclaimer line that is appended to every caption automatically '
    + '(and counts toward the limit); when one was, the response names it in `disclaimerAppended`.',
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  inputSchema: {
    ...telegramRecipientSchema,
    ...sendImageInputSchema,
    caption: z.string().max(1024).optional()
      .describe('Text shown under the photo, sent exactly as written (at most 1024 characters)'),
  },
  handler: async ({ chatId, username, imageUrl, imageBase64, uploadId, caption }) => {
    const { scope, sendDisclaimer } = useMcpAuth()

    const text = telegramCaption(caption, sendDisclaimer)

    const bridge = useTelegramBridge()
    // Before the download: a refused recipient costs no fetch.
    const target = await resolveTelegramSendTarget(bridge, scope, { chatId, username }, 'image')

    const image = await loadSendImage({ imageUrl, imageBase64, uploadId })
    const result = await sendTelegramFile(bridge, target, image, text)
    return { ...result, ...disclaimerField(sendDisclaimer) }
  },
})
