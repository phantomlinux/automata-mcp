# Message webhooks

A WhatsApp connector token can have a **webhook**: when new messages arrive in a
chat the token can read, Automata POSTs a short notice to an address you choose.
The notice says *which chat*, *how many* and *since when* — never what anyone
wrote. Whatever it wakes (an agent, a workflow) reads the messages itself,
through `read-messages`, with the same token.

WhatsApp only for now. It needs the per-connection Evolution webhook
(`NUXT_WEBHOOK_URL`, see [Connection alerts](alerts.md)), since that is how new
messages reach Automata in the first place, **and `NUXT_WEBHOOK_SECRET`** — see
below.

## Requires `NUXT_WEBHOOK_SECRET`

`NUXT_WEBHOOK_SECRET` is the shared secret Automata registers on each
connection's Evolution webhook and Evolution sends back as `x-webhook-secret` on
every delivery to `/api/webhook/evolution` (the same one connection alerts use;
see [Connection alerts](alerts.md)). Evolution doesn't sign its deliveries, so
without it that route is unauthenticated, and anyone who knows it and a
connection's instance name could make Automata queue notices. Connection alerts
survive that (they re-read live state); message notices would not, so they
**fail closed** without the secret:

- **Turning a webhook on is refused** — creating one, or saving with
  **Enabled** — with 409 *"Message webhooks need NUXT_WEBHOOK_SECRET on this
  server. Ask the operator to set it."* Saving one switched off still works, as
  do deleting and rotating its secret. The dialog shows the same warning and
  keeps **Enabled** off.
- **Evolution is not subscribed to new messages** (`MESSAGES_UPSERT`) on any
  connection; a `messages.upsert` that arrives anyway is acknowledged and
  dropped, nothing queued.
- **Nothing is delivered.** Notices already queued (from before the secret was
  removed) are **held**, not sent and not dropped at once, so setting the secret
  at the next deploy loses nothing. A notice held more than **24 hours** is
  dropped with `held 24 h without NUXT_WEBHOOK_SECRET` — by then it is stale
  (messages stamped over 24 h ago aren't notified in the first place).

Once the secret is set (and the web service restarted), held notices go out,
and saving a webhook — or the hourly re-registration — subscribes Evolution
again.

## Why a hint, and why per token

**A hint, not content.** The body is fixed text and ids. Nothing a stranger can
type into a chat reaches the receiver's prompt through it, and nothing readable
leaves Automata on a channel the token's scope doesn't govern: reading still
goes through `read-messages`, which applies the token's chat scope like any other
call.

**Per token, not per connection.** Everything that decides what an agent may
read — chat scope, tool scope, expiry, revocation, whether its holder still
reaches the connection — lives on the token, and the woken agent reads with that
token. So the webhook belongs to it too, and **every delivery re-checks the
token** with the same authorization decision an MCP request gets (revoked,
expired, holder's membership and assignment, plan limits), plus `read-messages`
in its tool scope and the chat in its chat scope. The MCP request rate limits
are not charged; deliveries have their own caps (see "Pacing"). Revoke the
token, let it expire, unassign its holder, remove them from the organization,
take `read-messages` out of its scope or the chat out of its chat list, or let
the organization fall over its plan limits so this token stops answering — and
the next notice whose check runs after that is **dropped**, not sent. A POST
already past its last check when you do it (at most its 10 s deadline) still
arrives. There is no second list of "which chats" to forget about.

**Chat scope is checked on the chat the messages are stored under**, literally,
as `read-messages` checks it. A token scoped only to a person's phone-number
chat is not notified about messages stored under their `@lid` (or the other way
round): `read-messages` would not return them to that token, so the notice is
dropped with *the chat is outside the token's scope (its linked id is in scope,
…)*. Tick the person's row in the token's chats — it includes both ids — to be
notified for both. The notice names the chat the messages are under.

**Confirmed before it is sent.** Evolution's notification to Automata is
unsigned, so it is treated as a hint too: before every POST, Automata checks
the connection's message database for a received message (not one the account
sent) in that chat stamped at or after the notice's `since` (1 s slack). None →
the notice is **dropped** with *no new message in the chat since <time>; hint
not confirmed*. Delivery is at least 10 s after Evolution reported the message,
which it does after storing it, so a miss is a real miss. A connection without
a message database (see [WhatsApp connections](whatsapp.md)) can't confirm
anything: its notices are dropped with *message database not available*. A
database error or timeout is retried like a failed POST.

