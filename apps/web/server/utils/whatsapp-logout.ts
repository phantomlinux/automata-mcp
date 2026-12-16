/**
 * Why WhatsApp ended a linked session, read from what Evolution stored about the
 * close. No imports, so `pnpm test:whatsapp-logout` loads it directly.
 *
 * On a close it will not retry (401, 402, 403, 406) Evolution writes the reason
 * code and `disconnectionObject` = `JSON.stringify(lastDisconnect)` to its
 * `"Instance"` row. Baileys builds that error from WhatsApp's own node: a
 * `<failure>` (402, 403, 406) keeps every attribute in `error.data` — `reason`,
 * `location` (WhatsApp's edge), and for a locked account sometimes
 * `logout_message_header` / `logout_message_subtext`, WhatsApp's own wording; a
 * temporary ban `code` and `expire` (seconds) — and a `<stream:error>` conflict
 * (401) keeps the child node, `{ tag: 'conflict', attrs: { type } }`.
 *
 * Meanings follow WhatsApp Web's names, as whatsmeow records them: 401 logged
 * out (`device_removed` = removed from Linked devices), 402 temporarily banned,
 * 403 LOCKED — every linked device signed out, seen both when the number moves
 * to a new phone and when WhatsApp locks the account — 406 BANNED (logged out
 * for an unknown reason). Production's 403s so far carried only `reason` and
 * `location`, so the wording cannot tell those two apart and says so.
 *
 * **The stored object may be an earlier close's.** Evolution can write the new
 * code and `disconnectionAt` and leave `disconnectionObject` as it was — seen
 * in production (2026-12-11): a 401 at 15:12 under the object of this app's
 * own logout at 14:46. Baileys stamps `lastDisconnect.date` at the close, so an
 * object whose `date` is more than `STALE_AFTER_MS` from `disconnectedAt`
 * describes another close: its details are dropped and the code alone is
 * worded. No `date` = trusted as before (older rows, hand-built fixtures).
 *
 * Everything in the stored object is WhatsApp's, so it is read as untrusted:
 * WhatsApp's text is control-stripped and clipped, numbers range-checked, and
 * nothing else passes through.
 */

export type LogoutKind = 'device_removed' | 'logged_out' | 'temp_banned' | 'locked' | 'banned'

export interface LogoutReason {
  code: number
  kind: LogoutKind
  /** WhatsApp's own heading and text for the logout, when it sent them. */
  header?: string
  detail?: string
  /** 402 only: when the temporary ban ends, from WhatsApp's `expire`. */
  until?: string
  /** Our wording of what happened. */
  message: string
  /** Our wording of what fixes it — for whoever can link the account (the page shows it to managers only). */
  advice: string
}

/** The closes Evolution does not retry — the only ones this describes. */
export const LOGOUT_CODES: ReadonlySet<number> = new Set([401, 402, 403, 406])

/** Longest stored object parsed; a real one is a few hundred bytes. */
const MAX_STORED_CHARS = 16_384
const MAX_TEXT_CODE_POINTS = 300
const MAX_BAN_SECONDS = 366 * 24 * 60 * 60
/** Farther than this between the object's `date` and the recorded close = another close's object. */
const STALE_AFTER_MS = 60_000

export interface LogoutRead {
  reason: LogoutReason
  /** WhatsApp's edge location code, for the log only. */
  location?: string
}

/**
 * The logout `code` + `stored` describe, or `undefined` when they describe
 * none: a code outside `LOGOUT_CODES`, or a logout this app (or the API)
 * asked for, which needs no explaining — Baileys' own `Intentional Logout`, or
 * Evolution's `Log out instance: <name>` from its logout route.
 */
