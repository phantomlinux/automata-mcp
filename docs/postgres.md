# Database connections

A user pastes a PostgreSQL connection string; nothing is provisioned. The DSN is
proved by connecting *before* the row is written, so a typo is a failed create
rather than a connection that fails every later tool call. **Change connection
string** on the dashboard is checked the same way, and does not invalidate
tokens: they name the connection, not the credential, so rotating a password
never means reissuing them.

**Give it a role that can do only what you need.** A connector token can be
scoped to specific tables, and every statement is checked against the query plan
before a row is read — but that keeps a *model* inside the tables you chose, and
it is not a boundary against a determined caller holding a leaked token. Three
things it cannot see: what a database trigger does, what a user-defined
function's body reads (which is why calls outside `pg_catalog` are refused
outright), and anything at all if the role is a superuser. The connection's
dashboard shows a notice when the role is a superuser, bypasses row-level
security, or can read server files (`pg_read_server_files`), checked again on
every health check, and `get-database-info` reports `superuser`. The boundary is
the role:

```sql
CREATE ROLE claude_reader LOGIN PASSWORD 'change-me';
GRANT CONNECT ON DATABASE mydb TO claude_reader;
GRANT USAGE ON SCHEMA public TO claude_reader;
GRANT SELECT ON public.customers, public.invoices TO claude_reader;
```

Then use `postgres://claude_reader:change-me@host:5432/mydb` as the connection
string. For a token that should also write, grant the specific
`INSERT`/`UPDATE`/`DELETE` you intend and tick the write action when minting it —
it is off by default.

What the checks do enforce, on every statement:

- **One statement.** Sent over the extended protocol, where Postgres itself
  refuses anything after a `;`.
- **Only tables in scope.** Read off `EXPLAIN (FORMAT JSON, VERBOSE)` — never
  `EXPLAIN ANALYZE`, which would execute it — inside the same transaction as the
  statement, so a view cannot be repointed between the check and the run.
  System catalogs stay readable (they describe schema), except the few that
  hold data: a token scoped to specific tables cannot read column statistics
  (`pg_stats`, `pg_stats_ext`), large objects, user mappings or
  `pg_stat_activity`'s query text.
- **No functions that reach outside the query.** Calls are resolved against
  `pg_proc` from both the statement text and the plan, read by a SQL tokenizer
  (quoted, mixed-case and commented spellings included). Operators and casts
  backed by a user-defined SQL or PL function are refused the same way, and so is
  `row.name` where Postgres could run it as `name(row)`: if `name` is a column,
  write it without the table name in front. Anything outside
  `pg_catalog`, anything `SECURITY DEFINER`, and builtins that reach outside the
  query are refused: `pg_read_file`, `dblink`, `pg_sleep`, every large-object
  function (`lo_get`, `lo_open`, `lo_unlink`, …), the
  whole SQL/XML export family (`table_to_xml`, `schema_to_xml`, `query_to_xml`,
  …) and `ts_stat` / `ts_rewrite`, which read tables or run SQL text inside the
  function where the plan cannot see it. The text is
  scanned *before* `EXPLAIN` because Postgres folds an `IMMUTABLE` function with
  constant arguments during planning, leaving only its result in the plan.
- **No conversions to a domain that runs a user-defined function.** If a
  domain's `CHECK` calls a SQL or PL function, `'x'::that_domain` is refused, and
  so is converting to a type that contains it. Reading, filtering on and writing
  a column of that domain works as usual.
- **Writes only through `run-statement`**, and only `INSERT`/`UPDATE`/`DELETE`/
  `MERGE`. DDL, `TRUNCATE`, `COPY` and `CREATE TABLE AS` are refused, and
  `run-query` runs in a read-only transaction.
- **Bounded writes.** A statement that would change more rows than its `maxRows`
  is rolled back whole, and an `UPDATE` or `DELETE` with no `WHERE` needs
  `allowWholeTable: true`.
