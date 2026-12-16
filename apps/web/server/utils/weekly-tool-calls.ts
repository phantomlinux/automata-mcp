import type { H3Event } from 'h3'
import type { Db } from './app-db'
import { toolCallsLimitReachedEmail, toolCallsNearLimitEmail } from '../emails/account'
import { nextWeekStartUtc, noticesCrossed, weekStartDate } from './week-window'

/**
 * The weekly tool-call limit: `app.organizations.max_tool_calls_per_week`
 * tool calls per calendar week (Monday 00:00 UTC), counted per organization in
 * `app.mcp_weekly_usage`. NULL is unlimited — every self-hosted organization,
 * Pro, and the original Free — and costs nothing: the limit rides on
 * `resolveMcpAuth`'s query and this file returns before any read.
 *
 * Rules easy to undo:
 *
 * - **Counted in the app database, never Redis.** A limit that must hold for a
 *   week, across replicas and restarts, is a fact, not a cache; Redis here
 *   falls back to per-process counts when it is down, which would hand every
 *   replica its own week (see mcp-rate-limit.ts for what Redis is for).
 * - **All or nothing, by one conditional upsert.** A request whose calls would
 *   pass the limit takes none of them, so a refused batch leaves the week as
 *   it was and two racing requests cannot both slip past the last call.
 * - **Only `tools/call` counts**, as many as the body carries (batches
 *   included); `initialize`, `tools/list` and the rest are free. A call counts
 *   when admitted, whatever its tool answers.
 * - **Refusal is 429 + `Retry-After` to Monday, never 401**: the token is fine
 *   and works again when the week turns, or the moment the limit is lifted.
 * - **A read failure is a 503**, like every other auth-path read here.
 *
 * Two notices go to the organization's admins, once per week each: at 80% of
 * the limit and on reaching it (or on a refusal once the week is full). Each is claimed on the counter row by a conditional UPDATE
 * before the mail, so replicas send it once; mailed after the response, never
 * on the request path.
 */

/** Share of the limit at which the "close to the limit" notice goes out. */
const WARN_RATIO = 0.8

/** A notice that could not be mailed is tried again no sooner than this, per organization. */
const NOTICE_RETRY_MS = 10 * 60 * 1000
const noticeFailedAt = new Map<string, number>()

export interface WeeklyRefusal {
  limit: number
  used: number
  /** Next Monday 00:00 UTC, ms since the epoch. */
  resetsAt: number
}

type Notice = 'warn' | 'exhausted'

/**
 * Take `calls` tool calls from the organization's week, or none. `undefined`
 * = go ahead. No limit, or no tool call in the request, returns before any
 * query.
 */
export async function takeWeeklyToolCalls(
  event: H3Event,
  orgId: string | undefined,
  limit: number | undefined,
  calls: number,
): Promise<WeeklyRefusal | undefined> {
  if (!orgId || limit == null || calls <= 0) return undefined

  const now = Date.now()
  const week = weekStartDate(now)
  const resetsAt = nextWeekStartUtc(now)

  let taken: number | undefined
  let used: number | undefined
  let announced = false
  try {
    const sql = await appDb()
    // The SELECT … WHERE refuses a first write that alone passes the limit;
    // the ON CONFLICT … WHERE refuses one that would take the week past it.
    // No row back = refused, nothing written.
    const [row] = await sql<{ calls: number }[]>`
      INSERT INTO app.mcp_weekly_usage AS u (org, week_start, calls)
      SELECT ${orgId}, ${week}::date, ${calls}::int
      WHERE ${calls}::int <= ${limit}::int
      ON CONFLICT (org, week_start) DO UPDATE SET calls = u.calls + EXCLUDED.calls
        WHERE u.calls + EXCLUDED.calls <= ${limit}::int
      RETURNING u.calls
    `
    taken = row?.calls
    if (taken == null) {
      const [current] = await sql<{ calls: number, announced: boolean }[]>`
        SELECT calls, exhausted_at IS NOT NULL AS announced
        FROM app.mcp_weekly_usage WHERE org = ${orgId} AND week_start = ${week}::date
      `
      used = current?.calls ?? 0
      announced = current?.announced ?? false
    }
  }
  catch (error) {
    console.error('[weekly-tool-calls] could not count tool calls for organization', orgId, error)
    throw appDbUnavailable(error)
  }

  if (taken != null) {
    const crossed = noticesCrossed(taken - calls, taken, limit, WARN_RATIO)
    if (crossed.warn) notify(event, orgId, week, 'warn', taken, limit, resetsAt)
    if (crossed.exhausted) notify(event, orgId, week, 'exhausted', taken, limit, resetsAt)
    return undefined
  }

  // Refused. The "reached" notice goes out here only when the week really is
  // full: a batch refused at 9 of 10 leaves single calls working, and a mail
  // saying every connector now errors would be wrong. A week that is full was
  // normally announced by the call that filled it, so a claimed notice is
  // skipped here rather than re-claimed on every refused request.
  const usedNow = used ?? limit
  console.warn(`[weekly-tool-calls] organization ${orgId} refused: ${usedNow} of ${limit} tool calls used this week`)
  if (usedNow >= limit && !announced) notify(event, orgId, week, 'exhausted', usedNow, limit, resetsAt)
  return { limit, used: usedNow, resetsAt }
}