export function logoutReasonOf(code: number | undefined, stored: unknown, disconnectedAt?: string): LogoutRead | undefined {
  if (code === undefined || !LOGOUT_CODES.has(code)) return undefined

  const parsed = parse(stored)
  const error = parsed && !isStale(parsed, disconnectedAt) ? errorOf(parsed) : undefined
  const said = boomMessage(error)
  if (said === 'Intentional Logout' || said?.startsWith('Log out instance:')) return undefined
  const data = error?.data && typeof error.data === 'object' ? error.data as Record<string, unknown> : {}
  const location = token(data.location)

  if (code === 401) {
    const attrs = data.attrs && typeof data.attrs === 'object' ? data.attrs as Record<string, unknown> : {}
    const removed = data.tag === 'conflict' && attrs.type === 'device_removed'
    return {
      location,
      reason: removed
        ? { code, kind: 'device_removed', message: 'This device was removed from Linked devices, on the phone or by WhatsApp.', advice: RELINK }
        : { code, kind: 'logged_out', message: 'WhatsApp logged this device out.', advice: RELINK },
    }
  }

  const header = text(data.logout_message_header)
  const detail = text(data.logout_message_subtext)
  const whatsappSaid = { ...(header && { header }), ...(detail && { detail }) }

  if (code === 402) {
    const until = banEnd(data.expire, disconnectedAt)
    return {
      location,
      reason: {
        code,
        kind: 'temp_banned',
        ...whatsappSaid,
        ...(until && { until }),
        message: 'WhatsApp has temporarily banned this account.',
        advice: 'Linking it again will not work until the ban ends.',
      },
    }
  }
  if (code === 403) {
    return {
      location,
      reason: {
        code,
        kind: 'locked',
        ...whatsappSaid,
        message: 'WhatsApp signed this account out of every linked device. That happens when the number moves to a '
          + 'new phone or WhatsApp is reinstalled, and when WhatsApp locks the account.',
        advice: CHECK_PHONE,
      },
    }
  }
  return {
    location,
    reason: {
      code,
      kind: 'banned',
      ...whatsappSaid,
      message: 'WhatsApp logged this account out and may have banned it.',
      advice: CHECK_PHONE,
    },
  }
}

const RELINK = 'Scan a QR code to link it again.'
const CHECK_PHONE = 'Open WhatsApp on the phone; once it works there, scan a QR code to link it again.'

/** `lastDisconnect`, whether the jsonb column holds the object or the JSON text of it. */
function parse(stored: unknown): Record<string, unknown> | undefined {
  let value = stored
  if (typeof value === 'string') {
    if (value.length > MAX_STORED_CHARS) return undefined
    try {
      value = JSON.parse(value)
    }
    catch {
      return undefined
    }
  }
  return value && typeof value === 'object' ? value as Record<string, unknown> : undefined
}

/** The object's own `date` says it belongs to another close than the one recorded at `disconnectedAt`. */
function isStale(stored: Record<string, unknown>, disconnectedAt: string | undefined): boolean {
  const date = typeof stored.date === 'string' ? Date.parse(stored.date) : Number.NaN
  const at = disconnectedAt ? Date.parse(disconnectedAt) : Number.NaN
  if (Number.isNaN(date) || Number.isNaN(at)) return false
  return Math.abs(at - date) > STALE_AFTER_MS
}

function errorOf(stored: Record<string, unknown>): Record<string, unknown> | undefined {
  const error = stored.error
  return error && typeof error === 'object' ? error as Record<string, unknown> : undefined
}

/**
 * The Boom's message. `JSON.stringify` drops `Error.message` (not enumerable),
 * so the stored object carries it only as `output.payload.message`; a bare
 * `message` is read too, should a serialiser ever keep it.
 */
function boomMessage(error: Record<string, unknown> | undefined): string | undefined {
  const output = error?.output && typeof error.output === 'object' ? error.output as Record<string, unknown> : undefined
  const payload = output?.payload && typeof output.payload === 'object' ? output.payload as Record<string, unknown> : undefined
  const message = payload?.message ?? error?.message
  return typeof message === 'string' ? message : undefined
}

function token(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,31}$/i.test(value) ? value : undefined
}

/** WhatsApp's text with control characters dropped, whitespace collapsed, clipped by code point. */
function text(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  // eslint-disable-next-line no-control-regex
  const clean = value.replace(/[\u0000-\u001F\u007F-\u009F​-‏‪-‮⁦-⁩]/g, ' ').replace(/\s+/g, ' ').trim()
  if (!clean) return undefined
  const points = Array.from(clean)
  return points.length > MAX_TEXT_CODE_POINTS ? `${points.slice(0, MAX_TEXT_CODE_POINTS - 1).join('')}…` : clean
}

function banEnd(expire: unknown, disconnectedAt: string | undefined): string | undefined {
  const seconds = typeof expire === 'number' ? expire : typeof expire === 'string' && /^\d{1,9}$/.test(expire) ? Number(expire) : Number.NaN
  if (!Number.isInteger(seconds) || seconds <= 0 || seconds > MAX_BAN_SECONDS) return undefined
  const from = disconnectedAt ? Date.parse(disconnectedAt) : Number.NaN
  if (Number.isNaN(from)) return undefined
  return new Date(from + seconds * 1000).toISOString()
}
