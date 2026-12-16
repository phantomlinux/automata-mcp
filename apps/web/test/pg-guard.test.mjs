// Checks for the builtin-function gate in server/utils/pg-guard.ts: builtins
// that read whole tables, or run SQL text, inside the function, so the plan
// names no relation and the table scope check has nothing to refuse.
//
//   pnpm test:pg-guard
//
// Node loads the .ts modules directly (type stripping, Node >= 22.18). pg-guard
// imports only types and ./sql-refs.ts; `createError` (a Nitro auto-import) is
// reached only on a refusal path these checks do not take.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { assertNoSessionText, reachesOutside, readPlan } from '../server/utils/pg-guard.ts'
import { sqlRefs } from '../server/utils/sql-refs.ts'

const functionNamesInText = sql => sqlRefs(sql).calls
const statementRefs = sqlRefs

// Every pg_catalog function in the SQL/XML export family on PostgreSQL 16,
// read from pg_proc. Each reads a table, schema, database or query result.
const XML_EXPORTS = [
  'table_to_xml', 'table_to_xml_and_xmlschema', 'table_to_xmlschema',
  'schema_to_xml', 'schema_to_xml_and_xmlschema', 'schema_to_xmlschema',
  'database_to_xml', 'database_to_xml_and_xmlschema', 'database_to_xmlschema',
  'query_to_xml', 'query_to_xml_and_xmlschema', 'query_to_xmlschema',
  'cursor_to_xml', 'cursor_to_xmlschema',
]

test('every SQL/XML export function is refused', () => {
  for (const name of XML_EXPORTS) assert.equal(reachesOutside(name), true, name)
})

test('builtins that run the SQL text they are given are refused', () => {
  for (const name of ['ts_stat', 'ts_rewrite', 'query_to_xml', 'dblink']) {
    assert.equal(reachesOutside(name), true, name)
  }
})

test('ordinary builtins stay allowed', () => {
  // nextval appears in the plan of any INSERT into a serial column (its
  // default), so refusing it would refuse ordinary writes.
  const ordinary = [
    'count', 'lower', 'to_tsvector', 'jsonb_build_object', 'xmlelement',
    'xmlagg', 'pg_relation_size', 'nextval', 'now', 'coalesce',
  ]
  for (const name of ordinary) assert.equal(reachesOutside(name), false, name)
})

test('the text gate names the call in every unquoted spelling', () => {
  for (const sql of [
    "SELECT table_to_xml('public.users'::regclass, true, false, '')",
    "SELECT pg_catalog.table_to_xml('public.users'::regclass, true, false, '')",
    "select TABLE_TO_XML ('public.users', true, false, '')",
    "SELECT * FROM ts_stat('SELECT to_tsvector(body) FROM public.secret')",
  ]) {
    const names = functionNamesInText(sql)
    assert.ok(names.some(reachesOutside), sql)
  }
})

test('a quoted call is caught in the text and in the plan', () => {
  // EXPLAIN (FORMAT JSON, VERBOSE) of
  //   SELECT "table_to_xml"('public.users'::regclass, true, false, '')
  // The table is a regclass constant, not a scan: no relation in the plan.
  const sql = `SELECT "table_to_xml"('public.users'::regclass, true, false, '')`
  assert.equal(functionNamesInText(sql).some(reachesOutside), true)

  const facts = readPlan([{
    Plan: {
      'Node Type': 'Result',
      'Output': [`table_to_xml('users'::regclass, true, false, ''::text)`],
    },
  }])
  assert.deepEqual(facts.relations, [])
  assert.ok(facts.refs.calls.some(reachesOutside))
})

test('a pg_catalog-qualified call in the plan is caught', () => {
  // A same-named function earlier on search_path makes EXPLAIN print the
  // builtin qualified; the statement may have quoted it past the text gate.
  const sql = `SELECT "pg_catalog"."table_to_xml"('public.users'::regclass, true, false, '')`
  assert.equal(functionNamesInText(sql).some(reachesOutside), true)

  const facts = readPlan([{
    Plan: {
      'Node Type': 'Result',
      'Output': [`pg_catalog.table_to_xml('users'::regclass, true, false, ''::text)`],
    },
  }])
  assert.ok(facts.refs.calls.includes('table_to_xml'))
})

test('ts_stat as a Function Scan is caught in the plan', () => {
  const facts = readPlan([{
    Plan: {
      'Node Type': 'Function Scan',
      'Function Name': 'ts_stat',
      'Schema': 'pg_catalog',
      'Function Call': `ts_stat('SELECT to_tsvector(body) FROM public.secret'::text)`,
      'Output': ['word', 'ndoc', 'nentry'],
    },
  }])
  assert.ok(facts.refs.calls.includes('ts_stat'))
  assert.ok(facts.refs.calls.some(reachesOutside))
})