- **Plans without running, by default.** `run-query` with `explain: true`
  returns the plan it would run instead of the rows, after the same checks. The
  model sends a query, not `EXPLAIN` text; the server adds its own `EXPLAIN`
  options, so nothing is executed and the server's settings are not disclosed.
  A plan names only tables that passed the scope check. Only `explain-analyze`
  runs one (see [Diagnostics](#diagnostics)), and only for a token it was
  ticked on.
- **Bounded time.** `run-query` takes `timeoutMs`, 10 s by default and at most
  120 s; `run-statement` 15 s by default and at most 60 s. A read that times out
  answers 504 and points at `explain: true`. When the client disconnects before
  the answer, the running query is cancelled on the server, so a query the model
  gave up on does not keep holding one of the connection's few pool slots.
- **Bounded results.** Rows are fetched in batches against an 8 MiB budget, and a
  write's `RETURNING` rows are checked the same way; past it the call answers 413
  and a write is rolled back. Any single server response over 16 MiB drops the
  connection before it is buffered. Cells are clipped at 2000 characters unless
  `fullValues: true`.

## Diagnostics

Three tools help find why a database is slow. None changes anything.

- **`analyze-db-health`** runs fixed checks and gives each finding a severity:
  invalid indexes (critical), duplicate and never-used indexes, transaction-id
  wraparound age, sequences close to their maximum (where inserts would start
  failing) and the buffer cache hit ratio. Per-table findings cover only the
  tables the token reaches, partitions included; the cache ratio and wraparound
  age are database-wide numbers. "Never used" counts scans since statistics
  were last reset (`statsSince`) on this server, not on replicas — an index
  only a replica uses reads as unused here.
- **`get-top-queries`** lists the statements taking the most time, from the
  `pg_stat_statements` extension, by total time, mean time or overall
  resources. It covers every statement anyone ran on the database, whatever
  tables they touch, so a token scoped to selected tables is never offered it
  (and the server refuses it again if asked). Without the extension it answers
  with the steps to install it: add `pg_stat_statements` to
  `shared_preload_libraries` (a restart), then `CREATE EXTENSION
  pg_stat_statements;` in this database. A role that is not a superuser sees
  other roles' query text only with `GRANT pg_read_all_stats TO claude_reader;`
  — otherwise those rows read `<insufficient privilege>`.
- **`explain-analyze`** is opt-in: never included in *Everything* or ticked by a
  preset. It **runs** the read query — `EXPLAIN (ANALYZE, BUFFERS)` over the same
  cursor `run-query` uses, after the same checks, writes refused — and returns
  the plan with real timings, row counts and buffer use. It costs what the
  query costs and holds the same locks while it runs, so tick it only where
  load matters less than the answer. Timeout 10 s by default, 0.5–30 s; it is
  cancelled on the server if the client disconnects. `run-query` with
  `explain: true` gives the plan without running anything.

**Outbound host guard.** A connection string is an address a user chose, so by
default this server refuses one that resolves to a private or loopback address:
without that, `postgres://…@postgres:5432/evolution` pasted into the form reaches
this deployment's own database, which holds every user's messages. Set
`NUXT_ALLOW_PRIVATE_TARGETS=true` for local development and single-tenant
self-hosting — `.env.example` sets it; the app defaults to off — and leave it off
for anything shared. Independently of that setting, a target resolving to this
deployment's own database (`NUXT_DATABASE_URL`), Evolution, Evolution database
(`NUXT_EVOLUTION_DATABASE_URL`), Telegram bridge (`NUXT_TELEGRAM_URL`) or
Telegram bridge database (`NUXT_TELEGRAM_DATABASE_URL`) is always refused.

The guard runs whenever a connection is opened, not only when it is saved, so
turning the setting off stops existing connections to private addresses. The
approved address — IPv4 or IPv6 — is pinned, so the driver cannot resolve the name
to somewhere else afterwards. A connection string must name exactly one host, so
one listing several (`host1,host2`) is refused, and an `@` or `#` in the user
name or password must be percent-encoded (`%40`, `%23`).

**Supabase: use the Session pooler connection string.** In the Supabase
dashboard, open **Connect** and copy the **Session pooler** string, which looks
like `postgresql://postgres.<ref>:<password>@aws-0-<region>.pooler.supabase.com:5432/postgres`.
Don't use the direct one (`db.<ref>.supabase.co`). Supabase's direct hosts resolve
only to IPv6, and a deployment with no outbound IPv6 can't reach them: Railway
has none, so there the connection fails with `ENETUNREACH`. The create form
warns when you paste a direct host, and the error names the pooler, but neither
refuses it, since a server with IPv6 connects fine.

- **Session pooler, not Transaction pooler** (port 6543). Session mode gives each
  connection its own server session, the way a direct connection does, which is
  what `run-query`'s cursors and per-transaction settings are written against.
  The Transaction pooler hasn't been tested with this app.
- **The pooler's user name carries the project ref.** It's `postgres.<ref>`, not
  `postgres`. A role of your own, like `claude_reader` above, is written
  `claude_reader.<ref>` the same way.
- **Or keep the direct host** by buying Supabase's IPv4 add-on, which gives it
  an IPv4 address.
