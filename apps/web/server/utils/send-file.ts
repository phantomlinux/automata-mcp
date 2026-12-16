import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { z } from 'zod'
import { MAX_SEND_FILE_BYTES, MAX_SEND_PHOTO_BYTES, sendFileName, sniffFile } from './file-sniff'

/**
 * The file a send tool puts in a message: bytes we hold, checked, never a URL
 * handed on. Shared by every send tool that carries a file
 * (`send-whatsapp-media`, `send-telegram-media`, the image aliases, forwards).
 *
 * **Three sources, exactly one per file:** `fileUrl` (fetched here), `fileBase64`
 * (inline; requests are capped at 2 MB, so small files only), or `uploadId` from
 * `create-upload-link` (send-uploads.ts), which is how anything larger arrives
 * without passing through the model's output.
 *
 * **We fetch, the backend never does.** Evolution's `sendMedia` and teleproto's
 * `sendFile` both accept a URL and would download it themselves — from inside
 * our private network, where `http://evolution:8080/…`, the cloud metadata
 * address or the bridge's own port are one argument away. A model-chosen URL
 * is as user-supplied as a DSN, so it goes through `assertPublicUrl` like one,
 * and the backend only ever receives bytes.
 *
 * **Pinned, unlike the Evolution client.** `node:http` dials whatever `hostname`
 * it is given, so the request goes to the address the guard approved, with the
 * URL's host as SNI and `Host` — no rebinding window between check and dial
 * (the gap `evolution.ts` documents for `$fetch` does not exist here). Every
 * redirect hop is guarded and pinned again; a fixed hop limit, no cookies.
 *
 * **Bounded end to end.** One deadline covers every hop, headers and body (a
 * server trickling bytes is the same attack as GHSA-g2cf-mx92-xc53), and the
 * body is counted as it arrives — `content-length` is a hint, refused early
 * when it already says too much, never trusted when it says little.
 *
 * **Type decided by the bytes** (`sniffFile`, file-sniff.ts): an allowlist of
 * photos, PDF, OOXML and UTF-8 text. The server's `content-type` and the
 * caller's file name are ignored, except that the name is kept (cleaned, its
 * extension forced to the type found) for documents.
 *
 * Photos are JPEG and PNG only: both backends send them as a photo everywhere;
 * Telegram files WebP or GIF as a document or sticker, and stock Evolution
 * 2.3.7 does not convert, so accepting them would send something different
 * from what was asked.
 */


/** Hard deadline for fetching a file URL: every hop, headers and body. */
const FILE_FETCH_DEADLINE_MS = 30_000

const MAX_REDIRECTS = 3

/**
 * Base64 characters the schema admits. The MCP body cap (2 MiB) is the tighter
 * bound in practice; this one only keeps the schema honest.
 */
const MAX_BASE64_CHARS = Math.ceil(MAX_SEND_FILE_BYTES / 3) * 4 + 1024

export type SendFile = {
  bytes: Buffer
  kind: 'photo' | 'document'
  mimeType: string
  extension: string
  /** Shown on a document; for a photo, a name only the backend sees. */
  fileName: string
}

const UPLOAD_ID = z.string().regex(/^[0-9a-f-]{36}$/, 'an uploadId from create-upload-link')

/** One file's source arguments. Exactly one of the three per file. */
export const sendFileSourceSchema = {
  fileUrl: z.string().url().max(2048).optional().describe(
    'Public http(s) URL of the file. It is downloaded by this server, so it must be reachable without signing in.',
  ),
  fileBase64: z.string().min(1).max(MAX_BASE64_CHARS).optional().describe(
    'The file itself, base64-encoded (a data: URL prefix is accepted). Requests are capped at 2 MB, so this suits '
    + 'files up to about 1.5 MB; use create-upload-link for anything larger.',
  ),
  uploadId: UPLOAD_ID.optional().describe('An uploadId from create-upload-link, after the file was uploaded to its link'),
  fileName: z.string().max(200).optional().describe(
    'Name shown on a document, e.g. "Invoice 1042.pdf". The extension is set from the file\'s real type.',
  ),
}