// ---- Tokenizer: every spelling PostgreSQL accepts for a call, operator or cast.

const calls = sql => sqlRefs(sql).calls

test('quoted and schema-qualified quoted calls are collected', () => {
  assert.deepEqual(calls('SELECT "peek"(1)'), ['peek'])
  assert.deepEqual(calls('SELECT zz."peek"(1)'), ['peek'])
  assert.deepEqual(calls('SELECT "zz"."peek" (1)'), ['peek'])
})

test('a quoted mixed-case name keeps its case; an unquoted one folds', () => {
  assert.deepEqual(calls('SELECT "Peek"()'), ['Peek'])
  assert.deepEqual(calls('SELECT PEEK()'), ['peek'])
})

test('a comment between the name and the parenthesis does not hide the call', () => {
  assert.deepEqual(calls('SELECT peek/**/(1)'), ['peek'])
  assert.deepEqual(calls('SELECT peek /* a /* nested */ comment */ (1)'), ['peek'])
  assert.deepEqual(calls('SELECT peek -- line comment\n(1)'), ['peek'])
})

test('names inside strings, dollar quotes and comments are not calls', () => {
  assert.deepEqual(calls("SELECT 'peek(1)', E'it\\'s peek(1)', $$peek(1)$$, $q$peek(1)$q$ -- peek(1)"), [])
  assert.deepEqual(calls('SELECT 1 /* peek(1) */'), [])
})

test('a Unicode-escaped identifier is decoded, and UESCAPE is opaque', () => {
  assert.deepEqual(calls('SELECT U&"\\0070eek"(1)'), ['peek'])
  assert.match(statementRefs('SELECT U&"!0070eek" UESCAPE \'!\' (1)').opaque, /UESCAPE/)
})

test('operators are collected, including OPERATOR(schema.op)', () => {
  assert.deepEqual(statementRefs('SELECT 1 === 2').operators, ['==='])
  assert.ok(statementRefs('SELECT 1 OPERATOR(zz.===) 2').operators.includes('==='))
  // A comment start ends an operator; "--" is not one.
  assert.deepEqual(statementRefs('SELECT 1 +-- c\n 2').operators, ['+'])
})

test('cast target type names are collected as identifiers', () => {
  assert.ok(statementRefs('SELECT 1::mytype').identifiers.includes('mytype'))
  assert.ok(statementRefs('SELECT CAST(1 AS "MyType")').identifiers.includes('MyType'))
})

test('the plan side: a dotted user call in Output is collected', () => {
  // EXPLAIN VERBOSE prints a VOLATILE call outside search_path as zz.peek(1).
  const facts = readPlan([{ Plan: { 'Node Type': 'Result', 'Output': ['zz.peek(1)'] } }])
  assert.ok(facts.refs.calls.includes('peek'))
  const quoted = readPlan([{ Plan: { 'Node Type': 'Result', 'Output': ['zz."Peek"(1)'] } }])
  assert.ok(quoted.refs.calls.includes('Peek'))
})

test('keywords followed by a parenthesis are not calls', () => {
  assert.deepEqual(calls('SELECT * FROM t WHERE a IN (1) AND EXISTS (SELECT 1) AND CAST(x AS int) = 1'), [])
})

// ---- GHSA-pwq5-c3xr-hvrw: text PostgreSQL runs as a call must never be read as
// a comment or a string.

/** The gate sees the call, or refuses the statement outright. */
const gated = (sql, name) => Boolean(sqlRefs(sql).opaque) || calls(sql).includes(name)

test('a call PostgreSQL runs is never skipped as a comment or a string', () => {
  for (const [sql, name] of [
    ['SELECT 1 --\r, peek(1)', 'peek'],
    ["SELECT E'a'\n'x\\'', peek(1), '1'", 'peek'],
    ["SELECT E'a' -- c\n'x\\'', peek(1), '1'", 'peek'],
    ["SELECT $é$ ' $é$, peek(1), '1'", 'peek'],
    ['SELECT * FROM allowed LIMIT --\r(peekv(1))::int', 'peekv'],
    ['SELECT * FROM allowed TABLESAMPLE BERNOULLI (--\r(peekv(1))::float4)', 'peekv'],
    ["INSERT INTO allowed(id,v) VALUES (1,'z') ON CONFLICT (id) DO UPDATE SET v = --\rpeekv(1)\nWHERE allowed.id = 1 RETURNING v", 'peekv'],
    // A no-break space starts an identifier, so `$x$` here is part of a name.
    ['SELECT 1 AS  $x$, peek(1)', 'peek'],
    ['SELECT 1a$x$, peek(1)', 'peek'],
  ]) assert.ok(gated(sql, name), JSON.stringify(sql))
})

