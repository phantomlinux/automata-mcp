import { z } from 'zod'

/**
 * Diagnose tool (#299): the costliest statements in this database from
 * `pg_stat_statements`, by total time, mean time or blocks touched.
 *
 * **All-tables tokens only** (`allTablesOnly`, and again in `pgTopQueries`):
 * the view holds normalised SQL for every table the application touches, which
 * no per-table filter can be trusted to cut for a scoped token. Limited to the
 * connected database (`dbid`). A missing or unloaded extension answers
 * `available: false` with setup steps, not an error.
 */
export default defineKindTool({
  name: 'get-top-queries',
  kind: ['postgres'],
  category: 'diagnose',
  summary: 'Lists the slowest or busiest queries the database has run.',
  group: 'sql',
  allTablesOnly: true,
  title: 'Find the slowest queries',
  description:
    'List the statements that cost this database the most, from pg_stat_statements: by `total_time` (where the '
    + 'server spends its time overall), `mean_time` (slowest per call) or `resources` (blocks read and written). '
    + 'Each entry is the normalised query text with $1-style placeholders, its call count, total and mean time in ms, '
    + 'rows and block counts, since statistics were last reset. When the extension is not set up the answer says '
    + 'so with the steps to enable it. Query text from other roles reads <insufficient privilege> unless the '
    + 'connecting role has pg_read_all_stats.',
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  inputSchema: {
    sortBy: z.enum(TOP_QUERY_SORTS).default('resources').describe('What "costliest" means'),
    limit: z.number().int().min(1).max(50).default(10).describe('How many statements to return'),
    fullValues: z.boolean().default(false).describe('Return query text whole instead of clipped at 2000 characters'),
  },
  handler: async ({ sortBy, limit, fullValues }) => {
    const { instance, scope } = useMcpAuth()
    const result = await sqlTopQueries(instance, scope, { sortBy, limit, fullValues })
    if (!result.available) return result
    return {
      ...result,
      sortBy,
      ...(result.truncatedValues > 0 && {
        truncatedValuesNote: 'Some query text was clipped at 2000 characters. Pass fullValues: true to get it whole.',
      }),
    }
  },
})