In **wake mode** (see "Wake mode") the check is stricter: one of the chat's
stored messages since `since` must itself trigger the webhook under its
current settings — contain a wake word, or mention the account — and not be
one Automata sent. Otherwise the notice is dropped with *no triggering message
(wake word or mention) in the chat since <time>; hint not confirmed*. The check
reads forward from `since` until it finds one, through at most 5,000 stored
messages.

**Not re-checked:** what the message says in all mode (nothing about content
is read or sent), whether it was deleted for everyone since, which kind of row confirmed it
(any received row in the chat counts, a reaction included — reactions and
other control records are filtered when Evolution reports them, not again
here), and whether the agent has already read it.

## Setting it up

### In the app

On the connection's page, each live token (not revoked, not awaiting approval)
has **Webhook** in its row:

- **Webhook URL** — where to POST. `http` or `https`, a public address (see
  "Where it may point"), no credentials in the URL.
- **Auth header name / value** — optional, sent on every delivery. Name defaults
  to `Authorization`; value e.g. `Bearer <key>`. The value is never shown again:
  the field says *unchanged* when one is stored, and leaving it empty keeps it.
  **Remove header** clears it. To rename the header, enter the value again.
- **Chats** — one full chat id per line (`5511999999999@s.whatsapp.net`,
  `120363…@g.us`, `…@lid`). Empty = every chat the token can read. The list only
  **narrows** the token's scope; a chat outside the token's scope is never
  notified, listed or not. A person stored under both a `@lid` and a phone
  number matches the list through either id — but only where the connection's
  own message database links the two (the same links `read-messages` merges
  on), looked up at delivery; the notification's payload never decides it.
- **Notify on** — **Only when woken** (the default for a new webhook; wake
  mode: a wake word or a mention of the account, see "Wake mode") or **Every
  new message**, which wakes the receiver on ordinary chat too. Webhooks saved
  earlier keep their mode.
- **Wake words** (wake mode) — usually your bot's name. One per line, up to
  20, each 1–40 characters. A new webhook, or switching to wake mode with none
  entered, fills in `mata`; change it to your bot's name or remove it.
- **Also when someone @mentions this WhatsApp account** (wake mode, on by
  default).
- **Minimum interval (seconds)** — at most one notice **per chat** this often
  (each chat has its own interval; it is not a limit on the webhook as a
  whole). `300` (5 minutes) for a new webhook; `10` = only the normal 10-second
  combining. From 10 to 86400. See "Pacing".
- **Enabled** — off keeps the settings and sends nothing.
- **Rotate signing secret** — issues a new one; see below.
- **Delete webhook** — removes it and its delivery history. The token keeps
  working.

Creating the webhook (and every rotation) shows the **signing secret** once.
Copy it then; it can't be read back, only replaced.

Only someone who **manages** the connection (an admin, or the member who created
it) can create or change a webhook — where a token's notices go is a decision
about what it reaches, like its scope. The token's holder sees the settings and
recent deliveries read-only.

### Over the API

The same routes the dialog uses, with a signed-in session cookie
(`automata_session`). `<token id>` is the id in `GET /api/instances/<id>/tokens`.