test('a line comment ends at CR LF, and the next line is read', () => {
  const refs = sqlRefs('SELECT id -- c\r\n, peek(1)\r\nFROM t')
  assert.equal(refs.opaque, undefined)
  assert.deepEqual(refs.calls, ['peek'])
})

test('ordinary text in the same shapes is not refused', () => {
  for (const sql of [
    'SELECT id\r\nFROM t\r\nWHERE id = 1',
    "SELECT v FROM t WHERE v <> 'a\r\nb' AND v <> E'\\r\\n' AND w = 'x'",
    "SELECT 'a'\n'b'",
    'SELECT id AS größe, v AS 数量 FROM t',
    'SELECT 1.5e3, .5, 1., 0x1F, 1_000, a[1:2], $1::int FROM t LIMIT 10',
  ]) {
    assert.equal(sqlRefs(sql).opaque, undefined, JSON.stringify(sql))
    assert.deepEqual(calls(sql), [], JSON.stringify(sql))
  }
})

test('a name is looked up as PostgreSQL stores it', () => {
  // Cut to 63 bytes, never inside a character.
  const stored = 'p'.repeat(63)
  assert.ok(calls(`SELECT ${stored}ppp(1)`).includes(stored))
  assert.ok(calls(`SELECT "${'é'.repeat(40)}"(1)`).includes('é'.repeat(31)))
  // A single-byte database folds non-ASCII letters too; a quoted name never folds.
  assert.deepEqual(calls('SELECT É(1)'), ['É', 'é'])
  assert.deepEqual(calls('SELECT "É"(1)'), ['É'])
  // The lexer turns != into <>, the only one of the two in pg_operator.
  assert.ok(sqlRefs('SELECT 1 != 2').operators.includes('<>'))
})

test('a keyword that can name a function is collected as a call', () => {
  for (const name of ['filter', 'over', 'within', 'by', 'operator', 'like', 'ilike', 'is', 'join']) {
    assert.deepEqual(calls(`SELECT ${name}(1)`), [name])
  }
  assert.deepEqual(calls('SELECT public.any(1)'), ['any'])
  assert.deepEqual(calls('SELECT count(*) FILTER (WHERE id > 1) FROM t'), ['count'])
})

test('a call in TABLESAMPLE or a window run condition is read from the plan', () => {
  for (const node of [
    { 'Node Type': 'Sample Scan', 'Sampling Parameters': ["(zz.peek(1))::real"] },
    { 'Node Type': 'WindowAgg', 'Run Condition': '(row_number() OVER (?) <= zz.peek(1))' },
  ]) assert.ok(readPlan([{ Plan: node }]).refs.calls.includes('peek'), node['Node Type'])
})

// ---- x.name is name(x) when x has no such column (GHSA-fqc7-wcg2-xrjw).

const fields = sql => sqlRefs(sql).attributes

test('a field of an expression may be any one-argument function', () => {
  for (const sql of [
    "SELECT ('(1,x)'::allowed).peek",
    'SELECT (ROW(1)::allowed)."peek"',
    'SELECT (1).peek',
    'SELECT (ARRAY[1])[1].peek',
    'SELECT (a).b.peek FROM a',
    // An alias of a function in FROM is the function's plain value.
    'SELECT g.peek FROM abs(1) g',
    'SELECT g.peek FROM pg_catalog.abs(1) AS "g"',
    'SELECT abs.peek FROM abs(1)',
    'SELECT g.peek FROM ROWS FROM (abs(1)) AS g',
    'SELECT g.peek FROM CAST(1 AS int) g',
    'SELECT d.peek FROM current_date AS d',
  ]) assert.ok(fields(sql).ofValue.includes('peek'), sql)
})

test('a field of a row alias is kept apart, so a column beside a same-named function works', () => {
  for (const sql of [
    'SELECT p.is_admin FROM profiles p',
    'SELECT p.is_admin FROM (SELECT * FROM profiles) AS p',
    'SELECT p.is_admin FROM t, LATERAL (SELECT 1) p',
    'WITH p(id, is_admin) AS (SELECT 1, true) SELECT p.is_admin FROM p',
    'INSERT INTO p(id) VALUES (1) ON CONFLICT (id) DO UPDATE SET id = 2 WHERE p.is_admin',
  ]) assert.deepEqual(fields(sql), { ofRow: ['is_admin'], ofValue: [] }, sql)
})

