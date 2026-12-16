/**
 * What a file to send really is, decided from its bytes (#314). Imports only
 * Node built-ins, so
 * `pnpm test:send-file` loads it directly.
 *
 * **An allowlist, decided by content.** The caller's file name and the server's
 * `content-type` are hints at most: a recipient's app opens a file by what it
 * claims to be, so `invoice.pdf.exe`, an HTML page answering 200, or a ZIP of
 * anything must never go out as a document. Accepted:
 *
 * - JPEG, PNG: sent as a photo.
 * - PDF.
 * - Word, Excel, PowerPoint (OOXML): a ZIP whose central directory lists
 *   `[Content_Types].xml` and the application's own part folder. Macro-enabled
 *   files (a `vbaProject.bin` part) are refused whatever they are named.
 * - Plain text, CSV, Markdown: valid UTF-8 with no NUL bytes.
 *
 * Everything else is refused, naming what it looks like where we can tell.
 */
import { isUtf8 } from 'node:buffer'

/**
 * Largest photo sent. WhatsApp recompresses above this anyway; Telegram's
 * photo limit is 10 MB. Here rather than in send-file.ts so the upload page
 * (send-uploads.ts) refuses an oversized photo before it is stored.
 */
export const MAX_SEND_PHOTO_BYTES = 5 * 1024 * 1024

/**
 * Largest document sent. The base64 sits in memory and goes out as one JSON
 * body to Evolution. Here, a module with no imports, so the upload cap
 * (send-uploads.ts) reads it at load without an import cycle through send-file.ts.
 */
export const MAX_SEND_FILE_BYTES = 16 * 1024 * 1024

/** Every type a send accepts, by the extension it goes out under. */
export const SENDABLE_EXTENSIONS = ['jpg', 'png', 'pdf', 'docx', 'xlsx', 'pptx', 'txt', 'csv', 'md'] as const

type DocumentExtension = Exclude<typeof SENDABLE_EXTENSIONS[number], 'jpg' | 'png'>

export type SniffedType =
  | { kind: 'photo', mimeType: 'image/jpeg', extension: 'jpg' }
  | { kind: 'photo', mimeType: 'image/png', extension: 'png' }
  | { kind: 'document', mimeType: string, extension: DocumentExtension }

export type SniffResult = SniffedType | { refused: string }

const PNG_SIGNATURE = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]

const OOXML = {
  'word/': { extension: 'docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
  'xl/': { extension: 'xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
  'ppt/': { extension: 'pptx', mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' },
} as const

const TEXT_TYPES = {
  txt: 'text/plain',
  csv: 'text/csv',
  md: 'text/markdown',
} as const

/**
 * The type of `bytes`, or why they are refused. `nameHint` (the caller's file
 * name) only chooses between text types, which bytes alone cannot tell apart.
 */
export function sniffFile(bytes: Uint8Array, nameHint?: string): SniffResult {
  if (bytes.length === 0) return { refused: 'The file is empty.' }
  if (startsWith(bytes, [0xFF, 0xD8, 0xFF])) return { kind: 'photo', mimeType: 'image/jpeg', extension: 'jpg' }
  if (startsWith(bytes, PNG_SIGNATURE)) return { kind: 'photo', mimeType: 'image/png', extension: 'png' }
  if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2D])) return { kind: 'document', mimeType: 'application/pdf', extension: 'pdf' }
  if (startsWith(bytes, [0x50, 0x4B, 0x03, 0x04])) return sniffZip(bytes)

  const head = latin1(bytes, 0, 64)
  if (head.startsWith('GIF8')) return { refused: 'That file is a GIF, which is not one of the types that can be sent.' }
  if (head.startsWith('RIFF') && latin1(bytes, 8, 12) === 'WEBP') return { refused: 'That file is a WebP image; only JPEG and PNG images can be sent.' }
  if (head.startsWith('MZ') || head.startsWith('\x7FELF')) return { refused: 'That file is a program, which cannot be sent.' }
  if (head.startsWith('\xD0\xCF\x11\xE0')) return { refused: 'That file is an old-format Office document (.doc, .xls, .ppt); save it as .docx, .xlsx or .pptx.' }

  const text = textType(bytes, nameHint)
  if (text) {
    if (/^\s*<(?:!doctype|html|\?xml|svg)/i.test(head)) {
      return { refused: 'That file is an HTML, XML or SVG page, which cannot be sent as a document.' }
    }
    return text
  }
  return { refused: 'That file is not one of the types that can be sent: JPEG, PNG, PDF, Word, Excel, PowerPoint, or plain text/CSV/Markdown.' }
}