/** The image aliases' arguments (`send-whatsapp-image`, `send-telegram-image`), kept as they were plus `uploadId`. */
export const sendImageInputSchema = {
  imageUrl: z.string().url().max(2048).optional().describe(
    'Public http(s) URL of a JPEG or PNG image (at most 5 MB). It is downloaded by this server, '
    + 'so it must be reachable without signing in.',
  ),
  imageBase64: z.string().min(1).max(MAX_BASE64_CHARS).optional().describe(
    'Instead of imageUrl: the JPEG or PNG file itself, base64-encoded (a data: URL prefix is '
    + 'accepted). Requests are capped at 2 MB, so this suits images up to about 1.5 MB.',
  ),
  uploadId: UPLOAD_ID.optional().describe('Instead of either: an uploadId from create-upload-link, after the image was uploaded'),
}

export interface SendFileSource {
  fileUrl?: string
  fileBase64?: string
  uploadId?: string
  fileName?: string
}

/**
 * Resolve one file argument into checked bytes, or refuse with a message the
 * model can act on. `photosOnly` for the image tools. `label` names the file in
 * refusals when a call carries several ("item 2").
 */
export async function loadSendFile(
  source: SendFileSource,
  options: { photosOnly?: boolean, label?: string } = {},
): Promise<SendFile> {
  const given = [source.fileUrl, source.fileBase64, source.uploadId].filter(Boolean).length
  const where = options.label ? ` (${options.label})` : ''
  if (given !== 1) {
    throw createError({ statusCode: 400, message: `Pass exactly one of \`fileUrl\`, \`fileBase64\` or \`uploadId\`${where}. Nothing was sent.` })
  }

  let bytes: Buffer
  let name = source.fileName
  if (source.uploadId) {
    const upload = await claimUpload(useMcpAuth(), source.uploadId)
    bytes = upload.bytes
    name ??= upload.fileName
  }
  else if (source.fileUrl) {
    bytes = await fetchFile(source.fileUrl, where)
    name ??= fileNameFromUrl(source.fileUrl)
  }
  else {
    bytes = decodeBase64File(source.fileBase64!, where)
  }

  const type = sniffFile(bytes, name)
  if ('refused' in type) refuse(`${type.refused}${where}`)
  if (options.photosOnly && type.kind !== 'photo') {
    refuse(`That file is a ${type.extension.toUpperCase()} document${where}; this tool sends JPEG and PNG images only. Use the media tool for documents.`)
  }
  if (type.kind === 'photo' && bytes.length > MAX_SEND_PHOTO_BYTES) {
    refuse(`The image is ${formatBytes(bytes.length)}${where}, over the ${formatBytes(MAX_SEND_PHOTO_BYTES)} limit for photos.`)
  }
  return {
    bytes,
    kind: type.kind,
    mimeType: type.mimeType,
    extension: type.extension,
    fileName: type.kind === 'photo' ? `image.${type.extension}` : sendFileName(name, type.extension),
  }
}

/** The image aliases' loader: their argument names, photos only. */
export async function loadSendImage(input: { imageUrl?: string, imageBase64?: string, uploadId?: string }): Promise<SendFile> {
  if ([input.imageUrl, input.imageBase64, input.uploadId].filter(Boolean).length !== 1) {
    throw createError({ statusCode: 400, message: 'Pass exactly one of `imageUrl`, `imageBase64` or `uploadId`. Nothing was sent.' })
  }
  return loadSendFile({ fileUrl: input.imageUrl, fileBase64: input.imageBase64, uploadId: input.uploadId }, { photosOnly: true })
}

function refuse(message: string): never {
  throw createError({ statusCode: 422, message: `${message} Nothing was sent.` })
}

/** The last path segment of a URL, as a name hint for a document. */
function fileNameFromUrl(raw: string): string | undefined {
  try {
    const last = new URL(raw).pathname.split('/').pop()
    return last ? decodeURIComponent(last) : undefined
  }
  catch {
    return undefined
  }
}

