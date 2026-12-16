/**
 * Which functions, operators and type names a piece of SQL mentions, read by a
 * tokenizer that follows PostgreSQL's lexical rules — not by regex over raw
 * text. No imports, so test/pg-guard.test.mjs loads it in plain Node.
 * pg-guard.ts resolves what this returns against the catalog.
 *
 * Why a tokenizer: the function gate is the only thing between a scoped token
 * and a user-defined function that reads any table (the plan names no relation
 * for a call, and folds an IMMUTABLE one away entirely). Regexes missed every
 * spelling PostgreSQL accepts beyond `name(`: a quoted name (`"peek"(`,
 * `zz."peek"(`), a mixed-case one (`"Peek"(` — folding it found no function), a
 * comment before the parenthesis (`peek/**\/(`), an operator backed by a
 * function (`1 === 2`), a cast backed by one (`1::mytype`).
 *
 * Rules easy to undo:
 *
 * - **Names keep their exact case when quoted, fold to lower case when not** —
 *   PostgreSQL's own rule, and `pg_proc` stores the exact name.
 * - **Strings, dollar quotes and comments are skipped, never scanned.** A
 *   function name inside a string literal is not a call (a function that runs
 *   its text, like `query_to_xml`, is refused by name instead).
 * - **Over-collecting is free; missing is the bug.** Everything an identifier
 *   could be goes back; a name resolving to nothing in the catalog is dropped.
 * - **Where a token ends is PostgreSQL's decision, copied exactly or refused.**
 *   One boundary read differently puts the two readers in opposite quote states,
 *   and a live call is then skipped as the inside of a string or comment
 *   (GHSA-pwq5-c3xr-hvrw). So: whitespace is PostgreSQL's six characters, never
 *   `\s` (a no-break space is an identifier character there); a line comment ends
 *   at `\r` as well as `\n`; a dollar-quote tag may hold non-ASCII letters.
 * - **`x.name` is a call too**: PostgreSQL runs `name(x)` when `x` has no such
 *   column. `attributes` carries those names; see `attributeRefs`.
 * - **Keywords call operators** (`1 IN (2)` is `=`), so `KEYWORD_OPERATORS` adds
 *   the symbols PostgreSQL's grammar puts in their place.
 * - **`opaque` is for what is not worth copying**; the caller refuses the
 *   statement. `U&"…" UESCAPE` (the escape character is the statement's choice),
 *   a lone `\r`, an `E'…'` string continued on the next line (the continuation
 *   keeps E-string escapes), and letters glued to a number (`1a$x$` is `1` and
 *   `a$x$` before PostgreSQL 15, an error since).
 * - **Plain `'…'` strings are read with `standard_conforming_strings = on`**,
 *   which `pg-run.ts` pins in the guarded transaction. Off, `\'` would not end
 *   one and everything above is void.
 */

export interface SqlRefs {
  /** Called function names (`name(`, `schema.name(`). */
  calls: string[]
  /** Names written as a field (`x.name`) that PostgreSQL may run as `name(x)`. */
  attributes: {
    /** The thing before the dot is a table, subquery or alias, so a row. */
    ofRow: string[]
    /** It may be any value at all: `(expr).name`, `(1).name`. */
    ofValue: string[]
  }
  /** Operator symbols, including the one inside `OPERATOR(schema.op)` and those keywords stand for. */
  operators: string[]
  /** Every identifier, for matching type names a cast may name. */
  identifiers: string[]
  /** Names written where a value is converted to a type: see `typeRefs`. */
  types: string[]
  /** Set when the text holds a construct this reader will not interpret: what it is and what to write instead. Refuse the statement. */
  opaque?: string
}

type Token =
  | { kind: 'ident', value: string, quoted: boolean }
  | { kind: 'op', value: string }
  | { kind: 'punct', value: string }
  /** A string literal of any form. Its content is never looked at. */
  | { kind: 'string' }

const OP_CHARS = '+-*/<>=~!@#%^&|`?'
/** Characters that let a multi-character operator end in `+` or `-` (PostgreSQL's lexer rule). */
const OP_TAIL_OK = '~!@#%^&|`?'

