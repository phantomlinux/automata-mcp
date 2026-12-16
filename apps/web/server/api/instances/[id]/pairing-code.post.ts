/**
 * Pair by phone-number code instead of QR: `{ number }` = the account's number
 * with country code. Answers like `GET …/qr`; the code itself usually arrives
 * on the next polls (`startPairingCode`).
 *
 * **Throttled per connection and per organization.** Every code Evolution
 * requests makes WhatsApp notify the phone that owns the number, and the number
 * is whatever the caller typed — anyone who can sign up is an admin of some
 * organization. So this is a way to prompt a stranger's phone from our
 * servers, and it is bounded here: 3 starts per connection per 10 minutes, 10
 * per organization per hour. Counted once the request is valid, before
 * Evolution is asked, and never handed back. In-memory and per process like
 * the other speed bumps (`attempt-log.ts`).
 */
const CONNECTION_WINDOW_MS = 10 * 60_000
const CONNECTION_LIMIT = 3
const ORG_WINDOW_MS = 60 * 60_000
const ORG_LIMIT = 10

// Built on first use, never at module load (#287: TDZ at boot).
let connectionLog: AttemptLog | undefined
let orgLog: AttemptLog | undefined
function connectionStarts(): AttemptLog {
  return connectionLog ??= new AttemptLog({ windowMs: CONNECTION_WINDOW_MS, limit: CONNECTION_LIMIT, softCap: 10_000, hardCap: 50_000 })
}
function orgStarts(): AttemptLog {
  return orgLog ??= new AttemptLog({ windowMs: ORG_WINDOW_MS, limit: ORG_LIMIT, softCap: 10_000, hardCap: 50_000 })
}

export default defineEventHandler(async (event) => {
  const { instance } = await requireManagedInstanceOfKind(event, getRouterParam(event, 'id'), 'whatsapp')

  const body = await readBody<{ number?: unknown }>(event).catch(() => undefined)
  const parsed = parsePairingNumber(body?.number)
  if ('error' in parsed) {
    throw createError({ statusCode: 422, statusMessage: parsed.error })
  }

  const now = Date.now()
  const connectionKey = `pair:${instance.id}`
  const orgKey = `pair-org:${instance.org}`
  const retryAt = Math.max(connectionStarts().blockedUntil(connectionKey, now), orgStarts().blockedUntil(orgKey, now))
  if (retryAt) {
    const minutes = Math.max(1, Math.ceil((retryAt - now) / 60_000))
    throwThrottled(event, retryAt - now, `Too many pairing codes requested. Try again in ${minutes === 1 ? 'a minute' : `${minutes} minutes`}, or scan the QR code instead.`)
  }
  connectionStarts().add(connectionKey, now)
  orgStarts().add(orgKey, now)

  return await startPairingCode(instance, parsed.digits)
})
