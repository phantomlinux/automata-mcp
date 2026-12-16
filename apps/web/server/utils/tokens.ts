import type { AppMcpToken, Db } from './app-db'
import type { McpScope } from './mcp-scope'
import type { ExpiryPreset, ScopeInput } from './scope-schema'
import type { PublicTokenClient } from './mcp-clients'
import { rotateWebhookSecretIn } from './message-webhooks'

/**
 * MCP token CRUD.
 *
 * Authorization is NOT decided here any more — `resolveTokenForActor()` in
 * `org.ts` does it, and every mutating function below takes a token record that
 * has already been through it. What stays here is the rule that a read is always
 * a predicate in the query: `listTokens` narrows to one connection and, for a
 * member, to their own tokens, in the `WHERE` rather than by dropping rows
 * afterwards.
 */

/** What the UI may see. `token_hash` is never included. */
export interface PublicToken {
  id: string
  label: string
  created?: string
  last_used_at?: string
  expires_at?: string
  revoked: boolean
  expired: boolean
  /**
   * Who holds it. The email is filled in only when the caller supplied a
   * directory — an admin listing their organization's tokens — so a member's
   * own list never carries anyone else's address.
   */
  assignedTo: { id: string, email?: string }
  /** Wire shape, identical to what create and patch accept. */
  scope: ScopeInput
  /** Appended to every message this token sends. Absent = off. */
  send_disclaimer?: string
  /**
   * The MCP clients that started sessions with it, newest first — self-reported,
   * a hint only (see mcp-clients.ts). Filled by `listTokens`; absent means not
   * read, which is different from an empty list.
   */
  clients?: PublicTokenClient[]
  /**
   * Present when a member asked for this token instead of a manager minting
   * it. `pending` = waiting for a manager; `declined` = revoked before
   * approval; `approved` = works once the holder has a secret.
   */
  request?: { requestedAt?: string, status: 'pending' | 'approved' | 'declined', requestedExpiry?: ExpiryPreset }
  /**
   * False for an approved request whose holder has not yet taken a secret
   * ("Get token" = rotate). Nothing the holder was shown works before that.
   */
  secretIssued: boolean
}

/** A member's request that no manager has approved yet. Never authenticates. */
export function isPendingRequest(token: Pick<AppMcpToken, 'requested_at' | 'approved_at'>): boolean {
  return Boolean(token.requested_at) && !token.approved_at
}

function requestView(token: AppMcpToken): PublicToken['request'] {
  if (!token.requested_at) return undefined
  const status = token.approved_at ? 'approved' : token.revoked ? 'declined' : 'pending'
  return {
    requestedAt: token.requested_at,
    status,
    requestedExpiry: (token.requested_expiry as ExpiryPreset | undefined) || undefined,
  }
}

export function toPublicToken(token: AppMcpToken, emails?: Map<string, string>): PublicToken {
  const expired = Boolean(token.expires_at) && new Date(token.expires_at!).getTime() <= Date.now()
  return {
    id: token.id,
    label: token.label || 'Untitled token',
    created: token.created,
    last_used_at: token.last_used_at || undefined,
    expires_at: token.expires_at || undefined,
    revoked: Boolean(token.revoked),
    expired,
    assignedTo: { id: token.assigned_to, email: emails?.get(token.assigned_to) },
    scope: scopeToInput(scopeFromRecord(token)),
    send_disclaimer: token.send_disclaimer || undefined,
    request: requestView(token),
    secretIssued: token.secret_issued !== false,
  }
}

/**
 * The tokens on one connection.
 *
 * `assignedTo` narrows to one member's own, which is what a member gets: a token
 * label names where a colleague runs Claude, and `last_used_at`, the clients
 * and the scope of an admin's own token are not theirs to read. Admins pass
 * nothing and see all of them.
 */
export async function listTokens(
  instanceId: string,
  options: { assignedTo?: string, emails?: Map<string, string> } = {},
): Promise<PublicToken[]> {
  const sql = await appDb()

  const rows = await sql<AppMcpToken[]>`
    SELECT * FROM app.mcp_tokens
    WHERE instance = ${instanceId}
      ${options.assignedTo ? sql`AND assigned_to = ${options.assignedTo}` : sql``}
    ORDER BY created DESC
  `
  // By the ids this predicate already returned, so a member's list carries only
  // their own tokens' clients. A failed read leaves `clients` absent rather than
  // failing the list: this list is where a leaked token gets revoked, and a
  // hint must not stand between someone and that button.
  let clients: Map<string, PublicTokenClient[]> | undefined
  try {
    clients = await listTokenClients(rows.map(row => row.id))
  }
  catch (error) {
    console.error(`[tokens] could not read the clients of connection ${instanceId}'s tokens:`, (error as Error)?.message ?? error)
  }
  return rows.map(row => ({
    ...toPublicToken(row, options.emails),
    clients: clients ? clients.get(row.id) ?? [] : undefined,
  }))
}

