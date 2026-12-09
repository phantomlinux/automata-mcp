import { assertNever } from '#shared/connection'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { H3Event } from 'h3'
import type { AppInstance, AppMcpToken, AppUser, OrgLimits, OrgRole } from './app-db'
import type { McpScope } from './mcp-scope'
import type { EvolutionCredentials } from './evolution'
import type { TelegramCredentials } from './telegram'

/**
 * Auth for the MCP surface — and ONLY the MCP surface.
 *
 * This module has no access to, and no fallback to, the browser session. A
 * request that fails token auth here fails outright; it never degrades into
 * "well, there is a session cookie, use that". See server/utils/session.ts
 * for the other, entirely separate path.
 *
 * Tokens are minted by this app. A token is bound to exactly one connected
 * WhatsApp account, so the instance is implicit at every call site and no tool
 * takes an instance argument. Evolution's per-instance `apikey` is read from
 * that instance's record server-side and never leaves this process.
 */

const TOKEN_PREFIX = 'wamcp_'

interface McpAuthBase {
  user: AppUser
  instance: AppInstance
  tokenId: string
  /** Which chats, tables and tools this token may reach. See mcp-scope.ts. */
  scope: McpScope
  /**
   * The holder's organization's connection and token limits, read on the same
   * query as everything else here. Both undefined — every self-hosted
   * organization — means unlimited. Enforced by `mcpLimitRefusal`.
   */
  limits: Pick<OrgLimits, 'max_connections' | 'max_tokens'>
  /**
   * The line the send tools append to every message, chosen by an admin when
   * the token was minted or edited. Read with everything else, so a change
   * applies from the next request. Undefined = off.
   */
  sendDisclaimer?: string
  /**
   * Whether this organization records tool calls — its own switch, or required
   * by its plan. Read on the same query, so it costs nothing. See tool-calls.ts.
   */
  recordToolCalls: boolean
}

/**
 * The resolved credential for one MCP request, discriminated by connection kind.
 *
 * A union rather than a bag of optional fields, so a handler that reaches for
 * `evolution` has to establish it is talking to a WhatsApp connection first —
 * the type says what the kind gate on every tool's `enabled` also says.
 *
 * Postgres carries no separate credential object: the DSN lives on the instance
 * row and `withPg(instance, …)` is the only thing that reads it, so copying it here
 * would put a second live copy of a user's database password in request context
 * for no gain. IMAP follows the same rule for the mailbox password, which only
 * imap-client.ts reads.
 */
export type McpAuth =
  | (McpAuthBase & { kind: 'whatsapp', evolution: EvolutionCredentials })
  | (McpAuthBase & { kind: 'postgres' })
  | (McpAuthBase & { kind: 'telegram', telegram: TelegramCredentials })
  | (McpAuthBase & { kind: 'imap' })

/**
 * One row per token, joined to everything that decides whether it still works.
 * The joins are LEFT so a missing piece reads as a missing piece (and is logged
 * as one) rather than as no such token.
 */
interface McpTokenFacts extends Pick<AppMcpToken,
  'id' | 'assigned_to' | 'instance' | 'token_hash' | 'expires_at' | 'revoked'
  | 'all_chats' | 'chat_jids' | 'all_tables' | 'table_names' | 'all_tools' | 'tool_names'
  | 'send_disclaimer' | 'requested_at' | 'approved_at'> {
  user_email?: string
  user_name?: string
  member_role?: OrgRole
  member_org?: string
  max_connections?: number
  max_tokens?: number
  record_tool_calls?: boolean
  tool_calls_required?: boolean
  assigned: boolean
  /** `last_used_at` is unset or older than `LAST_USED_RESOLUTION`, by the DB's clock. */
  last_used_due: boolean
}

/**
 * How stale `mcp_tokens.last_used_at` may get before a request rewrites it.
 * Every reader shows the day (token list, CRM's `LAST_MCP_USE`), so writing it
 * on every request bought nothing and cost a row lock, a dead tuple and a WAL
 * record per call — concurrent calls queued on the row lock, each holding an
 * app-DB pool connection while it waited (#249).
 */
const LAST_USED_RESOLUTION = '1 minute'

/** Mint a new token. The plaintext is returned once and never stored. */
export function mintMcpToken(): { token: string, hash: string } {
  const token = TOKEN_PREFIX + randomBytes(32).toString('base64url')
  return { token, hash: hashMcpToken(token) }
}

export function hashMcpToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

