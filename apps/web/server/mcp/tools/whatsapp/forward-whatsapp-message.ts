import { z } from 'zod'
import { assertNever } from '#shared/connection'
import { chatJidSchema, messageIdSchema } from '~~/server/utils/chat-jid'
import type { WhatsappMediaKind } from '~~/server/utils/chats'
import type { EvolutionMediatype } from '~~/server/utils/whatsapp-actions'

/**
 * Forward one stored WhatsApp message to another chat, its media included.
 *
 * The relay problem this exists for: a model that can read a chat but only
 * send text can forward the *words* of an image and never the image. Wiring
 * the bytes through the model is not the answer either — an MCP response
 * carrying base64 photo bytes fights the 2 MiB request cap of the route (see
 * `MCP_BODY_LIMIT` in body-limit.ts) at both ends and lands in the context
 * window besides. So this tool fetches and re-sends server-side, and the
 * model only ever passes ids.
 *
 * **Why re-send rather than a native forward.** Evolution (and Baileys under
 * it) has no server-side "forward" that preserves provenance: WhatsApp for
 * Business APIs never expose one. Re-sending via `/message/sendMedia` is the
 * supported path everywhere; it arrives as a new message from this account,
 * which is exactly what a relay wants — the human operator does the same
 * thing by hand today.
 *
 * **The media path is the connector's own download path, not a second media
 * implementation.** `findScopedMessage`, `mediaTargetOf` and
 * `downloadWhatsappMedia` (whatsapp-media.ts) are what `download-whatsapp-media`
 * and the signed-URL route run; the message is looked up once for either path. The source chat is scope-checked like a read
 * (`expandChat`), the message is resolved inside the token's chats only,
 * and the node is refused when it is view-once or points anywhere but
 * WhatsApp's own media servers; the bytes come back through Evolution's
 * `getBase64FromMediaMessage`, which decrypts from WhatsApp's CDN — expired
 * media included, re-uploaded by the phone while it is online — and are
 * checked against the row's `fileSha256` before they are sent. A forward is
 * the connector moving a file it has already vetted, in the one shape every
 * download already trusts.
 *
 * **Why not `optIn`, unlike the download.** `download-whatsapp-media` is
 * opt-in because its bytes reach the caller. Here they never do: the bytes
 * travel server-side from a chat the token may read to a chat the token may
 * send to, and every token that can do both halves could relay the same
 * message by hand with the tools it already has.
 *
 * **The disclaimer is appended, like every send.** By decision (omnibus,
 * Dec 2026): a forward is this account speaking in the target chat, so the
 * owner's disclaimer goes under the relayed text, or under the caption of
 * relayed media (alone when it had none). `sends: true` so the token form
 * offers the disclaimer field for it.
 *
 * **Target: the send guard chain of `send-text-message`** (`assertSendRecipient`:
 * LID guard, then scope, which resolves through Evolution and fails closed),
 * checked before the source is read, so a refused target costs no download.
 */