function decodeBase64File(raw: string, where: string): Buffer {
  const body = raw.replace(/^data:[^,]{0,100},/i, '').replace(/\s+/g, '')
  if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(body)) {
    refuse(`\`fileBase64\` is not valid base64${where}.`)
  }
  // Checked on the length before decoding, so an oversized argument costs no buffer.
  if (Math.floor(body.length * 3 / 4) > MAX_SEND_FILE_BYTES + 2) {
    refuse(`The file is larger than ${formatBytes(MAX_SEND_FILE_BYTES)}${where}.`)
  }
  const bytes = Buffer.from(body, body.includes('-') || body.includes('_') ? 'base64url' : 'base64')
  if (bytes.length === 0) refuse(`\`fileBase64\` decodes to nothing${where}.`)
  return bytes
}

async function fetchFile(rawUrl: string, where: string): Promise<Buffer> {
  const signal = AbortSignal.timeout(FILE_FETCH_DEADLINE_MS)
  let url = new URL(rawUrl)
  for (let hop = 0; ; hop++) {
    const response = await getPinned(url, signal)
    const status = response.statusCode ?? 0
    if (status >= 300 && status < 400 && response.headers.location) {
      response.resume()
      if (hop >= MAX_REDIRECTS) refuse(`The file URL redirected more than ${MAX_REDIRECTS} times${where}.`)
      try {
        url = new URL(response.headers.location, url)
      }
      catch {
        refuse('The file URL redirected to an invalid address.')
      }
      continue
    }
    if (status !== 200) {
      response.resume()
      refuse(`The file URL answered HTTP ${status}${status === 401 || status === 403 ? ' — it needs signing in, so this server cannot download it' : ''}.`)
    }
    if (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity') {
      response.resume()
      refuse('The file URL answered with a compressed body, which this server does not unpack.')
    }
    return readCapped(response, signal)
  }
}

/** One GET, dialled at the guard-approved address. */
async function getPinned(url: URL, signal: AbortSignal): Promise<IncomingMessage> {
  // Guards http(s) only and refuses private and own-infrastructure addresses;
  // its 422 names the URL label.
  const { address } = await assertPublicUrl(url.href, 'File URL')
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const secure = url.protocol === 'https:'
  const request = secure ? httpsRequest : httpRequest

  return await new Promise<IncomingMessage>((resolve, reject) => {
    const req = request({
      method: 'GET',
      hostname: address,
      port: Number(url.port) || (secure ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      // Certificate checked against the name, not the address we dial.
      ...(secure && !isIP(host) && { servername: host }),
      headers: {
        'host': url.host,
        'accept': '*/*',
        'accept-encoding': 'identity',
        'user-agent': 'Automata-FileFetch/1.0',
      },
      signal,
      agent: false,
    }, resolve)
    req.on('error', (error) => {
      reject(signal.aborted
        ? createError({ statusCode: 422, message: `The file URL did not finish downloading within ${FILE_FETCH_DEADLINE_MS / 1000} s. Nothing was sent.` })
        : createError({ statusCode: 422, message: `The file URL could not be reached (${(error as NodeJS.ErrnoException).code ?? error.message}). Nothing was sent.` }))
    })
    req.end()
  })
}

async function readCapped(response: IncomingMessage, signal: AbortSignal): Promise<Buffer> {
  const declared = Number(response.headers['content-length'])
  if (Number.isFinite(declared) && declared > MAX_SEND_FILE_BYTES) {
    response.destroy()
    refuse(`The file is ${formatBytes(declared)}, over the ${formatBytes(MAX_SEND_FILE_BYTES)} limit.`)
  }
  const chunks: Buffer[] = []
  let size = 0
  try {
    for await (const chunk of response) {
      size += (chunk as Buffer).length
      if (size > MAX_SEND_FILE_BYTES) {
        response.destroy()
        refuse(`The file is larger than ${formatBytes(MAX_SEND_FILE_BYTES)}.`)
      }
      chunks.push(chunk as Buffer)
    }
  }
  catch (error) {
    if ((error as { statusCode?: number }).statusCode) throw error
    refuse(signal.aborted
      ? `The file URL did not finish downloading within ${FILE_FETCH_DEADLINE_MS / 1000} s.`
      : 'The file download was cut off.')
  }
  if (size === 0) refuse('The file URL answered with an empty body.')
  return Buffer.concat(chunks, size)
}
