# CLAUDE.md

Guidance for Claude Code (claude.ai/code) in this repo.

## What this is

One Nuxt/Nitro server, two surfaces:

1. **Web UI** — users create *connections*, mint connector tokens for them. Session cookie.
2. **MCP endpoint** — Claude connects to `/mcp` as custom connector. App-minted bearer token.

Connection = row in `instances` with `kind`; connector token bound to exactly one row. Four kinds:

- **`whatsapp`** — [Evolution API](https://doc.evolution-api.com/) instance, paired by QR, on deployment's configured Evolution server *or* user-supplied one.
- **`postgres`** — user-supplied PostgreSQL DSN.
- **`telegram`** — personal Telegram account linked by QR through `apps/telegram-bridge`, deployment's own bridge *or* user-supplied one. See "Telegram bridge".
- **`imap`** — user-supplied IMAP mailbox, username + app password. Read-only except saving drafts. Headers synced, bodies + attachments fetched live. See "IMAP connections".

`kind` read via `instanceKind()` in `mcp-scope.ts`. Column `NOT NULL` with `CHECK`, but function still refuses value running build doesn't know rather than serving as WhatsApp — rollback after migration added kind leaves such rows. Every per-kind branch = `switch` ending in `assertNever` (`shared/connection.ts`), never `if … else`, so adding kind fails compile everywhere not yet decided.

App's own data (users, sessions, organizations, connections + credentials, tokens) in Postgres, `app` schema migrated at boot — `NUXT_DATABASE_URL`, required. Same Postgres Evolution writes into (`public`) and Telegram bridge uses (`telegram`); that Postgres = only compose service not behind profile. Evolution API + its Redis needed **only for WhatsApp connections** — behind `whatsapp` compose profile; `NUXT_EVOLUTION_*` vars optional.

`README.md` = public landing page (logo, links, screenshots, features, quick start) — keep short. Operator manual in `docs/`: `self-hosting.md` (root `docker-compose.yml` + `.env.selfhost.example`, published images), `deploy-railway.md`, `development.md` (local setup, networking tables, Linux firewall rule), `whatsapp.md`, `telegram.md`, `postgres.md`, `imap.md`, `alerts.md`, `webhooks.md`, `two-factor.md`, `using-automata.md`, `releases.md`, `billing.md`; `docs/README.md` indexes them. Code-level rules too long for this file live in `docs/internals/` (alerts, billing, imap, media, postgres-guard, evolution-fork, whatsapp-reads, whatsapp-state, whatsapp-identity, telegram-app) and in `apps/cloud/CLAUDE.md` + `apps/telegram-bridge/CLAUDE.md`; this file keeps a digest + "read before touching" pointer under each original heading. Read before anything involving Docker or local stack; this file covers code. Two compose files: `docker-compose.dev.yml` = services only for dev; `docker-compose.yml` = full self-host stack, separate project name `automata`. Third self-host path: `docker/aio/` = all-in-one image, everything in one container — see "All-in-one image".

**Status:** product loop works end to end for all four kinds — sign up (creates organization), invite colleagues, create connection, pair by QR (importing number's WhatsApp history as it connects), link Telegram by QR, or paste DSN, per-connection dashboard, assign connections to members, connector token provisioning with per-chat, per-folder or per-table scoping. Forty MCP tools, gated by kind:

- `whatsapp`: `get-connection-status`, `list-chats`, `read-messages`, `search-messages`, `get-whatsapp-group-info`, `get-whatsapp-profile-picture`, `send-text-message`, `send-whatsapp-media`, `forward-whatsapp-message`, `send-whatsapp-reaction`, `send-whatsapp-poll`, `send-whatsapp-location`, `send-whatsapp-image` (deprecated), `mark-whatsapp-read` (opt-in), `download-whatsapp-media` (opt-in)
- `telegram`: `get-telegram-status`, `list-telegram-chats`, `read-telegram-messages`, `search-telegram-messages`, `send-telegram-message`, `send-telegram-media`, `send-telegram-poll`, `send-telegram-image` (deprecated), `download-telegram-media` (opt-in)
- `whatsapp` + `telegram` (`uploads/` group): `create-upload-link`
- `postgres` (`sql/` group): `get-database-info`, `list-tables`, `describe-table`, `run-query`, `run-statement` (write), `analyze-db-health`, `get-top-queries` (all-tables tokens only), `explain-analyze` (opt-in)
- `imap`: `get-mailbox-status`, `list-mail-folders`, `list-emails`, `search-emails`, `read-email`, `get-email-attachment`, `create-email-draft` (write)

WhatsApp or Telegram connection that drops emails everyone who can reach it, emails again on recovery — see "Disconnect alerts". WhatsApp connector token may carry an outbound webhook posting "new messages in chat X" hints — see "Outbound message webhooks".

Organization may hold **several** connections of any kind. Each = row in `instances`, owned by organization not person; each MCP token bound to exactly one, issued to exactly one member. See "Organizations and roles".

## Commands

Package manager **pnpm**, pinned `pnpm@11.22.0` via `packageManager`. No npm/yarn.

Run from repo root — root scripts delegate with `pnpm --filter web`:

```bash
pnpm install          # postinstall runs `nuxt prepare` in apps/web
pnpm services:up      # postgres only (compose)
pnpm services:up:whatsapp   # + redis, evolution
pnpm services:up:telegram   # + telegram-bridge
pnpm bridge:dev       # the Telegram bridge on the host, http://localhost:8095
pnpm bridge:typecheck # the bridge; `pnpm typecheck` does not cover it
pnpm cloud:dev        # the hosted-only cloud service, http://localhost:8096
pnpm cloud:typecheck  # the cloud service; not covered by `pnpm typecheck` either
pnpm dev              # Nuxt on the host, http://localhost:3000
pnpm typecheck        # nuxt typecheck across app + server
pnpm test:emails      # account-email snapshots + rules (node --test; UPDATE_SNAPSHOTS=1 to accept)
pnpm test:media       # streaming base64 decoder behind WhatsApp media downloads (node --test)
pnpm test:pg-guard    # SQL guard's reaching-builtin gate (node --test)
pnpm test:rate-limit  # MCP rate limit: body counting + bucket arithmetic (node --test)
pnpm test:analytics   # PostHog privacy options + URL scrubbing (node --test)
pnpm test:throttle    # sign-in/code throttles can't be flushed (node --test)
pnpm test:telegram-bridges  # which Telegram bridges are the deployment's (node --test)
pnpm test:telegram-search   # Telegram search-term classification + CJK class = migration 0010 (node --test)
pnpm test:telegram-poll     # Telegram poll cross-field rules: quiz answer, regular refusal (node --test)
pnpm test:interactive # WhatsApp buttons/list/template text in reads (node --test)
pnpm test:jid         # WhatsApp read/search/media-download refuse a bare number as jid (node --test)
pnpm test:webhooks    # message webhooks: hint extraction, what wakes, signing, backoff, body shape, the dialog's session (node --test)
pnpm test:webhooks-db # message webhooks against real Postgres: claim/lease/fence, coalescing, secret, live read, caps (TEST_DATABASE_URL, else skipped)
pnpm test:pairing-number  # phone number for a WhatsApp pairing code: formatting dropped, nothing guessed; refusal wording (node --test)
pnpm test:whatsapp-logout # why WhatsApp ended a session, from Evolution's stored close (node --test)
pnpm test:group-lookup    # what a failed WhatsApp group lookup says, both Evolution answer shapes (node --test)
pnpm test:mentions        # WhatsApp @mention checks: jid shape, text carries each tag (node --test)
pnpm test:send-file       # file sniffing by magic bytes, send file names, photo cap (node --test)
pnpm test:cursor          # read cursor encode/decode, kind + chat bound (node --test)
pnpm test:imap-search     # ceiling on IMAP search answers, real imapflow client against fake server (node --test)
pnpm build            # production build -> apps/web/.output/
pnpm listings:check   # directory listings agree with package.json version + tool names
pnpm release:version X.Y.Z   # write version into package.json + every listing
pnpm listings:tools <url>    # regenerate lhm.plugin.json tool list from a live server card
pnpm cloud:crm-backfill      # one-off Brevo upsert of every user (hosted)
pnpm services:down / :logs / :ps
```

Nuxt deliberately **not** in compose (HMR); no `predev` hook — bring services up yourself. No lint config, **no test framework**: only automated checks = the three typechecks + every `pnpm test:*` script above (Node's built-in runner over small modules without app imports, nothing else), except `pnpm test:webhooks-db` = the one DB-backed suite: real `message-webhooks.ts` in plain Node via `apps/web/test/support/nuxt-shim.mjs` (resolve hook for aliases + extensionless `.ts`; auto-imports bound as globals to the real modules named in `.nuxt/types/nitro-imports.d.ts`, doubles only for `useRuntimeConfig`, `createError`, `registerConnectionWebhook`, `lidLinks`); creates and drops its own `automata_test_<pid>` database from `TEST_DATABASE_URL` (role may create databases), real migrations; unset = every test skipped.

## Environment

One `.env` at repo root serves all. Compose reads by adjacency; Nuxt reads because every `apps/web` script loading env (`dev`, `build`, `preview`, `generate`) passes `--dotenv ../../.env`. `.env.example` documents every var.

Nuxt overrides `runtimeConfig` only from `NUXT_`-prefixed vars, so some values duplicated under two names (`WEBHOOK_URL` for compose, `NUXT_WEBHOOK_URL` for Nuxt) — **keep pair in sync**. That pair = only dev/prod difference; no environment branch in code.

## Layout

```
apps/web/                    Nuxt 4 app. srcDir = app/. Own Dockerfile (context = repo root).
  app/pages/                 index, login, signup, verify-email, forgot-password,
                             reset-password, no-organization, team, welcome,
                             profile, billing, invite/[code], instances/{index,new,[id]}
  app/components/            app components + ui/ (shadcn-vue, bare names)
  app/composables/           useSession (user + org + role), useOrg, useConnectionState,
                             useReconnect, useTablePage, useTokenScope, …
  app/middleware/            auth.global.ts — session + organization gate
  modules/mcp-token-route.ts local Nuxt module — registers /mcp/:token
  server/api/                auth/, org/, invites/, instances/, tokens/, telegram/,
                             webhook/, billing/, onboarding/, hosted.get.ts
  server/mcp/index.ts        default MCP handler (auth middleware)
  server/mcp/tools/<group>/   one file per tool, auto-discovered. A group is
                              usually a kind; `sql/` is the exception and serves
                              every SQL kind. `defineKindTool` is what gates a
                              tool, not the directory
  server/db/migrations.ts    the app schema — append-only, applied at boot
  server/utils/              app-db, account, session, org, invites,
                             mcp-auth, instances, tokens, evolution, evolution-db,
                             mentions, redact, net-guard, keyed-resource,
                             db-rows, sql-engine, pg-pool, pg-guard,
                             pg-run, pg-catalog, chats, alerts, mailer,
                             mcp-kind-tool, mcp-clients, mcp-rate-limit, token-bucket, redis, tool-calls, telegram, telegram-bridges, telegram-search, telegram-db,
                             telegram-instances, imap-client, imap-uid-search, imap-sync, imap-db, unpaired-reaper, lid-guard,
                             email-verification, password-reset,
                             mail-format, chat-jid, whatsapp-groups, whatsapp-identity, whatsapp-interactive, mfa, totp,
                             webauthn, entitlements, hosted-events, cloud, mcp-scope, send-ack,
                             signup-policy, login-throttle, lookup-cache, deadline,
                             body-limit, search-terms, html-text, pg-socket, shared-cache,
                             request-abort, media, whatsapp-media, telegram-media,
                             send-file, send-media, send-uploads, file-sniff,
                             whatsapp-mentions, read-cursor, pg-health,
                             message-webhooks, message-webhook-core, …
  server/emails/             account-email templates (layout.ts + account.ts). Not auto-imported;
                             no Nuxt imports, so test/emails.test.mjs loads them into plain Node
  public/email/              automata-email-logo.png, the emails' header image
  shared/connection.ts       InstanceKind, assertNever — imported as #shared
apps/telegram-bridge/        Telegram MTProto service (teleproto). Own Dockerfile,
                             `telegram` schema of the shared Postgres. See "Telegram bridge".
apps/cloud/                  hosted offering only: plans, Stripe, outbox consumers. Own
                             Dockerfile, `cloud` schema. See "Plans and billing".
docker-compose.dev.yml       services only, NOT Nuxt
docker/aio/                  all-in-one image: Dockerfile + rootfs/ (s6 service tree,
                             automata-env). See "All-in-one image".
```

Aliases resolve relative to `apps/web` (Nuxt root), not repo root: `~`/`@` → `apps/web/app/`, `~~`/`@@` → `apps/web/`, `#shared` → `apps/web/shared/`. `apps/web/tsconfig.json` holds no compiler options — only references four generated `.nuxt/tsconfig.*.json` projects. Never hand-edit `.nuxt/`.

## The auth split (load-bearing)

Two surfaces have **entirely separate** credential paths; no shared "get current user" helper. Central invariant — don't collapse.

| | Web UI | MCP |
|---|---|---|
| Credential | Session cookie (`automata_session`, `httpOnly`) | `Authorization: Bearer` or `/mcp/<token>` |
| Resolved by | `server/middleware/session.ts` → `utils/session.ts` | `server/mcp/index.ts` → `utils/mcp-auth.ts` |
| Context key | `event.context.user` | `event.context.mcpAuth` |
| Backend client | `evolutionClientForInstance(instance)` / `withPg(instance, …)` | `useEvolutionClient()` / `withPg(instance, …)` |
| On failure | 401 JSON | 401 **+ `WWW-Authenticate`**, JSON-RPC shaped |

Three things enforce it:

- `server/middleware/session.ts` returns early on any `/mcp*` path, so cookies never parsed there. Without early return, browser signed into app could authenticate MCP tool call with cookie.
- `useEvolutionClient()` reads `event.context.mcpAuth`, no branch reaching session user; throws 401 if key absent, again if connection not WhatsApp.
- MCP tokens minted by app (`wamcp_` + 32 random bytes), stored **only** as SHA-256 hash in `app.mcp_tokens`. Browser sessions same: cookie = 32 random bytes, `app.sessions` holds only hash. Token resolves to one `instances` row, carrying that account's Evolution token.

`McpAuth` = **union discriminated on `kind`** — `{ kind: 'whatsapp', evolution }`, `{ kind: 'telegram', telegram }`, `{ kind: 'postgres' }` or `{ kind: 'imap' }`. Union not optional fields, so handler reaching for `evolution` must first establish WhatsApp. Postgres + IMAP carry no credential object: DSN lives on instance row, `withPg()` only reader; copying into request context = second live copy of user's DB password for nothing.

**Failure-mode semantics matter:** DB outage answers **503**, never 401. 401 tells client credential bad — MCP client discards token it should keep, browser user silently signed out mid-outage. Both surfaces distinguish: `resolveMcpAuth` and `getSessionUser` return `undefined` (→ 401) only when query ran and found no usable row; any thrown error → `appDbUnavailable()` (503). `checkPassword` same for login form. Preserve in new auth code: `catch` on auth read must never produce `undefined`.

**Handled `createError` not logged by Nitro.** Only unhandled/fatal errors reach its error handler, so deliberate 503 = response with *nothing* in server logs — outage becomes guesswork. Admin-auth and session failures log underlying cause themselves, say which of two fixes applies. Same for any handled error operator needs to diagnose.

## Who may sign up

`server/utils/signup-policy.ts` gates every signup **without** invitation; invitation path untouched in every mode. `NUXT_SIGNUP` = `open` | `invite-only`, default `invite-only`, unknown value read as invite-only (typo must not open door). Invite-only + `NUXT_SIGNUP_CODE` set → code required, **first account included** — else whoever finds fresh public install first becomes admin. Invite-only, no code → first account on empty DB only, decided by `claimFirstAccount()` *inside* signup transaction under `pg_advisory_xact_lock`, so two racing first signups can't both win; read failure = 503, never allow. Wrong code throttled per IP (`login-throttle.ts`, `signup-ip:` key) and logged. `/api/auth/signup-policy` tells UI `open` / `code` / `closed`, never code. Why matters: every self-signup = new org admin on our Evolution and bridge, and with `NUXT_ALLOW_PRIVATE_TARGETS` stranger's DSN reaches private network.

## Plans and billing (hosted offering)

Full rules: `docs/internals/billing.md` (web side, plan limits, history limits, PostHog, promo, consent) and `apps/cloud/CLAUDE.md` (cloud service: Stripe, outbox consumers, CRM, revenue, erasure). **Read before touching** `entitlements.ts`, `cloud.ts`, `hosted-events.ts`, `weekly-tool-calls.ts`, `promo.ts`, billing routes, `historyLimited()`, analytics, or anything in `apps/cloud`.

- Hosted mode = `NUXT_CLOUD_URL` set (`hostedMode()`); unset = no billing anywhere, no events, no limits written. Legacy `NUXT_BILLING` without it still fails closed.
- Web knows numbers (`max_*`, NULL = unlimited), never plan names or Stripe; cloud writes limits. Changes reach cloud only via `app.hosted_events` outbox, written in same tx as the change. Never call cloud inside a transaction.
- Limit checks at choke points under org row `FOR UPDATE` (`assertCanAdd`). Refusal = 402 `plan_limit`; over-limit MCP token = 403 (`mcpLimitRefusal`), weekly cap = 429 — **never 401**; read failure 503.
- History limits = one rule, `historyLimited()`: `recent_history_only` **and** deployment's own backend; BYO never limited. Telegram cap enforced by bridge, fails closed on old bridge.
- Outbox payloads never carry credentials, DSNs, hosts, chat ids, content, tool args; `reason` never leaves app DB.

## First-run setup

`/welcome` (`pages/welcome.vue`, `server/utils/onboarding.ts`): pick connector → name + credentials → scan (WhatsApp/Telegram) → first token → (self-hosted) update mail. **Only first admin of new org:** `createOrganizationFor` writes `app.organizations.onboarding_for = user`, **picking connector**, finish or skip (`POST /api/onboarding/finish`) clears it conditionally — so walking away mid-run (tab closed at QR) returns to ordinary screens, never step 1 (where plan at its limit can't pick); run in progress continues via `useState('welcome:active')` (this page load only), middleware sends `/welcome` without flag or live run to `/instances/:connection` or `/instances`; existing orgs NULL (migration `0029`), invited members never match, accepting invite moves user to org that doesn't name them. Surfaced as `membership.onboarding` on `/api/auth/me`; middleware sends `/instances` and `/instances/new` there, plus return from Checkout (#385): `?checkout=cancelled` (cloud's `cancel_url`) redirected by middleware, `?checkout=success` by `billing.vue` once it confirmed trial — Billing itself stays reachable mid-setup. Pure presentation — each step = ordinary component + route: `ConnectionCreateForm` (shared with `/instances/new`, emits `created`), `InstanceWhatsapp`/`InstanceTelegram` with `setup` (pairing screens only, emit `paired`), `McpTokens` (`openCreate` exposed **before** its first `await` — after it, parent's ref resolves without it; emits `created`). Progress after create lives in URL (`?connection=&step=`); `offersUpdates` read once at load, since flag gone by step 5.

**Update mail = self-hosted only, opt-in by submit.** `POST /api/onboarding/updates` (admin) posts `{ email, version }` to `NUXT_SELF_HOST_UPDATES_URL` (default `https://billing.getautomata.app/self-host/updates`, `off` hides it; 404 in hosted mode). Cloud side `self-host-updates.ts`: public route, throttled per caller + total, same answer new or not, `cloud.self_host_subscribers` then Brevo `BREVO_SELF_HOST_LIST` via `crm.addToList` (list id only, no attributes), retried every 10 min. **Double opt-in** with `BREVO_SELF_HOST_DOI_TEMPLATE`: `crm.requestDoubleOptIn` instead (Brevo mails template, adds on click, redirects to `GET /self-host/confirmed`, static page in `self-host-confirmed.ts`, own CSP); every call = real mail, so **≤ 1 per address per day** via `doi_sent_at` claimed by conditional UPDATE before call — handed back only when Brevo answered retry/auth (no answer = may have sent, kept); permanent refusal in this mode never sets `refused_at` (wrong template id looks same), kept for a day. Cloud answers `confirm`, setup page says check inbox. Copy promises breaking changes + security advisories only, no marketing — mail to that list must keep it.

## Email verification

`server/utils/email-verification.ts` = one file minting, resolving, spending. Covers self-signup, invited signup (holding forwarded link ≠ holding inbox), profile email change. `NUXT_EMAIL_VERIFICATION` = `auto` | `required` | `off`, default `auto` = on iff `NUXT_SMTP_HOST` set; unknown value read as `required`. `required` without SMTP → 503 + log, never unverified account.

**Signup has no `app.users` row until verified.** Pending signup = row in `app.email_verifications` carrying finished password hash, invite id, `first_account_only`; holds **no** unique claim on address, so several may name one, first to verify wins (`createUser` 409 for rest). That *is* anti-squatting property — never add `email_verified` column on users with unverified rows taking unique index. Same transaction as unverified signup runs at verify time (`claimFirstAccount`, `createUser`, org or invite acceptance), with row's `DELETE … RETURNING` as first statement, so spend rolls back with failure and two verifies of one row can't both win. Invitation re-read at verify — may be revoked meanwhile. Permanent refusal (409/422/403) deletes row.

Rules easy to undo:

- **Link built from `NUXT_PUBLIC_APP_URL` only**, never request origin — `Host` is requester's choice, link pointing there hands them token. Unset → mail carries code only. (`inviteUrl` does fall back to request origin; harmless there since link shown to admin who made it.)
- **Link spent only by POST** (`/api/auth/verify/link`, Confirm button on `/verify-email`), never on GET/page load — mail scanners open links.
- **Link proves address, signs in only browser holding that row's `automata_verify` cookie** (`pending_hash` returned by spend, compared in `complete()`). Any other browser: account created, answer `signedIn: false`, page sends to `/login`; its own unrelated verify cookie left alone. Else stranger signs up with own mailbox, forwards link, victim pressing Confirm signed into stranger's org — every connection they set up lands there. Confirm screen names address first via `link-info` (POST, never spends).
- **Invited signup and email change finish only where started** (`mustFinishWhereStarted`): link without row's cookie (change: or session as `user_id`) = 403 `verification_other_browser`, thrown inside spend tx so row survives, kept out of permanent-refusal DELETE. Else leaked invite code + invitee's click = account under leaker's password in org; change confirmed anywhere = address handed to asker. Mail and Confirm page name org + role. Self-signup stays unbound.
- **Code bound to `automata_verify` cookie** (path `/api/auth/verify`, so `/verify-email` page fetches pending row client-side only — SSR request never carries it). Five wrong codes delete row; resend rotates code + link but resets **neither** attempts nor expiry.
- **Signup answer identical whether address registered.** Registered address gets "you already have an account" mail instead of code — no enumeration through signup form.
- **Wrong codes also capped per address, across all rows and clients** (`assertVerifyCodeAllowed` in `login-throttle.ts`, 10 per 15 min). Per-row five resets with every new signup for address, so per-row alone = unbounded guessing. Locks **code only** — never put on link path, link = owner's way out — checked before any write so locked address can't burn owner's row. Never replace with per-address mail cap: that withholds mail itself.
- **Mail cooldown keyed on client IP + address, never address alone** — else stranger resubmitting victim's address each minute keeps owner from ever getting code: squatting moved into throttle. Per-IP hourly cap bounds flooding.
- **Email change: old address stays sign-in until confirmed**; one pending change per account; taken-address check runs first (signed-in user, 409 fine); old address mailed notice on success.
- Mail send failing deletes row, answers 503 — pending signup nobody can finish worse than error.

Existing accounts never asked to verify; mode `off` keeps old password-only email change.

## Account deletion

`server/utils/account-deletion.ts` = one file deciding and doing it; profile page's **Delete account** (`DeleteAccountDialog.vue`) → `GET /api/auth/account/deletion` (preview, changes nothing) → `POST /api/auth/account/delete` (`currentPassword`; typed `DELETE` = browser-only typo guard). Three outcomes: **account** (member, or admin beside another admin — org + connections stay, `created_by` set null), **account-and-org** (only member — org and every connection go), **blocked** (only admin with other members — 409, same refusal as `acceptInviteInto`/`removeMember`).

Rules easy to undo:

- **Connections through `deleteInstance()`, one by one, before transaction** — `instances.org` RESTRICT exists so org can't vanish from under live socket/bridge session. First failure stops it (503 naming connection), account intact.
- **Decided again under lock**: org row `FOR UPDATE` (= `assertCanAdd`'s lock, so invite accept serialises) + memberships; answer changed since preview (someone joined/left, connection added) → 409, nothing deleted. Never delete what dialog didn't name.
- Rest = schema's: every FK to `users` cascades or sets null (sessions, factors, tokens, assignments, verifications, resets); every FK to `organizations` but `instances` cascades. New table naming user/org = decide its `ON DELETE`.
- Outbox in same tx: `member.removed` (seats), `org.deleted` (cancels subscription), **`user.deleted`** → cloud CRM consumer **deletes** Brevo contact by `ext_id` (404 = done) and its `crm_last_use` row; analytics-erasure consumer deletes PostHog person (+ `org.deleted` → group name). Account-deleted notice mailed after commit (`notifyAccountDeleted`).
- **Earlier outbox rows scrubbed, not deleted, same tx** (`scrubPersonalData` in `hosted-events.ts`, #322): `user.signed_up` − `email`/`name`, `user.email_changed` − `from`/`to`, and with account-and-org `org.created` − `name`. Per type, never "these keys from every row" — `member.role_changed` `from`/`to` = roles, kept. Types literal in SQL (partial indexes `0033` must match), not gated on hosted mode. New payload key about person = add there. Evolution's `"IsOnWhatsapp"` not touched (server-wide, no `instanceId`, message DB read-only; contacts' numbers aren't requester's data and can't be traced to account) — bounded by age instead (`DATABASE_SAVE_IS_ON_WHATSAPP_DAYS`, purged hourly since fork 3.4.0). Cache stays **on** (we rely on it), set explicitly in every deploy config since fork image's `.env.example`-as-`.env` turns it on anyway; own number on request = `docs/billing.md` "Data deletion requests".

## Password reset

`server/utils/password-reset.ts` = one file minting, mailing, spending. "Forgot password?" on `/login` → `/forgot-password` (address, then code + new password); mail link → `/reset-password?token=`; admin's "Send password reset" on Organization page (`/team`) → `POST /api/org/members/:id/password-reset`. Row in `app.password_resets`, one per account (new replaces old), link + six-digit code, 30 min. Needs SMTP — none = 503 + log, page says so, Organization page button hidden (`/api/org` `passwordReset`); operator's fallback = DB recipe in `docs/self-hosting.md`.

Rules easy to undo:

- **Reset never signs in.** Ends at "now sign in" → password, then factor; `startSession` never reached from here. Also why code isn't bound to cookie: admin-started reset has no waiting browser, binding protects nothing when nobody signed in. Signing in from reset = 2FA bypass, plus verification's forwarded-link trick (stranger's account, victim's click).
- **No enumeration.** Request answer identical either way; unknown address gets **no mail**; account read awaited (outage = 503, says nothing), row write + mail run after answer (`event.waitUntil`), so neither timing nor mail failure tells. Throttles counted for unknown addresses too. Every code failure = same 400 `reset_invalid`.
- **Spent by `DELETE … RETURNING` in tx setting password**, joined to `app.users` on `email = row.email` — row dies when account's address changes, by either path, without either path knowing about resets. Same tx deletes **every** session of account (this browser's too) and its `login` `mfa_challenges`.
- **Wrong codes claimed on row before compare** (`UPDATE … attempts + 1 … RETURNING`), fifth deletes row; plus `assertResetCodeAllowed` per address + per IP (10/15 min) and per address 30/day, checked before any read. Daily cap = real bound: new row = 5 new guesses.
- **Link from `NUXT_PUBLIC_APP_URL` only; spent only by POST**; `link-info` (POST) names account, never spends.
- **Mail throttle IP + address**, never address alone (squatting rule); per-IP hourly cap. Admin path: per target 5 min, per admin 10/hour.
- **Admin starts mail, nothing else.** No request body; recipient = member's stored address; admin never sees link/code/password; mail names org, never admin. 404 for other org's user (`requireOrgMember`). No `hosted_events` row — no type for it.
- **Tokens untouched**, like DSN change. Password-changed notice (`notifyPasswordChanged`) after reset and after profile change, says so.

## Two-factor sign-in

Web UI only — MCP tokens untouched, auth split intact. Opt-in per user: TOTP (`totp.ts`, hand-rolled RFC 6238 on `node:crypto`, verified against Appendix B vectors) and WebAuthn passkeys/security keys (`webauthn.ts`, `@simplewebauthn/server`), plus recovery codes. Passkey = **second factor only**, never passwordless. `docs/two-factor.md` = operator side.

**Row in `app.sessions` means fully signed in.** Password-OK-factor-owed sign-in = row in `app.mfa_challenges` + `automata_mfa` cookie scoped to `/api/auth/login`; becomes session only via `finishLoginChallenge()`. So `getSessionUser`, session middleware, every `requireSessionUser` caller unchanged, can't be handed half-finished login. Never add "mfa pending" flag to sessions — every reader of sessions would have to remember to check it.

Rules easy to undo:

- **`login.post.ts` fails closed.** Factor read throwing = 503, never fall through to `startSession` — that signs 2FA account in on password alone. Challenge lookup throwing = 503 (`resolveLoginChallenge`), same rule as `getSessionUser`.
- **Every single-use thing spent by conditional write**, so racing duplicates can't both pass: TOTP `last_step` moves forward only (`UPDATE … WHERE last_step < step`) = replay guard; recovery code `WHERE used_at IS NULL`; passkey prompt challenge nulled `WHERE webauthn_challenge = expected` *before* verifying; login challenge deleted `RETURNING` before `startSession`; attempt claimed `WHERE attempts < 5` *before* answer checked (`claimLoginAttempt`) — counting after check let parallel burst all read `attempts = 0`. Five answers spend challenge → password again. One live login challenge per user: `startLoginChallenge` deletes others under user row lock, else K password logins = K×5 guesses. In-memory per-account throttle (`claimAuthAttempt`, checked and counted with no `await` between, success forgiven) = speed bump only, like invite mail. Password step's per-email + per-IP cap (`claimPasswordAttempt` in `login-throttle.ts`) same shape: counted *before* `await checkPassword`, handed back on success or outage — record-after-check let concurrent burst carry any number of guesses. **Throttle state not flushable**: every `login-throttle.ts` count (password, signup/verify/reset codes, reset 30/day) lives in `AttemptLog` (`attempt-log.ts`): eviction = expired keys, then fewest attempts first, **never key at its limit** below `hardCap`, in batches (≥ 10% of `softCap` new keys between passes, so flood can't make each request sort map). Old maps evicted oldest-inserted first = victim's key, so made-up addresses reset every cap. Client address counted per IPv6 /64 (`throttleAddress`). Logs built lazily (`failures()`, `resetDaily()`) — top-level `new AttemptLog` is #287 TDZ shape. `pnpm test:throttle` pins it.
- **`requireCurrentPassword` throttled per account** (`claimAuthAttempt` under `reauth:<id>`, claimed before compare, forgiven on success or outage). Unthrottled, stolen session guessed password at scrypt speed — password must stay second proof beyond cookie.
- **Adding factor needs current password, not just removing.** Stolen session enrolling attacker's authenticator locks owner out. First factor (decided under `lockUserFactors` row lock, so two enrolments agree) mints recovery codes and calls `endOtherSessions`; last factor removed deletes recovery codes in same transaction. Recovery codes alone ≠ factor.
- **RP ID and origin from `NUXT_PUBLIC_APP_URL`, never request `Host`.** Unset → passkey routes 501, UI hides them. Domain change kills every passkey; TOTP survives.
- **Unconfirmed TOTP secret = setup's password check carried forward**, so `totp/confirm` (session only) bound like login challenge: `setup_session` must match, 15 min from `created`, 5 codes claimed before check (`claimTotpSetupAttempt`), stale row deleted on refusal. Never confirm pending secret without it.
- **Passkey and registration challenges in DB** (`mfa_challenges.purpose`), not memory — second replica must finish what first started.

TOTP secret = plain column, same trade as `instances` credentials. Recovery codes 60-bit random, stored SHA-256 (fast hash fine at that entropy).

## MCP wiring

Built on `@nuxtjs/mcp-toolkit` (**pinned to 0.19.0**). Auto-imports `defineMcpHandler` / `defineMcpTool`, configures server via `mcp` key in `nuxt.config.ts`.

**Adding tool:** drop file in `apps/web/server/mcp/tools/<group>/` — discovery automatic + recursive, no registration — define with `defineKindTool` from `server/utils/mcp-kind-tool.ts`, never `defineMcpTool` directly. Every tool: explicit `name`, `title` (shown in client UI), `description` written for model, `summary` (one plain sentence for people, no argument names or backticks — token setup's info tooltip; required, so tool without one fails typecheck), accurate `readOnlyHint` / `destructiveHint`. Copy `whatsapp/get-connection-status.ts` (read) or `sql/run-statement.ts` (write).

**Every tool gated on kind and scope.** `isToolAllowed(event, name, kind)` checks both, both fail closed. Kind half not decoration: Postgres token minted with `all_tools` would otherwise register `send-text-message`, whose handler calls `useEvolutionClient()` on row with no Evolution credentials. Which tools *exist* = property of connection; which token may call = property of token; only order that composes.

**Tool declares one kind or several.** `defineKindTool`'s `kind` takes array for tool whose meaning genuinely identical across engines — `sql/` set, whose arguments and promises don't change with engine, because `sql-engine.ts` absorbs difference and per-kind `instructions` carry what model needs. **Not** way to share tool whose arguments differ: why Telegram has `read-telegram-messages` rather than second kind on `read-messages`; reasoning stands. Multi-kind tool must state `group` explicitly — no single kind to infer from.

**`group` no longer names kind; nothing may assume it does.** Only directory label — `sql/` serves every SQL kind. Tool→kinds mapping lives in `TOOL_KINDS` in `mcp-kind-tool.ts`, written by same call installing `enabled` gate, read via `kindsForTool()` / `toolServesKind()`. `api/instances/[id]/mcp-tools.get.ts` = one consumer, must keep using that not `group`: it renders scope picker; picker matching nothing offers no tools → mints token that can call none.

Four facts about discovery, verified against 0.19.0, not worth rediscovering:

- **Tool name comes from file basename, never directory.** `_meta.filename` set with `path.split('/').pop()` (`loaders/utils.js:94-96`); fallback in `definitions/utils.js:13-16` kebab-cases only that. Moving tool between group dirs can't rename it — what made `tools/` → `tools/whatsapp/` move safe, later `tools/postgres/` → `tools/sql/`, for every `tool_names` row already minted. Every tool sets `name` explicitly anyway.
- **`group` = exactly directory segment** (`loaders/utils.js:167-178`), read back as `def.group ?? def._meta?.group`. Used only by `filterRawDefinitions` (`definitions/listings.js:29-32`) when caller passes explicit group filter — app never does — and as `_meta` on listing. Cosmetic here; makes non-kind group safe.
- **Basename collisions global, not per-group.** `loaders/index.js:19-34` only warns, then `McpServer.registerTool` throws on duplicate. Keep every basename unique across groups. (One shared file for several kinds satisfies this — other reason `sql/` is one dir not two.)
- **`filterByEnabled` runs before registration** (`utils.js:36` then `:73`), so tool disabled for request never registered. Makes kind gate real enforcement, not hiding.

**`enabled` evaluated twice per request per tool** — once in `filterRawDefinitions` via `handler.js:12`, again in toolkit's own `filterByEnabled` (`utils.js:17-24`). Keep synchronous property read.

**Per-kind `instructions` cannot be getter, non-obvious.** `createMcpHandler` calls `resolveConfig(config, event)` as *first* statement (`utils.js:195`), reaches auth middleware only at `:208`, so anything read off handler object — getter included — fires before `event.context.mcpAuth` exists, would serve one kind's prose to other every request. Working seam: `mcp:config:resolved` Nitro hook at `:203`, fires inside `next()` on object handed to `createMcpServer`; `server/plugins/mcp-instructions.ts` uses it. `mcp.name` genuinely can't vary — read in same too-early pass. `nuxt.config`'s `instructions` stays WhatsApp text so regression degrades to today's behaviour; toolkit logs throwing hook rather than swallowing. Hook type declared locally in `server/types/mcp-hooks.d.ts` because toolkit ships augmentation outside its `exports` map. **Toolkit bump = re-check that ordering.**

**WhatsApp message content in reads** — reactions excluded by default, control records dropped and counted, edits unwrapped and kept, interactive messages as text: full rules in `docs/internals/whatsapp-reads.md` "Message content in reads". **Read before touching** `classifyContent()`, `previewOf()`, `whatsapp-interactive.ts` or reaction filters. Payload is authority, `messageType` only a hint; never filter in `where.messageType`; `hasMore` counted before filters.

**File sends: `send-file.ts` = only way bytes enter send.** `send-whatsapp-media` / `send-telegram-media` take 1–5 `items`, each exactly one of `fileUrl`, `fileBase64`, `uploadId` (+ optional `fileName`); image tools (`send-*-image`, `deprecated`) take `imageUrl` / `imageBase64` / `uploadId`. Recipient checks (`assertSendRecipient`: LID guard + scope; Telegram username resolve) run **before** any download. Rules easy to undo: **we fetch, backend never does** — Evolution's `sendMedia` and teleproto's `sendFile` both take URL and would download it from our private network, so they get base64/bytes only, never URL. Fetch **pinned** (`node:http(s)` dialled at `assertPublicUrl`'s address, URL host as SNI + `Host`; each of ≤ 3 redirects re-guarded), one 20 s deadline over every hop + body, body counted against `MAX_SEND_FILE_BYTES` (16 MiB) as it arrives, no decompression. **Type from magic bytes** (`file-sniff.ts`, `pnpm test:send-file`) — `content-type` and name ignored: JPEG/PNG = photo (≤ `MAX_SEND_PHOTO_BYTES` 5 MiB, refused at upload too), PDF / OOXML Word-Excel-PowerPoint (legacy `.doc`/`.xls`/`.ppt` refused with hint) / text-CSV-Markdown = document, rest refused; teleproto uploads as photo only by `.jpg`/`.png` name and derives mime from name (no `mimeType` option), so `sendFileName()` names every file by sniffed type. **All loaded before first goes out** (`loadSendItems`, 32 MiB per call), uploads claimed last so refused item never spends one; sent in order 1.5 s apart (`sendFilesInOrder`): first failure throws, later failure returns `partial` (never retried — model would resend). Bridge routes `POST /sessions/:id/send-photo` and `/send-document` (16 MiB, `forceDocument`, file-name attribute) have own body caps (`maxBody`, read only after auth); older bridge = generic 404 → 503 "bridge too old". **Upload links** (`create-upload-link`, `send-uploads.ts`, `app.send_uploads`): 15 min, one file, claimed once by conditional UPDATE, pruned by `uploads:prune`; `/mcp-upload/<slot>` = credential, redacted like `/mcp/<token>` (`UPLOAD_ROUTE_PREFIX`), bound to minting token and its connection. **Disclaimer on every send by default** (`withSendDisclaimer` text, `captionWithDisclaimer` caption — alone when none, `pollQuestionWithDisclaimer`; forwards too; reactions exempt): new tokens start with it on, owner turns off. Tools declaring `sends: true` drive token UI's disclaimer field (`allowsSending`). All sends `expensive`. `forward-whatsapp-message` = stored message re-sent (text, or media via `getBase64FromMediaMessage` under `MAX_SEND_FILE_BYTES`), source chat and target both scope-checked.

**Tools take no connection argument.** Token bound to one instance, so `useMcpAuth()`, `useEvolutionClient()` and `withPg()` already resolve to it. Instance param would reintroduce addressing wrong number — now wrong database. Never accept Evolution API key or DSN as tool argument.

**`nitro.experimental.asyncContext: true` required — don't turn off.** MCP SDK invokes tool handlers with its `RequestHandlerExtra`, not H3 event, so `useEvent()` only way to reach per-request credentials; needs async context.

**Three MCP URLs, one handler.** `/mcp` (bearer; legacy, kept for existing connectors), `/mcp/<connection id>` (bearer, **URL UI hands out** — Claude refuses second connector with URL it already has, so shared `/mcp` = one Automata connection per Claude account), `/mcp/wamcp_…` (token in path). `extractCredential` (`mcp-auth.ts`) tells segment apart by token prefix only; connection-id form needs header (id alone authenticates nothing) and token bound to that id, else 401 + log — never serve token's own connection under another connector's URL (wrong-number bug). Path id never looked up, so refusal says nothing about existence. Listings (`server.json`, `mcp.json`, `lhm.plugin.json`) keep bare `/mcp` — no connection known there.

**`modules/mcp-token-route.ts` deliberately fragile.** Deep-resolves file inside `@nuxtjs/mcp-toolkit` not in package's `exports` map, to register `/mcp/:segment` against same handler: most clients adding connector by URL can't attach `Authorization` header — ChatGPT, and Claude.ai unless org has **Request headers** (beta, limited orgs, one key for every member of Claude org; verified against Claude's connector docs 2026-11-23). Path form = legacy fallback, kept working; bearer preferred wherever client can send it (Anthropic's docs: never accept credential in URL). Middleware URL rewrite doesn't work — h3 1.15.x re-assigns `event._path` before every layer. If toolkit upgrade moves that file, module throws at build with pointer to documented fallback. Toolkit bump = re-verify module.

**Which client uses each token: `server/utils/mcp-clients.ts`, `app.mcp_token_clients`.** One row per (token, client name, version), from `clientInfo` + `protocolVersion` of each `initialize`, plus `User-Agent`. Captured in `server/mcp/index.ts` middleware after limit check — we run stateless, so later requests' SDK servers never saw `initialize` (`getClientVersion()` undefined in tools) and `mcp:server:created` fires too early. Middleware `readRawBody` safe: h3 caches body on `RawBodySymbol`, toolkit's `toWebRequest` replays via `getRequestWebStream` — verified identical responses with/without, 200 KB bodies intact. **Toolkit or h3 bump = re-check.** Records only what SDK accepts: single object (SDK refuses `initialize` in batch), `clientInfo.name`/`version` strings — else rows for sessions that never started. Substring test before `JSON.parse`, so `tools/call` bodies not parsed twice. Client-chosen text: control chars stripped, clipped by code point (100; UA 200), newest 20 rows per token (trim = second statement, CTE DELETE can't see INSERT's row). Write best-effort, never awaited, logs token id only. `listTokens` reads clients for ids its own predicate returned (member visibility free); failed read leaves `clients` absent, never fails list — where revoke lives. `newClient` = name first seen > 1 day after token's first client, within 14 days, version bump never flags. **Hint, never identity** — nothing may authorize on it; per-call attribution impossible stateless. Rotation keeps rows.

**Telemetry (tool-call history): `server/utils/tool-calls.ts`, `app.mcp_tool_calls`.** UI and docs call it "Telemetry"; code says tool calls. Every tool takes optional `reason` (model's one sentence on why — closest thing to prompt MCP allows, still not prompt). **Injected in `defineKindTool`, never per tool** (`REASON_FIELD`), stripped from args in `countedHandler` before tool's handler runs; tool declaring own `reason` throws at load. Must be in schema: SDK's `z.object` strips unknown keys, so undeclared field never arrives. **Optional and clipped, never refused**: input bound 2000 only caps request size, stored 300 code points (`clipClientText`, shared with `mcp-clients.ts`, whitespace collapsed) — refusing would fail real call over bookkeeping. Row per call (reason NULL allowed) + `User-Agent` (only per-call client hint, stateless). Recorded iff `tool_calls_required OR record_tool_calls`, both on `resolveMcpAuth`'s org join (`auth.recordToolCalls`), zero queries when off. `record_tool_calls` = org's own switch, default off, admin PATCH `/api/org`. `tool_calls_required` written only by cloud (`NOT is_pro`, + `entitlement_defaults` for new orgs) — web knows flag, not plan; turning off while required = 402 `plan_limit` by one conditional UPDATE. Outlives hosted mode like `max_*`. Write fire-and-forget, logs tool + token id only. 30 days, daily `mcp:prune-tool-calls` (idempotent, replica-safe). Read only via `GET /api/tokens/:id/calls`, **org admins only** (`resolveTokenForActor` then role check, 403) — not token's holder, not member who created connection, since reasons can quote what colleague asked; opened from token's "Last used" date (link for admins only). **Reason = tool argument, not count:** model-written, injection-steerable, can quote user topics — never in `hosted_events`/rollup/PostHog/CRM, never in process log, never returned over MCP, rendered as text only, never used for auth/billing/limits.

**Token redaction:** `server/plugins/redact-mcp.ts` scrubs `event.node.req.originalUrl` (what Nitro's error handler reads — scrubbing `event.path` alone insufficient) and sets `event.context.noLog`. `mcp.logging` off for same reason. Route any added error reporter/logger through `redactPath` / `redactHeaders` in `server/utils/redact.ts`.

**Request bodies capped before buffering** (`body-limit.ts`): `middleware/00-body-limit.ts` reads every non-MCP body into h3's raw-body cache under per-path cap (64 KiB; token scope 1 MiB; bridge webhook 256 KiB; Evolution webhook 1 MiB — `messages.upsert` batches + thumbnails, a 413 = Evolution retries) → 413, so later `readBody` replays bounded buffer. `/mcp` capped in `server/mcp/index.ts` *after* auth (2 MiB). Never attach own `data` listener; `mcp.logging` stays off also because toolkit's evlog tag reads body before auth.

## Media downloads

Full rules: `docs/internals/media.md`. **Read before touching** `media.ts`, `whatsapp-media.ts`, `telegram-media.ts`, `base64-field.ts`, `server/routes/mcp-media/`, `read-messages` media fields, or bridge media code.

- Download tools opt-in (`optIn: true`), never granted by `all_tools`; gate reads flag from tool's own closure.
- WhatsApp: message looked up inside scoped chats, sent to Evolution under full key; decoded bytes checked against `fileSha256` (409). Media reference must stay on WhatsApp hosts (`mediaReferenceIsSafe`), else 422.
- Memory bounded before bytes held: caps, streamed base64 decode, slots (3/process, 1/connection, 429 never queued) held until delivered.
- Signed URL ≠ bearer credential: sealed, 10 min, same token required in header; hosted needs `NUXT_MEDIA_URL_SECRET`. Nothing stored.
- Paired constants (bridge `MEDIA_MAX_BYTES` = `BRIDGE_MEDIA_MAX_BYTES`, media deadlines) — change both.

## MCP rate limits

`server/utils/mcp-rate-limit.ts` (#170), arithmetic in `token-bucket.ts` (no imports, testable in plain Node), optional Redis in `redis.ts`. Three token buckets, each "N per minute, up to N at once": `tok:<token>` and `org:<org>` charged every `/mcp` POST (cost = JSON-RPC messages in body, `rpcBodyOf()` in `mcp-rpc-body.ts`), `exp:<instance>` charged per call to tool declaring `expensive` on `defineKindTool` (`true` or predicate over raw args — `search-messages`, `search-telegram-messages`, `search-emails` with `text`, `run-query` unless `explain`, `explain-analyze`, image and media sends, `forward-whatsapp-message`, both media downloads), since it protects that connection's backend whatever token reaches it. `NUXT_MCP_RATE_TOKEN_PER_MINUTE` / `_ORG_` / `_EXPENSIVE_` (120 / 600 / 30), `0` = off. Same on every plan; plan copy says "Unlimited requests*", always with fine print "* Subject to generous rate limits. Rate limits are to protect our servers from abuse." (`signup.vue`, `billing.vue`) — never asterisk alone.

Rules easy to undo:

- **All or nothing.** Fits every bucket or takes from none, so throttled token never drains its org. Refusal = **429 + `Retry-After`**, JSON-RPC `-32003` naming scope — **never 401** (client drops token).
- **Checked in `server/mcp/index.ts` after auth, `mcpLimitRefusal` and body read, before `captureTokenClient`** — throttled request writes nothing.
- **Body always parsed, every message counted.** Never gate on substring: `"tools\/call"` is valid JSON SDK runs, and `raw.includes('tools/call')` test charged it nothing. SDK runs every element of batch, so each message costs 1 (`tools/list` too); `expensive` counts tool calls among them.
- **Never clamp cost to bucket.** Cost above bucket's size = **400, JSON-RPC `-32600`** (`mcpRequestTooLarge`), no `Retry-After` (waiting never fits it), nothing taken. Clamping let one 20k-call batch cost 120. `decideBuckets` and Lua refuse it too (second line). `pnpm test:rate-limit` pins both.
- **Redis = `NUXT_REDIS_URL`, hosted only; self-hosted counts in-process** (N replicas = N× budget, documented). One Lua script (`RATE_LIMIT_SCRIPT`) restates `decideBuckets()` — change both together — on Redis's own `TIME`, refused request writes nothing, keys `automata:rl:*` with 60 s PEXPIRE. Client fails fast (`enableOfflineQueue: false`, 250 ms command timeout); Redis not `ready` (`readyRedis()`, shared with caches) or any Redis error → in-process for that request, logged ≤ once a minute per context — **never 503**: losing shared counts must not take every connector down. Every key prefixed `automata:` with TTL; never `FLUSH*`/`CONFIG`/`KEYS`; never read Evolution's `CACHE_REDIS_URI`. URL never logged.
- Ids only in Redis and log — no args, no `reason`.

## Credential rules that are easy to break later

**No global-key fallback in per-instance credentials.** `credentialsForInstance()` returns `undefined` when instance has no `api_key`; callers must fail. Global-key fallback hands any MCP token holder *every* account on that Evolution server. Global keys have exactly two callers, both in `server/utils/instances.ts`: create and delete.

Sharper edge now: global key can sit **on instance row itself** — `instances.admin_key` holds key for bring-your-own Evolution server. `credentialsForInstance()` must never read it; why param typed `Pick<AppInstance, 'base_url' | 'api_key'>` — field not even in scope.

**Config global key used only against config URL; user's key only against their own URL.** `evolutionAdminCredentials()` returns `undefined` for half a bring-your-own config rather than completing it from ours. Our global key to user-chosen server hands them every account on ours; their key to our URL = probe of ours. Neither is fallback; no branch produces either pairing.

**User-supplied hosts go through `server/utils/net-guard.ts`.** DSN or Evolution URL = outbound connection to user-chosen address; `postgres://…@postgres:5432/evolution` pasted into create form reaches Evolution's own DB — every user's messages. Two checks: address class (loopback, RFC1918, CGNAT, link-local, NAT64, `::ffff:` v4-mapped), disableable via `NUXT_ALLOW_PRIVATE_TARGETS` since single-tenant self-hosted needs it; and deployment's own backends, resolved from config, matched on `address:port`, never disabled — still stops `postgres:5432` when first check off. Both checks see `canonicalAddress()` output, never raw spelling: IPv4-mapped in any form (`::ffff:7f00:1`, `0:0:0:0:0:ffff:7f00:1`) = its v4 address, other v6 compressed; own backend on loopback matches every loopback address (127/8, `::1`, unspecified) on its port. Opt-out deployment-wide, must stay so — per-connection checkbox lets any user disable guard for themselves = whole attack.

**Bring-your-own Evolution server / Telegram bridge = self-host only.** `ownServersAllowed()` in `cloud.ts` (= `!hostedMode()`) = only rule; `assertOwnServersAllowed()` runs first in `provisionWhatsappInstance` / `provisionTelegramInstance` (before `assertPublicUrl`, so refused address never dialled) and in both message-DB PATCH routes (after role check, so member still 403). 422. Hosted: every self-signup = org admin, BYO = stranger's address our sweep/reaper/webhook dial (GHSA-g2cf-mx92-xc53). Stops new rows only — existing BYO rows keep working (none existed on hosted). UI hides option via `useHosted()`; presentation, not control.

Only Postgres **pins** approved address (`postgres({ host: [address], port: [port] })`, driver never resolves name itself). **Arrays, every family:** string `host` goes through postgres.js's `split(':')` (breaks IPv6), and leaving unpinned hands DSN to driver's own `parseUrl` — authority after *first* `@`, comma = multihost — which once dialled `127.0.0.1` behind public IPv6 literal guard approved. `assertDriverAgrees` (`pg-pool.ts`) refuses guarded DSNs two parsers split differently (2+ `@`, `,`, `#`, `%` in host). postgres.js bump = re-check `parseUrl`/`parseOptions`. Evolution path re-checks before every request but can't pin, because `$fetch` resolves DNS itself; closing window needs undici `Agent` with `connect` hook, and `undici` not direct dependency. Residual rebinding window documented at call site in `evolution.ts` — don't delete note without closing hole.

**Every request to Evolution server or Telegram bridge has hard deadline covering body; every scheduled loop over tenants' servers bounds each item (GHSA-g2cf-mx92-xc53).** `server/utils/deadline.ts`. User-chosen server can send headers then trickle body forever. ofetch 1.5.1's `timeout` cleared once headers arrive, undici's body timeout idle-based — neither stops it. So `onRequest` calls `applyRequestDeadline()`: fresh `AbortSignal.timeout` per request (default 30 s; caller's `timeout` becomes end-to-end), set before ofetch's timer logic, attached through body read. Never put `timeout:` back as only bound, never share one signal across requests. `.catch()` doesn't help promise that never settles, and Nitro 2.13's `runTask` returns pending run to every later tick — one hung connection = sweep dead for every tenant until restart. So every such task goes through `forEachBounded()` (limited concurrency, `CONNECTION_WORK_CONCURRENCY`; optional per-item `withDeadline`): `alerts:register-webhooks` and `imap:sync` pass deadline; `alerts:sweep` doesn't, since `evaluateConnectionHealth` bounds itself for webhook too (one bound, not two); reaper doesn't, since it bounds `pairingEvidence` itself (miss = `unknown`, kept). IMAP closes socket at `RUN_HARD_LIMIT_MS`. Per-item bound also covers what request deadline can't — user-supplied Postgres (message DB) has no client-side query timeout. New scheduled task over user-supplied servers: same treatment.

**Secrets on `instances` are plain columns, not encrypted.** `api_key`, `admin_key`, `dsn`, `evolution_db_url`, `telegram_db_url`, `imap_password` never leave server — `toPublicInstance()` only projection UI receives — sit in clear in DB and every backup. `NUXT_DATABASE_URL` in `net-guard`'s own-backends list, so user DSN resolving to it refused regardless of `NUXT_ALLOW_PRIVATE_TARGETS`.

**Evolution DB connection read-only, and now only way messages read.** `server/utils/evolution-db.ts` = one file talking to Evolution's Postgres. Began as search escape hatch — 2.3.7's `POST /chat/findMessages` accepts `where.message` and never reads it, so content search returns unfiltered page that reads as result set; that field = trap — and `read-messages` joined for second reason, below. `NUXT_EVOLUTION_DATABASE_URL` therefore **required**; no HTTP fallback; missing value announced once at startup (`server/plugins/evolution-db-check.ts`), answers 500 not 503, since retry won't fix it.

**No longer one pool; URL source = precedence rule.** Connection with own Evolution server carries own read-only URL in hidden `instances.evolution_db_url`, since its messages in *that* server's DB. `messageDbUrlFor()` only place rule lives: connection's own URL wins; else connection on deployment's own server falls back to `NUXT_EVOLUTION_DATABASE_URL`; else no answer, read refused with **501** naming missing setting, never empty page. `onDeploymentServer()` = single test for "is this our server", shared not recomputed — bring-your-own merge already produced one bug from computing it slightly differently in two places.

Pooling delegated to `keyedPool()` in `pg-pool.ts`, shared with Postgres kind, so host guard, approved-address pin, fingerprint invalidation on rotated URL, LRU ceiling exist once. **`guard` flag asymmetric on purpose:** `true` for anything user typed, `false` *only* for `NUXT_EVOLUTION_DATABASE_URL`, which sits on our private network and `net-guard` would correctly refuse as own infra. Backwards either breaks default deployment or opens hole guard exists to close.

**Shared default pools (`evo:default`, `tg:default`) = every tenant's slots.** Every statement on them goes through `query` (`sharedPoolFor` in `pg-pool.ts`) — callers never get `Sql`, so new query can't skip gate; fragments built from `query`'s own `sql`: one in flight per connection, ≤ 8 queued, then 429. evolution-db's `readFailure` / telegram-db's `guarded` pass that 429 through rather than reporting as 503. Status row reads (`readInstanceRecord`, `readInstanceRowWrittenAt`) use own `evo:default:status` pool so alert sweep never queues behind searches. Search terms capped in `search-terms.ts` (10 × 100 chars, 500 total), asserted again in every `ILIKE` builder (GHSA-fpmx-gmx5-84vc).

**WhatsApp body match = `bodyMatchesAll()` over inlined `messageBody()` (#202).** `messageBody()` (`evolution-db.ts`) = body `COALESCE`, and its text **is** definition of `message_body_trgm` (GIN trigram, `docs/whatsapp.md`): expression index used only when query expression identical, so changing arm without documented index = every search scans account again, same results, no error — change both, release-note it (operators rebuild). Rules easy to undo: **one `ILIKE` per term, never `ILIKE ALL`** — GIN serves array op only as `ANY`, so `ALL` = filter, index unused; **inlined in `WHERE`, never `LATERAL` alias** (index match mustn't hang on subquery flattening); **term without `TRIGRAM_RUN` (3 letters/digits in a row) goes in one `ILIKE ALL`** — `ok`/emoji give no trigram, index clause for one = scan of whole index (every account), planner picked it on small account. Rows matched identical either way. Pools run `prepare: false`, so every search planned with real patterns. Rule lives once, `textMatchesAll()` in `search-terms.ts` (with `TRIGRAM_RUN`); `bodyMatchesAll` = it over `messageBody()`. **Telegram uses same builder over `m.text` only where its full-text index missing** (`searchTelegramMessages`, `listTelegramAccountMessages`) → `messages_text_trgm`, bridge migration `0001` (#210: `ILIKE ALL` left it at 0 scans in prod). Where `messages_text_fts` valid, Telegram search is full-text instead — see "Telegram search" in `docs/internals/telegram-app.md`; trigram index goes once every bridge database has new one.

`probePgConnection(url, { requireTable: '"Message"' })` proves user URL before storing. `requireTable` half not belt-and-braces: URL with right host/user/password but wrong *database* connects fine then matches no rows, reads as account with no messages — same silent-empty answer this exists to prevent, one layer down.

Connection far wider than anything else app holds (every user's messages, every instance — for user's own server, every account on it, possibly not theirs if shared), so four things load-bearing: module issues only fixed, parameterised `SELECT`s, never writes or DDL; every query carries `"instanceId" = <this account>`, which neither `searchMessages()` nor `listMessagesPage()` can be called without; chat scope = **predicate in SQL**, not post-read filter; module returns rows, never rendered messages — naming sender and previewing payload belong to `chats.ts`, keeps import one-directional. `provisionWhatsappInstance()` can store `''` as `instance_id`; `resolveEvolutionInstanceId()` then resolves it through `fetchInstances` and throws (409) rather than query without id — empty id = query with no account predicate.

**Credential not assumed narrow.** Default deployment (and Railway template) points `NUXT_EVOLUTION_DATABASE_URL` at DB owner, same URL as `NUXT_DATABASE_URL`, since one-click deploy can't run `GRANT`s for dedicated role. Deliberate trade: web process already holds owner credential, so SELECT-only `wamcp_search` role only contains bug in this module's own queries — `docs/whatsapp.md` keeps it as optional hardening. Backstop instead: `readOnly: true` on pool (`KeyedPoolOptions` in `pg-pool.ts`), opens every session with `default_transaction_read_only`, so write fails 25006 even under superuser. Superuser can turn off, but only via SQL — why first load-bearing rule above = real control: no `.unsafe()`, no string-built SQL, nothing caller sends reaching this connection as text. `telegram-db.ts` passes `readOnly` same reason; Postgres connection kind never does, since `run-statement` must write.

**One message stored more than once; app must collapse.** 2.3.7 dedupes history import against in-memory `Set` of `key.id` rebuilt from DB at top of each `messaging-history.set`; `createMany` behind it passes `skipDuplicates` — inert, since only unique constraint on `Message` = `@default(cuid())` PK that never collides. Nothing in schema stops second write, so two batches in flight, or import racing live traffic, both insert; `enableFullHistorySync()` puts them in flight. Copies disagree about sender, each carrying whatever `pushName` was on wire — real name, bare LID, LID JID, or sender's device-locale self-label (`Você`). Raw, one message reads as three from three people, range reports triple size, pages ragged. Collapsing after can't fix: `skip`/`take` applied upstream to duplicate rows, page boundaries already wrong. Hence `DISTINCT ON (m.key->>'id')` inside CTE with `LIMIT`/`OFFSET` outside, on **both** queries. `bestNamed()` picks surviving copy, must stay deterministic — else identical second call returns different author. Fork's unique index stops new copies on our server ("Which Evolution", `docs/internals/evolution-fork.md`); dedupe stays for stock servers and rows from before index — belt-and-braces there, never removed.

## Postgres connections: what the allowlist does and does not close

Full rules: `docs/internals/postgres-guard.md`. **Read before touching** `sql-engine.ts`, `pg-guard.ts`, `pg-run.ts`, `pg-pool.ts`, `pg-catalog.ts`, `pg-health.ts`, `pg-socket.ts`, `sql-refs.ts`, `keyed-resource.ts`, `db-rows.ts`, or `server/mcp/tools/sql/`.

- Table allowlist keeps model inside tables it was pointed at; **security boundary = DB role on DSN**.
- Four checks, all load-bearing: one statement via extended protocol (`unsafeSingle`); `DECLARE CURSOR` as read gate; plan inspection (`EXPLAIN (FORMAT JSON, VERBOSE)`, every element, `ModifyTable` root for writes, partitions expanded downward); function/operator/cast gate from tokenizer, never regex.
- Check and execution in one transaction; `SET LOCAL` via `set_config` bind params. Never `EXPLAIN ANALYZE` outside `explain-analyze`.
- Table names case-sensitive; scope = predicate in SQL, never post-filter. Result bytes bounded before rows held.
- Pools keyed on connection id, never DSN; postgres.js pinned to approved address with array `host`. DSN change doesn't invalidate tokens.

## Which Evolution: fork on our server, maybe stock on others

Per-version fork notes: `docs/internals/evolution-fork.md`. **Read before** Evolution-dependent changes or an image bump.

- Ours = `evolution-api-reforged` 3.6.6, pinned `tag@sha256` in both compose files, `docker/aio/Dockerfile` `FROM`, `docs/deploy-railway.md` — change all four together.
- BYO servers may be stock `evoapicloud/evolution-api` 2.3.7: new code works on both; every "2.3.7" rule still binds.
- Image bump = re-verify checklists in `docs/internals/whatsapp-reads.md` ("Bumping pinned Evolution image") and `docs/internals/whatsapp-state.md`.

## History arrives once, at pairing

Full rules: `docs/internals/whatsapp-reads.md` (history import, message reads, paging, chat listing, group names, Evolution bump checklist). **Read before touching** `chats.ts`, `evolution-db.ts`, `whatsapp-groups.ts`, `group-lookup-failure.ts`, `read-cursor.ts`, `read-messages` / `search-messages` / `list-chats`, settings writes, or bumping Evolution.

- History only from a fresh device link, with `DATABASE_SAVE_DATA_HISTORIC=true` and `syncFullHistory` set before scan; nothing fetches it later.
- Settings change = read-modify-write via `settingsBody()`, never partial.
- Message reads = SQL on Evolution DB, deduped by `DISTINCT ON (key->>'id')` inside CTE with `LIMIT`/`OFFSET` outside; order `"messageTimestamp" DESC, key->>'id' DESC`.
- Page must say it is a page: `hasMore` from `limit + 1`, never from `total`; `total` over deduped set.
- `_count.Chat` and chat listing count different tables — never compare. Group names never via `fetchAllGroups`; lookups paced.
- Our indexes and reloptions on Evolution's tables are listed there; a recreated table drops them silently.

## Connection state lives in two places, and only one is true

Full rules: `docs/internals/whatsapp-state.md`. **Read before touching** `getInstanceStatus`, `isSessionLost`, `reconnectInstance`, `getInstanceQr`, pairing code, `rowChurn`, `socket-evidence.ts`, `send-ack.ts`, `readLastInbound`, or instance counts.

- `state` from live `connectionState`, never `fetchInstances` column; `unknown` when live read fails. Counts from SQL, never request-path scans of large accounts.
- `sessionLost` = `isSessionLost()`, one rule for stock and fork.
- Never send `POST /instance/restart`. Every `connect` in `close` claims `connect_hold_until` first. QR poll never runs against lost session. Evolution 200 with `{ error: true }` = failure.
- `flapping` from `"Instance"."updatedAt"` churn; `stalled` from socket evidence (definitive Baileys texts or unacked sends, never webhook payload). Both → restart-Evolution wording, never Reconnect.
- `lastInboundAt` = the one read for "still receiving".

## Mentions are resolved from `contextInfo`, never from the text

Full rules: `docs/internals/whatsapp-identity.md`. **Read before touching** `mentions.ts`, `sender-names.ts`, `whatsapp-identity.ts`, `lid-guard.ts`, author naming, or anything handling `@lid`.

- Mentions rewritten only from `contextInfo.mentionedJid` (column, not payload), one pass, longest first.
- Names: group participants, then contacts, then sender push names (gaps only, built in background). `pushName` never over directory; number/JID never shown as name; `fromMe` has no author.
- **LID digits are never a phone number.** `number` only for `@s.whatsapp.net`; send by full JID; bare LID digits refused at send. LID↔phone links 1:1 only, never from `"IsOnWhatsapp"`; scope stays literal JIDs.
- All best effort: raw id honest, wrong name = the failure.

## Webhooks are registered per instance, and the global one is off

`registerConnectionWebhook()` in `instances.ts` does it, at provision and from hourly `alerts:register-webhooks` task. Events `CONNECTION_UPDATE` + `GROUPS_UPDATE` (renames → `requestGroupRefresh`) + `MESSAGES_UPSERT` while a message webhook is on; **`/webhook/set` 400 → retried without `GROUPS_UPDATE`, keeping the rest** — Evolution's validator lists `GROUP_UPDATE` (emitted by nothing) not `GROUPS_UPDATE` (what `groups.update` matched against) in stock 2.3.7 and reforged ≤ 3.6.6, so unknown event there would otherwise lose disconnect alerts too. `WEBHOOK_GLOBAL_ENABLED` is `false` in `docker-compose.dev.yml` and `docker-compose.yml` and `docs/deploy-railway.md`; turning back on delivers everything twice.

Two independent reasons per-instance route works:

- **Only per-instance webhook sends custom headers.** Global sends none, so `NUXT_WEBHOOK_SECRET` couldn't be satisfied — value there made every delivery 401, which Evolution treats as non-retryable, drops. Why secret was documented "leave empty" until now, why now should be **set**.
- **Bring-your-own Evolution server has no `WEBHOOK_GLOBAL_URL` pointing here**, no reason to. Global-only = those connections deliver nothing.

Global path had second gate worth remembering if re-enabled: `WEBHOOK_GLOBAL_ENABLED` + `WEBHOOK_GLOBAL_URL` deliver nothing alone, since Evolution also checks matching `WEBHOOK_EVENTS_<EVENT>` flag, all default false.

## Disconnect alerts

Full rules: `docs/internals/alerts.md`. **Read before touching** `alerts.ts`, `mailer.ts`, `server/emails/`, webhook routes, `logoutInstance` / `logged_out_at`, `whatsapp-logout.ts`, operator loop mail, or alert sweep/registration tasks.

- `alerts.ts` decides, `mailer.ts` delivers (SMTP). Recipients = `recipientsFor()` over `authorizesInstance()` — same set that can reach connection; one mail each, never one to all; wording role-aware (members get no Reconnect advice).
- Webhook = hint, live read = fact: neither path trusts delivery's `state` (unsigned). Retried closes emit no webhook, so 5-min `alerts:sweep` is the real detector.
- Every unhealthy state gets 10-min grace (`stalled`-only: 2 h); never-paired skipped; `alerted_at` written only after mail actually sent.
- Logout this app made (`logged_out_at`) or Telegram unlink closes outage quietly; phone-side logout still alerts.
- Account emails = HTML + text from `server/emails/`, every value through `escapeHtml()`, links only from `NUXT_PUBLIC_APP_URL`, From never inviter's name; copy change = `UPDATE_SNAPSHOTS=1 pnpm test:emails`. Alerts stay plain text.
- Sweep in-process: several replicas mail several times.

## Outbound message webhooks

`message-webhook-core.ts` (no imports but `node:crypto`, `pnpm test:webhooks`) = hint extraction, Standard-Webhooks signing, back-off, allowlist, header-name check; `message-webhooks.ts` = config CRUD, enqueue, leased worker (`plugins/message-webhooks.ts`), prune (`webhooks:prune`, 7 days); routes `api/tokens/[id]/webhook.{get,put,delete}.ts`; UI `TokenWebhookDialog.vue` from `McpTokens.vue`. Tables `app.message_webhooks` (one per token), `app.message_webhook_events` (outbox + log), `app.message_webhook_attempts` (migration `0037`). `docs/webhooks.md` = user/operator side, `docs/plans/message-webhooks.md` = design. WhatsApp only. Rules easy to undo:

- **Hint only.** Body = `buildHintBody`'s explicit fields + fixed `HINT_TEXT` (leave `since` out — it's the first *triggering* message, context comes before it) — chat id, counts, times, ids. Never content, `pushName`, message ids, never a spread; nothing a chat member types reaches the receiver's prompt. Evolution's payload read only for which chat and when (unsigned = hint) — plus, to decide whether it calls the bot, text + `mentionedJid` + `key.id` **in memory only** (`extractMessageItems` → `messageTriggers`), never stored/logged/sent; the delivery check re-matches on the message DB's rows (`readChatMessagesSince`) under the webhook's current settings, paging the notice's whole window (200 a page, ≤ 5,000 rows) — the app's own replies and chatter may fill its start; SQL only cuts rows down, `textAndMentions` decides.
- **Only a wake word or a mention counts; never bring back an every-message mode** (removed in `0039`: it spams a chat bot; `trigger_mode` = unread leftover column, API refuses `"all"`). Easy to undo: whole-word match (Unicode edges; substring only for unspaced-script words without Latin letters); `fromMe` counts by wake word only, never by mention, never when the app sent it (`app.message_webhook_own_sends`, written for every WhatsApp send by `postEvolutionSend` via `noteOwnSend` — **awaited**, ≤ 2 s, never failing the send — 2 days) — else a reply naming the bot wakes it forever. Own ids = `ownerJid` + LID (`lidLinks` / `readOwnLid`, LID in `participant` or `participantAlt`), cached 10 min, incomplete ones 60 s; one shared read per connection, cancelled when its last caller gives up. **Not known yet ≠ no match**: enqueue queues an undecidable mention (`mentionUndecided`), delivery looks the ids up again and decides; still unknown there = retry, never drop.
- **`min_interval_seconds` is per (webhook, chat)**, from the previous not-dropped notice's `first_claimed_at` (never `claimed_at`, which retries move). Enforced twice: enqueue's `due_at`, and the claim refusing an `attempts = 0` row inside the interval under `CLAIM_LOCK` (enqueue's snapshot can miss a concurrent claim). Floor 10 (`MIN_MIN_INTERVAL_SECONDS`) = the old per-chat spacing, also the column default; new webhooks get 300 (`DEFAULT_MIN_INTERVAL_SECONDS`, dialog's `DEFAULT_INTERVAL` — change both). Token rotation rotates the webhook's signing secret in the same tx (`rotateWebhookSecretIn`), shown to managers only — **never on first issuance** (`secret_issued` false = "Get token"), decided on the row locked `FOR UPDATE` so a concurrent revoke wins.
- **Per token, not per connection.** Scope, expiry, revocation, holder's reach all live on the token; a second "which chats" list on the connection would drift. Allowlist only **narrows** (literal chat, or its partner from the message DB's `lidLinks` — never the payload's `remoteJidAlt`); scope re-checked on the literal chat, as `read-messages` matches (partner in scope only = dropped, `admitChat`). **Live read before the fence** (`wakeConfirmed`): triggering row in the chat since `first_message_at` − 1 s, else dropped; no message DB = dropped; read error = retry.
- **Every delivery re-authorizes** through `authorizeToken` (`mcp-auth.ts`) — same `authorizeTokenFacts` as `resolveMcpAuth`, never a copy — plus `mcpLimitRefusal`, `read-messages` in tool scope, `isChatAllowed`, allowlist. Refusal = `dropped`, nothing sent. Read failure = retry, never drop (outage ≠ revocation). **No `last_used_at` write** on delivery — that column means an MCP call.
- **Requires `NUXT_WEBHOOK_SECRET`, fails closed** (`messageWebhooksAvailable()`, = the route's `webhookSecret`): unset → enable = 409, GET `available: false`, no `MESSAGES_UPSERT`, `messages.upsert` acked with no DB work, worker claims nothing; held `pending` rows dropped after 24 h (`held 24 h without NUXT_WEBHOOK_SECRET`, ≤ 1 UPDATE/min). Connection events keep the secret optional.
- **`MESSAGES_UPSERT` registered only while an enabled webhook on a live token exists** (`instanceHasMessageWebhook` in `registerConnectionWebhook`; save/delete re-register, hourly heals; read failure = **throw, registration left as is** — never downgrade on a guess). **Never `MESSAGES_SET`** — history import isn't news; `extractMessageItems` refuses it too. Customer URL never handed to Evolution.
- **Claim = lease, claims serialized across replicas by `pg_advisory_xact_lock(CLAIM_LOCK)`; every finishing write fenced on the claim's own `lease_owner` (a uuid minted per claim) + `attempts` + `status = 'delivering'`; a per-claim `AbortSignal` (work deadline < lease) cancels DNS/connect/request and `claimStillLive` re-checks the claim right before the dial** (`finish`, `backToPending`), so a lapsed worker writes nothing. At-least-once; receivers dedupe on `webhook-id`. **Rate cap spent at claim, never per delivery** (concurrent deliveries read the same count): per webhook `WEBHOOK_RATE_PER_MINUTE` − attempts in last 60 s (`message_webhook_attempts.webhook`) − live-lease rows, and the same per connection (`NUXT_MESSAGE_WEBHOOK_CONNECTION_RATE_PER_MINUTE`, 1–600, else 30, 0 ≠ unlimited; every webhook on it; ranked only over rows the webhook's cap admits); beyond either stays `pending`, no attempt. **Caps at save, under a per-org `pg_advisory_xact_lock`** (count + upsert one tx): `NUXT_MESSAGE_WEBHOOKS_PER_ORG` (10) checked on create only, `NUXT_MESSAGE_WEBHOOKS_PER_CONNECTION` (3) enabled ones checked on create/turn-on; live tokens only; 0 = no limit; 422. Expired token can't be turned on (422), off/delete always allowed. **Messages fold only into a never-claimed row** (coalescing index `WHERE status = 'pending' AND attempts = 0`); a retry resends id + content unchanged — receiver may already hold that `webhook-id` and drop the resend, so anything added to it is lost. Messages arriving while a row is delivering/retrying = new row, new id, `due_at` ≥ the retrying row's (no second timer on a failing receiver). 2xx = delivered at headers; body drained in background. Evolution's `MESSAGES_UPSERT` call waits ≤ `ENQUEUE_DEADLINE_MS` for enqueue, then hint lost (stuck DB must not stall its event queue).
- **Guard at save and at every delivery** (`assertPublicUrl`), dialled pinned to the approved address (SNI = host), no redirects (3xx = failed), one 10 s deadline, response body discarded ≤ 64 KiB. Guard refusal at delivery = failed, not retried. No credentials in URL.
- Signing secret + auth header value = plain columns like other `instances` secrets; `toPublicWebhook` never projects either; secret returned only by the PUT that minted it. Logs, `last_error` and attempt `error` = event/token ids, statuses, fixed texts only — never chat id (phone number) or receiver host: guard/DNS/socket errors mapped by class/code in core (`guardRefusalText`, `networkErrorText`), never `err.message`. Enqueue retries 40P01 (`retryOnDeadlock`, ≤ 3, inside `ENQUEUE_DEADLINE_MS`).

## Unpaired WhatsApp connections are reaped

`server/utils/unpaired-reaper.ts`, task `instances:reap-unpaired` every 10 min: WhatsApp connection with `paired_at IS NULL` one hour (`UNPAIRED_TTL_MS`) after `created` deleted, tokens cascade (#105). Not inert while waiting: Evolution keeps it `connecting`, logs ASCII QR every ~3.5 min, auto-connects at boot, counts against `max_connections`. Pairing screen shows countdown from `unpairedRemovalAt` (server-computed on `PublicInstance`); `/instances/[id]` 404 says why.

Rules easy to undo:

- **`paired_at` = our fact, never Evolution's.** Evolution keeps `ownerJid` through logout (written only on `open`, never cleared — `cleaningUp` sets `connectionStatus` alone), but absent whenever Evolution can't be read; deleting once-paired connection loses tokens + history access. `notePaired()` (instances.ts) writes it once, never cleared, from every read that can see link: `readStatus` (dashboard, MCP, sweep, webhook) on live `open` or `ownerJid`, QR poll on `open`. Migration `0015` backfilled from alert/churn/group-scan columns and, guarded (exists + privilege + `EXCEPTION`), from Evolution's `"Instance"."ownerJid"` / `"Message"` in same DB — failure must skip, never fail boot.
- **Live re-check before every delete** (`pairingEvidence`): `open`, `ownerJid`, or any `"Message"` row → record `paired_at`, keep. Any read failing → `unknown`, keep. Only Evolution answering without link (incl. 404 = instance gone) deletes. Messages check = second line for row that lost `ownerJid` some other way.
- **Only via `deleteInstance()`**; no admin key for its server → kept, logged (deleting row would orphan QR churn). Bring-your-own servers included. Telegram excluded (unlinked session holds nothing).
- **Leased per row** (`reap_lease_until`, conditional UPDATE) — replica-safe. Outbox `connection.deleted` with `reason: 'unpaired_expired'` in row delete's transaction (`deleteInstance`'s `event` option; user delete passes `reason: 'user'`).

## Organizations and roles

Connection belongs to **organization**, never person. Every signup silently creates one, makes user admin; joining another only by accepting invitation. User belongs to exactly **one** org — `UNIQUE(memberships.user_id)` is that rule, why accepting invitation = `UPDATE` of existing membership row, never delete-then-create: row = user's single slot; locking `FOR UPDATE` serialises two acceptances by same person.

Two roles. **Admin** manages org, invites, changes roles, creates connections, assigns them, mints tokens, edits token scope. **Member** uses assigned connections, sees only own tokens on them, may revoke or rotate token secret but never widen — rotating leaked credential must not queue behind someone else's approval. **Member may also create connections** — while org's `members_create_connections` allows (admin switch on Organization page, PATCH `/api/org`, default **on**; `mayCreateConnections()` in `org.ts` = one rule, read with membership in `loadActor`, surfaced as `canCreateConnections` on `/api/auth/me`, 403 on create). Switch gates creation only: existing member-created connections stay managed by creators until admin unassigns. Member manages ones they created (see "Who manages a connection").

**Who manages a connection: `managesInstance()` in `org.ts`, pure, one rule** — reach (`authorizesInstance`) **and** (admin **or** `created_by` = actor). `requireManagedInstance`, `resolveTokenForActor`'s `manage`, `canManage` on listing/summary, alert wording all ask it. Rules easy to undo:

- **Creator status alone grants nothing; reach comes from assignment.** `POST /api/instances` by member inserts their assignment right after provisioning (failure → 503 saying it was created, log). Admin unassigning creator = admin's lever: takes away dashboard *and* management. Member can't unassign themselves (409) — one click would lock out manager and revoke their tokens. Never add `created_by` arm to `authorizesInstance`/`resolveMcpAuth`: makes creator unremovable short of removing them from org.
- **Org still owns it** — `created_by` stays `ON DELETE SET NULL`, limits count every connection, removal/demotion/token-kill rules unchanged. Demoted admin who created connections manages them only if assigned.
- Creator-manager sees every token on their connection (emails, scope edit) — same as admin there, nothing beyond, **except tool-call history, admins only**. Billing stays admin-only: `UpgradeLink` renders for admins only, create page skips `/api/billing` for members (402 on submit instead). `/api/telegram/readiness` = any member.

**Role lives on `memberships`, not `users`,** since it's fact about user *in an org*; unique index on `memberships.user_id` makes "one org" constraint not convention. Signup writes account and org (or place in inviting one) in **one transaction**, making "every user has membership" invariant; deliberately **no** lazy self-heal — creating org for whoever turns up without one hands free one to anyone, silently resurrects user admin just removed.

**`instances.created_by` is `ON DELETE SET NULL`, `instances.org` is `ON DELETE RESTRICT` — both load-bearing.** Cascade on either deletes `instances` rows straight from DB — bypassing `deleteInstance()`: no `/instance/delete` on Evolution, no pool closed, live socket on real phone number left running with nothing recording it. So deleting org still owning connections fails loudly. `mcp_tokens.assigned_to` **does** cascade: deleted account's tokens must stop working.

**Authorization answers 404, then 403.** Old rule — ownership failures answer 404 so id can't be probed — holds, gains second half now connection can be visible to someone who may not act on it:

- **invisible → 404** — another org's connection, unassigned one for member, missing one. Indistinguishable, the point.
- **visible but forbidden → 403** — member pressing Delete on connection assigned to them. They see it; refusing by role confirms nothing new, far better error.

`requireReadableInstance` / `requireManagedInstance` / `requireManagedInstanceOfKind` in `server/utils/org.ts` only implementations. Order inside kind-gated one = **readable → role → kind**; role check must stay in front: kind-first lets member probing `/dsn` distinguish 404 (WhatsApp) from 403 (Postgres). Role-first answers 403 for member regardless of kind. For admin, wrong kind still 404.

`requireReadableInstanceOfKind` consults **no role**, so `chats/*` and `tables` answer 404 for wrong kind to everyone. Those are reads member entitled to — assigned connection's chats and tables already reachable via `list-chats` and `list-tables` over MCP; refusing in UI while serving on wire incoherent.

`resolveTokenForActor()` replaces old `findOwnedToken`, whose `user = me` predicate now wrong both ways: too narrow (admin must reach member's token), too wide (never looked at connection's org). Colleague's token on shared connection = **404**, not 403 — member can't see it exists.

**MCP surface answers same question separately, must keep doing so.** `resolveMcpAuth` loads holder's membership and assignment itself; `org.ts` for session surface. Shared: `authorizesInstance()` — *pure* predicate over loaded facts, no event, no DB — so rule lives once while each surface keeps own credential path and failure semantics. Single `getCurrentActor(event)` used by both would collapse auth split.

**On MCP side facts = one query.** `resolveMcpAuth` reads token joined (LEFT) to holder, membership, `EXISTS` on assignment, then instance by PK. LEFT joins so missing piece logged as that, not "no such token". Nuxt runs own migrations at boot, so old cross-deploy hazard — new build against schema not yet arrived, 401 to every valid token — gone; `appDb()` refuses pool until migrations landed, answers 503 until then.

**Four ordinary actions would otherwise leave tokens reading "Active" yet answering 401** — unassigning connection, demoting admin, removing member, minting for member with no assignment. Each falsifies MCP predicate without touching `mcp_tokens`, and `toPublicToken` computes status from row alone. `revokeTokensFor()` exists for first three; fourth refused at mint. Never add path changing membership or assignment without dealing with tokens it kills.

Every refusal inside `resolveMcpAuth` logs which half failed. Handled 401 invisible to Nitro; "my token stopped working" with empty logs = failure that rule prevents.

## Invitations and membership changes

Invitation code = **bearer credential for joining org**, handled like MCP token: `waorg_` + 32 random bytes, returned once, stored only as SHA-256 hash, compared constant-time. `server/utils/invites.ts` only file minting or resolving one.

**Code alone can't join you to anything.** Every invitation names email; acceptance requires accepting account's own email to match, so link forwarded into group chat not redeemable by first reader. Signing up *through* invitation checks address **before** account created — bad code must not burn email address, unrecoverable for holder — and creates **no** personal org, else every invited signup makes one and deletes it one request later.

**Accepting = `UPDATE` of membership row, one transaction with spending invitation.** `markInviteAccepted()` conditional on invitation still unused and unrevoked, so two acceptances racing on one code can't both succeed. Two refusals, both 409: current org still owns connections (org-owned, leaving strands them; migrating would move WhatsApp account and history across trust boundary on strength of link), or they're only admin of org with other members. Emptied old org deleted in same transaction.

**Last admin guarded by row lock.** `changeMemberRole` and `removeMember` each open transaction, lock org's memberships `FOR UPDATE`, count admins, only then write — two admins demoting each other take turns, second refused, refusal rolls back everything before. (Replaced pre-check + post-write undo PocketBase needed for lack of transactions.) `assertAdminSurvivesChange()` remains as read-only pre-check for one reason: role-change route must give absolute last-admin refusal *before* asking whether to revoke tokens, so it never arrives dressed as confirmable one.

**`removeMember` is one transaction:** membership, member's tokens, assignments go together or not at all, so neither old failure — refusal after tokens already revoked, crash between delete and revoke — possible. `acceptInviteInto()` still revokes joiner's holdings as second line.

**Demotion that would kill tokens refused with 409 and count, not done quietly** — caller retries with `revokeTokens: true`, admin saying yes to that consequence. Last-admin check runs *before* token question, so absolute refusal never arrives as confirmable. Only tokens on connections demoted admin will no longer reach revoked; ones on connections assigned to them keep working.

Pending invitations admin-only on `/api/org`; member roster not, since "ask admin to assign you a connection" actionable only if you see who's admin. `/api/invites/:code` reachable signed out — holding code = authorization — exposes only org name, invited address, role. **Invitation link escapes every redirect in `auth.global.ts`**, incl. org-less one: someone just removed must still open and accept one.

**Invitation email = extra delivery, never only one.** Link still shown once at creation; `POST /api/org/invites/:id/email` mails it from that dialog, authorized by *presenting code* — server resolves to row, checks id and org, builds URL itself, mails only stored address, so nothing in request becomes mail content or recipient. Pending table can't re-send link (only hash exists), so `POST /api/org/invites/:id/resend` supersedes via `createInvite()` and mails new one — answers **200 with new link when mail fails**, since old link already dead and invitation nobody has link for is orphaned. Throttle check runs *before* re-mint same reason. `assertInviteMailAllowed()` = in-memory speed bump (per address per minute, per org per hour), not control: every signup is admin of some org, so without it form mails anyone from deployment's domain with user-chosen org name in subject.

## Assignment, token assignment, rotation

**Assigning connection grants use, never management.** Assigned member gets dashboard, may hold connector tokens on it; can't delete, reconnect, resync, re-pair, rotate credentials — unless they created it (`managesInstance`). Admins hold **no** assignment rows — reach every connection in org — so empty assignment list ≠ no access; `authorizesInstance()` consults role first.

**Minting for someone who can't reach connection refused (422); assignment not created as side effect.** Such token born dead: renders "Active", answers 401 every call, nothing in Nitro log. Auto-assigning would make "give them a token" mean "give them dashboard" — different decision, different button.

**Unassigning revokes that member's tokens on that connection, same handler.** Last of four token-killing operations — other three in membership section — each handles consequence where caused. Assignment listing carries live-token count per person so confirmation names cost rather than "are you sure".

**Token requests (`token-requests.ts`) = `mcp_tokens` rows with `requested_at`.** Member who reaches but doesn't manage → `POST /api/instances/:id/token-requests` (label, expiry preset, proposed scope); manager → `POST /api/tokens/:id/approve` with scope they settle on; decline/withdraw = ordinary revoke. Rules easy to undo: **pending (`requested_at`, no `approved_at`) never authenticates** — `resolveMcpAuth` refuses it whatever presented; its `token_hash` = hash of bytes nobody saw. **Approval reveals no secret** — holder collects one by rotating ("Get token", `secret_issued` false → true); rotate refuses pending. Request takes its `max_tokens` slot at filing (pending rows count in `orgUsage`, not in `mcpLimitRefusal`), so approval checks no limit. One open request per member per connection (partial unique index). `expires_at` written at approval, from `requested_expiry` or manager's choice. Approve conditional on still pending, re-checks holder still reaches (422). Mail (`tokenRequestEmail`) to creator while `managesInstance`, else every admin (`requestApprovers`), one each, ≤ 1 per requester per connection per 10 min, after row stored.

**Pre-assigning invitees: `app.invitation_instances`.** Admin ticks pending **member** invitation in "Who can use this" (`assignments` GET `invites`, admins only; POST `{ inviteId }`; DELETE `assignments/invites/:inviteId`). `markInviteAccepted` turns rows into `instance_assignments` in spending transaction — every join path goes through it — only where joiner is `member` of connection's org. `createInvite` carries rows onto superseding invitation. Both FKs cascade.

**Rotation replaces secret, nothing else.** One write member may make to own token, since leak response must never queue behind someone's approval; safe to give *because* scope untouched — rotating changes what secret is, not what it reaches. `expires_at` and `last_used_at` untouched too, why revoked or expired token refused with 422 rather than rotated into already-dead secret. Plaintext returned here and nowhere else, as at creation.

**`canManage` computed server-side** (`managesInstance`), returned on `/api/instances` rows and `/api/instances/:id/summary`; UI never recomputes from session role. Same as `canReadMessages`: one rule, one place.

**Non-manager never enters pairing mode in `InstanceWhatsapp.vue`** (keys on `canManage`, so member who created connection does). Safety property, not tidiness. Pairing mode runs QR poll calling `/instance/connect` — 403 for them, failing request every two seconds forever; and pairing binds real phone number = management. They get `lost` wording without Reconnect button; every hint telling someone to act (`describeState`'s text, "re-import under Manage" footnote) replaced for them with what state *is* and who can fix it. UI instructing someone to press button they lack worse than silence.

## Telegram bridge

Full rules: `apps/telegram-bridge/CLAUDE.md` (loads when working in that folder) — service, keys, schema, sync.

- `apps/telegram-bridge` = only MTProto speaker (teleproto); `telegram` schema of shared Postgres; `pnpm bridge:typecheck` (not covered by `pnpm typecheck`).
- One process per session (advisory lock); state live, never a column; shutdown disconnects, never logs out.
- Every deliberate 404 carries a `code`; codeless 404 = "bridge too old" to the app.

### In the app (`server/utils/telegram.ts`, `telegram-db.ts`, `server/mcp/tools/telegram/`)

Full rules: `docs/internals/telegram-app.md` (incl. Telegram search). **Read before touching** `telegram.ts`, `telegram-db.ts`, `telegram-bridges.ts`, `telegram-instances.ts`, `telegram-search.ts`, or Telegram tools.

- `telegramCredentialsForInstance()` never reads `admin_key`; non-deployment bridge host-guarded every request.
- Extra bridges (`NUXT_TELEGRAM_EXTRA_BRIDGES`): row → bridge by stored `base_url`; malformed = refuse to start; never remove an entry rows point at.
- `chatId` string everywhere; tables schema-qualified, columns named.
- Search: full-text `messages_text_fts`, never one ordered `LIMIT` query; never a chat/date filter in a step running `search_vector()`.
- Reads report deletions, service messages, history gaps; unlink wipes synced chats.

## IMAP connections

Full rules: `docs/internals/imap.md` (operator side: `docs/imap.md`). **Read before touching** `imap-client.ts`, `imap-uid-search.ts`, `imap-sync.ts`, `imap-db.ts`, `mail-format.ts`, `html-text.ts`, or `server/mcp/tools/imap/`.

- Headers synced into `app.mail_*`; bodies and attachments fetched live, **never stored**.
- Read-only everywhere (EXAMINE, BODY.PEEK) except one APPEND in `create-email-draft`, never retried; no SMTP, no send path.
- Every connect through `assertPublicTarget`, TLS verified; plaintext only when owner chose `none`. Reply size and wall-clock bounded in `openImap`; searches only via `boundedUidSearch`, never `client.search()`.
- Completeness decided by date, never UID position; UIDVALIDITY checked before every folder and fetch.
- `auth_failed` stops scheduled sync (backoff for credentials that worked before) — retrying refused passwords locks accounts.
- HTML → text only via `htmlToText()` (linear depth check), never html-to-text directly.

## The app database

`server/utils/app-db.ts` owns pool; `server/db/migrations.ts` = schema.

- **`appDb()` only way in.** Memoises one pool; on first use per process creates `app` schema and applies pending migrations under advisory lock in one transaction. Failure remembered 10 s then retried, so still-starting DB recovers alone. `server/plugins/app-db.ts` starts it at boot so bad URL hits log immediately.
- **Every query names `app.<table>`.** DB shared with Evolution (`public`) and bridge (`telegram`); nothing may depend on search path.
- **Rows return `NULL` as `undefined`, timestamps as ISO strings** (`transform` on pool), so `App*` types say `?: string` and mean it. Writes take `undefined` as `NULL`. Empty string not valid `timestamptz` — clear date with `null`.
- **Migrations append-only.** Deployed migration recorded in `app.migrations`, never runs again, so editing one reaches fresh DBs, silently skips existing. Add new entry.
- **Functions that must stand or fall with caller's other writes take `Db`** (pool or transaction) — `revokeTokensFor`, `acceptInviteInto`, `markInviteAccepted`, `createUser`, `createOrganizationFor`. Pass transaction; never open second inside.
- **Passwords scrypt** (`account.ts`), params in stored string. Imported PocketBase rows carry bcrypt hashes; `checkPassword` verifies, rehashes on success, so path empties itself. Unknown email still costs one hash comparison, so login form doesn't leak which addresses exist.

**Shared caches (`shared-cache.ts`) ride on `redis.ts`'s optional client, never own.** `sharedCache({ namespace, ttlMs })` = in-process single-flight + memo, then Redis `GET` (only via `readyRedis()`, so down Redis costs miss, not timeout), then `load`; result written to both with `PX` TTL. Keys `automata:cache:<namespace>:<key>`; values > 2 MB in-process only; failures never cached. Unset/unreachable → in-process, never 503, logged via `logRedisError`. Never in cache value: credentials, DSNs, message content. Display names allowed (not secrets; Postgres already holds them in clear) only if cleared on connection delete **and** logout/unlink — TTL alone leaves them up to its length after account gone; keys ids only, never name; values never logged. Cache only — limits, leases, anything that must be right = app DB or rate limit's Lua script, not here. Today's users: chat listing (60 s per connection) and `recentHistoryOnly`'s history setting (5 min, `forget` on every write); `sharedRecord` (same file) keeps WhatsApp message counts 7 days, LID guard's set of LID digits 30 days, and group senders' push names by LID 7 days (`sender-names.ts`, cleared on delete + logout — best effort when Redis down at that moment, then TTL).

**PocketBase gone; one trace remains on purpose.** Users imported (one-time import at commit `2e1872e`) keep bcrypt hash until next sign-in, so `verifyPassword` still accepts `$2a$`/`$2b$`/`$2y$` hashes and rehashes. Remove that branch and `bcryptjs` dependency once `SELECT count(*) FROM app.users WHERE password_hash NOT LIKE 'scrypt$%'` is zero. Imported rows keep 15-char PocketBase ids; new rows get uuids; both just `text`.

## Frontend

**Tailwind v4** via Vite plugin (`@tailwindcss/vite`), not Nuxt Tailwind module. No `tailwind.config.js`, shouldn't be one — all theme config in `apps/web/app/assets/css/tailwind.css` as `@theme inline` plus `:root` / `.dark` custom properties (oklch). Add token: define CSS var under **both** `:root` and `.dark`, map inside `@theme inline` (`--color-foo: var(--foo)` yields `bg-foo`, `text-foo`). Dark mode = class variant (`@custom-variant dark (&:is(.dark *))`) — needs `.dark` class on ancestor; no media query wired.

**shadcn-vue** via `shadcn-nuxt` with `prefix: ''`, components auto-import under bare names (`<Button />`, not `<UiButton />`). Add with CLI, don't hand-write:

```bash
cd apps/web && pnpx shadcn-vue@latest add <component>
```

`components.json` pins contract (`new-york`, `neutral`, CSS variables, lucide icons, `cn` at `@/lib/utils` — don't move that file).

`app/plugins/ssr-width.ts` calls `provideSSRWidth(1024)` so VueUse viewport composables render deterministically server-side. Change number only to change app-wide SSR breakpoint assumption.

**Components must be explicitly closed** in Vue SFC templates — `<Input ... />`, not `<Input ...>`. Only HTML void elements may stay open; `nuxt typecheck` does **not** catch it; surfaces as 500 "Element is missing end tag" first render. Load page after editing template.

**Routing gate:** `middleware/auth.global.ts` handles authentication only. Deliberately doesn't check WhatsApp connection state — would put Evolution round-trip on every navigation. `/instances` redirects to `/instances/new` when user has none; `/instances/[id]` decides QR panel vs dashboard.

**Provisioning click-triggered, not on-mount.** Creating WhatsApp instance reserves live socket on Evolution, so page refresh must never create second account. DB connection proved by actually connecting, refresh shouldn't redo that either.

**Dashboard = one panel per kind, not one with hidden fields.** `pages/instances/[id].vue` picks `InstanceWhatsapp.vue`, `InstanceTelegram.vue`, `InstancePostgres.vue` or `InstanceImap.vue` from `instance.kind`; database has no QR, profile, message count, and empty version of any suggests state it can be in. Page decides from `/api/instances/:id/summary` — app-DB read, no backend call — since chosen panel makes expensive call itself; deciding from full status fetch = two.

**Two messaging panels share markup.** `InstanceWhatsapp.vue` and `InstanceTelegram.vue` keep only genuine differences — pairing flow, mode logic, per-kind copy — render rest through `InstanceHeader` (all four panels), `MessagingOverview` (one-row Profile → Messages → Chats → Contacts strip and its dialogs; Contacts only when `stats.contacts` set, which Telegram never sets), `SessionLostNotice`, `DbUrlNotice`, `NoticeCard`, `ConfirmAction`, `QrFrame` and `useReconnect()` composable. Change layout there, not in panel, or they drift again.

**Token setup = steps (`TokenSetupFlow.vue`).** Basics (dialog's own slot) → Actions → Chats/Folders/Tables → Sending (only while `allowsSending`) → Review; edit opens on Review. Shared by create, request, edit, approve. `TokenScopeFields` renders one `section`, kept mounted across steps (fetches + hand-added chats live in it); `TokenScopeReview` = review. Actions grouped by each tool's `category` (`shared/tool-category.ts`, served by `mcp-tools.get.ts` via `toolListing()`), never browser-side list. Presets (`presetsFor` / `presetOf` / `applyPreset` in `useTokenScope.ts`): Read only, Read and send (only when tool `sends`), Everything (= `all_tools`), Custom — **no preset ticks opt-in or deprecated tool**, held opt-in names survive; unticking under Everything = custom with every other ordinary tool. Deprecated aliases listed only while `tool_names` names them. Each step checks what `scopeSchema` would refuse, beside answer.

**Scope picker fetches only axis kind has.** `TokenScopeFields.vue` sets `immediate` per kind: asking WhatsApp connection for tables answers 404, and console 404 on every dialog open reads as bug. New Postgres token starts read-only, read tools pre-checked from server's own catalogue.

**Dashboard's three tables search, sort, page on server.** Chats, Messages, Contacts each open dialog holding no pool: asks for one page of 100, renders it; `q`, `sort`, `dir`, `page` are request params. Browser-side would mean search answering about fetched rows, not account — what chats dialog used to do, over capped 2000. `useTablePage()` owns shared state (generation counter so superseded response can't land, page reset on every query change, `hasMore` untouched by failed page). Only thing server can't order = *name* on messages table: senders and chats named after query, so only Time sortable there; other columns carry no sort control rather than page-local one.

**Token list shown even while connection down** — else couldn't revoke token for offline account or unreachable DB, exactly when you'd want to.

**Errors never silent; one place toasts them.** `showErrorToast()` (`composables/errorToast.ts`) = every error toast: title = what was attempted, server's message under it, status + request line, `data.code`/`data.reason`, Copy details (`errorDetails.ts` — never request body or query, so no DSN on clipboard). `toastApiError` / `useApiAction` go through it. **`plugins/error-toasts.client.ts` = global net** for what nobody caught: `useFetch`/`useAsyncData` errors (watches Nuxt-internal `payload._errors`, incl. SSR ones — **Nuxt bump = re-check**), `vue:error`, `unhandledrejection`; skips 401, aborts, anything marked. Caught = owned: `apiErrorMessage` and `showErrorToast` mark handled; page rendering fetch error itself calls `handlesErrorItself(error)`. Net waits for `page:finish` (hydration re-runs failed SSR fetch, so `handlesErrorItself` after `await useFetch` lands late), background repeats ≤ once/min. Toast body fixed-height: vue-sonner measures once at mount, expandable panel spilled out of card. **`vue-sonner/style.css` must stay in `nuxt.config` `css`** — v2 injects none; without it toasts render unstyled below fold (why 422 on create looked silent).

**Restart dev server after adding shadcn components.** Component manifest built at startup; component added while running renders as literal unknown element (`<radiogroupitem>`), SSR still 200. Page loading ≠ proof it works.

## Things that cost real money or a phone number

- **`docker compose down -v` forces full WhatsApp QR re-scan.** `-v` deletes `evolution_instances` volume holding every paired session. Use `down` without `-v` for routine restarts.
- **WhatsApp stack behind compose profile.** `pnpm services:up` brings Postgres alone; `pnpm services:up:whatsapp` adds Redis and Evolution. `services:down`, `:logs`, `:ps` pass every profile unconditionally so still cover everything — profiled service you forgot flag for looks simply absent, profiles' one sharp edge.
- **Pairing burns real phone number.** Scanning QR binds real WhatsApp account; repeated pair/unpair or unsolicited sends get numbers banned. Use spare SIM.
- **`pnpm dev` runs `nuxt dev --host 0.0.0.0`**, must — bound to localhost, Nuxt unreachable from Evolution container. Means socket listens on LAN interface too.
- **Linux host with ufw: inbound webhook silently times out** until container→host traffic allowed. Compose subnet pinned to `172.31.250.0/24` so one rule covers it; rule and round-trip test in `docs/development.md` "Linux firewall". Reachable by ping but not TCP = signature.

Every image tag in `docker-compose.dev.yml`, `docker-compose.yml` and `docker/aio/Dockerfile` pinned. Never relax to `latest`.

**`DROP SCHEMA app` = local reset**, deletes every user, connection, token — next boot recreates schema empty. Never point at deployment's DB: Evolution sessions those connections name keep running with nothing recording them.

## Releases

Merging `main` into `prod` publishes `ghcr.io/ju-li/automata-mcp-web`, `ghcr.io/ju-li/automata-mcp-telegram-bridge` and `ghcr.io/ju-li/automata-mcp-aio`, tagged with version in **root `package.json`**; `apps/*/package.json` unversioned. `docs/releases.md` = operator's procedure.

- **`.github/scripts/release-version.sh`** = one version rule: three-part `X.Y.Z`, no existing `vX.Y.Z` tag, strictly above latest. Both workflows call it, so PR check and push guard can't drift.
- **`release-check.yml`** (PRs into `prod`) runs that, builds all three images without pushing — after merge, bad version or broken Dockerfile already on release branch.
- **`release.yml`** (push to `prod`) re-runs version guard, pushes all three images as `X.Y.Z` + `beta` + `sha-*` **only**, then creates tag and GitHub **prerelease** last, so tag means images exist. All in one workflow since tag pushed with `GITHUB_TOKEN` doesn't trigger another.
- **`promote.yml`** (manual, `workflow_dispatch` with `version`) = only thing moving `X.Y`, `X`, `latest`: `imagetools create` retag (never rebuild — digest = tested one), marks GitHub Release latest, publishes `server.json`. Refuses version without GitHub Release (= images exist) or below currently-latest release (forward only — `:1` moving back hands old web newer schema); same version again = safe re-run. Shares `release` concurrency group. Installs pin `:1`, so never put `X`/`latest` back into `release.yml` — that ships every release untested.
- **Directory listings repeat version: `server.json` (official MCP Registry), `lhm.plugin.json` (LobeHub), `.cursor-plugin/plugin.json` (cursor.directory, beside root `mcp.json`).** `.github/scripts/listings.mjs` = one rule: `pnpm release:version X.Y.Z` writes all four, `check` (run by `release-version.sh`) refuses release whose listings disagree with `package.json` or whose `lhm.plugin.json` tool names differ from `server/mcp/tools/`. Tool list regenerated from live `/.well-known/mcp/server-card.json` (`pnpm listings:tools <url>`) since JSON Schemas exist only at runtime — check compares names only. `promote.yml` publishes `server.json` last, from promoted tag (`mcp-registry` job, DNS-key secret `MCP_REGISTRY_DNS_KEY`, `mcp-publisher` pinned + checksummed). LobeHub stays manual: its CLI has no non-interactive login. Root `mcp.json` is Cursor's format (`${env:AUTOMATA_TOKEN}` in header) — Agent Plugins spec forbids that expansion but has no credential mechanism, and server has no OAuth; never `.mcp.json`, which Claude Code would load as this repo's own project config. **Glama** starts server under `mcp-proxy` (stdio), which Automata can't answer, so its build spec runs `.github/scripts/glama-catalogue.mjs` = no-deps stdio server listing `lhm.plugin.json`'s tools, refusing every call with real endpoint (`docs/releases.md`).
- **`main → prod` = merge commit, never squash.** Squash leaves `prod` off `main`'s history; every later release PR re-shows old commits or conflicts.

Templates pin major tag, not `latest`: migrations run at boot, append-only, so image rollback after one isn't clean undo.

## Container ports

Neither image hardcodes port. `apps/web/Dockerfile` deliberately does **not** set `NITRO_PORT`, since Nitro resolves `NITRO_PORT || PORT` and pinning makes server ignore platform-assigned port; unset, defaults 3000.

Binds `::` not `0.0.0.0`, accepting IPv4 and IPv6. Legacy Railway environments route private network over IPv6 only.

**Following `$PORT` means listen port ≠ Dockerfile default.** Railway injects `PORT=8080` into every service, so anything following it listens there; anything pointing at Dockerfile default gets `ECONNREFUSED` from hostname resolving fine. Evolution unaffected — reads `SERVER_PORT`, which `docs/deploy-railway.md` pins — and Telegram bridge reads `TELEGRAM_BRIDGE_PORT` first.

**Don't add `VOLUME` instruction.** Railway fails build outright (`docker VOLUME at Line N is not supported, use Railway Volumes`). Persistence from compose bind mount locally, attached volume in service settings on Railway.

**Don't add BuildKit cache mount either.** Railway rejects any `--mount=type=cache` whose `id` isn't prefixed with service's own id (`id=s/<service-id>-<target>`), which would hardcode one Railway service into Dockerfile. `apps/web/Dockerfile` installs without one; install layer keyed on lockfile, so unchanged lockfile skips it anyway.

## All-in-one image

`docker/aio/Dockerfile` = Postgres + Redis + Evolution + web + bridge in one container, for `docker run`. `docs/self-hosting.md` "Single container" = operator's side. Build context repo root; root `.dockerignore` keeps local `node_modules`/`.nuxt`/`.output`/`.env` out (cline worktree symlinks break `COPY apps/web` otherwise).

- **Base = `ghcr.io/operational-intelligence-inc/evolution-api-reforged:3.6.6@sha256:…`** (same reference as compose), so Evolution runs as shipped (Node 24, Prisma engines, boot script). Web + bridge run on **Node 22.23.2 copied to `/opt/node22`**, same as published images. Redis binaries copied from `redis:8.2.9-alpine`; Postgres = Alpine `postgresql16` + `-contrib` (bridge needs `pg_trgm`), from **Alpine 3.24 under repo tag `@pg16`** — base is Alpine 3.25 since fork 3.5.0, which ships only 17+; stays 16 because every existing `/data/postgres` is 16 cluster (new major = `pg_upgrade`). Base bump = check tag still resolves. Build ends with version asserts so binary that can't run here fails build, not first boot.
- **Web and bridge stages duplicate `apps/web/Dockerfile` / `apps/telegram-bridge/Dockerfile`** — change one, change both.
- **s6-overlay v3 supervises** (`rootfs/etc/s6-overlay/s6-rc.d/`): `init-data` → `postgres` → `postgres-ready` → {`evolution-migrate` → `evolution`, `telegram-bridge`, `web`}; `init-data` → `redis` → `evolution`. Dependencies = start order and reverse shutdown order, so Postgres stops last. `postgres-ready` exists because longrun "up" means started, not accepting connections. `S6_BEHAVIOUR_IF_STAGE2_FAILS=2`: failed oneshot stops container (failed longrun would restart forever — why PORT check lives in `init-data`). `S6_CMD_WAIT_FOR_SERVICES_MAXTIME=0`: Evolution migrations outlast 5 s default.
- **`rootfs/usr/local/bin/automata-env` = only place derived vars written**, sourced by every script — container's `environment:` block. Empty var = unset, so `--env-file` with blank `.env.selfhost.example` lines works.
- **Secrets generated into `/data/secrets` on first boot**; env var of same name overrides, never written back. `postgres-ready` re-`ALTER ROLE`s password every boot, so override and its removal both converge. App role = DB owner, not superuser; superuser reachable only via socket + peer.
- **Internal ports 5432/6379 on loopback, Evolution 18080, bridge 18095** — off 8080/8095 because web follows `$PORT` and Railway injects 8080. `init-data` refuses `PORT` equal to any. URLs use literal `127.0.0.1`, never `localhost`, so net-guard's own-backend check resolves exactly; verified refusing `127.0.0.1:5432` with `NUXT_ALLOW_PRIVATE_TARGETS=true`. Redis not in own-backend list — docs say so.
- **Evolution migrations run as root** (`evolution-migrate`, upstream script as child — not `set -u` clean, so not sourced); everything else drops to `node` / `postgres` via `s6-setuidgid`. Evolution's cwd-relative `instances` and `store` symlinked into `/data/evolution`.
- **No `VOLUME`, no cache mount** (Railway rules above). Everything under `/data`; deleting that volume = `down -v`.