import type { Db } from './db.ts'

/**
 * The plans, and the one place their rules live.
 *
 *   free   two versions, fixed per organization at signup (`free_tier`):
 *            v2 (organizations created since Dec 2026): 5 connections,
 *               5 connector tokens, 1 user, 10,000 tool calls a week
 *            v1 (every organization before it, kept for good): 1 connection,
 *               1 connector token, 1 user, no weekly limit
 *          Both: WhatsApp cannot opt in to a full history import at pairing
 *          (disk), Telegram history capped, Telemetry required
 *   pro    7-day trial (card upfront), then a flat monthly price with five
 *          users included and a per-seat price beyond; everything unlimited
 *
 * The web app enforces limits but knows no plan: it reads three numbers per
 * organization (`max_connections`, `max_tokens`, `max_members`,
 * `max_tool_calls_per_week`, NULL = unlimited) and two flags, both set on Free: `recent_history_only` (WhatsApp
 * connections may not import full history; false = they may) and
 * `tool_calls_required` (Free records every MCP tool call and its reason, with
 * no way to turn that off). Plus the defaults a new organization is born with.
 * This file is what writes all of them, from the Stripe status `syncOrg`
 * (billing.ts) stores and the organization's `free_tier`.
 *
 * `free_tier` is written once, at signup, from the defaults row below, and
 * never by a plan change: an organization that leaves Pro returns to the Free
 * it was born on. Grandfathering is that column, nothing else.
 */

export type PlanName = 'free' | 'pro'

/**
 * What Free allows. Pro has no limits; it bills seats instead.
 *
 * `recentHistoryOnly`: a full WhatsApp history import is most of the disk an
 * account costs us, so Free may not tick "Import full history" on the create
 * form (opt-in for everyone else) and gets only the recent slice WhatsApp sends
 * any linked device. Applies to connections on our Evolution server only;
 * history already imported is never deleted by it, in either direction.
 */
export const FREE_TIERS = {
  1: { connections: 1, tokens: 1, members: 1, toolCallsPerWeek: null, recentHistoryOnly: true },
  2: { connections: 5, tokens: 5, members: 1, toolCallsPerWeek: 10_000, recentHistoryOnly: true },
} as const

export type FreeTier = keyof typeof FREE_TIERS

/**
 * The Free version new organizations are born on. Moving this forward changes
 * nothing for existing organizations; changing a version's numbers above
 * changes them for every organization on it, at the next boot.
 */
export const CURRENT_FREE_TIER: FreeTier = 2

/** Members included in Pro's base price; each one beyond is a billed seat. */
export const INCLUDED_SEATS = 5

/** The length of Pro's trial, in days. */
export const TRIAL_DAYS = 7

/**
 * Stripe statuses that mean Pro.
 *
 * `past_due` is Stripe retrying a failed renewal under the account's dunning
 * settings, and counts as Pro until Stripe gives up and moves the subscription
 * to `canceled` or `unpaid`: dropping someone to Free on the first declined
 * charge would break their connectors over a card that renews tomorrow.
 */
export const PRO_STATUSES = ['trialing', 'active', 'past_due'] as const

export function planOf(status: string | null | undefined): PlanName {
  return status && (PRO_STATUSES as readonly string[]).includes(status) ? 'pro' : 'free'
}

/** Billed seats on Pro: every member beyond the included five. */
export function billableSeats(members: number): number {
  return Math.max(0, members - INCLUDED_SEATS)
}

/**
 * The limits a new organization is born with: Free's. The web app reads this
 * row inside the signup transaction, so an organization never exists
 * unlimited on the hosted deployment — and it refuses signups while the row is
 * missing rather than create one unlimited. Written at every boot, so
 * changing Free's numbers here is a deploy.
 */
