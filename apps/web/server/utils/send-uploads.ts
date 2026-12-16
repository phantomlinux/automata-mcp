import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { McpAuth } from './mcp-auth'
// Explicit, not auto-imported: read at module top level (the TDZ rule).
import { MAX_SEND_FILE_BYTES, MAX_SEND_PHOTO_BYTES, sniffFile } from './file-sniff'

/**
 * Upload links: how a file reaches a send tool without passing through the
 * model's output as base64 (Vaibhav's request, 2026-12-12).
 *
 * `create-upload-link` mints a slot; the agent posts the file to its URL
 * (`curl --data-binary`), or a person opens it and picks a file; a send tool
 * then takes the slot's `uploadId`.
 *
 * Rules easy to undo:
 * - **The link is a capability to fill one slot, nothing else.** It sends
 *   nothing and reads nothing; sending still takes the token that minted it.
 *   32 random bytes, stored as SHA-256 only, compared in constant time; 15
 *   minutes; one upload. The path is redacted like `/mcp/<token>` (`isMcpPath`).
 * - **Claimed by the minting token, on the minting connection, once.** One
 *   conditional UPDATE, so another token, another connection or a second send
 *   gets nothing, and two sends racing cannot both use it.
 * - **App database, not memory or Redis.** Upload and send can land on
 *   different replicas, and self-hosters may run without Redis. Bounded: 5 open
 *   slots per token, 16 MiB each, pruned an hour after expiry, cascaded away
 *   with the token or connection.
 * - **Checked at upload** with the send tools' own allowlist (`sniffFile`), so a
 *   refused file fails where the uploader sees it, and the slot stays open.
 * - **Link from `NUXT_PUBLIC_APP_URL` only**, never the request's `Host`.
 */

const UPLOAD_TTL_MS = 15 * 60_000
const MAX_OPEN_UPLOADS = 5
/** The send cap: an upload no send could take is refused at upload. */
export const MAX_UPLOAD_BYTES = MAX_SEND_FILE_BYTES

