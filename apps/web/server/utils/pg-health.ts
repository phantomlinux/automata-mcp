import { assertNever } from '#shared/connection'
import type { Sql, TransactionSql } from 'postgres'
import type { AppInstance } from './app-db'
import type { McpScope } from './mcp-scope'

/**
 * Postgres diagnostics with **server-owned SQL**: `analyze-db-health` (#297)
 * and `get-top-queries` (#299). The model picks checks and a sort order; it
 * writes no SQL, so these queries never pass through `pg-guard` — they are
 * ours, fixed, parameterised, read-only, under a short statement timeout.
 *
 * **Scope is a predicate in each query**, the same rule as `listPgTables`: a
 * per-table finding names only a table the token may reach (its allowlist,
 * expanded downward to partitions like the guard does) and the role may
 * SELECT. Database-wide figures (the database's xid age, the overall cache hit
 * ratio) name no table and are shown to every token.
 *
 * `get-top-queries` reads `pg_stat_statements`, whose query text covers every
 * table and role, so it is **unscoped tokens only** (`allTablesOnly` on the
 * tool, re-checked here): no per-table filter of normalised SQL text is
 * trustworthy enough to hand a scoped token.
 */

const HEALTH_TIMEOUT_MS = 10_000

/** Findings per check; the largest first. */
const MAX_FINDINGS = 20

export const HEALTH_CHECKS = ['indexes', 'wraparound', 'sequences', 'cache'] as const
export type HealthCheck = typeof HEALTH_CHECKS[number]

export type HealthSeverity = 'ok' | 'warning' | 'critical'

export type HealthFinding = {
  severity: HealthSeverity
  message: string
  [detail: string]: unknown
}

export type HealthCheckResult =
  | { check: HealthCheck, status: 'done', findings: HealthFinding[] }
  | { check: HealthCheck, status: 'unavailable', reason: string }

/** Read-only transaction with our own short timeout; nothing caller-chosen reaches the SQL text. */
async function readOnly<T>(instance: Pick<AppInstance, 'id' | 'dsn'>, work: (tx: TransactionSql) => Promise<T>): Promise<T> {
  return await withPg(instance, async (sql: Sql) => await sql.begin('read only', async (tx) => {
    await tx`SELECT set_config('statement_timeout', ${String(HEALTH_TIMEOUT_MS)}, true),
                    set_config('lock_timeout', ${'2000'}, true)`
    return await work(tx)
  }) as T)
}

/**
 * The relations this token may name: its allowlist and every partition below
 * it, or every relation for an all-tables token — and only what the role may
 * SELECT either way. A fragment for `rel.oid IN (…)`.
 */
function scopedRelations(tx: TransactionSql, scope: McpScope) {
  return tx`
    WITH RECURSIVE allowed(oid) AS (
      SELECT c.oid FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE (n.nspname || '.' || c.relname) = ANY (${scope.allTables ? [] : scope.tableNames}::text[])
      UNION
      SELECT i.inhrelid FROM pg_catalog.pg_inherits i JOIN allowed a ON i.inhparent = a.oid
    )
    SELECT c.oid FROM pg_catalog.pg_class c
    WHERE (${scope.allTables} OR c.oid IN (SELECT oid FROM allowed))
      AND pg_catalog.has_table_privilege(c.oid, 'SELECT')`
}

function errorReason(error: unknown): string {
  const { code, message } = (error ?? {}) as { code?: string, message?: string }
  if (code === '42501') return 'The connecting role lacks the privilege this check needs.'
  if (code === '57014') return 'The check timed out.'
  return `The check failed${code ? ` (${code})` : ''}${message ? `: ${message.slice(0, 200)}` : ''}.`
}

export async function pgHealth(
  instance: Pick<AppInstance, 'id' | 'dsn'>,
  scope: McpScope,
  checks: readonly HealthCheck[],
): Promise<{ statsSince?: string, results: HealthCheckResult[] }> {
  return await readOnly(instance, async (tx) => {
    const results: HealthCheckResult[] = []
    for (const check of checks) {
      // One failing check (a privilege, a timeout) must not hide the others.
      // A savepoint, since an error aborts the surrounding transaction.
      try {
        const findings = await tx.savepoint(async sp => await runCheck(sp, scope, check))
        results.push({ check, status: 'done', findings })
      }
      catch (error) {
        results.push({ check, status: 'unavailable', reason: errorReason(error) })
      }
    }
    const [reset] = await tx<{ stats_reset: Date | null }[]>`
      SELECT stats_reset FROM pg_catalog.pg_stat_database WHERE datname = current_database()`
    return { ...(reset?.stats_reset && { statsSince: reset.stats_reset.toISOString() }), results }
  })
}