test('a relation name is not a field, whatever the statement calls its aliases', () => {
  for (const sql of [
    'SELECT 1 FROM public.orders JOIN public.orders o ON true',
    'SELECT (SELECT 1 FROM public.orders)',
    'UPDATE public.orders SET id = 1',
    'DELETE FROM public.orders USING public.orders o',
    'INSERT INTO public.orders SELECT 1',
  ]) assert.deepEqual(fields(sql), { ofRow: [], ofValue: [] }, sql)

  for (const sql of [
    'SELECT (SELECT 1 LIMIT public.orders) FROM allowed AS public',
    'SELECT a IS DISTINCT FROM public.orders FROM allowed AS public',
    "SELECT substring('x' FROM public.orders) FROM allowed AS public",
  ]) assert.deepEqual(fields(sql).ofRow, ['orders'], sql)
})

test('the plan never adds fields: what it prints after a dot is a real column', () => {
  const facts = readPlan([{ Plan: { 'Node Type': 'Seq Scan', 'Output': ['a.peek', '(a.b).peek'] } }])
  assert.deepEqual(facts.refs.attributes, { ofRow: [], ofValue: [] })
})

// ---- Keywords that call an operator without writing it.

test('a keyword adds the operators PostgreSQL looks up for it', () => {
  for (const [sql, operator] of [
    ['1 IN (2)', '='], ['1 NOT IN (2)', '<>'],
    ['1 BETWEEN 0 AND 2', '>='], ['1 BETWEEN 0 AND 2', '<='],
    ['1 NOT BETWEEN 0 AND 2', '<'], ['1 NOT BETWEEN 0 AND 2', '>'],
    ['a LIKE b', '~~'], ['a NOT LIKE b', '!~~'],
    ['a ILIKE b', '~~*'], ['a NOT ILIKE b', '!~~*'],
    ['a SIMILAR TO b', '~'], ['a NOT SIMILAR TO b', '!~'],
    ['1 IS DISTINCT FROM 2', '='], ['NULLIF(1, 2)', '='],
    ['CASE 1 WHEN 2 THEN 3 END', '='],
  ]) assert.ok(sqlRefs(`SELECT ${sql}`).operators.includes(operator), sql)
  assert.deepEqual(sqlRefs('SELECT "in"').operators, [])
})

test("other sessions' query text is refused from the statement alone", () => {
  // LIMIT is not in the plan, and planning evaluates it.
  globalThis.createError = options => Object.assign(new Error(options.message), options)
  const scoped = { allTables: false, tableNames: ['public.allowed'] }
  for (const sql of [
    'SELECT 1 LIMIT pg_stat_get_backend_activity(1)::int',
    'SELECT 1 LIMIT (1).pg_stat_get_backend_activity::int',
  ]) {
    assert.throws(() => assertNoSessionText(sqlRefs(sql), scoped), { statusCode: 403 }, sql)
    assert.doesNotThrow(() => assertNoSessionText(sqlRefs(sql), { ...scoped, allTables: true }))
  }
})

// ---- Large objects (GHSA-cv5g-66f8-v5qf) and domain checks (GHSA-9wcj-r4mv-v8h3).

test('every large-object builtin is refused, and its lookalikes are not', () => {
  // Read from pg_proc on PostgreSQL 16 and 17.
  for (const name of [
    'lo_close', 'lo_creat', 'lo_create', 'lo_export', 'lo_from_bytea', 'lo_get',
    'lo_import', 'lo_lseek', 'lo_lseek64', 'lo_open', 'lo_put', 'lo_tell',
    'lo_tell64', 'lo_truncate', 'lo_truncate64', 'lo_unlink', 'loread', 'lowrite',
  ]) assert.equal(reachesOutside(name), true, name)
  for (const name of ['log', 'log10', 'lower', 'lower_inc', 'lower_inf']) assert.equal(reachesOutside(name), false, name)
})

const types = sql => sqlRefs(sql).types

test('a type is collected wherever a value is converted to it', () => {
  for (const sql of [
    "SELECT 'x'::email", `SELECT 'x'::public."email"`, "SELECT '{x}'::email[]",
    "SELECT CAST('x' AS email)", "SELECT CAST((SELECT 'x' AS y) AS public.email)",
    "SELECT email 'x'", "SELECT public.email E'x'", 'SELECT email $$x$$', "SELECT email /* c */ U&'x'",
    "SELECT json_value('{}', '$.a' RETURNING email)",
  ]) assert.ok(types(sql).includes('email'), sql)
  // These two are calls and fields, which the gate also reads as conversions.
  assert.ok(calls("SELECT email('x')").includes('email'))
  assert.ok(fields("SELECT ('x').email").ofValue.includes('email'))
})

test('a column named like a domain is not a conversion to it', () => {
  for (const sql of [
    "SELECT email, u.email AS email FROM users u WHERE email = 'x' AND u.email IN ('a') ORDER BY email",
    "UPDATE users SET email = 'x' WHERE id = 1 RETURNING email",
    "SELECT email::text, CAST(email AS text) AS email FROM users",
    "SELECT json_build_object('email', email) FROM users",
  ]) assert.ok(!types(sql).includes('email'), sql)
})