/**
 * Keywords that read as calls because of a following parenthesis. Only ones
 * PostgreSQL never accepts as a function name there: `filter`, `over`, `within`,
 * `by`, `operator`, `like`, `ilike`, `is` and `join` can all name a function
 * unquoted, so they are collected. Unquoted and unqualified only — after a dot
 * every keyword is a name (`public.any(1)`).
 */
const NOT_CALLS = new Set([
  'select', 'from', 'where', 'and', 'or', 'not', 'in', 'exists', 'case', 'when',
  'then', 'else', 'end', 'cast', 'values', 'array', 'row', 'any', 'all', 'some',
  'between', 'null', 'true', 'false', 'on', 'using', 'distinct', 'order',
  'group', 'having', 'limit', 'offset', 'as', 'union', 'lateral', 'with',
  'returning',
])

/** Operators PostgreSQL's grammar looks up for a keyword, by unqualified name like any other. */
const KEYWORD_OPERATORS = new Map<string, string[]>([
  ['in', ['=', '<>']],
  ['between', ['>=', '<=', '<', '>']],
  ['like', ['~~', '!~~']],
  ['ilike', ['~~*', '!~~*']],
  ['similar', ['~', '!~']],
  ['distinct', ['=']],
  ['nullif', ['=']],
  ['case', ['=']],
  ['using', ['=']],
  ['natural', ['=']],
])

/** Keywords a relation name follows directly. `from` has its own rule, in `attributeRefs`. */
const BEFORE_RELATION = new Set(['join', 'into', 'update', 'only', 'table', 'using'])

/** Keywords that, before `(`, open a subquery or a join, never a function's arguments. */
const BEFORE_SUBQUERY = new Set(['from', 'join', 'lateral', 'using', 'as', 'in'])

/** `WITH c (a) AS [NOT] MATERIALIZED (`. */
const AFTER_CTE_AS = new Set(['not', 'materialized'])

/** `CAST(x AS t)` and its relatives. Anywhere else `AS` gives an alias. */
const CONVERTS_WITH_AS = new Set(['cast', 'treat', 'xmlserialize'])

/** Functions called without parentheses, so `FROM current_date d` makes `d` a plain value. */
const BARE_FUNCTIONS = new Set([
  'current_date', 'current_time', 'current_timestamp', 'localtime', 'localtimestamp',
  'current_role', 'current_user', 'session_user', 'system_user', 'user',
  'current_catalog', 'current_schema',
])

/** PostgreSQL's `space` class. Never `\s`, which also matches identifier characters. */
const SPACE = ' \t\n\r\f\v'

