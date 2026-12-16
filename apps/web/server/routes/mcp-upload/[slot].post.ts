/**
 * Fill an upload slot (send-uploads.ts): the raw request body is the file.
 *
 *   curl --data-binary @report.pdf -H 'X-File-Name: report.pdf' <uploadUrl>
 *
 * The link is the only credential: no cookie is read here (`isMcpPath` covers
 * the prefix), and the API body-limit middleware skips MCP paths, so the cap
 * is applied here before anything is buffered beyond it.
 */
export default defineEventHandler(async (event) => {
  setResponseHeaders(event, { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })

  // Before reading the body: a dead link costs the uploader no upload.
  const slot = assertSlotOpen(await readUploadSlot(getRouterParam(event, 'slot')))

  await readCappedBody(event, MAX_UPLOAD_BYTES)
  const body = await readRawBody(event, false)
  const fileName = fileNameFrom(getRequestHeader(event, 'x-file-name') ?? getQuery(event).name)
  const stored = await fillUploadSlot(slot, body ?? Buffer.alloc(0), fileName)
  return { uploaded: true, ...stored, note: 'Uploaded. Pass the uploadId to the send tool; the file can be sent once.' }
})

/** The uploader's file name, URI-decoded where it was encoded. A hint only: the send tool cleans it. */
function fileNameFrom(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw) return undefined
  try {
    return decodeURIComponent(raw)
  }
  catch {
    return raw
  }
}