async function runCheck(tx: TransactionSql, scope: McpScope, check: HealthCheck): Promise<HealthFinding[]> {
  switch (check) {
    case 'indexes': return await indexFindings(tx, scope)
    case 'wraparound': return await wraparoundFindings(tx, scope)
    case 'sequences': return await sequenceFindings(tx, scope)
    case 'cache': return await cacheFindings(tx)
    default: return assertNever(check)
  }
}

async function indexFindings(tx: TransactionSql, scope: McpScope): Promise<HealthFinding[]> {
  const findings: HealthFinding[] = []

  const invalid = await tx<{ schema: string, table: string, index: string }[]>`
    SELECT n.nspname AS schema, t.relname AS table, ic.relname AS index
    FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
    JOIN pg_catalog.pg_class t ON t.oid = i.indrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    WHERE NOT i.indisvalid AND t.oid IN (${scopedRelations(tx, scope)})
    ORDER BY 1, 2, 3 LIMIT ${MAX_FINDINGS}`
  for (const row of invalid) {
    findings.push({
      severity: 'critical',
      message: `Index ${row.schema}.${row.index} on ${row.table} is invalid (a failed CREATE INDEX CONCURRENTLY): it is maintained on every write but never used. Drop and rebuild it.`,
      table: `${row.schema}.${row.table}`,
      index: row.index,
    })
  }

  const duplicate = await tx<{ schema: string, table: string, indexes: string[] }[]>`
    SELECT n.nspname AS schema, t.relname AS table, array_agg(ic.relname ORDER BY ic.relname) AS indexes
    FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
    JOIN pg_catalog.pg_class t ON t.oid = i.indrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    WHERE t.oid IN (${scopedRelations(tx, scope)})
    GROUP BY n.nspname, t.relname, i.indrelid, i.indkey::text, i.indclass::text, ic.relam,
             COALESCE(pg_catalog.pg_get_expr(i.indexprs, i.indrelid), ''),
             COALESCE(pg_catalog.pg_get_expr(i.indpred, i.indrelid), '')
    HAVING count(*) > 1
    ORDER BY 1, 2 LIMIT ${MAX_FINDINGS}`
  for (const row of duplicate) {
    findings.push({
      severity: 'warning',
      message: `Indexes ${row.indexes.join(', ')} on ${row.schema}.${row.table} are identical; all but one cost writes and space for nothing.`,
      table: `${row.schema}.${row.table}`,
      indexes: row.indexes,
    })
  }

  const unused = await tx<{ schema: string, table: string, index: string, bytes: string }[]>`
    SELECT s.schemaname AS schema, s.relname AS table, s.indexrelname AS index,
           pg_catalog.pg_relation_size(s.indexrelid)::text AS bytes
    FROM pg_catalog.pg_stat_user_indexes s
    JOIN pg_catalog.pg_index i ON i.indexrelid = s.indexrelid
    WHERE s.idx_scan = 0 AND NOT i.indisunique AND NOT i.indisprimary AND i.indisvalid
      AND s.relid IN (${scopedRelations(tx, scope)})
    ORDER BY pg_catalog.pg_relation_size(s.indexrelid) DESC LIMIT ${MAX_FINDINGS}`
  for (const row of unused) {
    findings.push({
      severity: 'warning',
      message: `Index ${row.schema}.${row.index} on ${row.table} has never been used since statistics were last reset (${formatBytes(Number(row.bytes))}). Check replicas before dropping it: their scans are not counted here.`,
      table: `${row.schema}.${row.table}`,
      index: row.index,
      bytes: Number(row.bytes),
    })
  }

  if (!findings.length) findings.push({ severity: 'ok', message: 'No invalid, duplicate or unused indexes on the tables in scope.' })
  return findings
}

/** Transaction ids before wraparound forces a shutdown: 2^31. */
const XID_LIMIT = 2 ** 31

async function wraparoundFindings(tx: TransactionSql, scope: McpScope): Promise<HealthFinding[]> {
  const [db] = await tx<{ age: number, freeze_max: string }[]>`
    SELECT pg_catalog.age(datfrozenxid)::int AS age, current_setting('autovacuum_freeze_max_age') AS freeze_max
    FROM pg_catalog.pg_database WHERE datname = current_database()`
  const freezeMax = Number(db?.freeze_max ?? 200_000_000)
  const judge = (age: number): HealthSeverity => age > XID_LIMIT * 0.75 ? 'critical' : age > freezeMax * 1.5 ? 'warning' : 'ok'

  const findings: HealthFinding[] = []
  if (db) {
    findings.push({
      severity: judge(db.age),
      message: `The database's oldest unfrozen transaction is ${db.age.toLocaleString('en-US')} transactions old: `
        + `${Math.round(db.age / XID_LIMIT * 1000) / 10}% of the way to wraparound (autovacuum starts forcing freezes at ${freezeMax.toLocaleString('en-US')}).`,
      age: db.age,
      autovacuumFreezeMaxAge: freezeMax,
    })
  }

  const tables = await tx<{ schema: string, table: string, age: number }[]>`
    SELECT n.nspname AS schema, c.relname AS table, pg_catalog.age(c.relfrozenxid)::int AS age
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'm') AND c.oid IN (${scopedRelations(tx, scope)})
    ORDER BY pg_catalog.age(c.relfrozenxid) DESC LIMIT 5`
  for (const row of tables) {
    const severity = judge(row.age)
    if (severity === 'ok') continue
    findings.push({
      severity,
      message: `Table ${row.schema}.${row.table} is ${row.age.toLocaleString('en-US')} transactions from its last freeze; vacuum it (VACUUM FREEZE) before autovacuum is forced to.`,
      table: `${row.schema}.${row.table}`,
      age: row.age,
    })
  }
  return findings
}

