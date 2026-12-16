/**
 * The phone number a WhatsApp pairing code is requested for. No imports, so
 * `pnpm test:pairing-number` loads it directly.
 *
 * Baileys' `requestPairingCode` wants the account's number as bare digits with
 * its country code — it builds `<digits>@s.whatsapp.net` from it — and
 * Evolution passes the `number` query on unchanged. So formatting a person
 * types (spaces, dashes, dots, brackets, a leading `+` or `00`) is dropped, and
 * nothing else is done to it: no country code is guessed or added, no national
 * prefix rewritten. That stays WhatsApp's rule (see "Never normalise JIDs
 * locally" in CLAUDE.md); a wrong number only means the phone never shows the
 * prompt, and the form says to include the country code.
 */

/** E.164 allows at most 15 digits; no country code plus subscriber number is shorter than 8. */
export const PAIRING_NUMBER_MIN_DIGITS = 8
export const PAIRING_NUMBER_MAX_DIGITS = 15

/** Longest input looked at, formatting included. */
export const PAIRING_NUMBER_MAX_INPUT = 40

export type PairingNumberResult = { digits: string } | { error: string }

export function parsePairingNumber(input: unknown): PairingNumberResult {
  if (typeof input !== 'string' || !input.trim()) {
    return { error: 'Enter the phone number of the WhatsApp account, with its country code.' }
  }
  if (input.length > PAIRING_NUMBER_MAX_INPUT) {
    return { error: 'That is too long for a phone number.' }
  }

  let digits = input.trim().replace(/[\s().-]/g, '')
  if (digits.startsWith('+')) digits = digits.slice(1)
  else if (digits.startsWith('00')) digits = digits.slice(2)

  if (!/^\d+$/.test(digits)) {
    return { error: 'Use digits only, for example +1 555 123 4567.' }
  }
  // No country code starts with 0, so a leading 0 is a national prefix: the
  // number was typed without its country code.
  if (digits.startsWith('0')) {
    return { error: 'Include the country code, for example +44 7700 900123 rather than 07700 900123.' }
  }
  if (digits.length < PAIRING_NUMBER_MIN_DIGITS || digits.length > PAIRING_NUMBER_MAX_DIGITS) {
    return { error: 'That doesn\'t look like a full phone number. Include the country code, for example +1 555 123 4567.' }
  }
  return { digits }
}

/**
 * WhatsApp's refusal of a pairing-code request, as the page may show it.
 *
 * Since Baileys 7.2.0 `requestPairingCode` rejects when WhatsApp refuses (its
 * error text, such as `rate-overlimit`, and numeric code), and
 * evolution-api-reforged hands that on as `pairingCodeError: { reason, code? }`
 * beside `pairingCode: null` in the QR object. Without it the page waited on
 * "Asking WhatsApp for a code…" for a code that was never coming. Older
 * Evolution answers no such field; nothing changes there.
 *
 * Evolution's answer is still read as untrusted input: only a short token is
 * kept as the reason (anything else reads `unknown`) and only a plausible code,
 * so no free text reaches the page or the log. The wording is ours.
 */
export interface PairingRefusal {
  reason: string
  code?: number
  message: string
}

const REFUSAL_REASON = /^[a-z0-9][a-z0-9_-]{0,39}$/i

export function pairingRefusalOf(raw: unknown): PairingRefusal | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const { reason: rawReason, code: rawCode } = raw as { reason?: unknown, code?: unknown }
  const reason = typeof rawReason === 'string' && REFUSAL_REASON.test(rawReason.trim())
    ? rawReason.trim().toLowerCase()
    : 'unknown'
  const code = typeof rawCode === 'number' && Number.isInteger(rawCode) && rawCode > 0 && rawCode < 1000
    ? rawCode
    : undefined
  return code === undefined
    ? { reason, message: refusalMessage(reason) }
    : { reason, code, message: refusalMessage(reason) }
}

function refusalMessage(reason: string): string {
  switch (reason) {
    case 'rate-overlimit':
      return 'WhatsApp is refusing new codes for this number for now, after too many requests. '
        + 'Wait before asking again (WhatsApp does not say for how long), or scan the QR code instead.'
    case 'bad-request':
      return 'WhatsApp did not accept a code request for this number. '
        + 'Check that it is the WhatsApp account\'s number, with its country code, then ask again.'
    case 'unknown':
      return 'WhatsApp refused to give a code for this number. Try again in a few minutes, or scan the QR code instead.'
    default:
      return `WhatsApp refused to give a code for this number (${reason}). Try again in a few minutes, or scan the QR code instead.`
  }
}
