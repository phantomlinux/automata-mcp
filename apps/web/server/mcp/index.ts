/**
 * Default MCP handler. Applies to every route:
 *
 *   POST /mcp                  Authorization: Bearer <token>
 *   POST /mcp/<connection id>  Authorization: Bearer <token>, token bound to
 *                              that connection — one URL per connector
 *   POST /mcp/<token>          path-segment fallback for header-less clients
 *
 * The last two are registered by modules/mcp-token-route.ts.
 *
 * `middleware` runs inside the route handler, after routing (so
 * `getRouterParam(event, 'segment')` is populated) and before any tool is
 * registered. Returning a `Response` short-circuits — nothing downstream runs.
 */
export default defineMcpHandler({
  middleware: async (event, next) => {
    const auth = await resolveMcpAuth(event)

    if (!auth) {
      // 401 + WWW-Authenticate. Never 200-with-an-error-body: to a client that
      // reads like a tool that ran and declined.
      return mcpUnauthorized()
    }

    // A valid credential beyond its organization's limits: 403, never 401,
    // since it works again the moment the limits rise. No limits — every
    // self-hosted organization — costs nothing here. See entitlements.ts.
    const refusal = await mcpLimitRefusal(auth.instance.org, auth.tokenId, auth.limits)
    if (refusal) return refusal

    // The MCP-only context key. UI code reads `event.context.user`; these two
    // are never cross-read. See server/utils/mcp-auth.ts.
    event.context.mcpAuth = auth

    // Body capped here, after auth, rather than in 00-body-limit.ts: a caller
    // without a token never gets a byte read, and a tool call gets more room
    // than the UI. Buffered into h3's cache, which the toolkit's read replays.
    try {
      await readCappedBody(event, MCP_BODY_LIMIT)
    }
    catch (error) {
      const status = (error as { statusCode?: number })?.statusCode === 413 ? 413 : 400
      return mcpBodyRefused(status)
    }

    // Per-minute budgets per token, per organization, and per connection for
    // costly tools: 429 + Retry-After, never 401. After the body read, since
    // the costly budget depends on which tools the body calls; before the
    // client capture, so a throttled request writes nothing. Redis-backed when
    // NUXT_REDIS_URL is set, in-process otherwise. See mcp-rate-limit.ts.
    // Decoded once here and handed to both readers below.
    const body = event.method === 'POST' ? await readRawBody(event, 'utf8') : undefined
    const rpc = rpcBodyOf(body)
    const throttled = await takeMcpBudget(chargesFor(auth, rpc))
    if (throttled) return mcpRateLimited(throttled)

    // The organization's weekly tool-call limit, where it has one (hosted Free):
    // 429 + Retry-After to Monday, never 401. After the per-minute budgets, so
    // a request they refuse takes nothing from the week; only tools/call
    // messages count. No limit costs nothing. See weekly-tool-calls.ts.
    const weekly = await takeWeeklyToolCalls(
      event, auth.instance.org, auth.limits.max_tool_calls_per_week, rpc.calls.length,
    )
    if (weekly) return mcpWeeklyLimitReached(weekly)

    // Which client this token is used from, recorded on `initialize` only and
    // never awaited past the body read. Here rather than in a tool or hook: we
    // run stateless, so nothing later in the request has seen the initialize.
    // See server/utils/mcp-clients.ts.
    captureTokenClient(event, auth.tokenId, body)

    return next()
  },
})
