import { z } from 'zod'

/**
 * Diagnose tool (#297): fixed health checks against the catalogs and
 * statistics views — indexes (invalid, duplicate, unused), transaction-id
 * wraparound, sequences near their limit, cache hit ratio. The model picks
 * checks, never SQL; findings name only tables in the token's scope (see
 * pg-health.ts). Read-only, cheap catalog queries under a 10 s timeout.
 */
export default defineKindTool({
  name: 'analyze-db-health',
  kind: ['postgres'],
  category: 'diagnose',
  summary: 'Checks for invalid or unused indexes, wraparound risk, full sequences and cache hit rate.',
  group: 'sql',
  title: 'Check database health',
  description:
    'Run fixed health checks on this database and report findings with a severity (ok, warning, critical): '
    + '`indexes` (invalid, duplicate and never-used indexes), `wraparound` (transaction-id age of the database and '
    + 'its oldest tables), `sequences` (sequences close to their maximum, where inserts would start failing) and '
    + '`cache` (buffer cache hit ratio). Per-table findings cover only the tables this token can reach. "Unused" '
    + 'counts scans since statistics were last reset (`statsSince`) on this server only, not on replicas. A check '
    + 'the connecting role lacks privileges for is reported as unavailable rather than failing the others.',
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  inputSchema: {
    checks: z.array(z.enum(HEALTH_CHECKS)).min(1).max(HEALTH_CHECKS.length).optional()
      .describe('Which checks to run; all of them when omitted'),
  },
  handler: async ({ checks }) => {
    const { instance, scope } = useMcpAuth()
    const chosen = checks?.length ? [...new Set(checks)] : [...HEALTH_CHECKS]
    const { statsSince, results } = await sqlHealth(instance, scope, chosen)
    const worst = results.flatMap(r => r.status === 'done' ? r.findings.map(f => f.severity) : [])
    return {
      summary: worst.includes('critical') ? 'critical' : worst.includes('warning') ? 'warning' : 'ok',
      ...(statsSince && { statsSince }),
      checks: results,
      ...(!scope.allTables && { scopedToAllowlist: true }),
    }
  },
})