/**
 * What the request presents: the token, and the connection its URL names, if any.
 *
 * Three URL shapes reach this, all served by the same handler:
 *
 *   /mcp                 token in `Authorization`. One URL for every connection,
 *                        which Claude refuses to add twice — kept for every
 *                        connector configured before the per-connection form.
 *   /mcp/<connection id> token in `Authorization`; the path names the connection
 *                        so each connector gets its own URL. The token must be
 *                        bound to that connection (checked in resolveMcpAuth).
 *   /mcp/wamcp_…         legacy: the token itself in the path, for clients that
 *                        cannot attach a header.
 *
 * The segment is told apart by our token prefix: a connection id is a uuid (or
 * an imported 15-char PocketBase id), never `wamcp_…`.
 */
interface PresentedCredential {
  token?: string
  /** The connection the URL names. Undefined on `/mcp` and on the token-in-path form. */
  pinnedInstance?: string
}

/**
 * Pull the presented token off the request.
 *
 * `Authorization: Bearer <token>` is the primary form. A bare
 * `Authorization: wamcp_…` is accepted too: gateways such as Smithery forward a
 * user-entered value into the header verbatim, with no scheme. Only a value
 * carrying our own prefix qualifies, so no other scheme is reinterpreted. The
 * `/mcp/<token>` path segment is a fallback for MCP clients that cannot attach
 * custom headers.
 */
function extractCredential(event: H3Event): PresentedCredential {
  // Registered by modules/mcp-token-route.ts. Undefined on the plain /mcp route.
  const param = getRouterParam(event, 'segment')
  let segment: string | undefined
  if (param) {
    try {
      segment = decodeURIComponent(param)
    }
    catch {
      // Malformed percent-encoding: names neither a token nor a connection.
      return {}
    }
  }
  const pathToken = segment?.startsWith(TOKEN_PREFIX) ? segment : undefined
  const pinnedInstance = segment && !pathToken ? segment : undefined

  const header = getRequestHeader(event, 'authorization')
  if (header) {
    const match = /^Bearer\s+(.+)$/i.exec(header.trim())
    if (match) return { token: match[1]!.trim(), pinnedInstance }
    if (header.trim().startsWith(TOKEN_PREFIX)) return { token: header.trim(), pinnedInstance }
    // An Authorization header that is present but malformed is a hard failure —
    // do not silently fall through to the path segment.
    return {}
  }

  // No header: only the token-in-path form carries a credential. A connection
  // id alone authenticates nothing.
  return { token: pathToken, pinnedInstance }
}

/**
 * Resolve a request to a user and the one instance its token is bound to, or
 * `undefined`. Callers must treat `undefined` as 401 — never as anonymous
 * access.
 */
export async function resolveMcpAuth(event: H3Event): Promise<McpAuth | undefined> {
  const { token, pinnedInstance } = extractCredential(event)
  if (!token || !token.startsWith(TOKEN_PREFIX)) return undefined

  // ── who this token still reaches ─────────────────────────────────────────
  //
  // A token names a member and a connection. It authenticates only while that
  // member is still in the connection's organization and still reaches the
  // connection — so removing someone, or unassigning a connection from them,
  // kills their tokens on the very next request even if an explicit revoke was
  // missed. That is the whole reason this is read live and neither cached nor
  // denormalized onto the token: a cache would delay exactly the effect this
  // exists to produce, and a copied `org` would go stale on every one of those
  // transitions.
  //
  // One query for the token and the facts about its holder, then the instance
  // row by primary key. Failure semantics, which are the point of this block:
  //
  //   no such token hash               → 401           not a credential
  //   any read THROWS                  → 503           an outage, not a revocation
  //   holder or instance row gone      → 401           a dead credential
  //   no membership                    → 401, logged   the holder is in no org
  //   membership.org !== instance.org  → 401, logged   they left the org
  //   no assignment, role member       → 401, logged   assignment revoked
  //   role admin                       → authorized, assignments not consulted
  const hash = hashMcpToken(token)
  let facts: { record?: McpTokenFacts, instance?: AppInstance }
  try {
    facts = await loadTokenFacts({ hash })
  } catch (error) {
    // Answering 401 here would tell a client its valid token had been revoked
    // and invite it to throw the token away.
    console.error('[mcp-auth] could not resolve a token against the app database:', error)
    throw appDbUnavailable(error)
  }
  const { record, instance } = facts

  if (!record) return undefined

  // Defence in depth: the lookup above already proves equality, but compare the
  // stored hash explicitly so a future change to the query cannot weaken this.
  const presented = Buffer.from(hash)
  const stored = Buffer.from(record.token_hash)
  if (presented.length !== stored.length || !timingSafeEqual(presented, stored)) {
    return undefined
  }

  // `/mcp/<connection id>`: the URL names a connection, and the token must be
  // bound to it. Serving the token's own connection instead would answer, under
  // one connector's name, with another account's messages or database — the
  // wrong-number bug a connection argument would bring back. The path id is
  // never looked up, so a refusal says nothing about whether it exists.
  if (pinnedInstance !== undefined && pinnedInstance !== record.instance) {
    console.warn(`[mcp-auth] token ${record.id} refused: the URL names a different connection than the token is bound to`)
    return undefined
  }

  const auth = authorizeTokenFacts(record, instance)
  if (!auth) return undefined

  // Best-effort; a write failure must not fail an otherwise valid request.
  // At most once per `LAST_USED_RESOLUTION` per token (#249): skipped outright
  // when the read above already saw a fresh value — no row lock at all — and
  // conditional in SQL, so concurrent requests that all read it stale write
  // once between them; the rest match nothing and leave no row version behind.
  // Clock comparison stays in Postgres on both sides: app and DB clocks differ.
  if (record.last_used_due) {
    const tokenId = record.id
    void appDb()
      .then(sql => sql`
        UPDATE app.mcp_tokens SET last_used_at = now()
        WHERE id = ${tokenId}
          AND (last_used_at IS NULL OR last_used_at < now() - ${LAST_USED_RESOLUTION}::interval)
      `)
      .catch(() => {})
  }

  return auth
}