async function sequenceFindings(tx: TransactionSql, scope: McpScope): Promise<HealthFinding[]> {
  // A sequence is in scope through the table that owns it (serial or identity
  // column); an all-tables token also sees sequences owned by nothing.
  const rows = await tx<{ schema: string, sequence: string, last: string, max: string, owner: string | null }[]>`
    SELECT s.schemaname AS schema, s.sequencename AS sequence, s.last_value::text AS last, s.max_value::text AS max,
           owner.name AS owner
    FROM pg_catalog.pg_sequences s
    JOIN pg_catalog.pg_namespace sn ON sn.nspname = s.schemaname
    JOIN pg_catalog.pg_class sc ON sc.relnamespace = sn.oid AND sc.relname = s.sequencename
    LEFT JOIN LATERAL (
      SELECT t.oid, tn.nspname || '.' || t.relname AS name
        FROM pg_catalog.pg_depend d
        JOIN pg_catalog.pg_class t ON t.oid = d.refobjid
        JOIN pg_catalog.pg_namespace tn ON tn.oid = t.relnamespace
       WHERE d.objid = sc.oid AND d.classid = 'pg_catalog.pg_class'::regclass
         AND d.refclassid = 'pg_catalog.pg_class'::regclass AND d.deptype IN ('a', 'i')
       LIMIT 1) owner ON true
    WHERE s.last_value IS NOT NULL AND s.increment_by > 0
      AND (${scope.allTables} OR owner.oid IN (${scopedRelations(tx, scope)}))`
  const findings: HealthFinding[] = []
  const judged = rows
    .map(row => ({ ...row, used: Number(row.last) / Number(row.max) }))
    .sort((a, b) => b.used - a.used)
  for (const row of judged.slice(0, MAX_FINDINGS)) {
    const severity: HealthSeverity = row.used > 0.9 ? 'critical' : row.used > 0.75 ? 'warning' : 'ok'
    if (severity === 'ok') continue
    findings.push({
      severity,
      message: `Sequence ${row.schema}.${row.sequence}${row.owner ? ` (for ${row.owner})` : ''} has used ${Math.round(row.used * 1000) / 10}% of its range; `
        + 'inserts fail once it runs out. Widen the column and sequence to bigint.',
      sequence: `${row.schema}.${row.sequence}`,
      ...(row.owner && { table: row.owner }),
      percentUsed: Math.round(row.used * 1000) / 10,
    })
  }
  if (!findings.length) findings.push({ severity: 'ok', message: `No sequence in scope has used more than 75% of its range (${rows.length} checked).` })
  return findings
}

async function cacheFindings(tx: TransactionSql): Promise<HealthFinding[]> {
  // Database-wide: names no table, so the same for every token.
  const [row] = await tx<{ heap_hit: string | null, heap_read: string | null, idx_hit: string | null, idx_read: string | null }[]>`
    SELECT (SELECT sum(heap_blks_hit) FROM pg_catalog.pg_statio_user_tables)::text AS heap_hit,
           (SELECT sum(heap_blks_read) FROM pg_catalog.pg_statio_user_tables)::text AS heap_read,
           (SELECT sum(idx_blks_hit) FROM pg_catalog.pg_statio_user_indexes)::text AS idx_hit,
           (SELECT sum(idx_blks_read) FROM pg_catalog.pg_statio_user_indexes)::text AS idx_read`
  const ratio = (hit: string | null | undefined, read: string | null | undefined) => {
    const h = Number(hit ?? 0)
    const total = h + Number(read ?? 0)
    return { ratio: total ? h / total : undefined, blocks: total }
  }
  const findings: HealthFinding[] = []
  for (const [label, { ratio: value, blocks }] of [['Table', ratio(row?.heap_hit, row?.heap_read)], ['Index', ratio(row?.idx_hit, row?.idx_read)]] as const) {
    if (value === undefined || blocks < 10_000) {
      findings.push({ severity: 'ok', message: `${label} cache hit ratio: too little activity since statistics were reset to judge.` })
      continue
    }
    const percent = Math.round(value * 1000) / 10
    findings.push({
      severity: value < 0.9 ? 'critical' : value < 0.99 ? 'warning' : 'ok',
      message: `${label} cache hit ratio is ${percent}%${value < 0.99 ? ': reads go to disk often — more memory (shared_buffers) or better indexes would help' : ''}.`,
      hitRatioPercent: percent,
    })
  }
  return findings
}

