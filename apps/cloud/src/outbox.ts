import { type AnalyticsErasure, PosthogError } from './analytics-erasure.ts'
import type { Billing } from './billing.ts'
import { BrevoError, type Crm, type SignupFacts, type Upserted, signupFactsOf } from './crm.ts'
import type { Sql } from './db.ts'
import { describeError } from './http-error.ts'

/**
 * Reads `app.hosted_events`, the outbox the web app writes in the same
 * transaction as each account change, and acts on it. Two consumers, each with
 * its own cursor in `cloud.cursors`. Rows are never deleted here, so a
 * consumer added later (telemetry) starts from the retained backlog without
 * the others having eaten it.
 *
 * **billing** — the web app no longer calls Stripe: this is how a join or a
 * removal reaches the seat count.
 *
 *   member.joined / member.removed   re-sync that organization's seats
 *   org.deleted                      cancel what it still pays for
 *
 * Seat syncs that fail are logged and passed over: seats are state, not
 * history, and the hourly reconcile re-syncs every billed organization. A
 * cancellation that fails stops the cursor at that event, so it is retried on
 * the next pass — nothing else would ever cancel it.
 *
 * **crm** — keeps a Brevo contact per user (crm.ts). Events only say whose
 * contact to refresh; what is sent is read live.
 *
 *   user.signed_up, user.email_changed,
 *   member.joined / .removed / .role_changed   that user
 *   plan.changed                               every member of that organization
 *   user.deleted                               delete that user's contact
 *
 * There is no reconcile behind it, so a contact that fails for a reason that
 * may pass (no answer, 5xx, rate limit, wrong key) stops the cursor just
 * before the first event naming that user; one Brevo refuses for good is
 * recorded in cloud.crm_skipped and passed over.
 *
 * **analytics-erasure** — removes deleted accounts from PostHog
 * (analytics-erasure.ts), the last step of an account deletion that used to be
 * done by hand.
 *
 *   user.deleted   delete that user's person, with its events
 *   org.deleted    unset the name on that organization's group
 *
 * Same failure rule as the CRM, since there is no reconcile either: no answer,
 * 5xx, rate limit, refused key or wrong project stop the cursor just before
 * that event; anything else PostHog refuses is logged, naming the id, for
 * someone to finish by hand, and passed over.
 */

const BILLING_CONSUMER = 'billing'
const CRM_CONSUMER = 'crm'
const ANALYTICS_ERASURE_CONSUMER = 'analytics-erasure'
const BATCH = 500

interface EventRow {
  id: string
  type: string
  org?: string
}

/**
 * A consumer's position, created the first time it runs:
 *
 *   newest   billing. Seats are re-derived from membership by the reconcile,
 *            and no organization was deleted with a live subscription before
 *            that consumer existed (the web app refused it), so the history
 *            before then has nothing for billing to do.
 *   oldest   the CRM and analytics erasure. Every signup in the retained backlog becomes a contact —
 *            the reason rows are retained. The row is only created once the
 *            sync is configured, so a deployment that adds the Brevo variables
 *            weeks later still starts from the beginning. For erasure, every
 *            account deleted before it existed is erased too (a person
 *            already gone answers `persons_found: 0`).
 */
async function readCursor(sql: Sql, consumer: string, startAt: 'newest' | 'oldest'): Promise<bigint> {
  const [row] = await sql<{ last_id: string }[]>`SELECT last_id FROM cloud.cursors WHERE consumer = ${consumer}`
  if (row) return BigInt(row.last_id)
  let start = 0n
  if (startAt === 'newest') {
    const [newest] = await sql<{ id: string | null }[]>`SELECT max(id)::text AS id FROM app.hosted_events`
    start = BigInt(newest?.id ?? '0')
  }
  await sql`
    INSERT INTO cloud.cursors (consumer, last_id) VALUES (${consumer}, ${start.toString()})
    ON CONFLICT (consumer) DO NOTHING
  `
  return start
}

async function advanceCursor(sql: Sql, consumer: string, last: bigint): Promise<void> {
  await sql`
    UPDATE cloud.cursors SET last_id = ${last.toString()}, updated = now() WHERE consumer = ${consumer}
  `
}

/**
 * One pass over whatever arrived since the last. Every event moves the cursor,
 * including the ones billing ignores (usage rollups, connection changes), so
 * the next pass never rescans them. Answers how many events it read.
 */
export async function consumeBillingEvents(sql: Sql, billing: Billing): Promise<number> {
  if (!billing.configured) return 0

  const from = await readCursor(sql, BILLING_CONSUMER, 'newest')
  const events = await sql<EventRow[]>`
    SELECT id::text AS id, type, org FROM app.hosted_events
    WHERE id > ${from.toString()}
    ORDER BY id LIMIT ${BATCH}
  `
  if (events.length === 0) return 0

  let last = from
  const seatOrgs = new Set<string>()
  for (const event of events) {
    if (event.type === 'org.deleted' && event.org) {
      try {
        await billing.cancelForDeletedOrg(event.org)
      }
      catch (error) {
        console.error(`[outbox] cancelling for deleted organization ${event.org} failed; retrying next pass: ${describeError(error)}`)
        break
      }
    }
    else if ((event.type === 'member.joined' || event.type === 'member.removed') && event.org) {
      seatOrgs.add(event.org)
    }
    last = BigInt(event.id)
  }

  for (const orgId of seatOrgs) {
    try {
      await billing.syncSeats(orgId)
    }
    catch (error) {
      console.error(`[outbox] seat sync for organization ${orgId} failed; the reconcile will retry: ${describeError(error)}`)
    }
  }

  if (last > from) await advanceCursor(sql, BILLING_CONSUMER, last)
  return events.length
}

