/**
 * Upload link for a file to send (send-uploads.ts). One tool for both
 * messaging kinds: its arguments and promise are identical on each, and the
 * `uploadId` only works with the token and connection that minted it.
 *
 * Not a send and not opt-in: a slot sends nothing by itself, and every send
 * tool that takes `uploadId` is gated on its own.
 */
export default defineKindTool({
  name: 'create-upload-link',
  kind: ['whatsapp', 'telegram'],
  group: 'uploads',
  category: 'media',
  summary: 'Makes a one-time link for uploading a file to send.',
  title: 'Create file upload link',
  description:
    'Get a one-time link to upload a file that a send tool will then send, instead of passing the file as base64. '
    + 'Either upload it yourself with an HTTP POST of the raw file bytes to `uploadUrl` (for example '
    + '`curl --data-binary @report.pdf -H "X-File-Name: report.pdf" <uploadUrl>`), or give the link to the user to '
    + 'open in a browser and pick the file. Then pass `uploadId` to send-whatsapp-media or send-telegram-media (or '
    + 'the image tools). Accepted: JPEG, PNG, PDF, Word, Excel, PowerPoint, and plain text/CSV/Markdown, up to 16 MB '
    + '(photos up to 5 MB). The link expires after 15 minutes and takes one file; the upload can be sent once. '
    + 'Treat `uploadUrl` like a password: anyone holding it can put a file in the slot.',
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  inputSchema: {},
  handler: async () => {
    const auth = useMcpAuth()
    const slot = await createUploadSlot(auth)
    return {
      ...slot,
      maxBytes: MAX_UPLOAD_BYTES,
      accepts: SENDABLE_EXTENSIONS,
      howTo: 'POST the raw file bytes to uploadUrl (header X-File-Name: the file name), or have the user open it in a browser. Then pass uploadId to a send tool.',
    }
  },
})