/**
 * The same decision as `resolveMcpAuth`, for a caller that holds a token id
 * rather than a presented secret — outbound message webhooks (#381), which
 * deliver only while the token they belong to would still answer an MCP
 * request. One rule, so revoking, unassigning or removing someone stops their
 * webhook exactly as it stops their connector.
 *
 * Not a use of the token: `last_used_at` is left alone. No URL is involved,
 * so there is no pinned connection to check.
 *
 * A read failure **throws** (the raw error), never `undefined` — the rule of
 * every auth read: an outage is not a revocation, and a delivery that read
 * one as such would drop the event.
 */
export async function authorizeToken(tokenId: string): Promise<McpAuth | undefined> {
  const { record, instance } = await loadTokenFacts({ id: tokenId })
  if (!record) return undefined
  return authorizeTokenFacts(record, instance)
}

/**
 * One query for the token and the facts about its holder, then the instance
 * row by primary key. Throws on any read failure; each caller decides what an
 * outage means on its surface.
 */
async function loadTokenFacts(
  where: { hash: string } | { id: string },
): Promise<{ record?: McpTokenFacts, instance?: AppInstance }> {
  const sql = await appDb()
  const [record] = await sql<McpTokenFacts[]>`
    SELECT t.id, t.assigned_to, t.instance, t.token_hash, t.expires_at, t.revoked,
           t.all_chats, t.chat_jids, t.all_tables, t.table_names, t.all_tools, t.tool_names,
           t.send_disclaimer, t.requested_at, t.approved_at,
           u.email AS user_email, u.name AS user_name,
           m.role AS member_role, m.org AS member_org,
           o.max_connections, o.max_tokens,
           o.record_tool_calls, o.tool_calls_required,
           EXISTS (
             SELECT 1 FROM app.instance_assignments a
             WHERE a.user_id = t.assigned_to AND a.instance = t.instance
           ) AS assigned,
           (t.last_used_at IS NULL
             OR t.last_used_at < now() - ${LAST_USED_RESOLUTION}::interval) AS last_used_due
    FROM app.mcp_tokens t
    LEFT JOIN app.users u ON u.id = t.assigned_to
    LEFT JOIN app.memberships m ON m.user_id = t.assigned_to
    LEFT JOIN app.organizations o ON o.id = m.org
    WHERE ${'hash' in where ? sql`t.token_hash = ${where.hash}` : sql`t.id = ${where.id}`}
  `
  if (!record) return {}
  return { record, instance: await getRow<AppInstance>('instances', record.instance) }
}

/**
 * Everything after the row is read: whether the token, its holder and its
 * connection still add up to a working credential, and the per-kind `McpAuth`
 * when they do. Shared by `resolveMcpAuth` and `authorizeToken`, so the two
 * cannot disagree. No I/O but logs.
 */