interface CrmEventRow extends EventRow {
  user_id?: string
  payload: unknown
}

/**
 * One pass for the CRM. Answers how many events it read. Every event moves the
 * cursor unless a contact stops it, including the many the CRM ignores (usage
 * rollups, connection and token changes).
 */
export async function consumeCrmEvents(sql: Sql, crm: Crm): Promise<number> {
  if (!crm.configured || crm.paused || !await crm.prepare()) return 0

  const from = await readCursor(sql, CRM_CONSUMER, 'oldest')
  const events = await sql<CrmEventRow[]>`
    SELECT id::text AS id, type, org, user_id, payload FROM app.hosted_events
    WHERE id > ${from.toString()}
    ORDER BY id LIMIT ${BATCH}
  `
  if (events.length === 0) return 0

  // Whose contact the batch touches, and the first event naming each. Events
  // arrive in id order and only the first sighting is kept, so iterating the
  // map later goes in that order too — and a pass that stops on a user can put
  // the cursor just before them without skipping anyone earlier. The three
  // events of one signup collapse into one call.
  const firstEvent = new Map<string, bigint>()
  const facts = new Map<string, SignupFacts>()
  const deleted = new Set<string>()
  const touch = (userId: string | undefined, id: bigint) => {
    if (userId && !firstEvent.has(userId)) firstEvent.set(userId, id)
  }
  for (const event of events) {
    const id = BigInt(event.id)
    switch (event.type) {
      case 'user.signed_up':
        touch(event.user_id, id)
        if (event.user_id) facts.set(event.user_id, signupFactsOf(event.payload))
        break
      case 'user.email_changed':
      case 'member.joined':
      case 'member.removed':
      case 'member.role_changed':
        touch(event.user_id, id)
        break
      case 'plan.changed':
        if (event.org) for (const userId of await crm.membersOf(event.org)) touch(userId, id)
        break
      case 'user.deleted':
        touch(event.user_id, id)
        if (event.user_id) deleted.add(event.user_id)
        break
    }
  }

  const users = await crm.loadUsers([...firstEvent.keys()])
  const counts: Record<Upserted | 'skipped' | 'deleted', number> = { created: 0, claimed: 0, updated: 0, skipped: 0, deleted: 0 }
  let stoppedAt: bigint | undefined
  for (const [userId, eventId] of firstEvent) {
    const user = users.get(userId)
    try {
      if (deleted.has(userId)) {
        // Account deleted: its contact goes, whatever earlier events in the
        // batch said about it. A user id is never reused, so nothing later
        // can want the contact back.
        counts[await crm.deleteContactOrSkip(userId, eventId)]++
        continue
      }
      if (!user) {
        // Deleted by an event in a later batch, which removes the contact.
        console.info(`[crm] user ${userId} (event ${eventId}) has no account any more; nothing to sync`)
        continue
      }
      counts[await crm.upsertOrSkip(user, { facts: facts.get(userId), eventId })]++
    }
    catch (error) {
      if (!(error instanceof BrevoError)) throw error
      crm.pauseFor(error)
      stoppedAt = eventId
      break
    }
  }

  const last = stoppedAt === undefined ? BigInt(events.at(-1)!.id) : stoppedAt - 1n
  if (last > from) await advanceCursor(sql, CRM_CONSUMER, last)
  if (counts.created || counts.claimed || counts.updated || counts.skipped || counts.deleted) {
    console.info(`[crm] contacts: ${counts.created} created, ${counts.claimed} claimed, ${counts.updated} updated, ${counts.deleted} deleted, ${counts.skipped} skipped`)
  }
  return events.length
}

/**
 * One pass for PostHog erasure. Answers how many events it read. Every event
 * moves the cursor unless a failure that may pass stops it.
 */
export async function consumeAnalyticsErasureEvents(sql: Sql, erasure: AnalyticsErasure): Promise<number> {
  if (!erasure.configured || erasure.paused) return 0

  const from = await readCursor(sql, ANALYTICS_ERASURE_CONSUMER, 'oldest')
  // No payload: erasure needs only who, and the backlog is mostly usage rollups.
  const events = await sql<Omit<CrmEventRow, 'payload'>[]>`
    SELECT id::text AS id, type, org, user_id FROM app.hosted_events
    WHERE id > ${from.toString()}
    ORDER BY id LIMIT ${BATCH}
  `
  if (events.length === 0) return 0

  let last = from
  let persons = 0
  let groups = 0
  for (const event of events) {
    const id = BigInt(event.id)
    try {
      if (event.type === 'user.deleted' && event.user_id) {
        if (await erasure.deletePerson(event.user_id) === 'deleted') persons++
      }
      else if (event.type === 'org.deleted' && event.org) {
        if (await erasure.stripOrgGroup(event.org) === 'stripped') groups++
      }
    }
    catch (error) {
      if (!(error instanceof PosthogError)) throw error
      if (error.kind !== 'permanent') {
        erasure.pauseFor(error)
        break
      }
      // Refused for good: retrying would hold every later deletion behind it.
      const what = event.type === 'user.deleted' ? `person for user ${event.user_id}` : `name on organization group ${event.org}`
      console.error(`[analytics-erasure] could not erase the ${what} (event ${event.id}): ${error.message}. Delete it in PostHog by hand.`)
    }
    last = id
  }

  if (last > from) await advanceCursor(sql, ANALYTICS_ERASURE_CONSUMER, last)
  if (persons || groups) console.info(`[analytics-erasure] erased ${persons} person(s), ${groups} organization group name(s)`)
  return events.length
}