export function expiryFromPreset(preset: ExpiryPreset): string | null {
  if (preset === 'never') return null
  const days = preset === '30d' ? 30 : preset === '90d' ? 90 : 365
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString()
}

/**
 * The scope columns.
 *
 * Always writes all six, so a scope edit can never leave one axis as whatever
 * it happened to be before. The lists are `jsonb` and go in as plain arrays:
 * postgres.js serialises a parameter by the column type the server describes,
 * so a pre-stringified value would be stored as a JSON *string*.
 */
export function scopeFields(scope: McpScope) {
  return {
    all_chats: scope.allChats,
    chat_jids: scope.allChats ? [] : scope.chatJids,
    all_tables: scope.allTables,
    table_names: scope.allTables ? [] : scope.tableNames,
    all_tools: scope.allTools,
    // Kept under all_tools too: there they can only add opt-in tools, which
    // all_tools does not cover (`TOOL_OPT_IN` in mcp-kind-tool.ts), and the
    // gate decides what each name grants — not this write, which runs where
    // the tool registry may not have loaded.
    tool_names: scope.toolNames,
  }
}

/**
 * Mint a token. The plaintext is returned to the caller once, here, and is not
 * recoverable afterwards — only its SHA-256 hash is stored.
 */
export interface CreateTokenInput {
  instanceId: string
  /** The member it is issued to. Their membership and access are what keep it alive. */
  assignedTo: string
  /** Who minted it. Provenance only. */
  createdBy: string
  label: string
  preset: ExpiryPreset
  scope: McpScope
  /** Appended to every message the token sends. Null or absent = off. */
  sendDisclaimer?: string | null
}

export async function createToken(input: CreateTokenInput, db?: Db): Promise<{ token: string, record: PublicToken }> {
  const { token, hash } = mintMcpToken()
  const sql = db ?? await appDb()
  const [record] = await sql<AppMcpToken[]>`
    INSERT INTO app.mcp_tokens ${sql({
      assigned_to: input.assignedTo,
      created_by: input.createdBy,
      instance: input.instanceId,
      token_hash: hash,
      label: input.label.trim() || 'Untitled token',
      expires_at: expiryFromPreset(input.preset),
      revoked: false,
      send_disclaimer: input.sendDisclaimer ?? null,
      ...scopeFields(input.scope),
    })}
    RETURNING *
  `

  return { token, record: toPublicToken(record!) }
}

/** 422 unless a new secret for this token would authenticate. */
function assertRotatable(token: AppMcpToken): void {
  if (isPendingRequest(token) && !token.revoked) {
    throw createError({
      statusCode: 422,
      statusMessage: 'This token is still waiting for approval. You can get it once it is approved.',
    })
  }
  if (token.revoked) {
    throw createError({
      statusCode: 422,
      statusMessage: 'This token has been revoked. Ask an admin for a new one instead.',
    })
  }
  if (token.expires_at && new Date(token.expires_at).getTime() <= Date.now()) {
    throw createError({
      statusCode: 422,
      statusMessage: 'This token has expired, so a new secret for it would not work. '
        + 'Ask an admin for a new one instead.',
    })
  }
}

/**
 * Change a token's scope without reissuing it.
 *
 * The connector already configured in Claude keeps working; only what it may
 * reach changes, from the next request onward. Scope is read fresh on every MCP
 * request, so there is nothing to invalidate.
 */
