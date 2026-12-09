import type { AppInstance } from '~~/server/utils/app-db'

/**
 * Inbound webhook from Evolution API.
 *
 * The URL comes from WEBHOOK_URL / NUXT_WEBHOOK_URL, so dev and prod differ by
 * config only:
 *   dev  http://host.docker.internal:3000/api/webhook/evolution
 *   prod https://<app>/api/webhook/evolution
 *
 * Two jobs:
 *
 * - `connection.update`: notice that a connection's state may have changed and
 *   hand it to `evaluateConnectionHealth`.
 * - `messages.upsert`: queue "new messages in this chat" hints for the
 *   connection's outbound message webhooks (#381, message-webhooks.ts).
 *   Registered only on connections that have one (`registerConnectionWebhook`),
 *   and only with NUXT_WEBHOOK_SECRET set — without it a delivery is acked
 *   and dropped, since anyone could post one.
 *   Only which chat and when are read — never content, pushName or ids — and
 *   none of it rides our own webhook: the receiver's agent reads through
 *   read-messages, and every delivery re-checks the token it belongs to.
 *
 * Nothing else is dispatched — `messages.set` (history import at pairing, not
 * news) or a `QRCODE_UPDATED` delivery is acked and dropped.
 *
 * **The payload is a hint, never a fact.** Its `state` is not read. Evolution v2
 * does not sign deliveries, the global webhook sends no headers whatsoever, and
 * this route is reachable by anyone who knows the URL — so a payload claiming
 * `close` would otherwise be enough for a stranger to mail a user that their
 * account is down. Instead the connection is looked up by name and its live
 * state read from Evolution with that instance's own credentials. A forged
 * delivery costs one rate-limited round-trip and can never produce an email.
 *
 * The shared-secret check below is real but optional for connection events
 * (message hints require it, above), and the reason is
 * historical: only Evolution's **per-instance** webhook sends custom headers,
 * and until `registerConnectionWebhook()` existed this deployment configured
 * only the global one, so setting NUXT_WEBHOOK_SECRET silently 401'd every
 * delivery — which Evolution treats as non-retryable and drops for good. Now
 * that every connection is registered individually with the header, the secret
 * should be set. If both webhooks are somehow live at once, the global copy
 * fails this check and the per-instance copy carries the event.
 *
 * Always acks 200, including for a secret-less unknown instance: a non-2xx puts
 * Evolution into a ten-attempt retry ladder for a delivery nothing wanted.
 */

/**
 * Per-connection cooldown, so a socket flapping between `connecting` and
 * `close` cannot drive one live Evolution round-trip per event. The state it
 * guards is the read, not the alert — `evaluateConnectionHealth` is idempotent
 * and the grace period is what decides whether anything is sent.
 *
 * In-memory and per-worker on purpose. It protects Evolution from a burst; it
 * is not a security control, and nothing breaks if a restart empties it.
 */
const COOLDOWN_MS = 30_000
const lastChecked = new Map<string, number>()

export default defineEventHandler(async (event) => {
  const { webhookSecret } = useRuntimeConfig()

  if (webhookSecret) {
    const presented = getRequestHeader(event, 'x-webhook-secret')
    if (presented !== webhookSecret) {
      throw createError({ statusCode: 401, statusMessage: 'Invalid webhook secret' })
    }
  }

  const payload = await readBody<{ event?: string, instance?: string }>(event)

  // New messages: queue hints, ack. Undefined for every other event. Reached
  // only past the secret check above; the instance name is still matched
  // against WhatsApp rows that have a webhook on, so a foreign name queues
  // nothing. Neither call throws.
  let messages: ReturnType<typeof extractMessageHints>
  try {
    messages = extractMessageHints(payload, Date.now())
  }
  catch (error) {
    // Class only: a parse error's message can quote the payload it choked on.
    console.error('[webhook] could not read a messages delivery:', error instanceof Error ? error.name : 'unknown error')
    return { ok: true }
  }
  if (messages) {
    // No secret = this route is unauthenticated, so message hints are refused
    // (fail closed, message-webhooks.ts); acked so Evolution doesn't retry.
    if (!messageWebhooksAvailable()) return { ok: true }
    // Bounded: Evolution delivers its events one after another, so a stuck app
    // DB holding this call open would stall every later event, connection
    // updates included. Past the deadline the hint is lost — Evolution would
    // not retry a 200 anyway — and a late enqueue landing after it is harmless.
    try {
      await withDeadline(enqueueMessageHints(messages.instance, messages.hints), ENQUEUE_DEADLINE_MS, 'queue message hints')
    }
    catch (error) {
      console.error('[webhook] message hints dropped:', error instanceof Error ? error.message : 'unknown error')
    }
    return { ok: true }
  }

  // Evolution emits the dotted form; the underscored spelling is what its own
  // config flags use, so accept both rather than depend on which one arrives.
  const name = typeof payload?.instance === 'string' ? payload.instance.trim() : ''
  const kind = String(payload?.event ?? '').toLowerCase().replace(/_/g, '.')
  if (kind !== 'connection.update' || !name) return { ok: true }

  const instance = await findInstanceByName(name)
  // Unknown name: another deployment's instance, a deleted connection, or a
  // forged post. Acked and ignored either way.
  if (!instance) return { ok: true }

  const now = Date.now()
  const previous = lastChecked.get(instance.id) ?? 0
  if (now - previous < COOLDOWN_MS) return { ok: true }
  lastChecked.set(instance.id, now)

  try {
    await evaluateConnectionHealth(instance)
  }
  catch (error) {
    // Acked anyway — a retry would arrive into the same failure, and the five-minute
    // sweep covers this connection regardless. Logged because a handled error
    // leaves nothing in Nitro's own logs.
    console.error(`[webhook] could not evaluate connection ${instance.id} (${instance.name}):`, error)
  }

  return { ok: true }
})

/**
 * Name is unique on `instances` (`instances_name_key`), and it is Evolution's
 * own identifier for the account, so it is the only thing a delivery can be
 * matched on. It arrives from the network, so it is only ever a bind parameter.
 */
async function findInstanceByName(name: string): Promise<AppInstance | undefined> {
  try {
    const sql = await appDb()
    // Kind-filtered: only a WhatsApp connection has an Evolution instance, so a
    // delivery naming any other row is forged or misrouted and must not trigger
    // a health check against it.
    const [row] = await sql<AppInstance[]>`
      SELECT * FROM app.instances WHERE name = ${name} AND kind = 'whatsapp'
    `
    return row
  }
  catch (error) {
    console.error('[webhook] could not resolve the connection for a delivery:', error)
    return undefined
  }
}