```bash
# Create or change. Fields left out keep their stored value
# (authHeader: null removes the header; chatAllowlist: null = every chat).
curl -X PUT https://automata.example.com/api/tokens/<token id>/webhook \
  -H 'Cookie: automata_session=<session cookie>' \
  -H 'Content-Type: application/json' \
  -d '{
    "url": "https://receiver.example.com/hooks/whatsapp",
    "authHeader": { "name": "Authorization", "value": "Bearer <key>" },
    "chatAllowlist": ["5511999999999@s.whatsapp.net"],
    "enabled": true,
    "triggerMode": "wake",
    "wakeWords": ["mata"],
    "mentionsMe": true,
    "minIntervalSeconds": 900
  }'
# → { "webhook": { … }, "signingSecret": "whsec_…" }   (secret on create only)

# New signing secret (everything else unchanged).
curl -X PUT https://automata.example.com/api/tokens/<token id>/webhook \
  -H 'Cookie: automata_session=<session cookie>' \
  -H 'Content-Type: application/json' \
  -d '{ "url": "https://receiver.example.com/hooks/whatsapp", "rotateSecret": true }'

# Settings + the 50 newest deliveries.
curl https://automata.example.com/api/tokens/<token id>/webhook \
  -H 'Cookie: automata_session=<session cookie>'

# Remove.
curl -X DELETE https://automata.example.com/api/tokens/<token id>/webhook \
  -H 'Cookie: automata_session=<session cookie>'
```

`GET` also answers `available`: `false` = the server has no
`NUXT_WEBHOOK_SECRET`, so nothing can be turned on.

The trigger fields, all optional on `PUT` (left out = keep the stored value;
a new webhook gets the defaults):

| Field | Values | Default |
|---|---|---|
| `triggerMode` | `"all"` or `"wake"` | `"wake"` |
| `wakeWords` | up to 20 strings, 1–40 characters each; `[]` = none (mentions only) | `["mata"]` in wake mode (a new webhook, or switching to `"wake"`, with none given or stored); `[]` in all mode |
| `mentionsMe` | boolean | `true` |
| `minIntervalSeconds` | whole seconds, 10–86400 | `300` |

Wake mode with no wake words and `mentionsMe: false` would never send
anything, and is refused (422).

Refusals: 403 for someone who doesn't manage the connection, 404 for a token
they can't see, 409 for turning a webhook on without `NUXT_WEBHOOK_SECRET`,
422 for a revoked token, a pending request, an expired token being turned on,
an organization or connection at its limit (see "Limits"), a non-WhatsApp
connection, a refused address, a bad header name (`Content-Type`, `Host`,
`webhook-*`, `User-Agent` and hop-by-hop headers are ours), a malformed chat
id, a bad wake word or interval, or wake mode with nothing that could trigger it.

### Token rotation

**Rotating the connector token also rotates its webhook's signing secret.**
Rotation (`POST /api/tokens/<token id>/rotate`) replaces the token's secret on
the same token row — same id, same scope, expiry and holder — and, in the same
transaction, the webhook's signing secret. The webhook stays configured and
keeps delivering, signed with the new secret; the old signing secret stops at
once, like the old token. (A delivery already under way when you rotate — at
most its 30-second deadline — may still arrive signed with the old one.)

- **Someone who manages the connection** gets the new signing secret once, in
  the rotation's answer (`webhookSigningSecret`); the app shows it after the
  new token. Update your receiver with it.
- **The token's holder** (a member who doesn't manage the connection) rotates
  both too, but never sees a webhook's secret — not at creation, not here. The
  answer says `webhookSecretRotated: true`; the app tells them to ask a manager,
  who issues a readable one with **Rotate signing secret** in the **Webhook**
  dialog. Until then a receiver that checks signatures refuses the notices.

**Collecting a token for the first time is not a rotation.** When a member's
request was approved, their first **Get token** leaves the webhook's signing
secret as it is, so a receiver a manager already set up keeps working.

The webhook's URL and auth header are untouched by rotation; change those in
the **Webhook** dialog.