/**
 * Issue a new secret for an existing token, leaving everything else alone.
 *
 * This is the one write a member may make to their own token, and it exists so
 * that responding to a leaked credential never queues behind someone else's
 * approval. Scope is deliberately untouched — rotating changes *what the secret
 * is*, not *what it reaches* — which is what makes it safe to hand to someone
 * who may not edit scope.
 *
 * `expires_at` is untouched too, so a rotated token does not quietly gain
 * another 90 days; that is why an expired one is refused rather than rotated
 * into a new secret that is already dead on arrival. `last_used_at` stays as
 * well: it is the row's audit trail, not the secret's.
 *
 * The plaintext is returned here and nowhere else, exactly as at creation.
 *
 * **The token's message webhook gets a new signing secret in the same
 * transaction** (owner decision, docs/webhooks.md "Token rotation"): a leak
 * response covers both credentials. The webhook keeps delivering, signed with
 * the new secret. The new secret is returned only with `revealWebhookSecret`
 * (the caller manages the connection) — the holder never sees a webhook's
 * secret, at creation or here; they get `webhookSecretRotated` and a manager
 * issues one they can read. Not on **first issuance** (an approved request's
 * "Get token"): nothing has leaked, and re-keying would break a receiver
 * already configured, with the new secret shown to nobody.
 */
export async function rotateToken(
  token: AppMcpToken,
  opts: { revealWebhookSecret?: boolean } = {},
): Promise<{ token: string, record: PublicToken, webhookSecretRotated?: true, webhookSigningSecret?: string }> {
  const { token: plaintext, hash } = mintMcpToken()
  const sql = await appDb()
  const { record, webhookSecret } = await sql.begin(async (tx) => {
    // Decided on the row as locked here, not on the caller's copy: a revoke
    // that committed meanwhile wins, and a later one waits for this to finish.
    const [current] = await tx<AppMcpToken[]>`SELECT * FROM app.mcp_tokens WHERE id = ${token.id} FOR UPDATE`
    if (!current) throw createError({ statusCode: 404, statusMessage: 'Not found' })
    assertRotatable(current)
    const [row] = await tx<AppMcpToken[]>`
      UPDATE app.mcp_tokens SET token_hash = ${hash}, secret_issued = true, updated = now()
      WHERE id = ${token.id}
      RETURNING *
    `
    // First issuance ("Get token"): no secret was out, so none has leaked, and
    // a manager may already have given the webhook's to the receiver.
    const webhookSecret = current.secret_issued ? await rotateWebhookSecretIn(tx, token.id) : undefined
    return { record: row!, webhookSecret }
  })
  return {
    token: plaintext,
    record: toPublicToken(record),
    ...(webhookSecret ? { webhookSecretRotated: true as const } : {}),
    ...(webhookSecret && opts.revealWebhookSecret ? { webhookSigningSecret: webhookSecret } : {}),
  }
}

export async function updateTokenScope(
  token: AppMcpToken,
  scope: McpScope,
  sendDisclaimer?: string | null,
  label?: string,
): Promise<PublicToken> {
  // `undefined` leaves the disclaimer and the name as they are; a `null`
  // disclaimer turns it off.
  const record = await updateRow<AppMcpToken>('mcp_tokens', token.id, {
    ...scopeFields(scope),
    ...(sendDisclaimer === undefined ? {} : { send_disclaimer: sendDisclaimer }),
    ...(label === undefined ? {} : { label }),
  })
  return toPublicToken(record)
}

/**
 * Revoke rather than delete: access stops immediately, and the row survives so
 * `last_used_at` stays available as an audit trail.
 *
 * Takes a record the caller has already resolved through
 * `resolveTokenForActor()` — this function makes no authorization decision of
 * its own, which is also why it is safe to call in bulk when a member is
 * removed or unassigned.
 */
export async function revokeToken(token: AppMcpToken): Promise<void> {
  await updateRow('mcp_tokens', token.id, { revoked: true })
}

/**
 * Revoke every live token one member holds, optionally narrowed to one
 * connection.
 *
 * Used wherever an action would otherwise leave a token that still reads
 * "Active" in the UI and answers 401 on the wire: removing a member, demoting
 * an admin, unassigning a connection. Returns how many were revoked so the
 * caller can say so. Pass the caller's transaction where the revoke must stand
 * or fall with the change that caused it.
 */
export async function revokeTokensFor(
  userId: string,
  options: { instanceId?: string } = {},
  db?: Db,
): Promise<number> {
  const sql = db ?? await appDb()
  const result = await sql`
    UPDATE app.mcp_tokens SET revoked = true, updated = now()
    WHERE assigned_to = ${userId} AND NOT revoked
      ${options.instanceId ? sql`AND instance = ${options.instanceId}` : sql``}
  `
  return result.count
}