export async function writeEntitlementDefaults(db: Db): Promise<void> {
  const free = FREE_TIERS[CURRENT_FREE_TIER]
  await db`
    INSERT INTO app.entitlement_defaults
      (id, max_connections, max_tokens, max_members, plan_label, tool_calls_required, recent_history_only,
       free_tier, max_tool_calls_per_week)
    VALUES
      ('new_organization', ${free.connections}, ${free.tokens}, ${free.members}, 'Free', true, ${free.recentHistoryOnly},
       ${CURRENT_FREE_TIER}, ${free.toolCallsPerWeek})
    ON CONFLICT (id) DO UPDATE SET
      max_connections     = EXCLUDED.max_connections,
      max_tokens          = EXCLUDED.max_tokens,
      max_members         = EXCLUDED.max_members,
      plan_label          = EXCLUDED.plan_label,
      tool_calls_required = EXCLUDED.tool_calls_required,
      recent_history_only = EXCLUDED.recent_history_only,
      free_tier           = EXCLUDED.free_tier,
      max_tool_calls_per_week = EXCLUDED.max_tool_calls_per_week,
      updated             = now()
  `
}

export interface PlanChange {
  id: string
  from?: string
  to: string
}

/**
 * Turn each organization's stored Stripe status into entitlements: the limits
 * of the Free version it was born on (`free_tier`), required tool-call recording and recent-only WhatsApp history, or
 * none of them for Pro. Leaving
 * Free hands recording back to the organization's own switch
 * (`record_tool_calls`, off unless an admin turned it on). One statement, so
 * the rule is written once whether it runs for one organization after a sync
 * or for all of them at boot.
 *
 * Answers the organizations whose plan label changed, for `plan.changed`.
 */
export async function applyPlanEntitlements(db: Db, orgId?: string): Promise<PlanChange[]> {
  const pro = [...PRO_STATUSES]
  const tiers = Object.entries(FREE_TIERS).map(([tier, limits]) => ({ tier: Number(tier), ...limits }))
  const rows = await db<PlanChange[]>`
    WITH tier AS (
      SELECT * FROM jsonb_to_recordset(${db.json(tiers)}::jsonb) AS t(
        tier int, connections int, tokens int, members int, "toolCallsPerWeek" int, "recentHistoryOnly" boolean)
    ),
    next AS (
      SELECT o.id, o.plan_label AS previous, f.*,
             COALESCE(o.subscription_status = ANY(${pro}), false) AS is_pro,
             CASE
               WHEN o.subscription_status = 'trialing' THEN 'Pro (trial)'
               WHEN o.subscription_status = ANY(${pro}) THEN 'Pro'
               ELSE 'Free'
             END AS label
      FROM app.organizations o
      -- The organization's own Free version; v1 for a version this build
      -- doesn't know, never no limits at all.
      CROSS JOIN LATERAL (
        SELECT * FROM tier WHERE tier.tier IN (o.free_tier, 1)
        ORDER BY tier.tier = o.free_tier DESC LIMIT 1
      ) f
      WHERE ${orgId ?? null}::text IS NULL OR o.id = ${orgId ?? null}
    )
    UPDATE app.organizations o SET
      max_connections     = CASE WHEN next.is_pro THEN NULL ELSE next.connections END,
      max_tokens          = CASE WHEN next.is_pro THEN NULL ELSE next.tokens END,
      max_members         = CASE WHEN next.is_pro THEN NULL ELSE next.members END,
      max_tool_calls_per_week = CASE WHEN next.is_pro THEN NULL ELSE next."toolCallsPerWeek" END,
      tool_calls_required = NOT next.is_pro,
      recent_history_only = NOT next.is_pro AND next."recentHistoryOnly",
      plan_label          = next.label
    FROM next
    WHERE o.id = next.id
    RETURNING o.id, next.previous AS "from", next.label AS "to"
  `
  return rows.filter(row => row.from !== row.to)
}

/** Record each change of plan in the outbox, for the CRM and telemetry. */
export async function recordPlanChanges(db: Db, changes: PlanChange[], status?: string | null): Promise<void> {
  for (const change of changes) {
    await db`
      INSERT INTO app.hosted_events (type, org, payload)
      VALUES ('plan.changed', ${change.id}, ${db.json({ from: change.from ?? null, to: change.to, ...(status !== undefined ? { status } : {}) })})
    `
  }
}

/** How many members an organization has — the seat count. */
export async function memberCount(db: Db, orgId: string): Promise<number> {
  const [row] = await db<{ count: number }[]>`
    SELECT count(*)::int AS count FROM app.memberships WHERE org = ${orgId}
  `
  return row?.count ?? 0
}