- To **stop** deliveries: turn the webhook off, delete it, or **revoke** the
  token — a revoked token's notices are no longer queued, and any already
  queued are dropped at their check.
- **Revoking and issuing a new token** gives a new token id with no webhook:
  configure it again on the new token (a new signing secret is minted). The
  old webhook stays attached to the revoked token, delivering nothing, until
  deleted.

## What arrives

```http
POST /hooks/whatsapp HTTP/1.1
Content-Type: application/json
User-Agent: Automata-Webhook/1.0
Authorization: Bearer <key>
webhook-id: 6f1c2f0e-1d7a-4d8e-9a0b-6b3a5d1c9e42
webhook-timestamp: 1765280000
webhook-signature: v1,K5oZfzN95Z9UVu1EsfQmfVNQhnkZ2pj9o9NDN/H/pI4=

{
  "type": "whatsapp.messages.new",
  "eventId": "6f1c2f0e-1d7a-4d8e-9a0b-6b3a5d1c9e42",
  "connectionId": "<connection id>",
  "chatJid": "5511999999999@s.whatsapp.net",
  "since": "2026-12-09T10:13:02.000Z",
  "until": "2026-12-09T10:13:09.000Z",
  "count": 3,
  "timestamp": 1765280000,
  "hint": "New WhatsApp messages arrived in this chat. Call read-messages with jid set to chatJid (and since, to read only the new ones) using the same connector token. This notification carries no message content."
}
```

- `chatJid` is the literal chat id — pass it unchanged as `read-messages`' `jid`
  (never strip `@lid`; see [WhatsApp connections](whatsapp.md)).
- `since` / `until` = the oldest and newest message the notice covers;
  `count` = how many. Read with `since` to get just the new ones — except in
  wake mode, where they cover only the messages that woke the bot: leave
  `since` out there, or you miss what was written before the call.
- `hint` is one of two fixed texts. The one above is for **Every new message**;
  in wake mode it tells the agent to leave `since` out and read the messages
  before the call too.
- `webhook-id` = `eventId`, the same on every retry of one notice. You may
  receive one notice more than once (see "Running several replicas"):
  **deduplicate on `webhook-id`**.

Any 2xx = delivered. The answer's body is ignored.

### Verifying the signature

