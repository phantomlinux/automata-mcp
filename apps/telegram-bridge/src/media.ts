import { Api } from 'teleproto'

/**
 * What a message's media is, before anything is downloaded: the kind callers
 * see, the type and name to hand back, and the size Telegram reports — so an
 * oversized file is refused without fetching it. Undefined for media with no
 * file to download (a location, a contact, a poll, a link preview) and for
 * self-destructing media, which the sender meant to be seen once.
 */
export interface MediaInfo {
  mediaType: 'photo' | 'video' | 'video-note' | 'audio' | 'voice' | 'sticker' | 'document'
  mimeType: string
  fileName?: string
  /** Exact length of what is downloaded (a document's, or the photo size's), never an estimate; absent when unknown. */
  size?: number
}

export function mediaInfoOf(media: Api.TypeMessageMedia | undefined): MediaInfo | undefined {
  if (media instanceof Api.MessageMediaPhoto) {
    if (media.ttlSeconds || !(media.photo instanceof Api.Photo)) return undefined
    const size = downloadablePhotoSize(media.photo)?.size
    // Only inline thumbnails: no file to fetch.
    if (size === undefined) return undefined
    return {
      mediaType: 'photo',
      mimeType: 'image/jpeg',
      size,
    }
  }

  if (media instanceof Api.MessageMediaDocument) {
    if (media.ttlSeconds || !(media.document instanceof Api.Document)) return undefined
    const document = media.document
    let mediaType: MediaInfo['mediaType'] = 'document'
    let fileName: string | undefined
    for (const attribute of document.attributes) {
      if (attribute instanceof Api.DocumentAttributeFilename) fileName = attribute.fileName
      else if (attribute instanceof Api.DocumentAttributeSticker) mediaType = 'sticker'
      else if (attribute instanceof Api.DocumentAttributeAudio && mediaType === 'document') mediaType = attribute.voice ? 'voice' : 'audio'
      else if (attribute instanceof Api.DocumentAttributeVideo && mediaType === 'document') mediaType = attribute.roundMessage ? 'video-note' : 'video'
    }
    const size = Number(document.size.toString())
    return {
      mediaType,
      mimeType: cleanMimeType(document.mimeType),
      ...(fileName && { fileName }),
      ...(Number.isSafeInteger(size) && size >= 0 && { size }),
    }
  }

  return undefined
}

/**
 * The photo size we download: the largest **downloadable** entry of `sizes` —
 * a `PhotoSize` or `PhotoSizeProgressive` (its last stage is the whole image).
 * Never a stripped (`i`), cached or path (`j`) entry: those are inline
 * thumbnails with no file behind them, and asking `upload.getFile` for one is
 * refused (#365: a 64×64 photo in Saved Messages failed every time with
 * FILE_REFERENCE_EXPIRED). teleproto's own choice (`getFileInfo`) is the
 * **last** entry whatever it is, so the download names its location itself
 * (`downloadLocationOf`) rather than handing teleproto the message.
 *
 * The size is treated as exact (a short or long stream fails with 502).
 */
function downloadablePhotoSize(photo: Api.Photo): { type: string, size: number } | undefined {
  let best: { type: string, size: number } | undefined
  for (const entry of photo.sizes) {
    let size: number | undefined
    if (entry instanceof Api.PhotoSize) size = entry.size
    else if (entry instanceof Api.PhotoSizeProgressive) size = entry.sizes[entry.sizes.length - 1]
    if (size === undefined || !Number.isSafeInteger(size) || size <= 0) continue
    if (!best || size >= best.size) best = { type: entry.type, size }
  }
  return best
}

/**
 * Where a message's file is: the `upload.getFile` location and its data
 * centre, built from the message just fetched (its file reference is fresh).
 * Same entry `mediaInfoOf` sized. Undefined when there is nothing to download.
 */
export function downloadLocationOf(message: Api.Message): { location: Api.TypeInputFileLocation, dcId: number } | undefined {
  const media = message.media
  if (media instanceof Api.MessageMediaPhoto && media.photo instanceof Api.Photo) {
    const chosen = downloadablePhotoSize(media.photo)
    if (!chosen) return undefined
    return {
      dcId: media.photo.dcId,
      location: new Api.InputPhotoFileLocation({
        id: media.photo.id,
        accessHash: media.photo.accessHash,
        fileReference: media.photo.fileReference,
        thumbSize: chosen.type,
      }),
    }
  }
  if (media instanceof Api.MessageMediaDocument && media.document instanceof Api.Document) {
    return {
      dcId: media.document.dcId,
      location: new Api.InputDocumentFileLocation({
        id: media.document.id,
        accessHash: media.document.accessHash,
        fileReference: media.document.fileReference,
        thumbSize: '',
      }),
    }
  }
  return undefined
}

/** Telegram's answer to a stale file reference (`FILE_REFERENCE_EXPIRED`, `_INVALID`, `_EMPTY`). */
export function isFileReferenceError(error: unknown): boolean {
  const code = (error as { errorMessage?: unknown } | undefined)?.errorMessage
  return typeof code === 'string' && code.startsWith('FILE_REFERENCE_')
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${Math.round(bytes / (1024 * 1024) * 10) / 10} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return `${bytes} bytes`
}

/**
 * A sender-chosen MIME type reduced to `type/subtype`, else octet-stream: it
 * goes out as a response header, where anything else would be refused by Node
 * or reinterpreted by a browser.
 */
export function cleanMimeType(raw: string | undefined): string {
  const base = (raw ?? '').split(';')[0]!.trim().toLowerCase()
  return /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/.test(base) ? base : 'application/octet-stream'
}
