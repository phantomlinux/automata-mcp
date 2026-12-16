import type { AppInstance } from '~~/server/utils/app-db'

/**
 * Inbound webhook from Evolution API.
 *
 * The URL comes from WEBHOOK_URL / NUXT_WEBHOOK_URL, so dev and prod differ by
 * config only:
 *   dev  http://host.docker.internal:3000/api/webhook/evolution
 *   prod https://<app>/api/webhook/evolution
 *
 * Three jobs, all hints:
 *
 *   - `connection.update`: a connection's state may have changed — hand it to
 *     `evaluateConnectionHealth`.
 *   - `groups.update`: a group's subject may have changed (a rename) — hand the
 *     group ids whose entry carries a `subject` to `requestGroupRefresh`, which
 *     puts them first in the account's next paced lookup. The subject in the
 *     payload is never stored; the name is read from WhatsApp.
 *   - `messages.upsert`: queue hints for the connection's outbound message
 *     webhooks (message-webhooks.ts). Subscribed only on connections that have
 *     one, and only with NUXT_WEBHOOK_SECRET set (else acked and dropped:
 *     anyone could post one). Content is read in memory only, to decide whether
 *     it calls the bot; never stored.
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
 * A forged `groups.update` can only move groups the account already has up its
 * own lookup queue (whatsapp-groups.ts), whose pace it cannot change.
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

/**
 * `groups.update` deliveries handled per connection per minute. Each costs two
 * indexed reads and an upsert (`requestGroupRefresh`), and the route may be
 * unauthenticated, so a flood must not hold the connection's slot on the shared
 * Evolution pool. Real renames are rare and Baileys batches simultaneous ones
 * into one delivery, so the cap is far above them. Per worker, like the cooldown.
 */
const GROUP_UPDATES_PER_MINUTE = 10
const groupUpdateWindows = new Map<string, { start: number, count: number }>()

function groupUpdateAllowed(instanceId: string, now: number): boolean {
  const window = groupUpdateWindows.get(instanceId)
  if (!window || now - window.start >= 60_000) {
    rememberBounded(groupUpdateWindows, instanceId, { start: now, count: 1 }, 1000)
    return true
  }
  window.count++
  return window.count <= GROUP_UPDATES_PER_MINUTE
}

export default defineEventHandler(async (event) => {
  const { webhookSecret } = useRuntimeConfig()

  if (webhookSecret) {
    const presented = getRequestHeader(event, 'x-webhook-secret')
    if (presented !== webhookSecret) {
      throw createError({ statusCode: 401, statusMessage: 'Invalid webhook secret' })
    }
  }

  const payload = await readBody<{ event?: string, instance?: string, data?: unknown }>(event)

  // New messages: queue hints, ack. The instance name is matched against
  // WhatsApp rows with a webhook on, so a foreign name queues nothing.
  // Items carry text and mentions for the trigger, in memory only: never stored,
  // logged or forwarded (the queued row holds chat, times and a count).
  let messages: ReturnType<typeof extractMessageItems>
  try {
    messages = extractMessageItems(payload, Date.now())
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
    // Bounded: Evolution delivers events one after another, so a stuck app DB
    // would stall every later one. Past the deadline the hint is lost (a 200
    // isn't retried anyway); a late enqueue is harmless.
    try {
      await withDeadline(enqueueMessageHints(messages.instance, messages.items), ENQUEUE_DEADLINE_MS, 'queue message hints')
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
  if ((kind !== 'connection.update' && kind !== 'groups.update') || !name) return { ok: true }

  const instance = await findInstanceByName(name)
  // Unknown name: another deployment's instance, a deleted connection, or a
  // forged post. Acked and ignored either way.
  if (!instance) return { ok: true }

  if (kind === 'groups.update') {
    const renamed = renamedGroupIds(payload?.data)
    if (renamed.length && groupUpdateAllowed(instance.id, Date.now())) {
      try {
        await requestGroupRefresh(instance, renamed)
      }
      catch (error) {
        console.error(`[webhook] could not queue a group name refresh for connection ${instance.id}:`, error)
      }
    }
    return { ok: true }
  }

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
 * The group ids in a `groups.update` delivery whose entry carries a `subject` —
 * Baileys' shape for a rename (`Partial<GroupMetadata>[]`). Description,
 * announcement and other setting changes arrive without one and are not
 * looked up. Ids only: whether they are groups of this account, and what they
 * are called now, are decided by `requestGroupRefresh` and WhatsApp.
 */
function renamedGroupIds(data: unknown): string[] {
  if (!Array.isArray(data)) return []
  const ids: string[] = []
  for (const entry of data.slice(0, 100)) {
    if (!entry || typeof entry !== 'object') continue
    const { id, subject } = entry as { id?: unknown, subject?: unknown }
    if (typeof id === 'string' && typeof subject === 'string') ids.push(id)
  }
  return ids
}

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
