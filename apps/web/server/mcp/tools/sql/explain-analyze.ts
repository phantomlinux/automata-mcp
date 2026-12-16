import { z } from 'zod'

/**
 * Diagnose tool, **opt-in** (#298): the plan of a read query *with* actual
 * rows, times and buffers — `EXPLAIN (ANALYZE, BUFFERS)`. Unlike `run-query`'s
 * `explain: true` it **runs** the query, to completion, so it is its own tool
 * (granted and revoked on its own) and never covered by "All actions".
 *
 * Same guarded path as the plain plan (`explainReadQuery` with `analyze`):
 * read-only transaction, `DECLARE` as kind gate (writes, SELECT INTO and
 * data-modifying CTEs refused), table scope and function checks, cancel on
 * disconnect. Options are ours (never SETTINGS). What it gives beyond
 * run-query: actual timings and filter counts are a side channel about rows it
 * does not return — still only inside the token's tables. The timeout is short
 * because only the timeout bounds the work: the rows are discarded on the
 * server, so the row cap and result budget do not apply.
 */
export default defineKindTool({
  name: 'explain-analyze',
  kind: ['postgres'],
  category: 'diagnose',
  summary: 'Runs a read query to measure where its time goes.',
  group: 'sql',
  optIn: true,
  expensive: true,
  title: 'Explain a query with actual timings',
  description:
    'Run a read-only SQL query and return its execution plan with actual row counts, timings and buffer use '
    + '(EXPLAIN ANALYZE, BUFFERS) instead of its rows. Use it to find out why a query is slow once run-query with '
    + '`explain: true` (the estimated plan, which does not run the query) is not enough. The query really runs, to '
    + 'completion, so it takes as long as the query does; it is cancelled at `timeoutMs`. Only one SELECT (or a WITH '
    + 'that only reads) is accepted, under the same table scope as run-query. `actualRows` and `executionMs` are '
    + 'measured; `rows=` inside `(cost=…)` are estimates.',
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  inputSchema: {
    sql: z.string().min(1).max(100_000).describe('One read-only SQL statement: a SELECT, or a WITH … SELECT'),
    timeoutMs: z.number().int().min(500).max(30_000).default(10_000)
      .describe('Cancel the query after this many milliseconds (at most 30 000)'),
  },
  handler: async ({ sql, timeoutMs }) => {
    const { instance, scope } = useMcpAuth()
    const signal = requestAbortSignal()
    const result = await explainSqlRead(instance, scope, sql.trim(), { timeoutMs, signal, analyze: true })
    return {
      plan: result.plan,
      ...(result.planTruncated && { planTruncated: true }),
      ...(result.actualRows !== undefined && { actualRows: result.actualRows }),
      ...(result.executionMs !== undefined && { executionMs: result.executionMs }),
      ...(result.estimatedRows !== undefined && { estimatedRows: result.estimatedRows }),
      elapsedMs: result.elapsedMs,
      note: 'The query was run and its rows discarded. actual time= and rows= after "actual" are measured; '
        + 'cost= and the first rows= are planner estimates.'
        + (result.planTruncated ? ' The plan was too long and its last lines were dropped.' : ''),
      ...(!scope.allTables && { scopedToAllowlist: true }),
    }
  },
})