Signatures follow [Standard Webhooks](https://www.standardwebhooks.com), so its
libraries work as they are. By hand: HMAC-SHA256 over
`` `${webhook-id}.${webhook-timestamp}.${body}` `` (the raw body bytes, before any
JSON parsing), keyed with the **base64-decoded** part of the secret after
`whsec_`, base64-encoded, compared with each `v1,` entry of `webhook-signature`.
Refuse timestamps more than 5 minutes away from now (replays), and remember the
`webhook-id`s you have handled — delivery is at-least-once.

```js
import { createHmac, timingSafeEqual } from 'node:crypto'

const seen = new Set() // use something persistent in production

export function verify(secret, headers, rawBody) {
  const id = headers['webhook-id']
  const timestamp = headers['webhook-timestamp']
  const signatures = headers['webhook-signature'] ?? ''
  if (!id || !/^\d+$/.test(timestamp ?? '')) return false
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false

  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64')
  const expected = createHmac('sha256', key).update(`${id}.${timestamp}.${rawBody}`).digest()
  const valid = signatures.split(' ').some((entry) => {
    if (!entry.startsWith('v1,')) return false
    const given = Buffer.from(entry.slice(3), 'base64')
    return given.length === expected.length && timingSafeEqual(given, expected)
  })
  if (!valid) return false

  if (seen.has(id)) return false // a retry of one already handled: answer 2xx, do nothing
  seen.add(id)
  return true
}
```

The auth header and the signature are independent: the header is for receivers
that only check a bearer key (most "webhook trigger" products), the signature
proves the body came from this deployment and wasn't changed.

## What is (not) notified

From Evolution's `messages.upsert` only. Skipped:

- **History import** (`messages.set`, at pairing) — a phone's past is not news.
- **Your own messages** (`fromMe`) — including the agent's replies, which would
  otherwise wake it again. In wake mode, one exception: your own message
  containing a wake word counts (see "Wake mode").
- **Status updates, broadcast lists, channels** (`status@broadcast`,
  `…@broadcast`, `…@newsletter`).
- **Control records** — deletions, edits' bookkeeping, reactions, key
  distribution (`protocolMessage`, `reactionMessage`,
  `senderKeyDistributionMessage`) — what `read-messages` drops anyway.
- **Messages stamped more than 24 hours ago** — replays, not news.

## Wake mode

With **Notify on: Only when woken** (`triggerMode: "wake"`), a message counts
toward a notice only if:

- **its text contains a wake word** — the text of an ordinary or formatted
  message, or the caption of an image or video (also inside disappearing,
  view-once and album wrappers). Case doesn't matter. A word matches as a whole
  word: `mata` matches *Mata, are you there?* and *hey @mata*, not *automata*
  or *matador*; letters of any alphabet count as part of a word (*matá* is
  not *mata*). A word written in Chinese, Japanese, Korean or Thai (scripts
  without spaces) and no Latin letters matches anywhere in the text. A phrase
  (`hey bot`) matches with exactly that spacing. Usually the wake word is your
  bot's name; **or**
- **it mentions this WhatsApp account** (with **Also when someone @mentions
  this WhatsApp account**, on by default) — the account's phone number, or
  its LID in groups that address members by LID. The LID is read from the
  connection's message database: from the account's own LID-addressed group
  messages, or a LID link to its number. An account that has never posted in
  such a group may not be recognised when mentioned by LID until it has; a
  wake word always works.
  When those ids can't be read quickly enough while the message arrives,
  a message that may mention the account is queued anyway and decided just
  before delivery, so a slow database doesn't lose the mention; one that turns
  out to mention somebody else is dropped there (it may be in `count` if the
  same notice also covers a message that does count). If the ids still can't be
  read then, the notice is retried like a failed delivery (see "Pacing").

Your own messages (sent from your phone or WhatsApp Web) count when they
contain a wake word — so you can wake the bot yourself — but never by
mentioning yourself. **Messages sent through Automata never count** (the
connection records the ids of messages its `send-text-message` and
`send-whatsapp-image` sent, for two days), so a bot's reply that names the bot
does not wake it again.

Messages that don't count queue nothing at all, and `count` in the notice is
the number of messages that did. The text is read in memory when Evolution
reports the message and again from the message database just before delivery
(see "Confirmed before it is sent"); it is never stored, logged or put in the
notice. A notice still says only *which chat, how many, since when*, and
`since` is the first message that **woke** the bot, not the first new one.
People usually write the context first and call the bot last, so when woken the
agent should read the chat with `read-messages` **without** `since`; the
notice's `hint` says so.

Wake mode needs the connection's message database — without one every
notice is dropped (*message database not available*), as in all mode.

**Not read for wake words** (by decision): document captions and file names,
polls and their options, contacts, locations, stickers, voice notes, and the
text of interactive messages (buttons, lists, templates) — such a message
counts only if it mentions the account. **Edits and reactions never count**,
not even by mention: they are control records, dropped before any matching
(an edit that adds a wake word doesn't wake). Send a new message to wake the
bot about one.

### When a notice is lost before it is queued

Delivery to your receiver is at-least-once **once a notice is queued**.
Getting it queued is best effort: Evolution's report to Automata is answered
`200` whatever happens (an error would send Evolution into its retry ladder),
and Evolution doesn't resend a `200`. So no notice is queued when:

- Evolution's `messages.upsert` body is larger than **1 MiB** — refused `413`
  before it is read (Evolution retries, then gives up). Large batches with
  media thumbnails are what reach it.
- A single report carries more than 500 messages — the rest are not looked at.
- Automata's database can't take the notice within **3 seconds**, or answers an
  error. A deadlock with a concurrent delivery is retried up to 3 times inside
  those 3 seconds; other errors are not.

The next message in that chat queues a notice as usual.

## Pacing

- **Coalescing.** Messages in one chat within **10 seconds** become one notice,
  with `count` saying how many; a chat starts at most one new notice per 10 s
  even while the previous one is still being delivered (retries of an earlier
  notice come on top). Only a notice that has never been sent gathers
  messages — see retries below.
- **Minimum interval** (`minIntervalSeconds`, default 300 = 5 minutes). At most one notice
  per chat per interval: the first message after a quiet period goes out after
  the normal 10 s, and later ones within the interval are combined into one
  notice sent when the interval ends — not lost, not sent twice, with its own
  `webhook-id`. The interval runs from the previous notice's first delivery
  attempt (its retries don't restart it); a notice that was dropped (nothing
  sent) doesn't hold the next one back. It is counted **per chat**: a webhook
  watching five busy chats with 900 s can send five notices per 15 minutes.
  Enforced across every replica (it is checked again when a notice is picked
  for delivery, under the same lock as the caps). The shortest, 10, is
  exactly the spacing every webhook had before the setting existed; webhooks
  saved with it keep it until changed.
- **Caps.** At most **30 deliveries per minute per webhook**, and **30 per
  minute per connection** (configurable) across every token's webhook on it, enforced when a
  notice is picked for delivery — across every replica, not per replica. Over
  either, a notice stays queued until a later pass has room — postponed, not
  failed, not counted as an attempt. See "Limits".
- **Retries.** Up to **6 attempts** per notice, waits starting at **15 s** and
  doubling (±20%), never more than **30 minutes**. Retried: no answer within
  10 s, a connection failure, `408`, `425`, `429`, any `5xx`, a delivery's
  work running past 30 s, and Automata failing to read the token, the chat's
  links or the message database (these count as attempts too). Not retried —
  **failed** at once: a redirect (`3xx`; redirects are never followed), any other
  `4xx`, and an address the guard now refuses — including a name that doesn't
  resolve at that moment, so a DNS outage on your side fails notices rather than
  postponing them. Your answer is the status line:
  a `2xx` counts as delivered as soon as its headers arrive, however slowly the
  body follows (it is read and discarded).
- **A retry is the same notice, resent unchanged** — same `webhook-id`, same
  `count`, `since`, `until`. Messages arriving in the chat after a notice was
  first sent get **their own notice and their own `webhook-id`**, never added to
  the one being retried: an attempt we saw fail (timeout, reset) may still have
  reached you, and you'd rightly drop its resend as a duplicate. That new notice
  waits for the retry's back-off rather than reaching a failing receiver on a
  second timer. A `webhook-id`'s content is fixed from its first attempt, so
  deduplicating on it drops only true repeats.

## Limits

| Limit | Default | Setting | Enforced |
|---|---|---|---|
| Webhooks per organization | 10 | `NUXT_MESSAGE_WEBHOOKS_PER_ORG` | creating one (422) |
| Webhooks turned on per connection | 3 | `NUXT_MESSAGE_WEBHOOKS_PER_CONNECTION` | creating one, or turning one on (422) |
| Deliveries per connection | 30 / min | `NUXT_MESSAGE_WEBHOOK_CONNECTION_RATE_PER_MINUTE` (1–600) | picking notices for delivery (postponed) |
| Deliveries per webhook | 30 / min | fixed | picking notices for delivery (postponed) |

- Both counts cover webhooks on live tokens only: one on a revoked or expired
  token can never deliver or be turned on again, so it holds no slot.
- Changing a webhook that already exists never counts against the per-org
  limit; turning one off, or deleting it, is always allowed.
- For the two counts, `0` = no limit; a blank or unreadable value = the default.
- For the per-connection rate, anything but a whole number from 1 to 600 = the
  default, `0` included: a rate always protects the receiver. Each webhook stays
  at 30 a minute, so raising it only helps a connection with several webhooks.
- A webhook can't be turned on (or created on) for an expired token: 422
  *"This token has expired."*
- The per-connection cap on webhooks bounds fan-out: each webhook on a
  connection is another POST for the same message. The per-connection rate
  bounds what all of them together send.

The two webhook counts and the per-connection rate are the operator's to choose:
set `NUXT_MESSAGE_WEBHOOKS_PER_ORG`, `NUXT_MESSAGE_WEBHOOKS_PER_CONNECTION` and
`NUXT_MESSAGE_WEBHOOK_CONNECTION_RATE_PER_MINUTE` on the web service (restart to apply). They are deployment-wide — the same on every
plan — and the defaults above are the recommended starting point.

## Where it may point

The URL is a user-chosen address, so it goes through the same guard as a DSN or a
bring-your-own Evolution server — **when saved, and again before every
delivery**:

- **Public addresses only.** Loopback, private ranges, link-local, CGNAT and the
  like are refused. A single-tenant self-hosted deployment that wants to notify
  something on its own network sets `NUXT_ALLOW_PRIVATE_TARGETS=true`
  (deployment-wide; never per webhook).
- **This deployment's own services are always refused** — its database,
  Evolution, the bridge — whatever that setting says.
- **Pinned.** The request is dialled at the exact address the guard just
  approved (TLS still checked against the host name), so DNS can't change
  between check and connect.
- **No redirects.** A `3xx` fails the notice; each hop would need the guard again.

## Running several replicas

Every web replica runs the delivery worker. A notice is claimed under a
transaction advisory lock (claims from all replicas run one at a time, which is
also what keeps the per-webhook cap exact) with a 60-second lease. Each claim
carries its own id, and what is fenced on it is:

- **every write that closes the notice** (delivered, failed, dropped, queued
  for retry) — a claim that has been lost meanwhile writes nothing;
- **the dial itself** — just before connecting, after the token and chat have
  been checked again, the worker confirms the claim is still its own and the
  lease has not lapsed, and otherwise sends nothing.

A delivery's work (address lookup, checks, the POST) is cancelled after
30 seconds, well inside the lease, and then retried. A replica that died
mid-delivery is taken over when its lease lapses.

Delivery stays **at-least-once** (for a queued notice): if a process dies after
your receiver processed a notice but before the result was recorded, the
notice is sent again with the same `webhook-id` and the same content. The
fences also can't recall a POST already on the wire: a replica stalled for
longer than the lease (a frozen VM, say) can overlap with the one that took its
notice over, and both POST it. Deduplicate on `webhook-id`.

## The Evolution side

Automata's own per-connection Evolution webhook (the one alerts use) gains
`MESSAGES_UPSERT` **only while some token on that connection has an enabled
webhook and `NUXT_WEBHOOK_SECRET` is set** — otherwise every message the
account receives would be posted to Automata for nothing. Saving or deleting a
webhook re-registers at once; the hourly re-registration heals anything missed.
If Automata can't read whether a connection has a webhook (database trouble),
it leaves that connection's registration as it was and logs, rather than
dropping `MESSAGES_UPSERT` on a guess. `MESSAGES_SET` is never subscribed. The
customer's URL is never given to Evolution: Evolution posts to Automata,
Automata posts to the receiver.

The secret is what keeps strangers from queueing notices through
`/api/webhook/evolution` (see "Requires `NUXT_WEBHOOK_SECRET`"). With it set, a
delivery must carry it; the instance name is still matched against connections
that have a webhook on, and every notice is still only "look at this chat", for
chats the token reaches.

## Delivery log

The **Webhook** dialog lists the 50 newest notices: when, which chat, how many
messages, status (`pending`, `delivering`, `delivered`, `failed`, `dropped`),
attempts, the last HTTP status and error. A `dropped` notice says why (token
revoked, chat out of scope, webhook off, no new message in the chat (hint not
confirmed), message database not available, held 24 h without
`NUXT_WEBHOOK_SECRET`, …).

The error column holds fixed texts — `could not be reached (connection
refused)`, `TLS certificate refused`, `receiver address refused by the SSRF
guard`, `receiver name did not resolve`, `answered 503`, … — never the URL, its
host or port, or a message from the network: the dialog is read by everyone who
manages the connection and by the token's holder. Diagnose with the status and
the error class, and the URL you configured. The chat column shows the chat id
(for a 1:1 chat, a phone number); everyone who sees the log can see the token's
chats anyway.

Operators can read the tables directly:

```sql
-- One token's recent notices.
SELECT created, chat_jid, message_count, status, attempts, last_status, last_error, delivered_at
FROM app.message_webhook_events
WHERE webhook = '<token id>'
ORDER BY created DESC
LIMIT 50;

-- Every attempt of one notice.
SELECT attempt, at, status_code, error, duration_ms
FROM app.message_webhook_attempts
WHERE event = '<event id>'
ORDER BY attempt;

-- Failures across the deployment, last day.
SELECT webhook, status, count(*)
FROM app.message_webhook_events
WHERE created > now() - interval '1 day' AND status IN ('failed', 'dropped')
GROUP BY 1, 2;
```

Server log lines start with `[message-webhooks]` and name event and token
(= webhook) ids, statuses and fixed texts only — never a chat id or phone
number, the URL or its host, a header value, the signing secret or message
content. Database errors are logged with their cause. Outside this feature:
the address guard's own lines (`[net-guard] DNS lookup failed for <host>`) name
the host, as they do for every connection kind.

**Retention:** finished notices (and their attempts) are deleted after
**7 days** by the daily `webhooks:prune` task.

## Wake a Grok Bot webhook trigger

Grok Bot can start an agent run when a URL is called. To have it look at
WhatsApp whenever someone writes:

1. In Grok Bot, create a **webhook trigger** for the agent and copy its URL and
   key.
2. Give the agent a connector token for the connection (see
   [Using Automata](using-automata.md)), scoped to the chats it should watch —
   **Chats** in the token's scope. `read-messages` must be among its actions.
3. On that token's row, press **Webhook**:
   - **Webhook URL** = the trigger's URL;
   - **Auth header name** = `Authorization`, **value** = `Bearer <key>`;
   - optionally **Chats**, to be woken for only some of the chats the token can
     read;
   - **recommended for a chat bot: Notify on = Only when woken**, **Wake
     words** = the bot's name (the name people call it by in the chat; `mata`
     is only the fallback default), mentions on, and **Minimum interval =
     900** (15 minutes). The bot then runs only when someone addresses it, and
     at most once per chat every 15 minutes; messages in between are combined
     into the next notice.
   Save. You can ignore the signing secret if Grok Bot only checks the bearer
   key.
4. In the agent's instructions, tell it what the notice means: *when triggered,
   call `read-messages` with `jid` = the payload's `chatJid` and `limit` = 50,
   without `since`. Find the latest message that calls you; the messages before
   it, back to your last reply, are its context. Read the next page if the
   context starts earlier. Then do what it asks and reply once.* (With **Every
   new message** instead of wake mode, pass `since` = the payload's `since`.)
5. **Deduplicate on `webhook-id`.** A notice can arrive more than once (a retry
   after a timeout that did reach you, or a replica taking over). If the
   trigger can't drop repeats itself, tell the agent to ignore a run whose
   `eventId` it has already handled — or at least to check what it already
   answered before replying, so one notice never gets two replies.

Replies the agent sends through `send-text-message` don't wake it again — in
all mode the account's own messages are never notified, and in wake mode
messages sent through Automata never count, even when they contain the bot's
name.