/** Claim and mail one notice after the response. Never throws, never awaited. */
function notify(
  event: H3Event,
  orgId: string,
  week: string,
  notice: Notice,
  used: number,
  limit: number,
  resetsAt: number,
): void {
  const failedAt = noticeFailedAt.get(orgId)
  if (failedAt && Date.now() - failedAt < NOTICE_RETRY_MS) return
  const work = sendNotice(orgId, week, notice, used, limit, resetsAt).catch((error) => {
    console.error(`[weekly-tool-calls] notice for organization ${orgId} failed:`, (error as Error)?.message ?? error)
  })
  event.waitUntil?.(work)
}

async function sendNotice(
  orgId: string,
  week: string,
  notice: Notice,
  used: number,
  limit: number,
  resetsAt: number,
): Promise<void> {
  const sql = await appDb()
  // Two statements rather than one with a column name built from `notice`:
  // nothing about the statement text varies with input.
  const [claimed] = notice === 'warn'
    ? await sql<{ org: string }[]>`
        UPDATE app.mcp_weekly_usage SET warned_at = now()
        WHERE org = ${orgId} AND week_start = ${week}::date AND warned_at IS NULL
        RETURNING org
      `
    : await sql<{ org: string }[]>`
        UPDATE app.mcp_weekly_usage SET exhausted_at = now()
        WHERE org = ${orgId} AND week_start = ${week}::date AND exhausted_at IS NULL
        RETURNING org
      `
  if (!claimed) return

  const [org] = await sql<{ name: string }[]>`SELECT name FROM app.organizations WHERE id = ${orgId}`
  const admins = (await listOrgMembers(orgId, sql)).filter(m => m.role === 'admin')
  const brand = emailBrand()
  const values = {
    orgName: org?.name ?? '',
    used,
    limit,
    resetsAt: new Date(resetsAt),
    url: brand.appUrl ? `${brand.appUrl}/billing` : undefined,
  }
  const mail = notice === 'warn' ? toolCallsNearLimitEmail(values, brand) : toolCallsLimitReachedEmail(values, brand)
  const sent = (await Promise.all(admins.map(m => sendAppEmail({ to: m.email, ...mail })))).some(Boolean)
  if (sent) {
    noticeFailedAt.delete(orgId)
    return
  }

  // Reached nobody (no SMTP, or every send failed): hand the claim back so a
  // later call tries again, no sooner than NOTICE_RETRY_MS.
  noticeFailedAt.set(orgId, Date.now())
  if (notice === 'warn') {
    await sql`UPDATE app.mcp_weekly_usage SET warned_at = NULL WHERE org = ${orgId} AND week_start = ${week}::date`
  }
  else {
    await sql`UPDATE app.mcp_weekly_usage SET exhausted_at = NULL WHERE org = ${orgId} AND week_start = ${week}::date`
  }
  console.warn(`[weekly-tool-calls] ${notice} notice for organization ${orgId} reached no admin; will retry`)
}

/**
 * 429 with `Retry-After` until the week starts again, JSON-RPC shaped like the
 * per-minute refusal (`mcpRateLimited`). Never 401.
 */
export function mcpWeeklyLimitReached(refusal: WeeklyRefusal): Response {
  const retryAfter = Math.max(1, Math.ceil((refusal.resetsAt - Date.now()) / 1000))
  const limit = refusal.limit.toLocaleString('en-US')
  const resetsAt = new Date(refusal.resetsAt).toISOString()
  return new Response(
    JSON.stringify({
      jsonrpc: '2.0',
      id: null,
      error: {
        code: -32003,
        message: `This organization has used the ${limit} tool calls its plan includes this week. `
          + `Tool calls work again on Monday at 00:00 UTC (${resetsAt}); an admin can upgrade to remove the weekly limit.`,
        data: { scope: 'week', limit: refusal.limit, used: refusal.used, resetsAt, retryAfter },
      },
    }),
    { status: 429, headers: { 'content-type': 'application/json', 'retry-after': String(retryAfter) } },
  )
}

/**
 * This week's count, for the Billing page. 0 when nothing was counted; never
 * throws past a read failure, which the caller handles like its other reads.
 */
export async function weeklyToolCallsUsed(db: Db, orgId: string): Promise<{ used: number, resetsAt: string }> {
  const now = Date.now()
  const [row] = await db<{ calls: number }[]>`
    SELECT calls FROM app.mcp_weekly_usage WHERE org = ${orgId} AND week_start = ${weekStartDate(now)}::date
  `
  return { used: row?.calls ?? 0, resetsAt: new Date(nextWeekStartUtc(now)).toISOString() }
}

/** Weeks of counters kept: the current one plus enough to answer "how did last month go". */
const KEPT_WEEKS = 8

/** Delete counters older than `KEPT_WEEKS`. Daily, from `mcp:prune-tool-calls`; idempotent. */
export async function pruneWeeklyToolCalls(): Promise<number> {
  const sql = await appDb()
  const oldest = weekStartDate(Date.now() - KEPT_WEEKS * 7 * 86_400_000)
  const result = await sql`DELETE FROM app.mcp_weekly_usage WHERE week_start < ${oldest}::date`
  return result.count
}