const SLOT = /^([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/

function hashSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex')
}

/** Where upload links point, or `undefined` when the deployment has no public URL. */
function uploadBase(): string | undefined {
  const appUrl = String(useRuntimeConfig().public.appUrl ?? '').trim().replace(/\/+$/, '')
  return appUrl || undefined
}

export interface UploadSlot {
  uploadId: string
  uploadUrl: string
  expiresAt: string
}

/** A new slot for this token and connection; 429 past `MAX_OPEN_UPLOADS` open ones. */
export async function createUploadSlot(auth: McpAuth): Promise<UploadSlot> {
  const base = uploadBase()
  if (!base) {
    console.error('[uploads] create-upload-link refused: NUXT_PUBLIC_APP_URL is not set, so no link can be built')
    throw createError({
      statusCode: 501,
      message: 'This server has no public address configured (NUXT_PUBLIC_APP_URL), so it cannot hand out upload links. '
        + 'Pass the file as a URL or base64 instead.',
    })
  }

  const secret = randomBytes(32).toString('base64url')
  const expiresAt = new Date(Date.now() + UPLOAD_TTL_MS)
  const sql = await appDb()
  // The count and the insert are one statement. Two mints racing can both see
  // four open slots and make six; harmless at this size, and the cap is about
  // storage, not security.
  const rows = await sql<{ id: string }[]>`
    INSERT INTO app.send_uploads (token_id, instance, secret_hash, expires_at)
    SELECT ${auth.tokenId}, ${auth.instance.id}, ${hashSecret(secret)}, ${expiresAt}
    WHERE (
      SELECT count(*) FROM app.send_uploads
      WHERE token_id = ${auth.tokenId} AND used_at IS NULL AND expires_at > now()
    ) < ${MAX_OPEN_UPLOADS}
    RETURNING id
  `
  const id = rows[0]?.id
  if (!id) {
    throw createError({
      statusCode: 429,
      message: `This token already has ${MAX_OPEN_UPLOADS} upload links open. Use or let one expire (15 minutes) first.`,
    })
  }
  return { uploadId: id, uploadUrl: `${base}${UPLOAD_ROUTE_PREFIX}${id}.${secret}`, expiresAt: expiresAt.toISOString() }
}

export type SlotState =
  | { state: 'open', id: string, expiresAt: string }
  | { state: 'filled' | 'expired' | 'unknown' }

/**
 * What the link in a request path points at. `unknown` for anything that
 * doesn't match, including a wrong secret, so a guessed id learns nothing.
 */
export async function readUploadSlot(slot: string | undefined): Promise<SlotState> {
  const match = SLOT.exec(slot ?? '')
  if (!match) return { state: 'unknown' }
  const [, id, secret] = match
  const sql = await appDb()
  const rows = await sql<{ secret_hash: string, expires_at: string, uploaded_at?: string }[]>`
    SELECT secret_hash, expires_at, uploaded_at FROM app.send_uploads WHERE id = ${id!}
  `
  const row = rows[0]
  if (!row) return { state: 'unknown' }
  const given = Buffer.from(hashSecret(secret!), 'hex')
  const stored = Buffer.from(row.secret_hash, 'hex')
  if (given.length !== stored.length || !timingSafeEqual(given, stored)) return { state: 'unknown' }
  if (row.uploaded_at) return { state: 'filled' }
  if (Date.parse(row.expires_at) <= Date.now()) return { state: 'expired' }
  return { state: 'open', id: id!, expiresAt: row.expires_at }
}

/** Why a closed link refuses, shared by the upload page and the upload itself. */
export const SLOT_REFUSALS = {
  unknown: { statusCode: 404, message: 'This upload link is not valid.' },
  expired: { statusCode: 410, message: 'This upload link has expired. Ask for a new one.' },
  filled: { statusCode: 409, message: 'A file was already uploaded to this link. Ask for a new one to send another.' },
} as const

/** The slot, if open; otherwise the refusal the uploader reads. */
export function assertSlotOpen(current: SlotState): Extract<SlotState, { state: 'open' }> {
  if (current.state === 'open') return current
  const { statusCode, message } = SLOT_REFUSALS[current.state]
  throw createError({ statusCode, statusMessage: message })
}

/**
 * Store an upload in a slot `assertSlotOpen` passed. Refusals are 4xx the
 * uploader reads; the slot stays open after a refused file. Single use by
 * conditional UPDATE, which also catches a slot used or expired since the read.
 */
export async function fillUploadSlot(
  current: Extract<SlotState, { state: 'open' }>,
  bytes: Buffer,
  fileName: string | undefined,
): Promise<{ fileName: string, size: number, type: string }> {
  if (bytes.length === 0) throw createError({ statusCode: 400, statusMessage: 'The upload is empty.' })
  if (bytes.length > MAX_UPLOAD_BYTES) throw createError({ statusCode: 413, statusMessage: `The file is larger than ${MAX_UPLOAD_BYTES / 1024 / 1024} MB.` })
  const type = sniffFile(bytes, fileName)
  if ('refused' in type) throw createError({ statusCode: 415, statusMessage: type.refused })
  // Refused here, not at send: a claimed upload is spent, so a refusal after
  // the claim would cost the uploader a second upload.
  if (type.kind === 'photo' && bytes.length > MAX_SEND_PHOTO_BYTES) {
    throw createError({ statusCode: 413, statusMessage: `Images are limited to ${MAX_SEND_PHOTO_BYTES / 1024 / 1024} MB.` })
  }

  const name = cleanFileName(fileName)
  const sql = await appDb()
  const rows = await sql<{ id: string }[]>`
    UPDATE app.send_uploads
    SET bytes = ${bytes}, file_name = ${name ?? null}, size = ${bytes.length}, uploaded_at = now()
    WHERE id = ${current.id} AND uploaded_at IS NULL AND expires_at > now()
    RETURNING id
  `
  if (!rows[0]) throw createError({ statusCode: 409, statusMessage: 'This upload link was used or expired just now. Ask for a new one.' })
  return { fileName: name ?? '', size: bytes.length, type: type.extension }
}

/**
 * Take an uploaded file for a send: bound to the token and connection that
 * minted the slot, spent by the same statement that reads it. Refusals say what
 * to do; nothing distinguishes another token's slot from a made-up id.
 */
export async function claimUpload(auth: McpAuth, uploadId: string): Promise<{ bytes: Buffer, fileName?: string }> {
  if (!/^[0-9a-f-]{36}$/.test(uploadId)) {
    throw createError({ statusCode: 400, message: '`uploadId` must be the id create-upload-link returned. Nothing was sent.' })
  }
  const sql = await appDb()
  // Spent and cleared by the same statement: the bytes leave the table now,
  // not at the hourly prune. The locked sub-select re-checks its conditions
  // after waiting, so two sends racing cannot both read the bytes.
  const rows = await sql<{ bytes: Buffer, file_name?: string }[]>`
    UPDATE app.send_uploads u
    SET used_at = now(), bytes = NULL
    FROM (
      SELECT id, bytes, file_name FROM app.send_uploads
      WHERE id = ${uploadId}
        AND token_id = ${auth.tokenId}
        AND instance = ${auth.instance.id}
        AND uploaded_at IS NOT NULL
        AND used_at IS NULL
        AND expires_at > now()
      FOR UPDATE
    ) spent
    WHERE u.id = spent.id
    RETURNING spent.bytes, spent.file_name
  `
  const row = rows[0]
  if (!row?.bytes) {
    const [state] = await sql<{ uploaded_at?: string, used_at?: string, expires_at: string }[]>`
      SELECT uploaded_at, used_at, expires_at FROM app.send_uploads
      WHERE id = ${uploadId} AND token_id = ${auth.tokenId} AND instance = ${auth.instance.id}
    `
    const message = !state
      ? 'No upload with that `uploadId` for this connector. Call create-upload-link for a new one.'
      : state.used_at
        ? 'That upload was already sent once; uploads are single use. Call create-upload-link for a new one.'
        : !state.uploaded_at
          ? (Date.parse(state.expires_at) <= Date.now()
              ? 'That upload link expired before a file arrived. Call create-upload-link for a new one.'
              : 'No file has been uploaded to that link yet. Upload it first, then call this again.')
          : 'That upload expired (15 minutes). Call create-upload-link for a new one.'
    throw createError({ statusCode: 422, message: `${message} Nothing was sent.` })
  }
  return { bytes: row.bytes, ...(row.file_name && { fileName: row.file_name }) }
}

/** Delete slots an hour past expiry, used or not. Idempotent, replica-safe. */
export async function pruneUploads(): Promise<number> {
  const sql = await appDb()
  const rows = await sql`DELETE FROM app.send_uploads WHERE expires_at < now() - interval '1 hour' RETURNING 1`
  return rows.length
}
