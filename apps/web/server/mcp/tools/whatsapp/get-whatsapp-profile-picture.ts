import { z } from 'zod'
import { chatJidSchema } from '~~/server/utils/chat-jid'

/** WhatsApp serves profile pictures at 640 px or smaller; anything far larger is not one. */
const MAX_PICTURE_BYTES = 2 * 1024 * 1024

/**
 * Read tool: a chat's current profile picture, as an image. Evolution answers
 * with a CDN link; this server downloads it only when it is `https` on
 * WhatsApp's own `*.whatsapp.net` and resolves to a public address
 * (`assertPublicUrl`), with no redirects and a size cap on the bytes read.
 */
export default defineKindTool({
  name: 'get-whatsapp-profile-picture',
  kind: 'whatsapp',
  category: 'read',
  summary: 'Fetches a person\'s or group\'s profile picture.',
  title: 'Get WhatsApp profile picture',
  description:
    'Return the current profile picture of a person or group as an image. Pass a chat `jid` exactly as '
    + 'list-chats returns it. A person\'s privacy settings can hide their picture, which comes back as '
    + '`found: false` rather than an error. The account must be in the `open` state.',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: {
    jid: chatJidSchema.describe('Chat identifier from list-chats, exactly as returned'),
  },
  handler: async ({ jid }) => {
    const { instance, scope } = useMcpAuth()
    assertChatAllowed(scope, jid)

    const { profilePictureUrl } = await useEvolutionClient()<{ profilePictureUrl?: string | null }>(
      `/chat/fetchProfilePictureUrl/${encodeURIComponent(instance.name)}`,
      { method: 'POST', body: { number: jid } },
    )
    if (!profilePictureUrl) return { jid, found: false }

    const url = new URL(profilePictureUrl)
    if (url.protocol !== 'https:' || !url.hostname.endsWith('.whatsapp.net')) {
      throw createError({ statusCode: 502, message: 'WhatsApp answered with a picture address outside its own servers, so it was not fetched.' })
    }
    await assertPublicUrl(url.href, 'Profile picture URL')

    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15_000) })
    if (!response.ok || !response.body) {
      throw createError({ statusCode: 502, message: `WhatsApp's picture server answered HTTP ${response.status}.` })
    }
    const data = await readStreamCapped(response.body, MAX_PICTURE_BYTES)
    const mimeType = cleanMimeType(response.headers.get('content-type'))
    if (!mimeType.startsWith('image/')) {
      throw createError({ statusCode: 502, message: 'WhatsApp\'s picture server did not answer with an image.' })
    }
    return {
      content: [
        { type: 'image' as const, data: data.toString('base64'), mimeType },
        { type: 'text' as const, text: JSON.stringify({ jid, found: true, mimeType, size: data.length }) },
      ],
    }
  },
})
