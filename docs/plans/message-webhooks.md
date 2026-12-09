# Outbound message webhook (issue #381, shape 2) — architect notes

## Systems touched (traced)
- api/webhook/evolution.post.ts — inbound Evolution webhook; today acts only on connection.update, acks everything 200.
- utils/instances.ts registerConnectionWebhook() — registers OUR per-instance Evolution webhook (events: CONNECTION_UPDATE), hourly via alerts:register-webhooks.
- utils/mcp-auth.ts resolveMcpAuth() — the token-killing paths (revoked, pending request, expired, holder/instance gone, no membership, left org, unassigned member, unsupported kind, missing creds) + entitlements.mcpLimitRefusal (org limit).
- utils/mcp-scope.ts — literal chat scope (isChatAllowed / expandChat). read-messages reads only literal in-scope JIDs.
- utils/net-guard.ts assertPublicUrl; utils/send-image.ts pinned dial pattern; utils/deadline.ts.
- db/migrations.ts (append-only, next = 0034); lease pattern = conditional UPDATE (unpaired-reaper, whatsapp_group_scans).
- Tests: node --test over import-free .ts modules (type stripping). No lint config in repo; typecheck = nuxt typecheck.

## Shape A (rejected): per-connection webhook + Redis/in-memory queue
instances.webhook_url/... columns, its own chat allowlist as the scope, Redis list as queue.
- Second definition of "which chats" next to token scope -> drift; nothing ties delivery to a live credential, so revoke/unassign doesn't stop it unless re-implemented.
- Redis is optional in this repo (cache only, "anything that must be right = app DB"). Rejected.

## Shape B (chosen): per-TOKEN webhook, Postgres outbox with serialized, leased claims
Why per token: scope (chat_jids, tools), revocation, expiry, holder membership, assignment all live on the token, and the woken agent reads with that token. Delivery re-runs exactly the resolveMcpAuth decision for that token id -> one rule, one place.

### Data model (migration 0034_message_webhooks)
app.message_webhooks  (one per token)
  token_id PK -> mcp_tokens ON DELETE CASCADE; instance -> instances ON DELETE CASCADE
  url, auth_header_name, auth_header_value (secret, plain column like other secrets, never projected), signing_secret (whsec_..., shown once)
  chat_allowlist jsonb NULL (NULL = every chat the token reaches), enabled, created/updated, created_by
app.message_webhook_events  (outbox + delivery log; one row = one hint)
  id uuid PK (= event id, idempotency key), webhook -> message_webhooks ON DELETE CASCADE, chat_jid,
  first_message_at, last_message_at, message_count, status pending|delivering|delivered|failed|dropped,
  attempts, due_at, lease_until, lease_owner, last_status, last_error, delivered_at, created
  UNIQUE (webhook, chat_jid) WHERE status='pending'  -> coalescing (debounce)
  INDEX (due_at) WHERE status IN ('pending','delivering')
app.message_webhook_attempts (attempt log): event, attempt, at, status_code, error, duration_ms

### Modules
- utils/message-webhook-core.ts  (import-free, unit tested): extractHints(payload) [event filter, fromMe/status/broadcast/newsletter/protocol filters, stale filter], signPayload/verifySignature (Standard Webhooks: webhook-id/-timestamp/-signature v1,base64 HMAC-SHA256 of `${id}.${ts}.${body}`), backoffMs(attempt), isRetryableStatus, buildHintBody, allowlist matching, validation of header names.
- utils/message-webhooks.ts  (Nuxt side): config CRUD, enqueueMessageHints(instanceName, hints) (one INSERT..SELECT..ON CONFLICT per hint), claim (advisory-locked UPDATE with per-webhook budget + lease; changed from SKIP LOCKED after review showed the rate cap raced), deliverOne (re-auth token via shared authorize, chat scope, tool scope read-messages, limit refusal, assertPublicUrl + pinned POST, no redirects, deadline), finalize fenced by lease_owner, prune.
- mcp-auth.ts: extract token-facts load + authorization into authorizeTokenRecord() used by resolveMcpAuth and by delivery (no last_used_at write on delivery).
- plugins/message-webhooks.ts: per-process loop (every 2 s + kick after enqueue), stops on close.
- tasks/webhooks/prune.ts daily.
- api/tokens/[id]/webhook.{get,put,delete}.ts + webhook/deliveries.get.ts; manager-only like scope edits.
- registerConnectionWebhook: events = CONNECTION_UPDATE + MESSAGES_UPSERT only if the connection has an enabled message webhook; re-registered on config save/delete. Same URL/secret; never a customer URL.

### Delivery flow
Evolution MESSAGES_UPSERT -> evolution.post.ts (secret check as today) -> extractHints -> enqueue (pending row per (webhook,chat), due = now + DEBOUNCE, count++ while pending) -> ack 200 always.
MESSAGES_SET / anything else -> ignored.
Worker: claim due rows under a transaction advisory lock (claims serialized across replicas; per-webhook budget = 30/min minus attempts in the last 60 s minus in-flight), lease 60 s -> authorize token live -> scope/allowlist re-check (fail = dropped, logged) -> assertPublicUrl at delivery + pinned dial -> POST signed body with configured auth header -> 2xx delivered | retryable (5xx/408/429/network) -> pending with due = now + backoff (cap attempts) | else failed. Each attempt logged.
Payload: {type:"whatsapp.messages.new", eventId, connectionId, chatJid, since, until, count, timestamp, hint}. No content, no pushName.

### Decisions
- fromMe: skipped (the agent's own sends would self-wake; nothing new to read).
- status@broadcast, *@broadcast, *@newsletter: skipped (read-messages excludes status; not conversations).
- protocolMessage/reaction/senderKeyDistribution: skipped (control records read-messages drops).
- messageTimestamp older than 24 h: skipped (history-like replay).
- Chat scope: literal remoteJid, same as read-messages. Allowlist: narrowing filter only; token scope stays literal. The payload's remoteJidAlt is never read — LID ↔ phone comes from the message DB at delivery.
- Ingress: remoteJid must be a phone (`\d{5,20}@s.whatsapp.net`), group (`\d{5,40}(-\d{5,20})?@g.us`) or LID (`\d{5,40}@lid`) chat, else skipped; group stubs (messageStubType, no message) skipped; control check runs on content unwrapped from ≤ 4 wrapper levels (deeper = ordinary message, fail open).
