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
  UNIQUE (webhook, chat_jid) WHERE status='pending' AND attempts=0  -> coalescing (debounce), never-sent rows only
  INDEX (due_at) WHERE status IN ('pending','delivering')
app.message_webhook_attempts (attempt log): event, attempt, at, status_code, error, duration_ms

### Modules
- utils/message-webhook-core.ts  (import-free, unit tested): extractHints(payload) [event filter, fromMe/status/broadcast/newsletter/protocol filters, stale filter], signPayload/verifySignature (Standard Webhooks: webhook-id/-timestamp/-signature v1,base64 HMAC-SHA256 of `${id}.${ts}.${body}`), backoffMs(attempt), isRetryableStatus, buildHintBody, allowlist matching, validation of header names.
- utils/message-webhooks.ts  (Nuxt side): config CRUD, enqueueMessageHints(instanceName, hints) (one INSERT..SELECT..ON CONFLICT per hint), claim (advisory-locked UPDATE with per-webhook budget + lease; changed from SKIP LOCKED after review showed the rate cap raced), deliverEvent (assertPublicUrl first, then re-auth token via shared authorize, chat scope, tool scope read-messages, limit refusal, then claim fence, then pinned POST, no redirects, deadline), finalize fenced by the claim (lease_owner + attempts), prune.
- mcp-auth.ts: extract token-facts load + authorization into authorizeTokenRecord() used by resolveMcpAuth and by delivery (no last_used_at write on delivery).
- plugins/message-webhooks.ts: per-process loop (every 2 s + kick after enqueue), stops on close.
- tasks/webhooks/prune.ts daily.
- api/tokens/[id]/webhook.{get,put,delete}.ts + webhook/deliveries.get.ts; manager-only like scope edits.
- registerConnectionWebhook: events = CONNECTION_UPDATE + MESSAGES_UPSERT only if the connection has an enabled message webhook; re-registered on config save/delete. Same URL/secret; never a customer URL.

### Delivery flow
Evolution MESSAGES_UPSERT -> evolution.post.ts (secret check as today; no secret configured = ack, nothing queued) -> extractHints -> enqueue (pending row per (webhook,chat), due = now + DEBOUNCE, count++ while pending and never claimed) -> ack 200 always.
MESSAGES_SET / anything else -> ignored.
Worker: claim due rows under a transaction advisory lock (claims serialized across replicas; per-webhook budget = 30/min minus attempts in the last 60 s minus in-flight), lease 60 s, per-claim owner, per-claim abort signal at 30 s -> assertPublicUrl at delivery (abortable) -> authorize token live -> scope/allowlist re-check (fail = dropped, logged) -> live read confirms an inbound row in the chat since the event (none = dropped) -> claim fence -> pinned dial -> POST signed body with configured auth header -> 2xx delivered | retryable (5xx/408/429/network) -> pending with due = now + backoff (cap attempts) | else failed. Each attempt logged.
Payload: {type:"whatsapp.messages.new", eventId, connectionId, chatJid, since, until, count, timestamp, hint}. No content, no pushName.

