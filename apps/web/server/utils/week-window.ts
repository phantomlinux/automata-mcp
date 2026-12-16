/**
 * The calendar week a weekly tool-call limit counts in, with no I/O and no
 * imports, so it can be exercised in plain Node (test/mcp-rate-limit.test.mjs).
 *
 * A week starts Monday 00:00 UTC (the ISO week, as Postgres'
 * `date_trunc('week', …)` reads a UTC timestamp). The counter's rows are keyed
 * on `weekStartDate()` computed here, and the refusal's `Retry-After` on
 * `msUntilNextWeek()`, so the row and the wait it announces cannot disagree.
 */

const DAY_MS = 86_400_000

/** Monday 00:00 UTC of the week holding `now`, as milliseconds since the epoch. */
export function weekStartUtc(now: number): number {
  const midnight = Math.floor(now / DAY_MS) * DAY_MS
  // getUTCDay: Sunday 0 … Saturday 6. Days since Monday: Monday 0 … Sunday 6.
  const sinceMonday = (new Date(midnight).getUTCDay() + 6) % 7
  return midnight - sinceMonday * DAY_MS
}

/** Monday 00:00 UTC after the week holding `now`: when the counter starts again. */
export function nextWeekStartUtc(now: number): number {
  return weekStartUtc(now) + 7 * DAY_MS
}

/** The week's first day as `YYYY-MM-DD`, the counter row's `week_start`. */
export function weekStartDate(now: number): string {
  return new Date(weekStartUtc(now)).toISOString().slice(0, 10)
}

/**
 * Which notice, if any, a counter reading crosses. `before` is the count
 * before this request's calls, `after` the count once they are taken.
 * `warn` once the week passes `warnRatio` of the limit; `exhausted` once it
 * reaches the limit. Each is claimed once per week by the caller, so
 * answering both for a jump across both thresholds is fine.
 */
export function noticesCrossed(
  before: number,
  after: number,
  limit: number,
  warnRatio = 0.8,
): { warn: boolean, exhausted: boolean } {
  const warnAt = Math.ceil(limit * warnRatio)
  return {
    warn: before < warnAt && after >= warnAt,
    exhausted: before < limit && after >= limit,
  }
}
