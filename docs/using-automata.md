# Using Automata

## Getting started

1. Sign up at your deployment's address (<http://localhost:3000> locally).
2. Create a connection: pick **WhatsApp account**, **Telegram account**,
   **Email (IMAP)** or **PostgreSQL database**, and name it.
3. **WhatsApp:** continue to the QR code and scan it — WhatsApp → Settings →
   Linked devices → Link a device. To use an Evolution server other than this
   app's, tick **Use my own Evolution API server** first (see [Bring your own Evolution server](whatsapp.md#bring-your-own-evolution-server)).
   That option exists only on self-hosted deployments. Tick **Import full
   history** to import everything the phone holds; it is off by default, and on
   the hosted Free plan only recent history is imported.
   A WhatsApp connection not paired within an hour is deleted with its tokens;
   the pairing screen counts down (see [Connections never paired are removed after an hour](whatsapp.md#connections-never-paired-are-removed-after-an-hour)).
   **Telegram:** on the connection's page press **Show QR code** and scan it —
   Telegram → Settings → Devices → Link Desktop Device. An account with two-step
   verification is then asked for its password, which goes to Telegram and is
   stored nowhere. Chats start syncing as soon as it links; on the hosted Free
   plan, older history is fetched back 90 days.
   **Postgres:** paste a connection string, or fill in host, port, database,
   user, password and SSL mode on the **Parameters** tab, which builds one. It
   is proved by connecting before anything is saved (see
   [Database connections](postgres.md)).
   **Email:** enter the IMAP server and an app password. It is proved by logging
   in before anything is saved, and headers start syncing at once (see
   [Email (IMAP) connections](imap.md)).
4. On the connection's dashboard, press **New token** and answer one screen
   at a time: a name and expiry (30 days, 90 days — the default — 1 year, or
   never), what it may do, which chats, folders or tables it reaches, the send
   disclaimer (when it can send), then a review of all of it.
5. Add it to your AI assistant. The dialog shown when a token is created, and
   the **How to connect** dialog, have a pill per assistant: **Claude** (Claude.ai
   and Desktop: Settings → Customize → Connectors → Add → Add custom connector,
   the connection's `/mcp/<connection id>` URL, No sign-in, and an
   `Authorization: Bearer <token>` request header, or the token URL where
   Request headers isn't offered yet), **Grok Bot** and **Meta Muse** (asked in
   a chat; the token goes into their secure key prompt, sent as
   `Authorization: Bearer`), **OpenAI Dots** (a ChatGPT plugin: Settings →
   Plugins → Browse Directory → Add → Add Custom MCP Server, the token URL, No
   authentication), **Claude Code** (`claude mcp add --transport http <name>
   <app-url>/mcp/<connection id> --header "Authorization: Bearer <token>"`),
   **Grok Build / Cursor** (`grok mcp add` with the same arguments, or an
   `mcpServers` entry in `~/.cursor/mcp.json`, which Grok Build reads too) and
   **Other** (`Authorization: Bearer` header first, then the token URL, the MCP
   Inspector). The browser remembers the last pill picked, so the next token
   opens on it.
   The header URL carries the connection id because Claude refuses to add a
   second connector with a URL it already has — with one shared `/mcp`, only one
   Automata connection fit in a Claude account. The token must be bound to the
   connection the URL names, else 401. Plain `/mcp` still works for connectors
   set up before; the token alone decides the connection there.
   The header is the recommended form: the token URL (`/mcp/<token>`) ends up
   in the assistant's settings, history and logs, so it is the fallback for
   assistants that cannot send a header — ChatGPT, and Claude.ai organizations
   that don't have the **Request headers** section yet (it is a beta). In a
   Claude Team or Enterprise organization, the header's token is shared by
   every member, so all of them act as the member the token was issued to.
   **Cursor** (hosted server only): install the Automata plugin from
   [cursor.directory](https://cursor.directory), or add this repository's
   `mcp.json` entry to your own. It sends the token from the `AUTOMATA_TOKEN`
   environment variable, so set that where Cursor starts — a Cursor opened from
   the dock or start menu may not see variables exported in your shell profile —
   and restart Cursor.

**One connection per connector.** A token is bound to the connection it was
created on, so no tool takes a connection argument, and Claude cannot address the
wrong number or the wrong database. Connect several and give each its own token.

**Webhooks (WhatsApp).** A token can also notify a URL of yours when new
messages arrive in a chat it can read — **Webhook** on its row. The notice names
the chat and carries no content; the agent it wakes reads with the same token.
See [Message webhooks](webhooks.md).

## Organizations and roles

Connections belong to an **organization**, not to a person. Signing up creates
one and makes you its admin; you join someone else's only by accepting an
invitation, and an account belongs to exactly one organization.

- **Admins** manage the organization (**Organization** page): invite people, change
  roles, remove members, create and delete connections, assign them, and mint
  or edit tokens for anyone who can reach the connection.
- **Members** use the connections assigned to them, and may create connections
  of their own — unless an admin turns off **Members can add connections** on
  the **Organization** page (on by default; turning it off stops only new ones). A member who creates a connection manages it like an admin
  would — pairs and deletes it, shares it with colleagues (**Who can use this**),
  and mints or edits tokens on it for them — for as long as they keep access to
  it; an admin can take it away from them. On connections someone else created,
  a member sees only their own tokens, and may revoke a token or rotate its
  secret but never widen its scope. To get a token there, a member presses
  **Request token** and proposes a name, expiry and scope. Whoever manages the
  connection is emailed (its creator, or every admin if the creator no longer
  manages it; needs SMTP). They see the request on the token list, can change
  anything, and then **Approve** or **Decline** it. Approving reveals nothing: the
  member collects the secret afterwards with **Get token** on the same row. A
  pending request never authenticates. Reconnecting, re-pairing and deleting are
  management, so a member is told what is wrong and who can fix it.
- Every connection counts against the organization's limits, whoever created it.

An invitation names an email address and can be accepted only by an account
with that address, so a forwarded link is useless to anyone else. The link is
shown once when it is created and can also be emailed (see [Connection alerts](alerts.md)
for SMTP). Accepting moves you out of your current organization, which is
refused while that organization still owns connections or while you are its
only admin with other members left. With email verification on, an invited
signup must be confirmed in the same browser it was started in. An admin can
give connections to someone before they accept: pending member invitations are
listed in a connection's **Who can use this**, and ticking one assigns the
connection the moment the invitation is accepted. Re-sending the invitation keeps
those assignments.

**Forgot your password?** **Forgot password?** on the sign-in page mails a link
and a code, valid for 30 minutes (needs SMTP). An admin can send the same mail to
a member from the **Organization** page and never sees the link, code or new
password. A reset never signs you in: it ends every session of the account, and
two-factor is still asked for at the next sign-in. Connector tokens keep working.

Anything that takes away someone's access to a connection — unassigning it,
demoting an admin, removing a member — revokes the tokens they held on it, and
asks first. A connection you cannot see answers 404; one you can see but may not
manage answers 403.

## MCP tools

Every tool is gated twice: by the connection's kind — a Postgres token never sees
a WhatsApp tool, whatever its scope — and by the token's scope. The server also
sends per-kind instructions telling the model how to page and how to read what
comes back.

| Tool | Kind | | What it does |
|---|---|---|---|
| `get-connection-status` | WhatsApp | read | Whether the account is paired and connected (`open`); `flapping` when it reads `open` but keeps reconnecting — shown as **Unstable** on the dashboard — and `stalled` when it reads `open` but its socket was found dead — shown as **Stuck**; both fixed by restarting the Evolution service, not by Reconnect; `recentHistoryOnly: true` when the account's import was partial |
| `list-chats` | WhatsApp | read | Conversations in scope, most recently active first, with the `jid` other tools take; one person stored under both a LID and a phone number is one row listing both in `jids`, and a LID chat carries `phoneNumber` when WhatsApp has revealed it; says `hasMore` when it returned one page of several. No read/unread status — WhatsApp's read state isn't available to it |
| `read-messages` | WhatsApp | read | One chat, newest first, 1–200 per page (default 50), optional `since` / `until`; reports `hasMore`, `nextPage`, `covered` and `totalMatching`; `recentHistoryOnly: true` when the account's import was partial. A first page without `until` also returns `cursor`: passed back as `after`, it returns only messages newer than it, oldest first, with a new `cursor` |
| `search-messages` | WhatsApp | read | Messages containing every word of `query`, across chats in scope or one `jid`; optional date range and `fromMe`; up to 100 matches (default 20); `recentHistoryOnly: true` when the account's import was partial |
| `send-text-message` | WhatsApp | **write** | Send text to a chat's full `jid` exactly as `list-chats` / `read-messages` return it (including `…@lid` chats), or to a phone number in international format for someone with no chat yet; bare LID digits are refused; a refusal (e.g. a number not on WhatsApp) comes back with WhatsApp's reason. In a group, `mentions` (member `jid`s from `get-whatsapp-group-info`, each written as `@<digits>` in the text) tags people |
| `send-whatsapp-media` | WhatsApp | **write** | Send 1–5 files in order to the same recipients as `send-text-message`, with an optional caption (and `mentions`) under the first. Each file is a `fileUrl` (a public link Automata downloads — never handed to Evolution), `fileBase64`, or an `uploadId` from `create-upload-link`. Photos: JPEG/PNG ≤ 5 MB; documents: PDF, Word, Excel, PowerPoint, plain text/CSV/Markdown ≤ 16 MB; 32 MB per call. The type is read from the file's bytes, never its name or `content-type`. If a later file fails, the result lists what was sent (`partial`) |
| `forward-whatsapp-message` | WhatsApp | **write** | Forward a stored message by its `sourceJid` and `messageId` to `targetJid`, media included (≤ 16 MB); both chats must be in the token's scope |
| `send-whatsapp-image` | WhatsApp | **write**, replaced | One JPEG or PNG (≤ 5 MB) with an optional caption, from `imageUrl`, `imageBase64` or `uploadId`. Kept so tokens naming it keep working; offered only to a token that already has it — use `send-whatsapp-media` |
| `download-whatsapp-media` | WhatsApp | read, **opt-in** | The file a message carries — photo, video, voice note, audio, document, sticker — by `jid` and message `id` from `read-messages` (which marks such messages `hasMedia`, with `mediaType`, `mimetype`, `fileName`, `fileSize`). Up to 5 MiB inline (images as images, other files embedded), up to 25 MiB as a 10-minute download link that only the same token can follow; never included in "All actions", ticked separately |
| `get-whatsapp-group-info` | WhatsApp | read | A group's subject, description, owner, creation date, whether only admins can send or edit settings, and every member with their admin role and name where the account knows it; live from WhatsApp, so the account must be `open` |
| `get-whatsapp-profile-picture` | WhatsApp | read | A person's or group's current profile picture as an image, or `found: false` when privacy settings hide it; fetched only from WhatsApp's own CDN |
| `send-whatsapp-reaction` | WhatsApp | **write** | React to a message by `jid` and message `id` from `read-messages` with one emoji, or remove the reaction with an empty string; the message is looked up inside the token's chats only |
| `send-whatsapp-poll` | WhatsApp | **write** | Send a poll (2–10 options, `selectableCount` 0 = any number) to the same recipients as `send-text-message`; votes are end-to-end encrypted and cannot be read back |
| `send-whatsapp-location` | WhatsApp | **write** | Send a map pin (latitude, longitude, name, address) to the same recipients as `send-text-message` |
| `mark-whatsapp-read` | WhatsApp | **write**, **opt-in** | Send read receipts (blue ticks) for received messages by `jid` and message ids from `read-messages`; messages the account sent are skipped; never included in "All actions", ticked separately |
| `get-telegram-status` | Telegram | read | Whether the account is linked and online, who it is signed in as, and how far sync has got |
| `list-telegram-chats` | Telegram | read | Synced chats in scope — private, groups, supergroups, channels — most recently active first, with the `chatId` other tools take; 1–200 per page (default 100) |
| `read-telegram-messages` | Telegram | read | One chat, newest first, with the same paging envelope as `read-messages`; optional forum `topicId`; says when older history was never synced; same `cursor` / `after` as `read-messages` |
| `search-telegram-messages` | Telegram | read | Messages containing every word of `query` (text and captions), across chats in scope or one `chatId` |
| `send-telegram-message` | Telegram | **write** | Send plain text (≤ 4096 chars) to exactly one of `chatId` or `username` — an @username, a t.me link or a phone number |
| `send-telegram-media` | Telegram | **write** | Send 1–5 files in order, addressed like `send-telegram-message`, caption (≤ 1024 chars) under the first; files and limits as for `send-whatsapp-media` — photos as photos, the rest as documents. Documents need a bridge from this release or later |
| `send-telegram-image` | Telegram | **write**, replaced | One JPEG or PNG (≤ 5 MB) as a photo; kept so tokens naming it keep working, offered only to a token that already has it — use `send-telegram-media` |
| `send-telegram-poll` | Telegram | **write** | Send a native poll (question ≤ 300 chars, 2–12 options ≤ 100 chars), addressed like `send-telegram-message`; `type: "quiz"` with `correctOptionIndex` reveals the correct answer after voting and can carry an `explanation` (≤ 200 chars). Needs a bridge from this release or later |
| `create-upload-link` | WhatsApp, Telegram | **write** | A one-time link (15 minutes, one file, sent once) to upload a file for the media sends: the user opens it in a browser and picks the file, or the client POSTs the bytes. Returns the `uploadId` the send tools take. Anyone holding the link can fill it, so it is treated like a password |
| `download-telegram-media` | Telegram | read, **opt-in** | The file a message carries — photo, video, video note, voice, audio, sticker, document — by `chatId` and message `id` from `read-telegram-messages` (messages with a file carry `media`); same delivery as `download-whatsapp-media`: up to 5 MiB inline, up to 25 MiB as a 10-minute link only the same token can follow; ticked separately |
| `get-mailbox-status` | Email | read | Which mailbox, whether its sync works, when it last ran, and which folders are still backfilling |
| `list-mail-folders` | Email | read | Folders in scope with synced and unread counts; skipped folders (All Mail, Junk, Trash) marked `synced: false` |
| `list-emails` | Email | read | Headers newest first from one folder or all in scope, 1–100 per page (default 25); filters for date, unread, flagged, attachments |
| `search-emails` | Email | read | `from`, `to`, `subject` against synced headers and `text` through the mail server's own search; filters for date, unread, attachments; 1–100 per page (default 25) |
| `read-email` | Email | read | One email's headers, body as plain text (fetched live, never stored) and attachment list; `maxChars` 500–100 000 (default 20 000), continued with `offset` |
| `get-email-attachment` | Email | read | One attachment, fetched live: images as images, text as text, other files embedded — always the whole file; 10 MiB cap by default |
| `create-email-draft` | Email | **write** | Saves an unsent plain-text draft in the Drafts folder, optionally threaded as a reply; never sends |
| `get-database-info` | Postgres | read | Server version, database, connecting role, and what this token is scoped to |
| `list-tables` | Postgres | read | Tables in scope, filterable by schema and name, paged (1–500, default 100) |
| `describe-table` | Postgres | read | Columns, keys, constraints, indexes and comments for one table |
| `run-query` | Postgres | read | One `SELECT` / `WITH` / `VALUES` / `TABLE` in a read-only transaction; pages of `maxRows` rows (≤ 1000, default 200) walked with `page`; cells clipped at 2000 chars unless `fullValues`; 10 s timeout by default, 120 s max, and the query is cancelled on the database if the client disconnects first; `explain: true` returns the query plan instead, without running it |
| `run-statement` | Postgres | **write, destructive** | One `INSERT` / `UPDATE` / `DELETE` / `MERGE`; rolled back whole if it would change more than `maxRows` (default 100, no ceiling); no `WHERE` refused without `allowWholeTable`; 15 s timeout by default, 60 s max |
| `analyze-db-health` | Postgres | read | Fixed health checks with a severity: `indexes` (invalid, duplicate, never used since `statsSince`), `wraparound`, `sequences` near their maximum, `cache` hit ratio. Per-table findings cover only the tables in scope; a check the role lacks rights for reports unavailable |
| `get-top-queries` | Postgres | read | The costliest statements from `pg_stat_statements`, by `total_time`, `mean_time` or `resources`; up to 50. Covers every query on the database, so only a token with **all tables** has it. Without the extension it answers with the setup steps ([postgres.md](postgres.md#diagnostics)) |
| `explain-analyze` | Postgres | read, **opt-in** | **Runs** one read query and returns its plan with real timings, row counts and buffer use; same guards as `run-query`, writes refused; 10 s timeout by default (0.5–30 s). Costs what the query costs — `run-query` with `explain: true` shows the plan without running it |

`read-messages` and `search-messages` leave reactions out unless called with
`includeReactions: true`, and say so with `reactionsExcluded`.

Limits and options worth knowing:

- `search-messages` and `search-telegram-messages` need a `query` of at least
  two characters, as does the `text` of `search-emails`. Both message searches
  return up to 100 matches (default 20), and take at most 10 words of at most
  100 characters each (500 characters in all).
- `search-telegram-messages` matches whole words, or the start of a word for
  search words of 4+ letters ("invoic" finds "invoices"), never the middle of
  one. Chinese, Japanese, Korean and Thai match anywhere in the text, with at
  least 2 characters in a row; a single such character on its own is refused.
  The same rules apply to the Telegram Messages table's search box.
- `run-query` holds at most 8 MiB of results; a larger answer is refused (413)
  rather than cut, so select narrower columns or fewer rows.
- `read-telegram-messages` leaves deleted and service messages (joins, pins,
  title changes) out unless called with `includeDeleted: true` or
  `includeService: true`, and counts what it left out as `deletedExcluded` and
  `serviceMessagesExcluded`. Its counts stop at 5,000 messages: past that,
  `totalMatching` is a lower bound marked `totalAtLeast` (and the excluded
  counts `excludedAtLeast`). A group later upgraded to a supergroup names the
  new chat in `migratedTo`.
- `read-email` fetches at most 2 MiB of a body from the mail server; anything
  past that is cut before `maxChars` applies.
- `run-query` and `run-statement` take a `sql` of at most 20 000 characters.
- Requests are rate-limited per minute: by default 120 per token, 600 per
  organization, and 30 costly calls per connection (`search-messages`,
  `search-telegram-messages`, `search-emails` with `text`, `run-query`
  without `explain`, `explain-analyze`, the media sends, `forward-whatsapp-message`
  and the media downloads). Requests are otherwise unlimited. A request over a budget gets
  **429** with `Retry-After`. The token stays valid, so wait and retry. See
  [self-hosting.md](self-hosting.md#mcp-rate-limits) to change the numbers.

## Scoping a token

A token is narrowed on independent axes, set when it is created and editable from
the connection's dashboard. Which axes appear depends on the kind:

- **Actions** (every kind) — all tools, or a chosen few, listed from the
  connection's own kind and grouped by what they do (status, read, search,
  send, files, write, diagnostics), under presets: *Read only*, *Read and send*
  (WhatsApp and Telegram), *Everything*, or *Custom*. Enforced by refusing to
  register the others for that request, so a tool outside scope is not merely
  hidden from the tool list: calling it fails. A new Postgres or Email token
  starts read-only — the read tools ticked, `run-statement` or
  `create-email-draft` not. **Opt-in actions** (`download-whatsapp-media`,
  `download-telegram-media`, `mark-whatsapp-read`, `explain-analyze`) are never
  included in *Everything* nor ticked by a preset, so no token gains one on an
  upgrade; tick each in its group. `get-top-queries` needs *all tables* as well.
- **Sending** (WhatsApp and Telegram, while the token can send) — the
  disclaimer appended to every message, caption, forward and poll question the
  token sends; reactions carry none. On for new tokens ("Sent using Automata",
  editable); turn it off here.
- **Chats** (WhatsApp and Telegram) — all conversations, or an allowlist. `list-chats` returns
  only allowed conversations; `read-messages` and `send-text-message` refuse
  anything else, naming the chat so the assistant can explain why.
  `search-messages` does both: asked for a chat outside scope it refuses by name,
  while an unrestricted search is narrowed to the allowed chats — out-of-scope
  messages are excluded by the query itself, not filtered out after being read.
  **Telegram** works the same way through its own tools, with chats named by
  `chatId`; a send to an @username is resolved first and then checked against
  the allowlist, so a name cannot reach a chat the id could not.
- **Folders** (Email) — all folders, or an allowlist, stored on the chat axis.
  Listings and searches are narrowed in SQL; reading an email or fetching an
  attachment from a folder outside it is refused by name. An email filed in
  several folders is reachable only through a copy in an allowed one. Saving a
  draft needs the Drafts folder in the allowlist.
- **Tables** (Postgres) — every table the connecting role can read, or an
  allowlist. `list-tables` and `describe-table` apply it in their own SQL, so a
  table outside it is neither listed nor described. `run-query` and
  `run-statement` check the statement's query plan before a row is read and
  refuse anything that touches a table outside it. Names match case-sensitively
  (`public.Orders` is not `public.orders`), and allowing a partitioned table
  allows its partitions. What this does and does not protect against is in
  [Database connections](postgres.md).

The chat picker lists conversations Evolution has recorded — whatever history was
imported at pairing (the recent part by default, everything the phone holds if
**Import full history** was ticked), plus everything since. Importing full history
later costs a new QR scan (**Import full history** on the dashboard). A person
stored under both a LID and a phone number is one row; ticking it allows both, and
a token holding only one of the two shows it partly ticked. A number
that has never messaged you can be added directly; it is checked against WhatsApp
before it is accepted.

Scope is read fresh on every request, so **editing a token's scope takes effect
immediately and does not reissue it**. The connector already configured in Claude
keeps working; only what it can reach changes. **Edit** opens on the review
screen, with a **Change** link beside each answer; it also renames the token,
which likewise leaves the connector untouched.

A scoped send refuses when it cannot verify the recipient — if the account is
disconnected, the message is not sent rather than sent unchecked.

## Tokens that can send

When a WhatsApp or Telegram token is allowed to send, the token dialog warns that
the assistant sends from the real account: high volume, messaging people who never
messaged you, or repeating the same text can get the account restricted or
banned by WhatsApp or Telegram. Keep sending low-volume and scope the token to the
chats it needs.

The same dialog offers an optional **disclaimer**, off by default. Turned on, it
starts as "Sent using Automata" and can be reworded (up to 200 characters). The
server appends it on its own line to every message that token sends. The model
isn't asked to add it, so it can't forget it or change the wording. The tool's
response names the appended text in `disclaimerAppended`. On Telegram the
disclaimer counts toward the 4096-character limit, and a message that goes over
it is refused with the number of characters to cut. The disclaimer is per
token, and whoever manages the connection can edit or remove it in the token's
Edit dialog. A token that
can't send stores none.

The token is shown exactly once — only its SHA-256 hash is stored. Lost tokens
are replaced, not recovered. Revoking one takes effect immediately, and revoking
stays available while an account is disconnected or a database is unreachable.

**Which clients use a token.** Under each token's name the list shows the MCP
clients that have connected with it, as they name themselves when a session
starts, for example `claude-ai 0.1.0 · Cursor 1.7`. Click the line for each
client's version, protocol version, user agent, when it was first seen, its last
session and how many sessions it has started. "Last session" is when a client
last connected; **Last used** is still the last tool call. The newest 20 clients
are kept per token. A member sees this for their own tokens; whoever manages the
connection (an admin, or the member who created it) for all of them.

A client whose name first appears more than a day after the token's first client
gets a **New client** label for two weeks. If you don't recognise it, issue the
token a new secret. It's a hint only: a client can call itself anything, so a
token without the label isn't proven safe, and nothing about access depends on
these names.

Inspect the endpoint by hand with:

```bash
pnpm dlx @modelcontextprotocol/inspector
```

Point it at `http://localhost:3000/mcp/<token>`, or at `http://localhost:3000/mcp`
with an `Authorization: Bearer <token>` header. On a deployment, the same paths
under its `NUXT_PUBLIC_APP_URL`.

## Telemetry

Every connector tool takes an optional `reason` argument: one sentence from
Claude saying why it is making the call, for example *"User asked to find
invoices from a vendor received last week and total them."* MCP never sends the
user's prompt to the server, so this is the closest an organization can get to
knowing what its connectors are used for. It is still Claude's own account,
written by the model, and not the prompt.

When an organization's telemetry is on, each tool call is stored for **30
days** with the tool's name, whether it worked, the reason (clipped to 300
characters, or none if Claude gave none) and the client's user agent. Click a token's **Last
used** date to see them, newest first. Only admins can see them, for every
token in the organization; members, including the token's holder and whoever
created the connection, see the date only.

- **Who decides.** An admin turns telemetry on or off under **Organization**. It is off
  by default. On the hosted service's Free plan it is always on and can't be
  turned off; on Pro it is off by default and the admin's choice.
- **What it's not.** A reason can mention what someone asked about, and a
  prompt-injected message can make Claude write anything there. So reasons are
  kept only in this app's database, shown as plain text, never written to logs,
  analytics or account events, never returned to Claude over MCP, and never used
  for access, limits or billing.
- **Turning it off** stops collection. What was already stored is deleted
  when its 30 days are up.
- **On the hosted service**, while telemetry is on, the day of each member's
  last connector call (and the organization's) is shared with our customer
  CRM, so we can tell when an account has gone quiet. Only the date — no
  tools, reasons or counts. Turning telemetry off stops this and removes the
  dates already shared, within a day.