### Decisions
- fromMe: skipped (the agent's own sends would self-wake; nothing new to read).
- status@broadcast, *@broadcast, *@newsletter: skipped (read-messages excludes status; not conversations).
- protocolMessage/reaction/senderKeyDistribution: skipped (control records read-messages drops).
- messageTimestamp older than 24 h: skipped (history-like replay).
- Chat scope (M4): literal `chat_jid` (= the stored remoteJid), same as read-messages — a link never lets a token read the other half (`expandChat`), so a token scoped only to the partner would wake to nothing it can read. Partner-in-scope-only is dropped with its own reason (`admitChat` → `partner-only`), not delivered under the partner id. Allowlist: narrowing only; admits the chat or its partner. Partner = `lidLinks()` (message DB, `remoteJidAlt` on the LID chat's own rows), loaded only when the literal check fails; links unreadable with nothing cached = retry, no message DB = dropped. The payload's remoteJidAlt is never read. Hint `chatJid` = the event's own chat id, re-checked against the strict shapes (`isHintChatJid`; `buildHintBody` throws otherwise).
- Live read before delivering (M2: payload = hint, live read = fact). After the token/scope re-check, before the claim fence: `hasInboundSince` (evolution-db.ts) — any row of this account in the event's chat with `fromMe` not true and `messageTimestamp >= first_message_at − 1 s`. Read-only tx, 5 s `statement_timeout`, cancelled on the claim's signal, shared per-connection slot. Event's chat only: that is where the reported rows are, and the partner's rows can't confirm a hint about it. Found → continue; none → `dropped` ("no new message in the chat since <iso>; hint not confirmed"); no message DB → `dropped` ("message database not available"); error/timeout/429 → back to pending with back-off (attempt counted). Evolution sends the upsert after writing the row and delivery is ≥ DEBOUNCE (10 s) later, so one miss is a real miss. Not re-checked: content, deletion since, row kind (control rows are filtered at ingress only).
- DB-backed tests: `apps/web/test/message-webhooks-db.test.mjs` (`pnpm test:webhooks-db`, needs `TEST_DATABASE_URL`) — live read found / none / bound inclusive (real `hasInboundSince` SQL over a minimal `public."Message"`) / fromMe excluded / DB error → retry / no message DB → dropped; LID chat + phone-scoped token → dropped `partner-only`; LID chat + phone on allowlist (scope all) → delivered with the LID id; unlinked → dropped; links unreadable → retry. `lidLinks` is a test double there (the real read needs Evolution's chat indexes), so the links read itself is not covered.
- Claims (H1: a delivery past its deadline used to be abandoned, not cancelled — a 65 s DNS stall let the stalled run POST after the row was reclaimed and re-POSTed, and after a revoke had marked it `dropped`):
  - **Per-claim owner.** The claim sets `lease_owner = gen_random_uuid()` per row; every closing write (delivered, failed, dropped, back to pending) is fenced on `status = 'delivering' AND lease_owner = <claim's> AND attempts = <claim's>`. No match = claim lost: logged (event id), nothing written. A process-wide owner couldn't tell a stalled run from its own later claim of the same row.
  - **Lease from `clock_timestamp()`**, not `now()` (= transaction start, before the advisory-lock wait).
  - **Cancelled, not abandoned.** Each claimed row gets an AbortSignal firing at `DELIVERY_WORK_DEADLINE_MS` (30 s; + `DELIVERY_FINISH_MARGIN_MS` 10 s < `LEASE_MS` 60 s, pinned by the core test), armed when the claim returns. The guard's DNS (no timeout of its own) is wrapped in `abortable()`; the POST is destroyed on it. Aborted = retryable timeout through the fenced write. Every claimed row starts at once (claim limit = concurrency), since the deadline runs from the claim. `forEachBounded`'s per-item deadline stays as outer net only.
  - **Pre-dial fence.** Order: guard resolution → token/scope/allowlist re-check → live read in the message DB → `UPDATE … SET lease_until = lease_until WHERE <claim fence> AND lease_until > clock_timestamp() RETURNING 1` → dial with nothing awaited in between, at the address the guard returned. No row or signal aborted = nothing dialled. A revoke during a stall is therefore seen before sending.
  - Still at-least-once: a process dying after the receiver processed a POST but before the closing write is recorded leads to a reclaim and a repeat with the same `webhook-id`. The fence also can't stop a POST already in flight when another replica reclaims — the work deadline (30 s) ending well inside the lease (60 s) is what makes that not happen in normal operation.
- No folding into a claimed row (M1). The retry-time merge (newer pending row folded into the retrying one, dropped as "merged into") sent new messages under a `webhook-id` the receiver may already hold — attempt 1 reached it, we saw a timeout/502/reset — so its dedupe dropped them and they never woke it. Now:
  - Coalescing index = `(webhook, chat_jid) WHERE status = 'pending' AND attempts = 0`; enqueue's `ON CONFLICT` names the same predicate. A delivering or retrying row (`attempts >= 1`) is outside it, so a message arriving then inserts a fresh row with a new id.
  - Fresh row's `due_at` = greatest(now + debounce, last claim + debounce, `due_at` of the chat's retrying row) — can't overtake the retry's back-off; a failing receiver isn't hit on two timers. A row still `delivering` has no retry `due_at` yet; the claim spacing alone bounds that case (and a fresh row due before the retry is a different id, so nothing is lost).
  - `backToPending` = one fenced UPDATE (status, back-off `due_at`, last status/error, lease cleared); `attempts` and content kept.
  - A chat may hold one retrying row and one fresh pending row at once; the claim treats them as independent rows (ordered by `due_at`, both under the per-webhook cap).
- Requires `NUXT_WEBHOOK_SECRET`, failing closed (owner decision; review M2: without it `/api/webhook/evolution` is unauthenticated, so anyone knowing the route + an instance name could queue hints). Optional for connection events (payload = hint, live read decides); mandatory for message hints. One rule, `messageWebhooksAvailable()` = `useRuntimeConfig().webhookSecret` set (the accessor the route's check reads):
  - PUT that leaves the webhook on (enabled=true, or a new one with enabled absent) → 409 naming the setting; enabled=false, delete and rotation (keeps the stored switch) allowed. GET answers `available`; the dialog warns and keeps Enabled off.
  - `registerConnectionWebhook`: `MESSAGES_UPSERT` only when available **and** an enabled webhook exists. A failed `instanceHasMessageWebhook` read (L1) now throws instead of registering connection events only — that guess would drop `MESSAGES_UPSERT` from a connection that has a webhook; Evolution keeps its current set until the next attempt. Logged there, since the hourly task's onError is quiet for non-deadline errors; provisioning and save/delete already catch.
  - Route: `messages.upsert` while unavailable = 200, no DB work.
  - Worker: claims and sends nothing. Pending rows are **held**, not dropped (a secret set at the next deploy loses nothing), but expire: at most once a minute per process, one UPDATE drops `pending` rows (and `delivering` ones with a lapsed lease — nothing reclaims them while unavailable) created > 24 h ago, `last_error` = `held 24 h without NUXT_WEBHOOK_SECRET`. 24 h because a hint that old is stale anyway — the extractor already refuses payloads > 24 h old — so holding longer keeps nothing a late wake would still want. Rides the `message_webhook_events_due` partial index (pending/delivering only); with enqueue off, the held set only shrinks.
- Caps and rates (owner item 2, review M3: the rate cap was per token, so N tokens on one connection multiplied traffic — measured 60 POSTs/min on one connection):
  - Per org: ≤ `NUXT_MESSAGE_WEBHOOKS_PER_ORG` webhooks (default 10, `DEFAULT_WEBHOOKS_PER_ORG`), checked only when a save **creates** one (update never counts). 422 "This organization already has N message webhooks (the limit). Remove one first."
  - Per connection: ≤ `NUXT_MESSAGE_WEBHOOKS_PER_CONNECTION` **enabled** webhooks (default 3), checked when a save creates one on or turns one on. 422.
  - Both counted over webhooks on live tokens (not revoked, not expired) — a dead token's webhook can't deliver or be re-enabled, so it must not hold a slot. Org = `instances.org` of the webhook's connection.
  - Race: the save runs in one transaction under `pg_advisory_xact_lock(hashtextextended('message-webhooks:org:' || org, 0))`, read existing → counts → upsert. One org lock covers both caps (a connection's org never changes), so no lock ordering to get wrong.
  - Config `0` = no limit (same as the /mcp budgets); blank/unparseable/negative = default (`webhookLimit`, core, tested).
  - Per-connection delivery rate: `NUXT_MESSAGE_WEBHOOK_CONNECTION_RATE_PER_MINUTE` (default 30; 1–600, else the default, `connectionRatePerMinute`) in the claim, same arithmetic as the per-webhook budget (attempts in the last 60 s + live-lease rows) over every webhook on the connection (disabled ones too: their attempts were real POSTs), inside the same advisory-locked claim. Ranking per connection runs only over rows the webhook's own budget admits, so one webhook's backlog can't spend another's share. Over budget = stays pending, no attempt. No new index: `message_webhooks` per connection is tiny, attempts are found through `(webhook, at)` per webhook.
  - N3: enabling (create with enabled absent/true, or enabled=true) on an expired token = 422 "This token has expired."; enabled=false, rotation keeping the stored switch, delete stay allowed. Check moved from the PUT route into `upsertMessageWebhook`, which knows whether the save leaves it on.
- DB-backed tests for caps (in `message-webhooks-db.test.mjs`): 11th create in an org at default → 422 (and nothing inserted); update of an existing webhook with the org at the cap → 200; two concurrent creates at limit − 1 → exactly one 200, one 422; 4th enabled on one connection → 422, 4th created disabled → 200, then enabling it → 422, turning another off then enabling → 200; webhooks on a revoked/expired token don't count; connection rate: 2 webhooks on one connection with 40 due rows → ≤ 30 claimed within a 60 s window, each webhook ≤ 30, rest still `pending` with `attempts = 0`; expired token: create → 422, enabled=true → 422, enabled=false → 200, delete → 200; config 0 → no cap.
- Ingress: remoteJid must be a phone (`\d{5,20}@s.whatsapp.net`), group (`\d{5,40}(-\d{5,20})?@g.us`) or LID (`\d{5,40}@lid`) chat, else skipped; group stubs (messageStubType, no message) skipped; control check runs on content unwrapped from ≤ 4 wrapper levels (deeper = ordinary message, fail open).

## Owner decisions (9 Dec)
- Plan/org limits: keep defaults (3 enabled per connection, 10 per org), deployment-wide, documented as operator-configurable.
- Token rotation rotates the webhook's signing secret in the same transaction (`rotateWebhookSecretIn` inside `rotateToken`); webhook keeps delivering with the new secret. Returned once to a manager (`webhookSigningSecret`); the holder gets `webhookSecretRotated: true` only (they never see webhook secrets).

## Wake mode + minimum interval (migration 0035)
- Columns on `message_webhooks`: `trigger_mode` ('all' default | 'wake'), `wake_words` jsonb (≤ 20), `mentions_me` (default true), `min_interval_seconds` (10..86400, column default 10 = DEBOUNCE). Column defaults = old behaviour; a webhook created since gets 300 from the code (`DEFAULT_MIN_INTERVAL_SECONDS`), existing ones keep theirs.
- Ingress: `extractMessageItems` (core) keeps fromMe items plus in-memory `text` (conversation / extendedText / image+video captions after unwrapping), `mentioned` (row + node `contextInfo.mentionedJid`, bare) and `key.id`. `extractMessageHints` = items + `ALL_MODE_ACCEPTS` (unchanged all-mode behaviour, its tests unchanged).
- `messageTriggers`: all = !fromMe; wake = wake word (whole word, Unicode edges; substring for unspaced scripts without Latin letters) incl. fromMe but never `sentByApp`, or (mentionsMe, !fromMe) a mention of an own id.
- Own ids: `ownerJid` from `"Instance"` + LID via `lidLinks().lidOf` and `readOwnLid` (newest fromMe group row with a LID in `participant` or `participantAlt`, 3 s timeout); cached 10 min (1 min while incomplete). Enqueue waits ≤ 1.5 s for them, then queues an undecidable mention; delivery decides, retrying while the ids stay unknown.
- App's own sends: `app.message_webhook_own_sends` (instance, message_id), written by send-text-message / send-whatsapp-image (`noteOwnSend`), pruned after 2 days; read at enqueue and at the delivery check.
- Enqueue: one query for the connection's live enabled webhooks, then per webhook `hintsFrom(items, accepts)` and one INSERT per (webhook, chat). Non-triggering messages queue nothing; `count` = triggering messages.
- Delivery check (wake): `readChatMessagesSince` (the chat's rows since `first_message_at − 1 s`, 200 a page, ≤ 5,000, fromMe included, read-only, 5 s timeout, cancellable) re-evaluated with the webhook's current settings; none triggers → dropped.
- Interval, per (webhook, chat): new column `first_claimed_at` (set on first claim only). Enqueue due_at adds `max(first_claimed_at of not-dropped rows within interval) + interval`. The claim (advisory-locked) refuses an `attempts = 0` row while another not-dropped row of the chat was first-claimed within the interval — covers an enqueue whose snapshot missed a claim committing concurrently. Folding stays on the `attempts = 0` pending index, so later triggers fold into one row (M1 intact: never into a claimed row), new id per notice.
- Per chat, not per webhook — owner decision (10 Dec): the existing 10 s spacing is per chat, and a per-webhook gate would change the default (two chats within 10 s) and need a multi-chat notice body.

## Owner decisions (10 Dec)
- Interval stays per chat; documented in webhooks.md ("Pacing", settings list).
- Holder rotation: secret stays managers-only; the holder gets `webhookSecretRotated: true` and a notice to ask a manager (documented, "Token rotation").
- Own LID read from the account's own LID-addressed group rows (`readOwnLid`): kept; unit test with a realistic reforged 3.5.x upsert shape; to verify on a real account.
- Per-connection delivery rate configurable by the operator; per-webhook stays 30/min.
- Out of scope for wake words: document captions, edits (dropped as control records), polls (documented, "Wake mode").

## Review L3, L5, L6
- L5 (no host or contact number in logs or `last_error`): logs name event + webhook (token) ids and statuses only — chat id dropped from every line (1:1 chat = phone number), enqueue failures name neither chat nor host. Guard refusals → `guardRefusalText` (two fixed strings by net-guard's "does not resolve" phrase), socket/TLS → `networkErrorText` by `code` only (message never read), node:http build errors → `requestBuildErrorText`; all in core, tested with a host:port + phone number in the input. Attempt log `error` = same strings. Save-time 422 from `validUrl` still names the host (shown only to whoever typed it). net-guard's own `DNS lookup failed for <host>` line is pre-existing and outside this feature. The deliveries view still shows `chat_jid` (by design; its readers see the token's chats). Evolution route: the extractor's error logged by class only.
- L6: `EVOLUTION_WEBHOOK_BODY_LIMIT` = 1 MiB for `/api/webhook/evolution` (upserts batch + carry thumbnails; 413 = Evolution's retry ladder); bridge webhook stays 256 KiB. Larger = still 413, hint lost — documented ("When a notice is lost before it is queued").
- L3: enqueue's INSERT … ON CONFLICT retried on 40P01 (`retryOnDeadlock`, core, tested): ≤ 3 retries, jittered pause ≤ 50 ms, never past `ENQUEUE_DEADLINE_MS` from the start of the enqueue; other errors unchanged.