export default defineKindTool({
  name: 'forward-whatsapp-message',
  kind: 'whatsapp',
  category: 'send',
  summary: 'Forwards a message, media included, to another chat.',
  sends: true,
  title: 'Forward WhatsApp message',
  description:
    'Forward one stored message — text, image, video, voice note, audio, document or '
    + 'sticker — from its chat to another chat, media and caption included. Pass the '
    + '`messageId` exactly as read-messages or search-messages returned it for the '
    + 'message, and full JIDs for both `sourceJid` and `targetJid`, exactly as those '
    + 'tools return them. Both chats must be in this token\'s allowed list: the source '
    + 'is checked like a read, the target like a send. The message is re-sent from the '
    + 'connected account — WhatsApp has no server-side forward, so it arrives as a new '
    + 'message from that account: text and caption forwarded verbatim, with the token\'s '
    + 'send disclaimer appended like every send. The account must be in the '
    + '`open` state — check with get-connection-status first. A @-mention inside the '
    + 'forwarded text travels as plain text, not as a live mention, and a sticker '
    + 'arrives as an image. View-once media is not forwardable; old media may have '
    + 'expired on WhatsApp\'s servers and can be re-fetched only while the phone is '
    + 'online. Cannot be undone once delivered.',
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  // A media forward downloads a file and uploads it again: nominate it for
  // the per-connection budget for costly tools (mcp-rate-limit.ts), like the
  // media sends.
  expensive: true,
  inputSchema: {
    sourceJid: chatJidSchema.describe(
      'The chat the message lives in, exactly as list-chats or read-messages return it (e.g. 79972425314508@lid or 5511999999999@s.whatsapp.net)',
    ),
    messageId: messageIdSchema.describe(
      'The message\'s id, exactly as read-messages or search-messages returned it',
    ),
    targetJid: z.string().min(1).describe(
      'The chat to send it to: a chat\'s full jid exactly as list-chats or read-messages return it '
      + '(e.g. 120363414123201385@g.us), or, for someone with no existing chat, a phone number in '
      + 'international format — country code included, digits only, no "+", spaces or dashes. '
      + 'A @lid is a privacy alias: never send to its digits alone',
    ),
  },
  handler: async ({ sourceJid, messageId, targetJid }) => {
    const auth = useMcpAuth()
    if (auth.kind !== 'whatsapp') throw createError({ statusCode: 401, statusMessage: 'Unauthorized' })
    const { instance, scope, sendDisclaimer } = auth

    // ---- Target: the send guard chain of send-text-message (send-common.ts). ----
    await assertSendRecipient(instance, scope, targetJid)

    // ---- Source: the read scope of read-messages, unchanged. ----
    // Throws 403 when the source chat is not in this token's allowed list and
    // resolves the id inside those chats only — a token cannot forward what it
    // cannot read.
    const row = await findScopedMessage(auth, sourceJid, messageId)

    // ---- Text messages: the same endpoint send-text-message uses. ----
    // Unwrapped as read-messages unwraps it (chats.ts), so an edit forwards its new text.
    const text = plainTextOf(row.message)
    if (text !== undefined) {
      const result = await sendWhatsappText(targetJid, withSendDisclaimer(text, sendDisclaimer))
      return { ...sendResult(result, sendDisclaimer), forwarded: 'text', messageId, from: sourceJid }
    }

    // ---- Media messages: the connector's own download path, re-sent. ----
    // mediaTargetOf adds the guarantees this tool must not copy-paste: the
    // view-once refusal, the WhatsApp-media-servers guard, and the meta parsed
    // from the stored node. Its precise refusals (422) are the message the
    // caller sees; a row with neither text nor media is refused there too.
    const target = mediaTargetOf(row)
    const file = await downloadWhatsappMedia(auth, target, MAX_SEND_FILE_BYTES)

    // The caption rides the media node, sender-written; relayed with the
    // owner's disclaimer under it.
    const original = typeof target.media.node.caption === 'string' ? target.media.node.caption : undefined
    const caption = captionWithDisclaimer(original, sendDisclaimer)
    const mediatype = mediatypeOf(target.media.kind)
    const result = await postWhatsappMedia(targetJid, {
      mediatype,
      mimetype: file.mimeType,
      bytes: file.data,
      fileName: file.fileName,
      caption,
    })
    return {
      ...sendResult(result, sendDisclaimer),
      forwarded: mediatype,
      messageId,
      from: sourceJid,
      bytesForwarded: file.data.length,
      mimetype: file.mimeType,
    }
  },
})

/* ------------------------------------------------------------------------- *
 * Media kinds
 * ------------------------------------------------------------------------- */

/**
 * Evolution's `sendMedia` route has no sticker or voice-note type, and the
 * `mediatype` values are the enum in its mediaMessageSchema: stickers send
 * as images (their payload is WebP media with image-derived keys), a voice
 * note as audio, a video note as video.
 */
function mediatypeOf(kind: WhatsappMediaKind): EvolutionMediatype {
  switch (kind) {
    case 'image':
    case 'sticker':
      return 'image'
    case 'video':
    case 'video-note':
      return 'video'
    case 'audio':
      return 'audio'
    case 'document':
      return 'document'
    default:
      return assertNever(kind, 'WhatsApp media kind')
  }
}