// ── get-top-queries ─────────────────────────────────────────────────────────

export const TOP_QUERY_SORTS = ['total_time', 'mean_time', 'resources'] as const
export type TopQuerySort = typeof TOP_QUERY_SORTS[number]

export type TopQuery = {
  query: string
  calls: number
  totalMs: number
  meanMs: number
  rows: number
  sharedBlocksHit: number
  sharedBlocksRead: number
  tempBlocks: number
}

export type TopQueriesResult =
  | { available: true, queries: TopQuery[], truncatedValues: number }
  | { available: false, reason: string }

const SETUP_STEPS = 'Enable it with `shared_preload_libraries = \'pg_stat_statements\'` in postgresql.conf (a restart), '
  + 'then `CREATE EXTENSION pg_stat_statements;` in this database. Managed services (RDS, Cloud SQL, Neon, Supabase) '
  + 'have it available; seeing other roles\' queries needs the pg_read_all_stats role.'

export async function pgTopQueries(
  instance: Pick<AppInstance, 'id' | 'dsn'>,
  scope: McpScope,
  options: { sortBy: TopQuerySort, limit: number, fullValues: boolean },
): Promise<TopQueriesResult> {
  // Fail closed, whatever the registration gate did: query text spans every table.
  if (!scope.allTables) {
    throw createError({ statusCode: 403, message: 'get-top-queries is only for tokens that reach every table: query statistics name tables outside this token\'s scope.' })
  }
  return await readOnly(instance, async (tx) => {
    const [ext] = await tx<{ schema: string }[]>`
      SELECT n.nspname AS schema FROM pg_catalog.pg_extension e
      JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace
      WHERE e.extname = 'pg_stat_statements'`
    if (!ext) return { available: false, reason: `pg_stat_statements is not installed in this database. ${SETUP_STEPS}` }

    const [{ version } = { version: 0 }] = await tx<{ version: number }[]>`SELECT current_setting('server_version_num')::int AS version`
    // An identifier escaped by the driver, from the catalog — never from the caller.
    const view = tx(ext.schema)
    // A fixed fragment per allowed sort: the caller picks one of three, never SQL.
    const order = options.sortBy === 'total_time'
      ? tx`ORDER BY total_ms DESC`
      : options.sortBy === 'mean_time'
        ? tx`ORDER BY mean_ms DESC`
        : tx`ORDER BY (shared_blks_hit + shared_blks_read + temp_blks_read + temp_blks_written) DESC`

    type Row = { query: string | null, calls: string, total_ms: number, mean_ms: number, rows: string, hit: string, read: string, temp: string }
    // PG 13 renamed total_time/mean_time to *_exec_time: a fixed name either way, never the caller's.
    const [total, mean] = version >= 130000 ? ['total_exec_time', 'mean_exec_time'] : ['total_time', 'mean_time']
    let rows: Row[]
    try {
      rows = await tx<Row[]>`
        SELECT query, calls::text, ${tx(total)} AS total_ms, ${tx(mean)} AS mean_ms, rows::text,
               shared_blks_hit::text AS hit, shared_blks_read::text AS read,
               (temp_blks_read + temp_blks_written)::text AS temp
        FROM ${view}.pg_stat_statements
        WHERE dbid = (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database())
        ${order}
        LIMIT ${options.limit}`
    }
    catch (error) {
      // 55000: the library is not preloaded, so the view cannot answer.
      if ((error as { code?: string }).code === '55000') {
        return { available: false, reason: `pg_stat_statements is installed but not loaded. ${SETUP_STEPS}` }
      }
      throw error
    }

    let truncatedValues = 0
    const queries = rows.map((row) => {
      // Clipped like a run-query cell (db-rows.ts), so both read alike.
      const text = serialiseCell(row.query ?? '<insufficient privilege>', { binaryLabel: 'bytea', fullValues: options.fullValues })
      if (text.truncated) truncatedValues++
      return {
        query: text.value as string,
        calls: Number(row.calls),
        totalMs: Math.round(Number(row.total_ms) * 10) / 10,
        meanMs: Math.round(Number(row.mean_ms) * 100) / 100,
        rows: Number(row.rows),
        sharedBlocksHit: Number(row.hit),
        sharedBlocksRead: Number(row.read),
        tempBlocks: Number(row.temp),
      }
    })
    return { available: true, queries, truncatedValues }
  })
}