function authorizeTokenFacts(record: McpTokenFacts, instance: AppInstance | undefined): McpAuth | undefined {
  if (record.revoked) return undefined
  // A member's request no manager has approved. Its secret was never shown to
  // anyone, but the row must not authenticate whatever is presented for it.
  if (isPendingRequest(record)) {
    console.warn(`[mcp-auth] token ${record.id} refused: its request is still awaiting approval`)
    return undefined
  }
  if (record.expires_at && new Date(record.expires_at).getTime() <= Date.now()) {
    return undefined
  }

  // The token points at a row that is gone. A dead credential, not an outage.
  if (!instance || !record.user_email) return undefined
  const user: AppUser = { id: record.assigned_to, email: record.user_email, name: record.user_name }

  if (!record.member_role || !record.member_org) {
    console.error(`[mcp-auth] user ${record.assigned_to} is in no organization; token ${record.id} refused`)
    return undefined
  }

  // The rule itself lives in org.ts and is shared verbatim with the web UI, so
  // the two surfaces cannot drift on who may reach what while still loading
  // their own facts through their own credential path.
  if (!authorizesInstance(
    { role: record.member_role, orgId: record.member_org },
    instance.org,
    record.assigned,
  )) {
    console.error(
      `[mcp-auth] user ${user.id} (${record.member_role}, org ${record.member_org}) `
      + `does not reach instance ${instance.id} (org ${instance.org}); token ${record.id} refused`,
    )
    return undefined
  }

  // Per-kind credentials. A missing one means the connection was never finished,
  // which is a genuine "this credential does not work" and so a 401 — not the
  // 503 that a backend outage gets. It is also invisible in the logs otherwise,
  // and "my token stopped working" with nothing in the logs is the failure that
  // rule exists to prevent, so say which connection and why.
  // A kind this build cannot interpret is refused, never guessed at — see
  // `instanceKind()`. `instanceKind` has already logged which value it was.
  let kind: InstanceKind
  try {
    kind = instanceKind(instance)
  }
  catch {
    console.error(`[mcp-auth] instance ${instance.id} has an unsupported kind; token ${record.id} refused`)
    return undefined
  }
  const base = {
    user,
    instance,
    tokenId: record.id,
    scope: scopeFromRecord(record),
    sendDisclaimer: record.send_disclaimer || undefined,
    limits: { max_connections: record.max_connections, max_tokens: record.max_tokens },
    recordToolCalls: telemetryOn(record),
  }

  let auth: McpAuth
  switch (kind) {
    case 'postgres': {
      if (!instance.dsn) {
        console.error(`[mcp-auth] instance ${instance.id} is kind=postgres with no dsn; token ${record.id} refused`)
        return undefined
      }
      auth = { ...base, kind: 'postgres' }
      break
    }
    case 'whatsapp': {
      const evolution = credentialsForInstance(instance)
      if (!evolution) {
        console.error(`[mcp-auth] instance ${instance.id} has no Evolution credentials; token ${record.id} refused`)
        return undefined
      }
      auth = { ...base, kind: 'whatsapp', evolution }
      break
    }
    case 'telegram': {
      const telegram = telegramCredentialsForInstance(instance)
      if (!telegram) {
        console.error(`[mcp-auth] instance ${instance.id} has no Telegram bridge credentials; token ${record.id} refused`)
        return undefined
      }
      auth = { ...base, kind: 'telegram', telegram }
      break
    }
    case 'imap': {
      if (!instance.imap_host || !instance.imap_user) {
        console.error(`[mcp-auth] instance ${instance.id} is kind=imap with no mailbox; token ${record.id} refused`)
        return undefined
      }
      auth = { ...base, kind: 'imap' }
      break
    }
    default:
      return assertNever(kind, 'connection kind')
  }

  return auth
}

/**
 * The authenticated instance, for MCP tool handlers.
 *
 * Same async-context mechanism as `useEvolutionClient()`: the MCP SDK calls
 * handlers without an H3 event, so `useEvent()` recovers it. Fails closed if the
 * auth middleware was somehow bypassed.
 */
export function useMcpAuth(): McpAuth {
  const event = useEvent()
  const auth = event.context.mcpAuth as McpAuth | undefined
  if (!auth) {
    throw createError({ statusCode: 401, statusMessage: 'Unauthorized' })
  }
  return auth
}

/**
 * A body over MCP_BODY_LIMIT (413) or one that could not be read (400),
 * JSON-RPC shaped like every other refusal on this surface. `connection: close`
 * because the rest of an oversized body is never read.
 */
export function mcpBodyRefused(status: 400 | 413): Response {
  const message = status === 413 ? `Request body is larger than ${MCP_BODY_LIMIT} bytes` : 'Request body could not be read'
  return new Response(
    JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message } }),
    { status, headers: { 'content-type': 'application/json', 'connection': 'close' } },
  )
}

/**
 * 401 with a `WWW-Authenticate` challenge, shaped as a JSON-RPC error so MCP
 * clients can surface something useful. Never return 200 on an auth failure —
 * a 200 with an error body reads as "the tool ran and said no".
 */
export function mcpUnauthorized(reason = 'invalid_token'): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32001, message: 'Unauthorized' },
    }),
    {
      status: 401,
      headers: {
        'content-type': 'application/json',
        'www-authenticate': `Bearer realm="claude-whatsapp-mcp", error="${reason}"`,
      },
    },
  )
}