/** A `$tag$` opener: tag empty or an identifier without `$`. */
const DOLLAR_TAG = /\$(?:[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/y

/** A numeric literal, PostgreSQL 16 forms included (`0x1F`, `1_000`). */
const NUMBER = /0[xX](?:_?[0-9A-Fa-f])+|0[oO](?:_?[0-7])+|0[bB](?:_?[01])+|(?:\d(?:_?\d)*(?:\.(?:\d(?:_?\d)*)?)?|\.\d(?:_?\d)*)(?:[eE][+-]?\d(?:_?\d)*)?/y

/** A `$1` parameter. */
const PARAM = /\$\d+/y

/** End of `pattern` (sticky) matched at `at`, or undefined. */
function matchEnd(pattern: RegExp, text: string, at: number): number | undefined {
  pattern.lastIndex = at
  return pattern.test(text) ? pattern.lastIndex : undefined
}

/** NAMEDATALEN - 1: a longer name is cut to this many bytes, then looked up. */
const MAX_NAME_BYTES = 63

function isIdentStart(ch: string): boolean {
  return /[A-Za-z_]/.test(ch) || ch.charCodeAt(0) >= 0x80
}

function isIdentPart(ch: string): boolean {
  return /[A-Za-z0-9_$]/.test(ch) || ch.charCodeAt(0) >= 0x80
}

/** PostgreSQL folds unquoted identifiers to lower case: ASCII letters only, in a UTF-8 database. */
function fold(name: string): string {
  return name.replace(/[A-Z]/g, c => c.toLowerCase())
}

/** The first `MAX_NAME_BYTES` bytes of `name`, never splitting a character. */
function clipName(name: string): string {
  const bytes = new TextEncoder().encode(name)
  if (bytes.length <= MAX_NAME_BYTES) return name
  let end = MAX_NAME_BYTES
  while ((bytes[end]! & 0xC0) === 0x80) end--
  return new TextDecoder().decode(bytes.subarray(0, end))
}

/**
 * Every catalog name an identifier may resolve to: itself; its non-ASCII letters
 * folded too, as a database in a single-byte encoding (LATIN1) does; each cut to
 * the length PostgreSQL keeps.
 */
function catalogNames(token: { value: string, quoted: boolean }): string[] {
  const names = new Set([token.value])
  if (!token.quoted) names.add([...token.value].map(c => c.toLowerCase()).join(''))
  for (const name of [...names]) names.add(clipName(name))
  return [...names]
}

/** `U&"…"` body with the default `\` escape: `\XXXX`, `\+XXXXXX`, `\\`. */
function decodeUnicodeIdent(body: string): string | undefined {
  let out = ''
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!
    if (ch !== '\\') {
      out += ch
      continue
    }
    if (body[i + 1] === '\\') {
      out += '\\'
      i++
    }
    else if (body[i + 1] === '+' && /^[0-9a-f]{6}$/i.test(body.slice(i + 2, i + 8))) {
      out += String.fromCodePoint(Number.parseInt(body.slice(i + 2, i + 8), 16))
      i += 7
    }
    else if (/^[0-9a-f]{4}$/i.test(body.slice(i + 1, i + 5))) {
      out += String.fromCodePoint(Number.parseInt(body.slice(i + 1, i + 5), 16))
      i += 4
    }
    else {
      return undefined
    }
  }
  return out
}

const UESCAPE_REASON = 'it has a U&"…" UESCAPE identifier, and it cannot tell which function or table that names. Write the name plainly.'
const JUNK_REASON = 'it has a number with letters directly after it. Put a space between them.'

function tokenize(sql: string): { tokens: Token[], opaque?: string } {
  const tokens: Token[] = []
  let opaque: string | undefined
  let i = 0
  const n = sql.length

  /** Index just past a `'…'` literal starting at `start`; `backslash` = E-string rules. */
  const skipString = (start: number, backslash: boolean): number => {
    let j = start + 1
    while (j < n) {
      const ch = sql[j]!
      if (backslash && ch === '\\') {
        j += 2
        continue
      }
      if (ch === '\'') {
        if (sql[j + 1] === '\'') {
          j += 2
          continue
        }
        return j + 1
      }
      j++
    }
    return n
  }

  /** Index just past a `"…"` identifier starting at `start`, and its body. */
  const readQuoted = (start: number): { end: number, body: string } => {
    let j = start + 1
    let body = ''
    while (j < n) {
      const ch = sql[j]!
      if (ch === '"') {
        if (sql[j + 1] === '"') {
          body += '"'
          j += 2
          continue
        }
        return { end: j + 1, body }
      }
      body += ch
      j++
    }
    return { end: n, body }
  }

  /** Index of the next token at or after `start`: past whitespace and comments. */
  const skipBlank = (start: number): number => {
    let j = start
    while (j < n) {
      const ch = sql[j]!
      if (SPACE.includes(ch)) {
        if (ch === '\r' && sql[j + 1] !== '\n') opaque ??= 'it has a carriage return that is not part of a line break. Use ordinary line breaks.'
        j++
      }
      else if (ch === '-' && sql[j + 1] === '-') {
        // Up to the line break, which the branch above then reads.
        while (j < n && sql[j] !== '\n' && sql[j] !== '\r') j++
      }
      else if (ch === '/' && sql[j + 1] === '*') {
        // Block comments nest in PostgreSQL.
        let depth = 1
        j += 2
        while (j < n && depth > 0) {
          if (sql[j] === '/' && sql[j + 1] === '*') {
            depth++
            j += 2
          }
          else if (sql[j] === '*' && sql[j + 1] === '/') {
            depth--
            j += 2
          }
          else {
            j++
          }
        }
      }
      else {
        break
      }
    }
    return j
  }

  while ((i = skipBlank(i)) < n) {
    const ch = sql[i]!
    const next = sql[i + 1]

    if (ch === '\'') {
      tokens.push({ kind: 'string' })
      i = skipString(i, false)
      continue
    }
    // E'…', B'…', X'…', N'…' and U&'…' are all string literals.
    if (/[EeBbXxNn]/.test(ch) && next === '\'') {
      tokens.push({ kind: 'string' })
      const escapes = ch === 'E' || ch === 'e'
      i = skipString(i + 1, escapes)
      // PostgreSQL joins `E'a'` and a `'b'` on the next line into one string and
      // keeps reading backslash escapes in the second part.
      if (escapes && sql[skipBlank(i)] === '\'') opaque ??= 'it continues an E\'…\' string with another string literal. Write it as one literal, or join the parts with ||.'
      continue
    }
    if ((ch === 'U' || ch === 'u') && next === '&' && sql[i + 2] === '\'') {
      tokens.push({ kind: 'string' })
      i = skipString(i + 2, false)
      continue
    }
    if ((ch === 'U' || ch === 'u') && next === '&' && sql[i + 2] === '"') {
      const { end, body } = readQuoted(i + 2)
      const decoded = decodeUnicodeIdent(body)
      if (decoded === undefined) opaque ??= UESCAPE_REASON
      tokens.push({ kind: 'ident', value: decoded ?? body, quoted: true })
      i = end
      continue
    }
    if (ch === '"') {
      const { end, body } = readQuoted(i)
      tokens.push({ kind: 'ident', value: body, quoted: true })
      i = end
      continue
    }
    if (ch === '$') {
      // `$tag$ … $tag$` (tag empty or an identifier); `$1` is a parameter.
      const open = matchEnd(DOLLAR_TAG, sql, i)
      if (open !== undefined) {
        tokens.push({ kind: 'string' })
        const tag = sql.slice(i, open)
        const close = sql.indexOf(tag, open)
        i = close === -1 ? n : close + tag.length
        continue
      }
      const end = matchEnd(PARAM, sql, i)
      if (end !== undefined && end < n && isIdentPart(sql[end]!)) opaque ??= JUNK_REASON
      i = end ?? i + 1
      continue
    }
    if (isIdentStart(ch)) {
      let j = i + 1
      while (j < n && isIdentPart(sql[j]!)) j++
      const word = fold(sql.slice(i, j))
      // `U&"…" UESCAPE 'c'` picks its own escape character; never guess it.
      if (word === 'uescape') opaque ??= UESCAPE_REASON
      tokens.push({ kind: 'ident', value: word, quoted: false })
      i = j
      continue
    }
    const numberEnd = matchEnd(NUMBER, sql, i)
    if (numberEnd !== undefined) {
      if (numberEnd < n && isIdentPart(sql[numberEnd]!)) opaque ??= JUNK_REASON
      i = numberEnd
      continue
    }
    if (ch === ':' && next === ':') {
      tokens.push({ kind: 'punct', value: '::' })
      i += 2
      continue
    }
    if (OP_CHARS.includes(ch)) {
      let j = i
      while (j < n && OP_CHARS.includes(sql[j]!)) {
        // A comment start ends the operator.
        if ((sql[j] === '-' && sql[j + 1] === '-') || (sql[j] === '/' && sql[j + 1] === '*')) break
        j++
      }
      let op = sql.slice(i, j)
      if (op.length > 1 && ![...op].some(c => OP_TAIL_OK.includes(c))) {
        while (op.length > 1 && (op.endsWith('+') || op.endsWith('-'))) op = op.slice(0, -1)
      }
      if (!op.length) {
        i++
        continue
      }
      tokens.push({ kind: 'op', value: op })
      i += op.length
      continue
    }
    tokens.push({ kind: 'punct', value: ch })
    i++
  }
  return { tokens, opaque }
}

/** True for `token` being this unquoted keyword (or one of these). */
function isWord(token: Token | undefined, word: string | Set<string>): boolean {
  if (token?.kind !== 'ident' || token.quoted) return false
  return typeof word === 'string' ? token.value === word : word.has(token.value)
}

function isPunct(token: Token | undefined, value: string): boolean {
  return token?.kind === 'punct' && token.value === value
}

/**
 * Names written as a field that PostgreSQL may run as a function: `x.name` is
 * `name(x)` when `x` has no such column, and no parenthesis follows the name.
 *
 * Every qualified column is written the same way, so what comes back is split by
 * what the function could accept — `p.is_admin` must stay usable in a database
 * that also has `is_admin(uuid)`:
 *
 * - **ofRow**: `alias.name`. The alias is a whole row, so only a function taking
 *   a row can be meant.
 * - **ofValue**: anything else — after `)` or `]`, and an alias of a function in
 *   FROM (`FROM abs(1) g`, where `g` is a plain integer). Any one-argument
 *   function can be meant.
 *
 * Relation names (`FROM public.orders`) are left out: PostgREST databases name
 * functions after tables. Position decides, never whether `public` is a schema —
 * the statement chooses its own aliases. Anything unclear, a comma-separated
 * FROM list included, is returned as a field.
 *
 * For statement text only. EXPLAIN prints these calls as `name(x)`, and its
 * `x.name` are all real columns.
 */
function attributeRefs(tokens: Token[]): SqlRefs['attributes'] {
  const found: SqlRefs['attributes'] = { ofRow: [], ofValue: [] }
  if (!tokens.some(token => isPunct(token, '.'))) return found

  // First pass: aliases that may name a plain value, and which FROMs start a
  // FROM clause rather than sit inside an expression.
  const valueAliases = new Set<string>()
  const addAlias = (token: Token & { kind: 'ident' }) => {
    for (const name of catalogNames(token)) valueAliases.add(name)
  }
  const fromClauses = new Set<number>()
  const open: number[] = []
  /** Set after a `)` that closed function arguments, for the token that follows. */
  let closedCall = -1
  tokens.forEach((token, i) => {
    if (isPunct(token, '(')) {
      open.push(i)
      return
    }
    if (isPunct(token, ')')) {
      const start = open.pop()
      const before = start === undefined ? undefined : tokens[start - 1]
      // `ROWS FROM (abs(1)) g` is the one FROM whose parentheses hold functions.
      const subquery = !before || (before.kind === 'punct' && before.value !== '.')
        || (isWord(before, BEFORE_SUBQUERY) && !(isWord(before, 'from') && isWord(tokens[start! - 2], 'rows')))
      if (subquery) return
      closedCall = i
      // `FROM abs(1)` with no alias is named `abs`. Not a value: `INSERT INTO
      // t (…)`, and `c (…) AS (`, a CTE's column list.
      let name = start! - 1
      while (isPunct(tokens[name - 1], '.')) name -= 2
      const columnList = isWord(tokens[name - 1], 'into')
        || (isWord(tokens[i + 1], 'as') && (isPunct(tokens[i + 2], '(') || isWord(tokens[i + 2], AFTER_CTE_AS)))
      if (before.kind === 'ident' && !columnList) addAlias(before)
      return
    }
    if (token.kind !== 'ident') return

    const source = isWord(tokens[i - 1], 'as') ? i - 2 : i - 1
    if (source === closedCall || isWord(token, BARE_FUNCTIONS) || isWord(tokens[source], BARE_FUNCTIONS)) addAlias(token)
    // `IS DISTINCT FROM x.y` and `substring(x FROM y.z)` precede expressions.
    if (isWord(token, 'from') && !isWord(tokens[i - 1], 'distinct')) {
      const group = open.at(-1)
      const first = group === undefined ? undefined : tokens[group + 1]
      if (group === undefined || isWord(first, 'select') || isWord(first, 'with') || isWord(tokens[i - 1], 'delete')) fromClauses.add(i)
    }
  })

  // Second pass: `start` is where the current dotted name began, undefined once
  // it continues a value.
  let start: number | undefined
  tokens.forEach((token, i) => {
    if (token.kind !== 'ident') return
    if (!isPunct(tokens[i - 1], '.')) {
      start = i
      return
    }
    if (tokens[i - 2]?.kind !== 'ident') start = undefined
    if (isPunct(tokens[i + 1], '(')) return // a call, collected as one

    if (start === undefined) {
      found.ofValue.push(...catalogNames(token))
      return
    }
    // `schema.table.name`: only the last part can be a function.
    if (isPunct(tokens[i + 1], '.')) return
    const before = tokens[start - 1]
    if (isWord(before, BEFORE_RELATION) || isPunct(before, '::') || fromClauses.has(start - 1)) return
    const root = tokens[start] as Token & { kind: 'ident' }
    const value = i - start === 2 && catalogNames(root).some(name => valueAliases.has(name))
    found[value ? 'ofValue' : 'ofRow'].push(...catalogNames(token))
  })
  return found
}

/**
 * Type names where the text converts a value: `x::t`, `CAST(x AS t)`, the typed
 * literal `t 'x'`, and the `RETURNING t` of a JSON function. `t(x)` and `(x).t`
 * convert too and are already in `calls` and `attributes.ofValue`.
 *
 * By position, unlike `identifiers`: a domain is usually named like the columns
 * it types, so matching every identifier would refuse `SELECT email FROM users`
 * wherever a domain `email` exists.
 */
function typeRefs(tokens: Token[]): string[] {
  const types: string[] = []
  const open: number[] = []
  /** The current dotted name sits right after something a type follows. */
  let converts = false
  tokens.forEach((token, i) => {
    if (isPunct(token, '(')) open.push(i)
    else if (isPunct(token, ')')) open.pop()
    if (token.kind !== 'ident') return

    const before = tokens[i - 1]
    if (!isPunct(before, '.')) {
      const group = open.at(-1)
      const opener = group === undefined ? undefined : tokens[group - 1]
      converts = isPunct(before, '::')
        || (isWord(before, 'as') && isWord(opener, CONVERTS_WITH_AS))
        || (isWord(before, 'returning') && opener?.kind === 'ident' && opener.value.startsWith('json'))
    }
    if (isPunct(tokens[i + 1], '.')) return
    if (converts || tokens[i + 1]?.kind === 'string') types.push(...catalogNames(token))
  })
  return types
}

/** An empty `SqlRefs`, for collecting several texts into one. */
export function emptyRefs(): SqlRefs {
  return { calls: [], attributes: { ofRow: [], ofValue: [] }, operators: [], identifiers: [], types: [] }
}

/**
 * Functions, operators and identifiers `sql` mentions, appended to `into` when
 * given (the plan pass collects every expression into one set, linearly, and
 * leaves `attributes` empty — see `attributeRefs`).
 * See the file header.
 */
export function sqlRefs(sql: string, into?: SqlRefs): SqlRefs {
  const { tokens, opaque } = tokenize(sql)
  const refs = into ?? { ...emptyRefs(), attributes: attributeRefs(tokens) }
  const { calls, operators, identifiers } = refs
  refs.opaque ??= opaque
  refs.types.push(...typeRefs(tokens))

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!
    if (token.kind === 'op') {
      operators.push(token.value)
      // PostgreSQL's lexer rewrites `!=`; the catalog only knows `<>`.
      if (token.value === '!=') operators.push('<>')
      continue
    }
    if (token.kind !== 'ident') continue
    const names = catalogNames(token)
    identifiers.push(...names)
    if (!token.quoted) operators.push(...KEYWORD_OPERATORS.get(token.value) ?? [])

    if (!isPunct(tokens[i + 1], '(')) continue

    if (!token.quoted && !isPunct(tokens[i - 1], '.')) {
      if (NOT_CALLS.has(token.value)) continue
      // `count(*) FILTER (WHERE …)`: WHERE is reserved, so this is never a call.
      if (token.value === 'filter' && isWord(tokens[i + 2], 'where')) continue
    }
    // A qualifier (`zz.` in `zz.peek(`) changes nothing: names are resolved in
    // every schema, so the call is refused wherever it lives. `OPERATOR(zz.===)`
    // lands here too; its operator is collected as its own token.
    calls.push(...names)
  }

  return refs
}
