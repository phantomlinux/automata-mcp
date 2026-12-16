# Plans and billing

The hosted offering lets people sign up on their own and pick a plan first. This
page explains how to run that. **A self-hosted deployment does not need any of
it.** Leave `NUXT_CLOUD_URL` unset: there is then no plan picker, no Billing
page, no limits, and no account events.

The hosted offering is two services:

- **The web app** enforces limits and shows the Billing page. It never talks
  to Stripe.
- **The cloud service** (`apps/cloud`) sells plans. It owns Stripe (Checkout,
  the Customer Portal, the webhook, seat billing) and writes each
  organization's limits. It also keeps a Brevo CRM contact for every user
  (see [CRM (Brevo)](#crm-brevo)).

The web app also sends product analytics from the browser to PostHog (see
[Product analytics (PostHog)](#product-analytics-posthog)).

Self-hosted deployments never run the cloud service.

## The plans

| | Free | Free (original) | Pro |
|---|---|---|---|
| Who | organizations created since December 2026 | every organization created before it | subscribers |
| Price | $0 | $0 | 7-day trial, then $19/month |
| Connections | 5 | 1 | unlimited |
| Connector tokens | 5 | 1 | unlimited |
| Users | 1 | 1 | 5 included, $10/user/month after |
| Tool calls | 10,000 a week | unlimited, subject to [rate limits](#rate-limits) | unlimited, subject to rate limits |
| Requests | subject to [rate limits](#rate-limits) | the same | the same |
| Telemetry | always on, stored 30 days | the same | optional, off by default |
| WhatsApp history at pairing | recent only | recent only | recent, or full if chosen |
| Telegram history at linking | last 90 days, up to 20,000 messages per chat | the same | the deployment's setting (365 days by default), 20,000 messages per chat to start, more per chat on request |

**Two versions of Free.** Which one an organization is on is
`app.organizations.free_tier`, written once at signup from
`app.entitlement_defaults` (the cloud service writes `CURRENT_FREE_TIER` there,
`apps/cloud/src/plans.ts`) and never changed by a plan move: an organization
that upgrades and later lapses returns to the Free it was born on. Every
organization that existed before migration `0034_free_tier_v2` is version 1
and keeps the original numbers. There is no switch between versions in the
app; moving one organization by hand is
`UPDATE app.organizations SET free_tier = 2 WHERE id = '…'`, after which the
next sync or cloud boot writes its limits.

**Weekly tool calls (Free, version 2).** `max_tool_calls_per_week` on the
organization; NULL is unlimited (Pro, original Free, every self-hosted
organization). Counted per organization per calendar week, Monday 00:00 UTC,
in `app.mcp_weekly_usage` — the app database, not Redis, since a limit that
must hold for a week cannot fall back to per-replica counts. Only `tools/call`
messages count (each one in a batch), when admitted, whatever the tool answers;
`initialize` and `tools/list` are free. A request that would pass the limit
takes nothing and gets **429** with `Retry-After` until Monday and a JSON-RPC
error saying so — never 401, so clients keep the token. Admins get one mail at
80% of the week's limit and one when it is reached (needs SMTP; retried at
most every 10 minutes when no admin could be mailed). The Billing page shows
the week's count. Counters older than eight weeks are deleted daily.

**WhatsApp history.** Every new WhatsApp connection imports the recent history
by default: what WhatsApp hands any linked browser, rather than everything the
phone holds. Live messages from then on are all kept. **Import full history**
on the create form asks for everything instead. A full import is most of the
disk an account costs, so on Free that box is locked with an Upgrade link, and
the server refuses it (402 `plan_limit`). The lock applies only to connections on
the deployment's own Evolution server, never to a bring-your-own one, and it
deletes nothing: history already imported stays when an organization moves to
Free, and moving to Pro imports nothing by itself. An admin who upgrades presses
**Import full history** on the connection's dashboard, which costs a QR scan. See [WhatsApp history](whatsapp.md#recent-history-only).

**Telegram history.** Telegram has no "recent slice" to ask for: the bridge
fetches older history itself after an account is linked, back to
`TELEGRAM_BACKFILL_DAYS` (365 by default). On Free it fetches the last 90 days
instead — the same `recent_history_only` flag, read by `historyLimited`
in `apps/web/server/utils/instances.ts`, with the number in
`apps/web/shared/history.ts`. The app sends the cap when pairing starts and the
bridge stores it on the session, so it is decided at linking, like WhatsApp's:
an account linked under Pro keeps its longer history after a move to Free, and
an account linked under Free fetches further back only once it is unlinked and
linked again. Every plan also stops each chat at `TELEGRAM_BACKFILL_MAX_PER_CHAT`
messages (20,000 by default), which a busy group reaches long before 90 days.
The plan copy quotes that number from `TELEGRAM_HISTORY_MESSAGES_PER_CHAT` in
`apps/web/shared/history.ts`; change both together. On Pro a manager can load
another 20,000 for one chat from the connection's Chats list, as often as they
like (`POST /api/instances/:id/telegram/backfill`); the day limit still ends it.
Free gets 402 `plan_limit` there, by the same `historyLimited` rule. New messages are kept either way, and a bring-your-own bridge is
never capped. A bridge too old to store the cap makes linking on Free answer
503, with the reason in the web log, rather than pair uncapped. See
[What syncs](telegram.md#what-syncs).

### Rate limits

Apart from Free's weekly tool calls (above), no plan has a request quota,
but no plan is unmetered either. Every
`/mcp` request counts against per-minute budgets that are the same on Free and
Pro, so one runaway agent loop cannot slow the shared databases and mail
servers for every other customer:

| Budget | Default |
|---|---|
| Per connector token, every request | 120 a minute |
| Per organization, all its tokens together | 600 a minute |
| Per connection, costly tools only (`search-messages`, `search-telegram-messages`, `search-emails` with `text`, `run-query` without `explain`) | 30 a minute |

Each budget can be spent all at once and refills continuously. A request over
any of them gets **429** with `Retry-After` and a JSON-RPC error naming which
budget ran out. It never gets 401, so the client keeps the token. The budgets are
deployment settings (`NUXT_MCP_RATE_*`; see
[self-hosting.md](self-hosting.md#mcp-rate-limits)). They are not plan rules:
`plans.ts` writes no number for them. The copy on both plans says "Unlimited
requests*", with the fine print "\* Subject to generous rate limits. Rate limits
are to protect our servers from abuse." under the plan cards in `signup.vue` and
under the Pro list in `billing.vue`. Keep the asterisk and the fine print
together. If the budgets ever differ by plan,
they become `max_*`-style columns written by the cloud service, like the
others.

The numbers are set in three places:

- **Limits and plan rules:** `apps/cloud/src/plans.ts`.
- **Copy:** `apps/web/app/pages/signup.vue` and `billing.vue`.
- **Prices:** the two Stripe prices below.

Change all three together.

## How it behaves

### Signing up and starting the trial

- The signup page asks for a plan first. A link with `?plan=free` or
  `?plan=pro` skips that step, so a marketing site can link straight to the
  plan.
- **Every new organization starts on Free.** Choosing Pro sends the browser on
  to Stripe Checkout after signup (after email verification, when that is on).
  The organization becomes Pro only when Stripe confirms the subscription.
- If someone abandons Checkout, they have a working Free account and can start
  the trial later from the Billing page.
- The trial needs a card. Stripe charges $19 on day 8 unless the trial is
  cancelled first.
- Each organization gets one trial. An organization that has ever held a
  subscription is offered a plain upgrade with no trial.

### Seats

Members beyond the included five are billed seats, charged with proration. The
app updates the seat price's quantity on its own whenever someone joins or is
removed. Pending invitations are not billed.

### When a subscription lapses

A trial that ends unpaid, a card that fails for good, or a cancellation puts
the organization back on Free. **Nothing is deleted.** While it holds more than
Free allows:

- It cannot add connections, tokens or members. The server answers 402
  `plan_limit`, and the UI offers admins the Billing page.
- The organization's Free version decides how many tokens keep working: the
  oldest live tokens on its oldest connections, up to its token and
  connection limits (one for original Free, five for current Free). On
  current Free the weekly tool-call limit applies again too.
- Every other token answers **403**, never 401, so the MCP client keeps it.
  Resubscribing brings every token back with nothing to reconfigure.
- Everyone in the organization sees a banner about it.
- Telemetry becomes required: every tool call and its reason are recorded, and
  admins cannot turn it off.
- WhatsApp connections on this deployment's Evolution server can no longer
  import full history, and one created under Pro gets recent history only the
  next time it pairs. Telegram accounts linked from then on fetch 90 days of
  history. History already imported stays.

`past_due` counts as Pro while Stripe is still retrying the charge. Your
retry settings in Stripe decide how long that lasts.

## How limits are stored

The plan and its limits are kept apart:
- **Plan:** Stripe status, decided by the billing code.
- **Limits:** three plain numbers on each organization, `max_connections`, `max_tokens` and `max_members`. NULL means unlimited.
- **Required telemetry:** one flag on each organization, `tool_calls_required`. While it is true, every MCP tool call and the reason Claude gave for it are recorded and the organization can't turn that off. It's true on Free and false on Pro. See "Telemetry" in [using-automata.md](using-automata.md).
- **Recent history only:** one more flag, `recent_history_only`. While it is true, the organization's WhatsApp connections on this deployment's Evolution server can't import full history, and its Telegram accounts linked on this deployment's bridge fetch only 90 days of history (see above). It's true on Free and false on Pro.

The cloud service writes those values whenever a subscription changes, and for every organization each time it starts. The web app's checks only ever read them, so they keep working, from the database, even while the cloud service is down.

A new organization gets the limits in `app.entitlement_defaults`, which the cloud service writes when it starts. Until that row exists, a hosted signup answers 503 rather than creating an organization with no limits. That only happens if the web app is deployed before the cloud service has ever run.

Unsetting `NUXT_CLOUD_URL` stops new limits from being written. It does **not** clear limits already written. A deployment that switches the hosted offering off after using it should clear them:

```sql
UPDATE app.organizations SET max_connections = NULL, max_tokens = NULL, max_members = NULL, plan_label = NULL, tool_calls_required = false, recent_history_only = false;
```

## Account events

On the hosted deployment the web app also records account and organization changes in `app.hosted_events`. The cloud service reads them. Billing acts on membership changes (to bill seats) and on deleted organizations (to cancel what they were paying for). The CRM sync acts on signups, email and membership changes, plan changes, and deleted accounts. PostHog erasure acts on deleted accounts and organizations. Tool-call telemetry and its reasons are never among these rows. The changes recorded:
- signups, email changes and account deletions;
- organizations created and deleted;
- members joining, leaving and changing role;
- connections and tokens created and removed;
- plan changes;
- a per-minute count of MCP tool calls per organization.

Each consumer keeps its own position in `cloud.cursors`, and nothing deletes rows. A consumer added later therefore starts from the whole backlog.

Events never contain credentials, connection strings, chat or table names, message content or tool arguments. Email addresses appear only on user events. A self-hosted deployment writes none.

Deleting an account strips the personal data from its earlier events instead of deleting them (see [Data deletion requests](#data-deletion-requests)).

## Data deletion requests

When someone asks for their data to be erased (GDPR Art. 17), ask them to delete their account themselves: profile page → **Delete account**. Most of the erasure then happens on its own. There is no admin route that deletes someone else's account.

**Done by the deletion itself:**

- the account, its sessions, two-factor factors, connector tokens, token tool-call history, pending verifications and password resets;
- when they were the organization's only member: the organization, its invitations and every connection. A WhatsApp connection is deleted on Evolution too, with its messages, chats and contacts; a Telegram connection's bridge session is deleted with its synced chats; an IMAP connection's synced headers go with it;
- their Brevo contact (the CRM consumer deletes it within about 15 seconds of the `user.deleted` event);
- their PostHog person, with its events, and the name on their organization's PostHog group when the organization went too (see [Erasure from PostHog](#erasure-from-posthog)). Only when `POSTHOG_PERSONAL_API_KEY` is set on the cloud service; otherwise delete the person in PostHog by hand, searching by the user id;
- **personal data in `app.hosted_events`.** The rows stay, since every consumer keeps its place in them with a cursor, but in the same transaction as the deletion `user.signed_up` loses `email` and `name`, `user.email_changed` loses `from` and `to`, and, when the organization went too, `org.created` loses `name`.

**Not done, by hand or not at all:**

- **Evolution's `"IsOnWhatsapp"` cache.** Evolution keeps one table of numbers seen by any account on the server: contacts (including every contact a history import brings in at pairing), message senders, group participants and number lookups. No column names the account, so nothing links a row to the deleted connection, and the app only ever reads Evolution's database. The contacts' numbers are those people's data, not the requester's, and cannot be traced back to the account, so they are not part of the request. What bounds them is age: Evolution reads only rows refreshed within `DATABASE_SAVE_IS_ON_WHATSAPP_DAYS` (7), and since fork 3.4.0 deletes older ones every hour ([evolution-api-reforged#99](https://github.com/Operational-Intelligence-Inc/evolution-api-reforged/issues/99)). The requester's own number is theirs: remove it by hand if they give it to you (the connection, and the number Evolution recorded on it, are gone by now):

  ```sql
  SELECT "remoteJid", "jidOptions" FROM "IsOnWhatsapp"
  WHERE "remoteJid" = '<digits>@s.whatsapp.net' OR "jidOptions" LIKE '%<digits>%';
  -- then the same WHERE with DELETE FROM "IsOnWhatsapp"
  ```

  It is a cache: a later lookup of the number writes the row again.
- **Backups and logs.** Railway keeps daily Postgres backups for 6 days, and logs for as long as the plan's log retention. Neither can be edited; the data ages out of both.

**Checking.** Nothing should come back from either query:

```sql
SELECT id FROM app.users WHERE lower(email) = lower('<address>');
SELECT id, type FROM app.hosted_events WHERE payload::text ILIKE '%<address>%';
```

The second reads the whole outbox; run it at a quiet hour. Accounts deleted before the scrub existed (before #322) still hold their address. Find the account's rows from it and strip them the same way:

```sql
-- the user id, and the organization if it was deleted with the account
SELECT user_id FROM app.hosted_events WHERE type = 'user.signed_up' AND payload->>'email' ILIKE '<address>';
SELECT org FROM app.hosted_events WHERE type = 'org.deleted' AND user_id = '<user id>';

UPDATE app.hosted_events SET payload = payload - 'email' - 'name' WHERE user_id = '<user id>' AND type = 'user.signed_up';
UPDATE app.hosted_events SET payload = payload - 'from' - 'to' WHERE user_id = '<user id>' AND type = 'user.email_changed';
UPDATE app.hosted_events SET payload = payload - 'name' WHERE org = '<org id>' AND type = 'org.created';
```

An address the account changed away from appears only under `from`/`to` of `user.email_changed`; search for it there if the signup row names a newer one.

## Revenue data

The cloud service keeps revenue numbers in Postgres, so they can be queried and joined with `app` without asking Stripe. Two tables in the `cloud` schema:

**`cloud.stripe_subscriptions`**: one row per Stripe subscription, keyed on its Stripe id. Every time the service re-reads a customer's subscriptions (on each webhook and in the hourly reconcile) it upserts what it read, in the same transaction that writes the plan columns. That costs no extra Stripe calls, except one per coupon Stripe did not expand, and an invoice read for each subscription not yet known to have been paid (below). The table is therefore never more than about an hour behind Stripe, even if a webhook is lost. The reconcile also runs a minute after each boot. Rows are never deleted: canceled subscriptions are what trial conversion and churn are counted from.

| Column | Meaning |
| --- | --- |
| `id`, `customer_id`, `organization_id` | Stripe subscription and customer ids; the organization it was synced for (no foreign key: it outlives a deleted organization) |
| `status`, `created`, `start_date`, `trial_start`, `trial_end`, `cancel_at`, `canceled_at`, `ended_at`, `current_period_end` | as Stripe reports them |
| `currency`, `interval`, `interval_count` | billing period (all items of a subscription share it) |
| `base_price_id`, `base_unit_amount`, `seat_price_id`, `seat_unit_amount`, `seat_quantity` | the base price and the seat item. The seat item is the one on `STRIPE_PRICE_SEAT`. |
| `period_amount` | every item's unit amount × quantity for one period, before discounts, in cents |
| `items` | every item as `{ price_id, product_id, unit_amount, quantity }` |
| `coupon_id`, `percent_off`, `amount_off`, `discount_start`, `discount_end` | the subscription's discount, so 100%-off comp accounts can be told apart. Stripe allows several discounts on one subscription; only the first is stored, and the service logs a warning when there are more. Item-level discounts are not read. |
| `first_paid_at` | when the subscription's first invoice with a non-zero amount was paid. `NULL` = none found: never paid (still in or past its trial with every charge failing, or a comp at $0), or not read yet. Never cleared once set. |
| `first_paid_checked_at` | when the service last read the subscription's invoices for `first_paid_at`. Invoices are read on every sync while a subscription past its trial has no `first_paid_at`, and once more after it ends. A failed read is logged and leaves both columns as they were. |
| `updated_at` | last sync |

It holds no email address or name. Join through `app.organizations.stripe_customer_id` (or `organization_id`), and on to `app.memberships` / `app.users` when you need people.

**`cloud.revenue_daily`**: one row per day, Eastern time (`America/New_York`). The row for a day describes the end of that day (midnight Eastern). It is written once the first reconcile that finished after midnight has run, so usually within about an hour. It is computed from `cloud.stripe_subscriptions` alone. The run is claimed through `cloud.daily_jobs` (lease and finished day, like the CRM activity pass), so replicas compute it once.

| Column | Meaning |
| --- | --- |
| `day` | the Eastern date |
| `mrr_cents` | subscriptions that are paying (see below), with discounts applied, normalized to a month (yearly ÷ 12, weekly × 52/12). Trials are excluded. |
| `paying` | paying subscriptions whose discounted amount is above zero, so comps are not counted |
| `trialing` | subscriptions inside their trial |
| `past_due` | subscriptions in `past_due`. `NULL` on backfilled rows. |
| `canceled_today` | subscriptions that ended that day after having paid (`first_paid_at` set) |
| `trials_canceled_today` | subscriptions that ended that day without leaving their trial |
| `trials_converted_today` | trials that ended that day with the subscription carrying on |
| `backfilled` | reconstructed from dates rather than snapshotted (below) |
| `computed_at` | when the row was written |

"Paying" means: started, past any trial, not ended, and not `incomplete` / `incomplete_expired`. A subscription that is still running also has to be `active`, or `past_due` with a `first_paid_at` before the end of the day: a subscription whose first charge after the trial keeps failing has never paid, and is not revenue while Stripe retries it. `unpaid` and `paused` are excluded, like trials. A subscription that has ended since counts only if it was ever paid (`first_paid_at` set), since its status on that day is unknown. Amounts are added up as they are, across currencies; everything is sold in USD.

Live queries that compute MRR should use the same rule, so they agree with the day's row:

```sql
s.ended_at IS NULL
AND (s.status = 'active' OR (s.status = 'past_due' AND s.first_paid_at IS NOT NULL))
```

**Rebuilding past rows.** Rows written before `first_paid_at` existed (before #359) counted never-paid `past_due` subscriptions. To recompute a range with the current rule, delete those rows; the next daily run (after the next midnight Eastern) backfills them. They come back as `backfilled`, so `past_due` reads `NULL` for them:

```sql
DELETE FROM cloud.revenue_daily WHERE day >= '2026-11-04';
```

The job fills every missing day between the first stored row and yesterday, so deleting a range is enough. Rows that were real snapshots lose their `past_due` count this way.

Stripe has no API for historical MRR, so this table is the history from the day it shipped. **Backfill:** on its first run, and for any day the service missed (it was down over midnight), the job reconstructs the missing days from each subscription's start, trial and end dates and marks them `backfilled`. Those days use each subscription's *current* price, seat count and discount, can't know which subscriptions were past due, and only cover subscriptions whose organization still existed when the service first synced it. Treat them as an estimate.

**Checking against Stripe.** Compare the latest non-backfilled row with the Stripe dashboard's MRR and active subscribers. Stripe's own MRR may differ slightly: it counts some discounts and past-due subscriptions on its own rules, and it reports in real time where the row is the end of yesterday.

The internal analytics connector reads both tables. It is not scoped to an allowlist (`allTables`), so nothing needs adding. If it is ever scoped, add `cloud.stripe_subscriptions` and `cloud.revenue_daily`.

## Product analytics (PostHog)

The web UI loads PostHog's browser library when `NUXT_PUBLIC_POSTHOG_KEY` is set **and** the deployment is hosted (`NUXT_CLOUD_URL` set). A self-hosted deployment never loads it, even with a key. Events go through our reverse proxy at `https://r.getautomata.app` (in front of PostHog US, so ad blockers that list `*.posthog.com` don't drop them); `NUXT_PUBLIC_POSTHOG_HOST` overrides it, `NUXT_PUBLIC_POSTHOG_UI_HOST` (default `https://us.posthog.com`) is only for links PostHog builds. The MCP endpoint sends nothing to PostHog.

- **No cookies.** PostHog keeps its state in memory, so there is no consent banner. A visitor who is not signed in counts as a new person on each page load. The only thing stored in the browser is an opt-out flag, in localStorage, for users whose organization has telemetry off.
- **Follows the organization's Telemetry switch** (Organization page). Free requires it, so Free users are always captured. On Pro it is the admin's choice, off by default: when a member of a Pro organization with Telemetry off signs in, the browser sends one `telemetry_opted_out` event under their user id (no email), sets `telemetry_opted_out` on their PostHog person, and then stops sending anything. Turning the switch back on resumes capture in that browser.
- **Identified by user id**, with email and name as person properties, once signed in and only where the organization records telemetry. The organization is a PostHog group (`organization`, with its name and plan).
- **Product events**, besides pageviews and autocapture: `connection_created` (kind, whether on the user's own server, WhatsApp full-history choice), `connection_deleted` (kind), `token_created` (kind, expiry, tool/chat/table scope as switches and a tool count, whether issued to another member) and `token_revoked` — each with the connection id, sent from the browser once the server has answered. Never labels, chat/folder/table names, hosts or token secrets. Don't bill from them.
- **Erased when the account is deleted**, by the cloud service (below).
- **What is never sent.** Autocapture masks all element text and attributes, so a click on a message, chat, contact or form field sends no content. Session replay, surveys, heatmaps and exception capture are off. URLs lose their query and hash (verification and password-reset links carry tokens there), and invitation links are sent as `/invite/:code`.

### Erasure from PostHog

The cloud service removes a deleted account from PostHog. Its `analytics-erasure` consumer reads the outbox, with its own cursor:

- `user.deleted`: deletes the person whose distinct id is the user id (`POST /api/projects/:id/persons/bulk_delete/`), with their events and recordings. PostHog removes the person within minutes and the events in a later background run.
- `org.deleted`: unsets `name` on the organization's `organization` group. PostHog has no API that deletes a group; what is left is the organization id and its plan.

Nothing it sends holds an email address. A person PostHog never saw (deleted before PostHog was added, or a browser that blocked it) counts as done.

Setup on the cloud service:

1. In PostHog (project settings → Personal API keys), create a key scoped to the Automata project with **Person: write** and **Group: write** (which includes read).
2. Set:

   ```bash
   POSTHOG_PERSONAL_API_KEY=phx_…
   POSTHOG_PROJECT_ID=726903
   # POSTHOG_API_URL=https://us.posthog.com   (default; never the r.getautomata.app proxy, which only forwards events)
   ```

`POSTHOG_PERSONAL_API_KEY` turns it on. Without it nothing is erased, the startup log says so, and `POSTHOG_PROJECT_ID` / `POSTHOG_API_URL` are ignored (and named). With the key set, the project id is required. `/health` reports `analyticsErasure: configured | unconfigured`.

The cursor starts at the oldest event, so the first run also erases every account deleted before this existed. No answer, a 5xx, a rate limit, a refused key or a wrong project (404) stops the cursor just before that event and retries; the log names the variable to check. A deletion PostHog reports as incomplete is retried too. Anything else PostHog refuses is logged with the user or organization id, for someone to delete by hand, and passed over, so one bad event does not hold up every later deletion.

## CRM (Brevo)

The cloud service keeps one Brevo contact per user. A signup appears in Brevo within about 15 seconds. Later changes to the email address, organization, role and plan update the same contact.

### Marketing consent

The hosted signup page, and the signup form behind an invitation link, show a checkbox: "Send me product news and tips by email. You can unsubscribe at any time." On the signup page it starts ticked only for a visitor outside the EU, EEA, UK, Switzerland, Canada and Brazil, where a pre-ticked box does not count as consent. Two signals decide, and either one placing the visitor inside leaves the box unticked: the browser's time zone (a zone it cannot place, including `UTC`, which privacy-hardened browsers report, counts as inside), then the visitor's country. For that the browser asks the web app, which passes the visitor's IP address to the cloud service, which looks it up with `IP_LOOKUP_URL` (default: RevBull's zip-prepop service at `https://api.revbull-services.com/ip-to-zip/zip`) and caches the answer for an hour. The browser never contacts the lookup service, and addresses are never logged. The lookup is skipped when the time zone already decides, and if it fails or times out the time zone decides alone. The invitation form always starts unticked. The zone list is in `apps/web/app/composables/marketingOptIn.ts`, the country list in `apps/cloud/src/consent-region.ts`. Submitting with the box ticked records the time in `app.users.marketing_consent_at`. That column records consent **given at signup**, not whether the person is still subscribed: Brevo owns that, and nothing here re-adds someone who unsubscribed. The checkbox's wording on any date is in the git history of `apps/web/app/components/MarketingConsent.vue`.

A self-hosted deployment shows no checkbox and ignores the field if a client sends it.

### Lists

- **Product list** (`BREVO_PRODUCT_LIST`): everyone.
- **Marketing list** (`BREVO_MARKETING_LIST`): only those who ticked the box.

Lists are set **only when a contact is created**, or when an existing contact for the same address (a newsletter signup, say) is claimed by a new account. Later updates never touch list membership, so an unsubscribe is never undone.

### What a contact holds

A contact is keyed on the user's id (Brevo's `ext_id`), so an email change updates the same contact rather than creating a second one.

| Brevo attribute | Holds |
|---|---|
| `FULL_NAME` | the account name, whole |
| `SIGNUP_DATE` | the date the account was created |
| `SIGNUP_PLAN` | `free` or `pro` as picked at signup; empty for invited signups |
| `INVITED` | whether they signed up through an invitation |
| `ORG_ID`, `ORG_NAME`, `ORG_ROLE` | their organization and role (`admin` / `member`) |
| `PLAN` | the organization's current plan (`Free`, `Pro`, `Pro (trial)`) |
| `LAST_MCP_USE` | the UTC day of the user's last MCP call on their organization's connections; empty if none, or while Telemetry is off |
| `ORG_LAST_MCP_USE` | the same for anyone in their organization |

That is the whole list. Nothing about connections or tokens is sent, and of usage only those two dates. They follow the organization's **Telemetry** switch (always on for Free, the admin's choice on Pro): while it is off they are not sent, and a date already in Brevo is cleared. The service creates any missing attribute when it starts, and refuses to start the sync if one exists with a different type.

Promo campaigns for Free users only: filter on `PLAN` equals `Free`. Winback: filter on `ORG_LAST_MCP_USE` older than N days (empty = never used, or Telemetry off).

**Activity dates are synced daily, not per event.** A call writes no outbox event, and neither does turning Telemetry off. Once per UTC day (checked every ten minutes, so a restart or a pause resumes soon) the service compares each member's current dates with what it last sent (`cloud.crm_last_use`) and updates only the contacts that differ, through the same upsert as everything else. `cloud.daily_jobs` holds the finished day and a lease, so replicas run it once. The first run after deploying sends every user who has ever made a call. Event-driven updates carry the current dates too.

**How a date is cleared:** Brevo does not document how to empty an attribute. Tested against a real contact (2026-11-12): an update sending `""` empties a date attribute; `null` is answered 204 and **ignored**. The service sends `""` (`CLEARED` in `crm.ts`). If Brevo's behaviour ever changes, a cleared date would silently stay — re-test by setting `LAST_MCP_USE` on a contact, sending `""`, and reading it back.

### Self-hoster update mail

A self-hosted install's first-run setup (`/welcome`, last step) offers its admin
update mail: breaking changes and security advisories, explicitly no marketing.
The install's server posts `{ email, version }` to the cloud service's public
`POST /self-host/updates` (default target `https://billing.getautomata.app/self-host/updates`,
`NUXT_SELF_HOST_UPDATES_URL` on the install). The hosted offering never offers it.

- Stored in `cloud.self_host_subscribers` (lower-cased address, version,
  `synced_at`, `refused_at`). Storing is the promise; the Brevo list is a copy.
- Added to `BREVO_SELF_HOST_LIST` (optional, needs `BREVO_API_KEY`, must differ
  from the other two lists) by a create-or-update with only the list id — no
  attributes, so a hosted user's contact at the same address keeps everything.
  A failed add is retried every ten minutes; an address Brevo refuses for good
  gets `refused_at`. `/health` reports `selfHostUpdates: stored-only | syncing | confirming`.
- **Double opt-in** with `BREVO_SELF_HOST_DOI_TEMPLATE` (a Brevo template id;
  needs `BREVO_SELF_HOST_LIST`). Instead of adding the address, the service asks
  Brevo to mail that template; Brevo adds the contact to the list only when its
  `{{ doubleoptin }}` link is clicked, then sends the browser to
  `BREVO_SELF_HOST_REDIRECT_URL` (default
  `https://billing.getautomata.app/self-host/confirmed`, a static page this
  service serves). `synced_at` then means Brevo accepted the request, not that
  the address is on the list. At most one confirmation email per address a day
  (`doi_sent_at`, claimed before the call); resubmitting after that sends a
  fresh link. A refusal from Brevo while confirming is retried a day later
  rather than marking the address refused, since a wrong template id looks the
  same. The setup page says "check your inbox" when the cloud answers
  `confirm: true`. Production template: id 3, "Self-hosted updates – double opt-in".
- Public, so throttled in memory: 5 per caller address and 300 in total per
  hour. The answer is the same whether the address was new. Addresses and IPs
  are never logged.
- Without `BREVO_SELF_HOST_DOI_TEMPLATE` there is no double opt-in: anyone can
  submit any address. Either way, mail sent to this list must stay to what was
  promised, and carry Brevo's unsubscribe link.

### Setting it up

1. In Brevo, create an API key (**SMTP & API → API keys**) and two contact lists. Note each list's numeric id.
2. If your Brevo account restricts API keys to authorised IP addresses, allow the cloud service's outbound address.
3. On the cloud service, set:

   ```bash
   BREVO_API_KEY=xkeysib-…
   BREVO_PRODUCT_LIST=…      # numeric list id
   BREVO_MARKETING_LIST=…    # numeric list id, different from the product list
   ```

   `BREVO_API_KEY` turns the sync on. Without it there is no sync, and any list ids set are ignored (the startup log names them), so a Railway PR environment that lost the sealed key still starts. With the key set, both list ids are required and must differ. A missing, non-numeric or repeated list id stops the service from starting.
4. Redeploy. `GET /health` reports `crm`:
   - `unconfigured`: `BREVO_API_KEY` is not set.
   - `waiting`: the start-up checks have not passed yet. Until the web app's migration `0034_free_tier_v2` has run the sync does not start at all (`app` reads `waiting` too). After that the log says why: a list doesn't exist, the key is wrong, or an attribute exists with the wrong type. The service checks again every five minutes; billing is unaffected.
   - `ready`: the sync is running.

   The first time the sync runs, it starts from the **oldest** retained event, so every signup since the event log existed becomes a contact.
5. Run the backfill once (below) for accounts created before the event log existed.

### Backfill

Accounts created before the event log have no signup event, so the sync never sees them. The backfill upserts a contact for every account:

```bash
node src/crm-backfill.ts      # in the cloud service's container (e.g. `railway ssh`)
pnpm cloud:crm-backfill       # locally, with the variables in the root .env
```

- It is safe to rerun, and safe to run while the service is running. An account that already has a contact is updated, and updates never touch lists.
- New contacts go on the product list, and on the marketing list only when the account ticked the box at signup. Accounts from before the checkbox were never asked, so none of them reach it.
- It sends no `SIGNUP_PLAN` or `INVITED`, because none were recorded for these accounts.

### When Brevo says no

| Brevo answers | The sync |
|---|---|
| nothing, 5xx, or 429 | stops just before that user's event and retries on a later pass, after Brevo's rate-limit reset if it gave one |
| 401 or 403 | stops and logs once a minute that the key, or Brevo's authorised IPs, is wrong |
| any other 4xx (for example, an address Brevo calls invalid) | records it in `cloud.crm_skipped` and moves on |

`cloud.crm_skipped` holds the event id, user id, status and Brevo's error code, but never the address. Once the cause is fixed, rerun the backfill: it updates or creates every contact, including skipped ones.

Logs never contain an address, a name, the API key or a request body.

## Setting up Stripe

### 1. Create the product and prices

Create one product, "Automata Pro", with two recurring monthly prices:

- **Base:** $19.00, flat rate, licensed. Put its id in the cloud service's
  `STRIPE_PRICE_BASE`.
- **Seat:** $10.00 per unit, licensed (not metered). Put its id in
  `STRIPE_PRICE_SEAT`.

### 2. Add the webhook endpoint

Point it at the **cloud service**, `https://<cloud service>/webhooks/stripe`, with these events:

- `checkout.session.completed`
- `customer.subscription.created`, `.updated`, `.deleted`, `.paused`,
  `.resumed`, `.trial_will_end`

Put its signing secret in the cloud service's `STRIPE_WEBHOOK_SECRET`.

The cloud service writes nothing from the event itself. It looks up the
customer's organization and re-reads that customer's subscriptions from
Stripe. An hourly reconcile does the same for every billed organization, so a
lost delivery corrects itself within the hour.

### 3. Configure the Customer Portal

Under **Settings → Billing → Customer portal**:

- **Allow:** updating the payment method, viewing invoices, and cancelling
  subscriptions.
- **Do not allow:** changing quantities or switching plans. Seats follow
  membership, and the app resets any quantity edited by hand.

### 4. Turn on Stripe's own emails

Under **Settings → Billing → Subscriptions and emails**, enable:

- the trial-ending reminder;
- failed-payment emails;
- the retry schedule (smart retries).

The app sends none of these itself.

### 5. Promotion codes (optional)

Checkout shows an "Add promotion code" field. To comp an account or run a
promo, create a coupon under **Product catalog → Coupons** (for example 100% off,
forever), then add a customer-facing **promotion code** to it — the code is what
people type, the coupon on its own has none. A code applied at Checkout stays on
the subscription, so a 100%-off-forever code keeps invoices at $0 while the
organization reads as Pro.

To advertise a code, set `NUXT_PROMO` on the **web** service:

```
NUXT_PROMO=Thanksgiving,2026-12-01,THANKSGIVING2026,50% off Pro for 6 months
```

Holiday, last day (inclusive, US Eastern), code, details — the details may
contain commas. Organizations on Free get a banner at the top of every page
(not on the first-run setup) reading "Thanksgiving offer: 50% off Pro for 6
months with code THANKSGIVING2026", with an Upgrade link for admins. Visitors
see it on the signup page too, above the plan picker. It
disappears after the end date by itself; clear the variable to stop it sooner.

While it runs, Checkout applies the code for the customer, and the signup page
shows Pro's discounted price ("~~$19~~ $9.50/month", "for your first 6 months,
then $19"). Both read the code from Stripe through the cloud service: it must be
an **active** promotion code with no customer restriction, on a percent- or
dollar-off coupon that isn't limited to some products. Otherwise the banner
still shows, the signup page shows the plain price, Checkout shows the code
field as usual, and the web log says why (`[promo] … is not an active Stripe
promotion code`; cloud log `[billing] promotion code …`). A code Checkout
refuses for this customer (first-purchase or minimum-amount restriction) falls
back to the code field too. Lookups are cached 5 minutes, so a code created
after the variable is set shows up within that. Create the code in Stripe
first, and give it its own expiry there if it should stop working when the
banner ends — ending the banner stops only the automatic applying. A malformed value shows
no banner and logs `[promo]` at the first page load.

### 6. Deploy the cloud service

On Railway, add a service from this repository:
- **Root directory:** the repo root.
- **Dockerfile path:** `apps/cloud/Dockerfile`.
- **Public domain:** give it one; Stripe needs to reach `/webhooks/stripe`.

Set its variables:

```bash
CLOUD_DATABASE_URL=postgres://…        # the same database as the web app's NUXT_DATABASE_URL
CLOUD_ADMIN_KEY=…                      # openssl rand -hex 32; the web app sends it on every call
APP_URL=https://mcp.getautomata.app    # the web app's public address: Checkout returns here
STRIPE_SECRET_KEY=rk_live_…            # the restricted key; needs Invoices: Read (revenue data)
STRIPE_WEBHOOK_SECRET=whsec_…
STRIPE_PRICE_BASE=price_…
STRIPE_PRICE_SEAT=price_…
```

`STRIPE_SECRET_KEY` turns billing on. Without it the service still runs and still writes limits, but starting Pro answers 503, and any other `STRIPE_*` variables are ignored (the startup log names them). With it set, the other three are required and the service refuses to start without them.

This is what lets a Railway PR environment start. Railway never copies sealed variables into a PR environment, so the two secrets go missing while the price ids arrive. The preview then runs without billing. To test Checkout in previews, give the PR environment's base environment unsealed **test-mode** values. Never use live keys there.

`GET /health` answers `{ ok, app, billing, crm, selfHostUpdates }`. `app` is `waiting` until the web app has run its migrations; the cloud service waits for them rather than failing. `billing` is `configured` when `STRIPE_SECRET_KEY` is set, else `unconfigured`. The service listens on `CLOUD_PORT`, else `PORT`, else 8096, and refuses to start with a `CLOUD_ADMIN_KEY` shorter than 24 characters.

**Database access.** The service connects to the web app's database. It reads `app` tables, writes only organizations' billing and limit columns, `app.hosted_events` and `app.entitlement_defaults`, and keeps its own state in a `cloud` schema it creates. The simplest setup reuses the web app's database URL. To narrow it, give it a role with:
- `USAGE` on the `app` schema;
- `SELECT` on `app.organizations`, `app.memberships`, `app.hosted_events`, `app.migrations` and `app.entitlement_defaults` (its `INSERT … ON CONFLICT DO UPDATE` reads the row it replaces);
- with the CRM sync on, `SELECT (id, email, name, created, marketing_consent_at)` on `app.users`, and for the activity dates `SELECT (instance, assigned_to, last_used_at)` on `app.mcp_tokens` and `SELECT (id, org)` on `app.instances`;
- `UPDATE` on `app.organizations`;
- `INSERT` on `app.hosted_events` and `INSERT, UPDATE` on `app.entitlement_defaults`;
- `CREATE` on the database, or an existing `cloud` schema it owns. Everything in `cloud`, including `cloud.stripe_subscriptions` and `cloud.revenue_daily`, is created by the service and owned by its role, so they need no further grant. A separate analytics role that should read them needs `USAGE` on `cloud` and `SELECT` on the two tables.

It never needs the credential columns of `app.instances`.

### 7. Point the web app at it

On the web service:

```bash
NUXT_CLOUD_URL=http://<cloud service>.railway.internal:8080   # its private address
NUXT_CLOUD_ADMIN_KEY=…                              # the same value as CLOUD_ADMIN_KEY
NUXT_PUBLIC_APP_URL=https://mcp.getautomata.app
NUXT_SIGNUP=open
NUXT_OPS_ALERT_EMAIL=…                              # where reconnect loops and stuck sessions on our Evolution are reported
NUXT_REDIS_URL=redis://…/1                          # rate-limit counts and caches shared across replicas
```

`NUXT_REDIS_URL` keeps the [rate limits](#rate-limits) in Redis, so they hold
across web replicas and redeploys. Without it each replica counts on its own,
and two replicas allow twice the budget. It also holds the short-lived chat
listing and history-setting caches, so replicas don't each re-read them. If
Redis can't be reached, the web app falls back to counting and caching
in-process and logs that once a minute. Requests are
never refused because Redis is down. If it shares a Redis with Evolution, give
it its own database number (Evolution's cache uses `/6`). Self-hosted
deployments don't need it.

`NUXT_OPS_ALERT_EMAIL` is not about billing, but hosted mode is what makes it
matter: with it set, a customer whose WhatsApp connection is stuck reconnecting,
or whose session has stopped answering, is told the fix is on us and that we have been alerted. Without it they are told
"whoever runs this deployment" has to restart Evolution, which they cannot do.
See [alerts.md](alerts.md).

Railway injects `PORT=8080` into every service, and the cloud service follows it.

### Upgrading from the single-service setup

Before the cloud service existed, the web app talked to Stripe itself, configured with `NUXT_BILLING` and `NUXT_STRIPE_*`. To move over:

1. Deploy the cloud service (step 6). It writes `app.entitlement_defaults` and re-derives every organization's limits as soon as the web app's migration `0034_free_tier_v2` has run.
2. On the web service, set `NUXT_CLOUD_URL` and `NUXT_CLOUD_ADMIN_KEY`, and remove `NUXT_BILLING` and the four `NUXT_STRIPE_*` variables.
3. In Stripe, change the webhook destination's URL from `https://<web app>/api/webhook/stripe` to `https://<cloud service>/webhooks/stripe`. The signing secret stays the same.

Deliveries Stripe sends to the old URL in the meantime fail and are retried. The hourly reconcile also catches up anything missed.

If the web app is upgraded with `NUXT_BILLING` still set and no `NUXT_CLOUD_URL`, plans stay enforced and the Billing page answers 503. The startup log says which variables to set; nothing becomes unlimited.

### Startup checks and failure behaviour

- Both services log anything missing at boot.
- **Limits are enforced from the database even when the cloud service is down or has no Stripe keys.** Starting Pro then answers 503, and the Billing page still shows the limits and usage.
- **New organizations need the defaults row.** A hosted signup is refused with 503 until the cloud service has started once.

## Testing locally

1. Start the cloud service with `pnpm cloud:dev`. It reads the same root `.env`, so set `CLOUD_*`, `APP_URL`, `STRIPE_*` and `BREVO_*` there. Point the web app at it with `NUXT_CLOUD_URL=http://localhost:8096`. To test the CRM sync's failure handling, set `BREVO_API_URL` to a local stub that answers like Brevo's `/v3` API.
2. Run `stripe listen --forward-to localhost:8096/webhooks/stripe` and use
   the `whsec_…` it prints.
3. Use test-mode keys and prices, and card `4242 4242 4242 4242`.
4. To see a trial end without waiting seven days, attach a Stripe test clock to
   the customer and advance it. Card `4000 0000 0000 0341` attaches fine and
   then fails its first charge.

## Things to keep in mind

- **Hosted mode turns off bring-your-own Evolution servers and Telegram
  bridges.** Creating a WhatsApp or Telegram connection on a user's own server,
  or setting a per-connection message database URL, answers 422 and the create
  page doesn't offer it. Every self-signup is an organization admin, and such a
  server is an address they chose that this deployment dials on a schedule
  (GHSA-g2cf-mx92-xc53). Rows created before hosted mode was turned on keep
  working. IMAP and Postgres connections are unaffected.
- **An organization deleted by its last member leaving cancels its
  subscription.** When the only member of an organization accepts an
  invitation elsewhere, the old organization is deleted. The cloud service
  sees the `org.deleted` event and cancels any live subscription that
  organization's Stripe customer holds, immediately.
- **Two checkouts started in two tabs can create two subscriptions.** Stripe
  allows this. The app refuses a new Checkout once a live subscription exists,
  but cannot stop two that are already open. If it happens, cancel the extra
  one in the Stripe dashboard.
- **Each subscription is tied to one Stripe customer per organization.** It is
  created on first checkout and recorded in `app.organizations.stripe_customer_id`.