/** The file name a send shows: the caller's, cleaned, with its extension forced to the type found. */
export function sendFileName(requested: string | undefined, extension: string): string {
  const base = (requested ?? '')
    // Path separators, control characters, characters Windows refuses, and
    // bidi controls (which can make "exe.pdf" display as "fdp.exe").
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F/\\:*?"<>|\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, ' ')
    // "." and ".." left over from a path.
    .replace(/(^|\s)\.+(?=\s|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  // Every extension the caller wrote goes, so "invoice.pdf.exe" can't survive as one.
  const stem = base.replace(/(?:\.[A-Za-z0-9]{1,8})+$/, '').replace(/^\.+/, '').trim()
  const clipped = [...stem].slice(0, 100).join('').trim()
  return `${clipped || 'file'}.${extension}`
}

function sniffZip(bytes: Uint8Array): SniffResult {
  const names = zipEntryNames(bytes)
  if (!names) return { refused: 'That file is a damaged or unreadable ZIP archive.' }
  if (!names.includes('[Content_Types].xml')) {
    return { refused: 'That file is a ZIP archive, which cannot be sent. Word, Excel and PowerPoint files (.docx, .xlsx, .pptx) can.' }
  }
  if (names.some(name => /(?:^|\/)vbaProject\.bin$/i.test(name))) {
    return { refused: 'That Office file contains macros, which cannot be sent. Save it without macros (.docx, .xlsx, .pptx).' }
  }
  for (const [folder, type] of Object.entries(OOXML)) {
    if (names.some(name => name.startsWith(folder))) return { kind: 'document', ...type }
  }
  return { refused: 'That file is an Office package of a kind that cannot be sent; only Word, Excel and PowerPoint can.' }
}

/**
 * Entry names from a ZIP's central directory, or `undefined` when it can't be
 * read. The central directory, not the local headers: with a data descriptor a
 * local header carries no size, so walking them can't find the next entry.
 */
function zipEntryNames(bytes: Uint8Array): string[] | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  // End of central directory: 22 bytes, plus a comment of up to 64 KiB.
  const floor = Math.max(0, bytes.length - 22 - 0xFFFF)
  let eocd = -1
  for (let at = bytes.length - 22; at >= floor; at--) {
    if (view.getUint32(at, true) === 0x06054B50) {
      eocd = at
      break
    }
  }
  if (eocd < 0) return undefined
  const entries = view.getUint16(eocd + 10, true)
  const size = view.getUint32(eocd + 12, true)
  let at = view.getUint32(eocd + 16, true)
  if (entries > 10_000 || at + size > eocd) return undefined

  const names: string[] = []
  for (let i = 0; i < entries; i++) {
    if (at + 46 > eocd || view.getUint32(at, true) !== 0x02014B50) return undefined
    const nameLength = view.getUint16(at + 28, true)
    const extraLength = view.getUint16(at + 30, true)
    const commentLength = view.getUint16(at + 32, true)
    if (at + 46 + nameLength > eocd) return undefined
    names.push(new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(at + 46, at + 46 + nameLength)))
    at += 46 + nameLength + extraLength + commentLength
  }
  return names
}

function textType(bytes: Uint8Array, nameHint: string | undefined): SniffedType | undefined {
  if (bytes.includes(0) || !isUtf8(bytes)) return undefined
  const hinted = /\.([A-Za-z]{1,8})$/.exec(nameHint ?? '')?.[1]?.toLowerCase()
  const extension = hinted === 'csv' || hinted === 'md' ? hinted : hinted === 'markdown' ? 'md' : 'txt'
  return { kind: 'document', mimeType: TEXT_TYPES[extension], extension }
}

function startsWith(bytes: Uint8Array, signature: readonly number[]): boolean {
  return bytes.length >= signature.length && signature.every((byte, i) => bytes[i] === byte)
}

function latin1(bytes: Uint8Array, from: number, to: number): string {
  return String.fromCharCode(...bytes.subarray(from, Math.min(to, bytes.length)))
}
