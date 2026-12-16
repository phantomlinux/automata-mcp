# Telegram connections

`apps/telegram-bridge` is to Telegram what Evolution is to WhatsApp: a separate
service that holds each linked account's session, keeps its chats in Postgres,
and answers the app over HTTP. Nothing off the shelf does this for a *personal*
account linked by QR code, so it lives in this repo. It is built on
[teleproto](https://www.npmjs.com/package/teleproto), the maintained GramJS fork.

> ⚠️ **Read Telegram's terms before offering this to anyone.** Telegram's API
> Terms of Service and its content-licensing terms forbid using data from the
> platform for artificial intelligence, with an exception only where everyone in
> a chat has consented. Accounts that sign in through unofficial clients are also
> watched more closely than official ones, and one that breaks the terms can be
> restricted or banned. This project ships the integration and does not make
> that risk go away.

## Setting it up

1. **Get your own API credentials** at <https://my.telegram.org> → API
   development tools, and put them in `TELEGRAM_API_ID` / `TELEGRAM_API_HASH`.
   Never reuse a pair from an example or another project — Telegram refuses
   published ones. Both are optional, together: with neither set the bridge
   still starts, `/health` reports `"telegram": "unconfigured"`, and the app's
   **Add a connection** page says what to set instead of offering Telegram.
   Setting both later and restarting the bridge is all it takes to turn it on.
   One without the other refuses to start, so a typo cannot pass for "off".
2. **Generate the two keys:** `TELEGRAM_BRIDGE_ADMIN_KEY` (`openssl rand -hex
   24`) and `TELEGRAM_SESSION_ENCRYPTION_KEY` (`openssl rand -hex 32`). Set
   `NUXT_TELEGRAM_ADMIN_KEY` to the same value as the admin key.
3. **Give the bridge its database:** `TELEGRAM_BRIDGE_DATABASE_URL`, required —
   the bridge refuses to start without it (see
   [Where the data lives](#where-the-data-lives)). It listens on
   `TELEGRAM_BRIDGE_PORT`, else `PORT`, else 8095 — on Railway, which injects
   `PORT=8080`, set `TELEGRAM_BRIDGE_PORT` so the app's URL keeps working.
4. **Point the app at it:** `NUXT_TELEGRAM_URL` and
   `NUXT_TELEGRAM_DATABASE_URL`. The bridge reports a dropped or restored
   connection to `NUXT_TELEGRAM_WEBHOOK_URL`, which drives disconnect alerts and
   defaults to `NUXT_PUBLIC_APP_URL` + `/api/webhook/telegram`; set it in
   development, where a bridge in a container cannot reach `localhost` on the
   host. `.env.example` has working development values.
5. `pnpm services:up:telegram`, restart `pnpm dev`, and create a **Telegram
   account** connection. Until `NUXT_TELEGRAM_URL` and `NUXT_TELEGRAM_ADMIN_KEY`
   are both set, creating one is refused with "No Telegram bridge is available"
   unless the user supplies their own bridge.

**The encryption key is the most sensitive value the bridge has.** Every stored
session is sealed with it, and each session is full access to that Telegram
account. Losing or changing it unlinks every account; leaking it together with a
database backup hands every account over.

## Where the data lives

In the **same Postgres database Evolution uses**, in its own `telegram` schema.
The bridge creates the schema and its tables on first start and never touches
`public`, where Evolution's tables are, so the two cannot collide. On Railway that
means one Postgres service for both.

The bridge connects with the database's owner credential — the same URL
Evolution has. That is a deliberate trade for a simpler setup: the credential can
read every WhatsApp message in that database, so a compromised bridge is a
compromised Evolution. If you want the app to read Telegram data with less, create
a role with `LOGIN` and nothing else, set `TELEGRAM_READER_ROLE` to its name on
the bridge (it re-grants `SELECT` at every start: on `messages` whole, on `chats`
and `users` column by column so access hashes and phone numbers stay out, and
never on `sessions`), and use that role in `NUXT_TELEGRAM_DATABASE_URL`.

The bridge migrates its schema at start, in one transaction. Migration `0003`
adds an index on `telegram.messages` and holds a write lock on that table while it
builds, so sync writes wait for it. With millions of messages, build it by hand
beforehand without the lock and the migration skips it:

```sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_live_by_session
  ON telegram.messages (session_id) WHERE deleted_at IS NULL;
```

If that build fails, it leaves an invalid index under the same name. Drop that
index and build it again before you deploy.

Migration `0007` does the same for the dashboard's Messages table, which lists
every chat newest first. Build it by hand beforehand on a large table too:

```sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_session_date
  ON telegram.messages (session_id, date DESC, message_id DESC) WHERE deleted_at IS NULL;
```

Migration `0005` sets `telegram.messages` to vacuum more often than Postgres's
default (`autovacuum_vacuum_insert_scale_factor = 0.01`,
`autovacuum_vacuum_scale_factor = 0.02`). The per-session counts behind each
connection's status read only that index, but only for pages the visibility map
marks all-visible; at the default thresholds a busy table falls behind, and the
counts read the table instead until the status request times out. It changes
storage parameters only and blocks neither reads nor writes. To catch up at once
on a large table that has run without it, vacuum it by hand after deploying:

```sql
VACUUM (ANALYZE) telegram.messages;
```

`SELECT relallvisible::float / relpages FROM pg_class WHERE oid = 'telegram.messages'::regclass`
should then stay close to 1.

Migration `0008` throttles those vacuums (`autovacuum_vacuum_cost_delay = 10`,
`autovacuum_vacuum_cost_limit = 60`). Unthrottled, a run that has to clean the
indexes reads all of them as fast as the volume allows — about 16 GB on a large
deployment — and for those 10–20 minutes the bridge's own writes wait on the
disk until they time out. Throttled, the same run takes about 50 minutes and
reads about 8 MB/s. A vacuum you start by hand is not throttled by it
(`VACUUM` uses `vacuum_cost_delay`, which is 0 by default), so run that one at a
quiet hour.

### Search index

Migration `0010` adds full-text search over message text: the `btree_gin`
extension, three functions (`telegram.search_segment`, `telegram.search_vector`,
`telegram.search_query`) and the index `messages_text_fts`. Message search moves
to it from the older trigram index `messages_text_trgm`, which migration `0011`
then drops. On a copy of a 45-million-message table it was 3.5 GB against 7.6 GB
for the trigram index, and searches were as fast or faster. In production, a week
after the switch, the full-text index was 5.8 GB and the trigram index, unused by
then, 14 GB.

The migration builds the index only while `telegram.messages` is under 256 MB.
On a larger table it would hold a write lock for the whole build (about 20
minutes per 45 million messages on an idle server, longer under load) and a
platform health check could restart the bridge mid-build, so it skips it: the
bridge logs a warning at every start until the index exists, and search keeps
using the trigram index meanwhile. Build it by hand, at a quiet hour, from a
`psql` session (not through a pool with a statement timeout):

```sql
SET statement_timeout = 0;
SET maintenance_work_mem = '2GB';   -- no more than the server's memory allows
SET client_min_messages = warning;
CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_text_fts ON telegram.messages
  USING gin (session_id, telegram.search_vector(text)) WHERE text IS NOT NULL;
```

The functions have to exist first. Deploy the release with migration `0010` and
build after it, or — to build before deploying — run that migration file's
`CREATE EXTENSION` and three `CREATE OR REPLACE FUNCTION` statements yourself
first, **copied exactly**: the index stores what `search_vector` returned when it
was built, and a function that differs from the release's makes searches miss
messages without any error.

Have free disk for the index, its temporary files and the WAL it writes — about
12 GB for 45 million messages. The build reads the table twice and slows the
bridge's writes while it runs; if writes keep failing, cancel it. A build that
fails or is cancelled leaves an invalid index under the same name, which still
costs every write: drop it and build again.

```sql
DROP INDEX CONCURRENTLY telegram.messages_text_fts;
```

`SELECT indisvalid FROM pg_index WHERE indexrelid = 'telegram.messages_text_fts'::regclass`
is `true` once it is ready; the app starts using it within ten minutes, on each
bridge's database separately.

Migration `0011` drops `messages_text_trgm`, but only where `messages_text_fts`
is already valid; without either index every search would read the account's
whole history. If you built the full-text index by hand after upgrading, the
trigram index is still there: search no longer uses it, every insert still
writes to it, and the bridge logs a warning at every start until it is gone.
Drop it once the full-text index is valid, again from `psql`:

```sql
SET statement_timeout = 0;
DROP INDEX CONCURRENTLY IF EXISTS telegram.messages_text_trgm;
```

On a busy database, dropping it this way before upgrading is also gentler than
letting `0011` do it: the migration's plain `DROP INDEX` needs a brief exclusive
lock on `telegram.messages`, and if it waits more than 5 seconds for one the
bridge exits and restarts to try again. The `pg_trgm` extension stays either way
(the older search and the WhatsApp search index use it).

How search matches, once the index is used: a search word matches whole words,
or the start of a word when it has 4 or more letters (`invoic` finds
`invoices`), never the middle of one. Chinese, Japanese, Korean and Thai text is
indexed as overlapping pairs of characters, so those match anywhere, with at
least 2 characters in a row; a single such character on its own is refused.

## What syncs

Private chats, bots, groups, supergroups (including forum topics) and channels —
live, plus older history fetched in the background. Edits replace the message
text, a deleted message loses its text rather than staying readable, and
reactions are not kept.

Backfill is **slow on purpose**: one page of 100 messages at a time with a pause
of `TELEGRAM_BACKFILL_PAGE_DELAY_MS` (default 1000) between pages, newest chats
first, stopping at `TELEGRAM_BACKFILL_MAX_PER_CHAT` messages (default 20000) or
`TELEGRAM_BACKFILL_DAYS` days (default 365) per chat, and skipping broadcast
channels unless `TELEGRAM_BACKFILL_BROADCAST=true`. An unofficial client that
hammers history is how an account gets restricted. The read tools say when a
chat's history stops at what was synced rather than at its first message.

A chat that stops at `TELEGRAM_BACKFILL_MAX_PER_CHAT` can be given more:
`POST /sessions/:id/backfill` with `{ "chatId": "…" }` (session key) raises that
chat's own ceiling (`chats.backfill_limit`) to what it holds plus another
`TELEGRAM_BACKFILL_MAX_PER_CHAT`, and backfill carries on from where it
stopped, at the same pace. Only a chat stopped by the count; one stopped by the
day limit, at its first message, or skipped stays where it is (409
`backfill_not_stopped`), and an unknown chat is 404 `chat_unknown`. The app
offers it as **Load more** in a connection's Chats list, to whoever manages the
connection, and refuses it (402) where the plan syncs recent history only — so
on the hosted offering it is Pro's, and anywhere else it is always available.

A broadcast channel skipped by backfill can be imported the same way, one
channel at a time: `{ "chatId": "…", "channel": true }` also lifts a `skipped`
stop, giving that channel a ceiling of `TELEGRAM_BACKFILL_MAX_PER_CHAT`, after
which it is fetched like any other chat (and **Load more** works on it). The
app offers it as **Import history** on a skipped channel's row, behind a
warning shown every time — many channels' history is the pattern Telegram
restricts accounts for — with the same managers-only and plan rules as Load
more. The session's state reports `sync.channelHistory` (=
`TELEGRAM_BACKFILL_BROADCAST`); when it is false the dashboard says channels
are not imported by default.

The day limit is a limit on what is stored, not only on how far backfill walks:
the page that crosses it is cut at it, and a chat whose newest message is older
than the limit gets no message from the dialog list either. Live messages and
the catch-up after a restart are never cut.

The app can lower the limit for one session: it sends `backfillDays` with
`POST /sessions/:id/pair`, the bridge stores it on the session, and the lower of
it and `TELEGRAM_BACKFILL_DAYS` applies — a session can be held below the
operator's setting, never lifted above it. The hosted Free plan uses this for
90 days (see [Plans and billing](billing.md)). Because it is stored at pairing,
it applies to the account linked then; `GET /sessions/:id/state` reports the
limit in force as `sync.backfillDays`, which the dashboard and
`get-telegram-status` (`sync.historyDays`) show.

**A very busy account is caught up rather than queued.** Live updates are
written in the order they arrive. When they come in faster than they are written
— more than 5,000 waiting, or the oldest waiting two minutes — the bridge stops
holding channel and supergroup updates in memory and fetches them from Telegram
again once it has caught up, one channel at a time. Nothing is lost by this;
where Telegram itself will not go back far enough, the chat is marked as having a
gap, as after any other outage. Private chats and basic groups are never skipped.
While a session has a backlog the bridge logs it once a minute (with its heap
size), and `GET /health` reports the totals under `sync`: `pending`,
`maxPending`, `oldestPendingSeconds`, `sheddingSessions`, `dirtyChannels`,
`heapUsedMb`. A backlog that never drains means the database cannot keep up.

**Secret chats are never visible.** They exist only on the devices that took
part in them and cannot be synced by any client.

**Unlinking deletes the synced chats**, whether through **Unlink** on the
dashboard or by deleting the connection. A session ended from Telegram → Devices
keeps them, because the likeliest next step is linking the same account again.

## Downloading media

`read-telegram-messages` reports `media` (`photo`, `document`, …) on a message
that carries something. `download-telegram-media` fetches the file by `chatId`
and message `id`, through the bridge's `GET /sessions/:id/media`.

- **Opt-in per token**, like WhatsApp's `download-whatsapp-media`: never included in
  *Everything* or ticked by a preset; tick it in the *Files and media* group of
  the token's actions.
- **Scope first.** The app refuses a chat outside the token's scope, then the
  bridge fetches the message through that chat and refuses one that belongs to
  another — private chats and basic groups share one message-id counter per
  account, so an id alone could name a message elsewhere.
- **Streamed, never stored.** The bridge downloads the file from Telegram in
  chunks (`iterDownload`) and sends each chunk on as it arrives, as raw bytes;
  nothing is written to disk or to the `telegram` schema. A download link pipes
  that stream straight to the caller, so no layer holds the whole file. Only an
  inline tool result is read into memory, capped at the inline limit, because
  MCP carries the file inside the result.
- **Sizes.** Same as WhatsApp: up to `NUXT_MEDIA_INLINE_MAX_BYTES` (5 MiB) inline,
  up to `NUXT_MEDIA_MAX_BYTES` (25 MiB) as a 10-minute signed `/mcp-media/` link
  that only the same token can follow. The bridge also refuses anything over
  50 MiB, checked from the size Telegram reports before downloading and again
  while downloading, gives each download a deadline, stops it when the app
  disconnects, and runs at most `TELEGRAM_MEDIA_DOWNLOADS` (default 4) at once,
  one per account. A cancelled download's last Telegram request keeps its
  account's place until it has finished (it does not count toward the
  bridge-wide limit) — so a link followed right after an `auto` download turned
  out too large for inline can briefly get 429 for that account while the
  cut-off request settles; try again a moment later. If Telegram leaves it unanswered for 10 minutes, the bridge
  disconnects that account's Telegram client, which ends the request, and
  reconnects the account; the place then comes back. A request still pending
  after that keeps its place and is logged as an error (restart the bridge).
- **Photos download at the largest size Telegram holds**, chosen by the bridge
  from the photo's sizes (embedded thumbnails skipped). A file reference that
  expired between reading and downloading is refreshed once by re-fetching the
  message, before any byte is sent.
- **Not downloadable:** self-destructing media, and anything while the account
  is not online (`get-telegram-status`).
- **A link download must finish within 120 seconds** (the bridge's deadline;
  the app allows it a few seconds more). The stream follows the reader's pace,
  so a reader slower than about 210 KB/s cannot fetch a 25 MiB file and gets a
  broken download, never a short one.
- **Needs a bridge from this release or later.** An older bridge has no media
  route; the tool then says the bridge is too old (503) rather than "not found".

## Sending files

`send-telegram-media` sends 1–5 photos or documents to one chat, in the order
given, addressed like `send-telegram-message`; a caption (≤ 1024 characters)
goes under the first. Files come from `fileUrl`, `fileBase64` or an `uploadId`
from `create-upload-link`, with the same types, limits and checks as
WhatsApp's `send-whatsapp-media` ([whatsapp.md](whatsapp.md#sending-files)):
the app downloads a URL itself and hands the bridge bytes only. JPEG and PNG go
as photos through `POST /sessions/:id/send-photo`, everything else as a
document through `POST /sessions/:id/send-document` (≤ 16 MiB, its own body
cap, file name kept). Documents need a bridge from this release or later; an
older bridge's missing route answers 503 "bridge too old", and files already
sent in that call are listed as `partial`. `send-telegram-image` still works for
tokens that name it.

## One bridge process at a time

Two processes using the same Telegram session make Telegram kill it, which costs
a QR scan. The bridge takes a Postgres advisory lock per session, so a second
process waits rather than connecting, and takes the session over within about 30
seconds of the first one stopping. Run it as **one instance**, and do not give it
a deployment overlap: while two copies run, the one without the lock reports those
connections as held elsewhere. A short overlap is harmless — alerts wait ten
minutes for that state — but it buys nothing.

A client that stops reconnecting on its own — Telegram unreachable for longer
than teleproto's retries, or no answer for two minutes — is rebuilt by the
bridge without a restart. The log says
`[sessions] <id>: client stopped reconnecting (…); rebuilding`, then
`connected again` once it is back. Failed attempts back off from 30 seconds,
doubling to a 10-minute cap.

## More than one bridge

For a deployment that has outgrown one bridge's database. The hosted service
does this; a self-hosted install with one bridge never needs to.

Run a second bridge exactly like the first, with **its own database** and its
own `TELEGRAM_BRIDGE_ADMIN_KEY` and `TELEGRAM_SESSION_ENCRYPTION_KEY` (the
Telegram API id and hash can be the same). Deploy both from the same release.
Then list it on the app in `NUXT_TELEGRAM_EXTRA_BRIDGES`:

```
NUXT_TELEGRAM_EXTRA_BRIDGES=[{"name":"tg2","url":"http://telegram-2:8095","adminKey":"…","databaseUrl":"postgresql://…","newSessions":true}]
```

- `name`: short id (`a-z`, `0-9`, `-`) for logs; `default` is `NUXT_TELEGRAM_URL`.
- `url`, `adminKey`, `databaseUrl`: as `NUXT_TELEGRAM_URL`,
  `NUXT_TELEGRAM_ADMIN_KEY` and `NUXT_TELEGRAM_DATABASE_URL` are for the first.
- `newSessions: true` on at most one entry sends **new** connections there;
  without it they keep going to `NUXT_TELEGRAM_URL`. A connection stays on the
  bridge it was created on.

The app logs `[telegram] deployment bridges: …` at boot (hosts only). A
malformed value refuses to start rather than dropping an entry: connections on
a bridge the app no longer knows would be treated as someone else's bridge and
stop working. For the same reason, **never remove an entry that connections
still point at**, and don't change a bridge's address — each connection stores
the URL it was created on. To stop using a bridge for new connections, drop its
`newSessions`.

## Bring your own bridge

**Self-hosted only**, like a bring-your-own Evolution server: the hosted
service refuses it and doesn't offer the option.

Like Evolution, a user can tick **Use my own Telegram bridge** and give its URL,
admin key and, optionally, a database URL for reading its chats. The URL passes
the same outbound host guard as a user's Evolution server, this deployment's
admin key is never sent to it, and theirs is never sent to ours.

## Developing against Telegram's test servers

`TELEGRAM_TEST_SERVERS=true` points the bridge at Telegram's separate test
environment, where accounts use numbers of the form `99966XYYYY`. That
environment is separate from the real one: an account from one does not exist in
the other, so link a test bridge only from a test account.
