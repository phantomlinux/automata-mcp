# Tool omnibus (Dec 2026): plan

One release that adds the send, read and Postgres capabilities users and
contributors asked for, and replaces the token scope dialog with a stepped
flow. Agreed scope: 2026-12-12.

## Scope

**In**

| Area | Items |
|---|---|
| Sending | `mentions` on WhatsApp sends (#417), `get-whatsapp-group-info` (#380), `create-upload-link`, `send-whatsapp-media` / `send-telegram-media` (#314, #391), `forward-whatsapp-message` (#392), reaction / poll / location / profile picture / mark-read (#380), `send-telegram-poll` (#390), send result projection (#246) |
| Reading | `after` cursor on both read tools (#273), malformed jid refused (#278), one `type` for edits (#282), encrypted-edit preview (#277), template messages checked (#280) |
| Postgres | `analyze-db-health` (#297), `get-top-queries` (#299), `explain-analyze`, opt-in (#298) |
| Telegram | `FILE_REFERENCE_EXPIRED` on Saved Messages (#365) |
| Web app | Stepped token scope flow, tool categories |
| Policy | Disclaimer on by default for new tokens, on every send tool except reactions |

**Out:** #271 (MCP Events instead, #412), #349 / #350 (no transcription
running), #330, #272, #381, #412, #367, #331, #155, #116, #117.

**Tool count:** 26 → 40.

| Kind | Added |
|---|---|
| WhatsApp (7 → 15) | `send-whatsapp-media`, `forward-whatsapp-message`, `get-whatsapp-group-info`, `get-whatsapp-profile-picture`, `send-whatsapp-reaction`, `send-whatsapp-poll`, `send-whatsapp-location`, `mark-whatsapp-read` (opt-in) |
| Telegram (7 → 9) | `send-telegram-media`, `send-telegram-poll` |
| WhatsApp + Telegram | `create-upload-link` (one tool, both kinds) |
| Postgres (5 → 8) | `analyze-db-health`, `get-top-queries`, `explain-analyze` (opt-in) |

`send-whatsapp-image` and `send-telegram-image` stay registered as deprecated
aliases (see Phase 2).

## Contributor work and credit

Contributor PRs are superseded, not merged. Order:

1. Comment on each PR before anything is closed (drafts approved separately).
2. Branch `feat/tool-omnibus` from `main`.
3. Cherry-pick the commits whose code survives, so git keeps the contributor as
   author. Then rework in our own commits on top.
4. Where a design is rewritten rather than picked, add a `Co-authored-by:`
   trailer with the email from the contributor's own PR commit.
5. Open the omnibus PR, invite the contributors to review, then close their PRs
   as "superseded by #NNN".
6. Credit each contributor by name and PR in the release notes.

| PR | Taken how |
|---|---|
| #380 kshptl | Cherry-pick `93434199` and `b25d4da1`. `9abb0b75` is ours already. Rework on top (Phase 3–4). |
| #390 nahom-24 | Cherry-pick `f7a57a30`, then add the disclaimer and the old-bridge handling. |
| #391 maxihaindl-tgp | Rewritten as `send-file.ts`: sniffing, load-all-first and pacing taken; rename replaced by alias. Co-author trailer. |
| #392 maxihaindl-tgp | Cherry-pick `25d138c5` after Phase 2 exists (conflicts expected on the send util), then rename and add the disclaimer. |
| #350 chronos000 | Not taken. Closed with thanks; #349 stays open for when transcription is on. |

## Phase 0: foundations

Everything later builds on these, so they land first.

- **Tool metadata on `defineKindTool`** (`server/utils/mcp-kind-tool.ts`):
  - `category: 'read' | 'search' | 'send' | 'media' | 'admin' | 'sql'`, required
    on every tool. Registry beside `TOOL_KINDS`; served by
    `api/instances/[id]/mcp-tools.get.ts` as `category`.
  - `sends: true` for tools that deliver a message. Replaces the hand-kept
    `sendToolsOf()` in `useTokenScope.ts`; the catalogue carries `sends`, and
    `allowsSending` reads it. A new send tool then can't be forgotten in the
    disclaimer UI.
  - `deprecated: true`: kept registered and callable, hidden from the picker
    unless the token already names it.
- **One send helper** (`server/utils/send-common.ts`):
  - `assertSendRecipient(instance, scope, number)`: LID guard, then scope. Every
    WhatsApp send calls it; no tool repeats the order by hand.
  - Disclaimer placement: `withDisclaimer(text)`, `captionWithDisclaimer(caption)`
    (existing), `pollQuestionWithDisclaimer(question, limit)` (refuses with 400
    when question + disclaimer exceeds the limit, naming both lengths),
    `addressWithDisclaimer(address)`.
  - `sendResult(evolutionResponse, extras)`: the #246 projection,
    `{ sent, jid, id, timestamp, status, note, disclaimerAppended? }`. Every
    WhatsApp send returns it; Evolution's body never reaches the model
    (`messageSecret` included). `watchSendAck` still gets the raw body.
- **Disclaimer default on.**
  - `McpTokens.vue`: `newDisclaimer` starts at `DEFAULT_SEND_DISCLAIMER`.
  - Token requests start with it on the same way.
  - Existing tokens untouched: stored `null` can't tell "never set" from
    "turned off".

## Phase 1: upload link

The agent or the user puts a file somewhere the send tools can read it, without
base64 in the model's output.

- **Tool `create-upload-link`**, `kind: ['whatsapp', 'telegram']`,
  `group: 'uploads'` (`server/mcp/tools/uploads/`), `category: 'media'`, not a
  send. Returns `{ uploadUrl, uploadId, expiresAt, maxBytes, accepts }`.
- **Table `app.send_uploads`** (migration `0036_send_uploads`):
  - columns: `id`, `token_id` (FK, cascade), `instance_id` (FK, cascade),
    `secret_hash`, `bytes bytea`, `mime_type`, `file_name`, `size`,
    `created`, `expires_at`, `uploaded_at`, `used_at`;
  - app DB, not memory or Redis, because upload and send can hit different
    replicas, and self-hosters may run without Redis.
- **Link = capability, never a bearer credential.**
  - `/mcp-upload/<id>.<secret>`, 32 random bytes, stored as SHA-256 only.
  - Expires after 15 min, takes one upload.
  - Path redacted like `/mcp-media/` (`redact.ts`).
  - The link can fill one slot and nothing else; sending still needs the token.
- **Routes** (`server/routes/mcp-upload/`):
  - `GET` serves a small upload page (file picker, own CSP, no app session) for
    a person.
  - `POST` takes the raw body (agent: `curl --data-binary`) or a multipart form
    (the page). Cap 16 MiB in `00-body-limit.ts`. Type sniffed at upload with
    the Phase 2 allowlist; refused uploads leave the slot open.
- **Claim at send.** Send tools take `uploadId`. The row is claimed by
  conditional `UPDATE … SET used_at = now() WHERE id = $1 AND token_id = $2 AND
  instance_id = $3 AND used_at IS NULL AND uploaded_at IS NOT NULL AND
  expires_at > now() RETURNING …`, so another token or connection can't use it
  and two sends can't both use it.
- **Bounds:**
  - ≤ 5 open slots per token (6th link refused, 429);
  - prune task deletes rows 1 h past expiry (`uploads:prune`, every 10 min,
    replica-safe like `mcp:prune-tool-calls`);
  - deleted with the token (cascade).

## Phase 2: files and images

- **`server/utils/send-file.ts`** replaces `send-image.ts`. Built from #391's
  `send-media.ts`.
  - Sources: one of `fileUrl`, `fileBase64`, `uploadId`.
  - URL fetch unchanged: pinned, ≤ 3 re-guarded redirects, one deadline, counted
    body, no decompression.
  - **Allowlist by magic bytes:**
    - JPEG, PNG (sent as photo);
    - PDF;
    - OOXML: ZIP with `[Content_Types].xml` → docx / xlsx / pptx;
    - UTF-8 text (valid UTF-8, no NUL) → txt / csv / md.
  - Everything else refused naming the detected type.
  - **File name**: caller's `fileName` cleaned (separators, control characters,
    clipped) and its extension forced to the detected type.
  - **Caps:** photos 5 MiB, documents 16 MiB.
- **`send-whatsapp-media`**:
  - `number`, either `items: [{ file source, fileName? }]` (≤ 5) or one file
    source at top level, `caption`, `mentions`.
  - All items loaded and checked before the first send; one bad file refuses
    the call with nothing sent.
  - Sends ~1.5 s apart, caption + disclaimer on the first item.
  - Photo → `mediatype: 'image'`, rest → `'document'` with `fileName`.
  - `expensive: true`. One charge per call is accepted for ≤ 5 items, paced.
- **`send-telegram-media`**: same inputs (no `mentions`).
  - New bridge route `POST /sessions/:id/send-document`: own `maxBody`, read
    after auth; `client.sendFile(peer, { file: CustomFile, forceDocument })`.
    Photos keep using `send-photo`.
  - Older bridge (codeless 404) → 503 "bridge too old".
- **Aliases.** `send-whatsapp-image` and `send-telegram-image` stay, marked
  `deprecated`, delegating to the new code with images only, and gain
  `uploadId`. Tokens naming them keep working; no `tool_names` migration.

## Phase 3: mentions and group info

- **`mentions` on `send-text-message` and `send-whatsapp-media`** (caption):
  - Array of full jids (`…@lid` or `…@s.whatsapp.net`, shape-checked, never
    built), ≤ 50.
  - Group chats only (`@g.us`); else 400. Evolution applies `mentioned` only to
    group sends (`whatsapp.baileys.service.ts:3258`, fork 3.6.3) and passes
    `@lid` through `createJid` unchanged.
  - The text must contain `@<local part>` for each mention, which WhatsApp
    renders as the person's name; a missing one is refused (400) naming the
    token to add. Never inserted silently.
  - Each mention goes through `assertNotBareLid`'s logic; a digits-only value
    is refused.
  - Description tells the model to get the jids from `get-whatsapp-group-info`.
- **`get-whatsapp-group-info`** (#380, reworked):
  - Subject and size from `app.whatsapp_groups` first.
  - Participants still need the live `GET /group/participants`; one read per
    group per 5 min through `sharedCache` keyed by connection + group, cleared on
    delete and logout (display-name rule).
  - Members named through the same directory as `mentions.ts` (contacts →
    participant links → sender names), each with `jid`, `lid`, `phoneNumber`
    where known, `admin`.
  - Unnamed members are kept and labelled unnamed, never by digits.
  - `expensive: true`, `category: 'read'`.

## Phase 4: other WhatsApp tools

From #380 and #392, with the Phase 0 helpers:

| Tool | Changes from the PR |
|---|---|
| `send-whatsapp-reaction` | `assertSendRecipient`; result projection. No disclaimer (decided). |
| `send-whatsapp-poll` | Disclaimer appended to the question (`pollQuestionWithDisclaimer`). |
| `send-whatsapp-location` | Disclaimer appended to `address`. |
| `get-whatsapp-profile-picture` | As in the PR. `category: 'read'`. |
| `mark-whatsapp-read` | `optIn`, as in the PR. `category: 'send'`, not `sends`. |
| `forward-whatsapp-message` | Renamed from `forward-message`. Disclaimer appended to the text or caption, or used as the caption on media with none. Media path stays on `findWhatsappMedia` / `downloadWhatsappMedia`. 16 MiB cap kept. Needs one live test before release. |

## Phase 5: Telegram

- `send-telegram-poll` (#390): disclaimer appended to the question within its
  300-character limit. A codeless 404 from an older bridge = 503 "bridge too
  old". Its node test (`pnpm test:telegram-poll`) kept.
- #365: on `FILE_REFERENCE_EXPIRED`, refetch the message through its peer once
  (fresh file reference) and retry the download. Reproduce on Saved Messages
  first: the peer there is the account itself, check `markedId` for it.

## Phase 6: reading

- **#273 cursor**:
  - `read-messages` and `read-telegram-messages` return `cursor`: base64url of
    `{ v: 1, ts, id }` for the newest message covered.
  - `after: cursor` returns messages strictly newer by `(timestamp, id)`, oldest
    first, ≤ `limit`, with `hasMore` and a fresh `cursor` (unchanged when empty).
  - Same predicate shape as the existing range bounds, so the per-chat indexes
    serve it.
  - Edits: WhatsApp edit rows arrive as new rows (seen after the cursor);
    Telegram edits in place (not seen). Both documented in the descriptions.
- **#278**: jid shape check on `read-messages` and `search-messages`
  (`@s.whatsapp.net`, `@lid`, `@g.us`, `@broadcast`), validation only.
- **#282**: search reports the unwrapped type for edits, as read does.
- **#277**: chat list preview says encrypted edit.
- **#280**: confirm `814b9b8` fixed it on a real template row; close.

## Phase 7: Postgres

All `category: 'sql'`, multi-kind like the rest of `sql/`, server-owned SQL.

- **`analyze-db-health`**:
  - checks: indexes (unused, duplicate, invalid), wraparound, sequences, cache;
  - per-table findings filtered to the token's tables in SQL; database-wide
    figures shown;
  - findings `ok | warning | critical` with one line each.
- **`get-top-queries`**:
  - available only to tokens with `all_tables`; scoped tokens never see it
    (`available` can't see the token, so the gate goes in `enabled` via
    `isToolAllowed`'s scope read, or a refusal in the handler);
  - current database only (`dbid`);
  - PG ≤ 12 / ≥ 13 column names;
  - missing extension → setup steps, not an error;
  - query text clipped (`fullValues` lifts).
- **`explain-analyze`**: `optIn`.
  - Reuses `explainReadQuery`'s kind gate and guards in a read-only
    transaction.
  - Options ours: `ANALYZE, BUFFERS, COSTS`, text; never `SETTINGS`.
  - 10 s default timeout, 60 s cap, cancel on disconnect.
  - `expensive: true`.

## Phase 8: stepped token flow

Replaces the body of the create and edit dialogs in `McpTokens.vue`.
`TokenScopeFields.vue` is split per step; its logic is kept (fetches, LID-merge
rules, `scopeForSubmit`, `disclaimerToSubmit`).

1. **Name + expiry.**
2. **Preset cards:**
   - Read only: `category` read/search;
   - Read + reply: + `sends` tools;
   - Everything: `all_tools`;
   - Custom.

   Presets never tick opt-in tools.
3. **Custom:** tools grouped by `category`, one collapsible card per group with
   a group checkbox (indeterminate when partial). Opt-in tools in their own
   card with the warning text; deprecated tools only when already granted.
4. **Chats / folders / tables:** the existing axis section, unchanged logic.
5. **Send options:** shown only when the scope allows sending; disclaimer on
   by default, editable, with a preview.
6. **Review:** plain sentences from `describeScope`, an Edit link per line.

Editing opens on Review. Token requests (members) use the same flow; the
manager's approval dialog opens on Review.

Check templates by compiling (`vue/compiler-sfc`) and load the dialogs in the
browser: unclosed components only fail at render.

## Phase 9: docs, listings, release

- `README.md` tool table and count.
- `docs/using-automata.md` tool reference.
- `docs/whatsapp.md`, `docs/telegram.md`, `docs/postgres.md`
  (`pg_stat_statements` setup).
- `CLAUDE.md`: tool list and count, upload link rules, disclaimer policy,
  `category` / `sends` / `deprecated` on `defineKindTool`.
- `mcp-instructions.ts` per kind: mentions, upload link, cursor.
- `lhm.plugin.json` via `pnpm listings:tools <staging url>`; `pnpm
  listings:check`.
- Release notes crediting contributors.
- Bridge release must ship with or before web (new routes); the 503 "bridge too
  old" covers the gap.

## Tests

New `node --test` suites, each added to the root scripts and the `CLAUDE.md`
list:

- `test:send-file`: sniffing (each allowed type, OOXML without
  `[Content_Types].xml`, polyglots, UTF-8 with NUL), file name cleaning,
  extension forcing.
- `test:mentions`: jid shapes, group-only, `@<local part>` presence, bare
  digits refused.
- `test:disclaimer`: placement per tool, poll limit arithmetic.
- `test:cursor`: encode/decode, strict ordering on equal timestamps, bad
  cursor refused.
- `test:telegram-poll` (from #390).

Plus `pnpm typecheck`, `pnpm bridge:typecheck`, and a live pass on staging with
a spare number:

- every send tool;
- mention notification in a LID group;
- upload page from a phone browser;
- forward of a photo;
- `explain-analyze` on a scoped token.

## Risks

- **Group participant reads** hit WhatsApp live. Pacing and the 5-min cache
  bound it; watch `rate-overlimit` in Evolution logs after release.
- **Upload storage** in the app DB: at most 5 × 16 MiB per token, pruned hourly.
  Watch table size.
- **Bundled sends** charge the costly budget once per ≤ 5 files. Revisit if
  abused.
- **`forward-whatsapp-message`** hasn't run live in its reworked form.
