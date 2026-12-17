# Own-LID @mention: live test evidence (17 Dec 2026)

Evidence from the live test on the self-hosted test deploy, 17 Dec 2026. All times are MYT (UTC+8).

- Deploy: Evolution v3.6.6. The app build is the upstream 1.9.3 merge on fc315e9.
- Placeholders: every JID, LID, phone number, message id, hostname, domain and wake word below is a placeholder. The real values are known to Chong.
- Secrets: tokens, keys and Bearer values are left out or marked redacted.

## Legend (placeholders)

| Placeholder | Meaning |
| --- | --- |
| `<own-phone>` | the account's own phone number / phone JID (`<own-phone>@s.whatsapp.net`) |
| `<own-lid>` | the account's own LID (`<own-lid>@lid`), the id members' @mentions carry |
| `<member-lid>` | LID of the group member who sent the wake-word test message |
| `<member2-lid>` | LID of the group member who sent the earlier mention |
| `<group>` | the test group (`<group>@g.us`) |
| `<msg-id>` | WhatsApp id of the 23:35:13 mention message |
| `<wake-word>` | the configured wake word |
| `<routine-host>` | host of the Grok Bot routine webhook URL |

## 1. Webhook config

Saved at 22:43:07.

| Setting | Value |
| --- | --- |
| enabled | true |
| trigger_mode | wake |
| wake_words | `["<wake-word>"]` |
| mentions_me | true |
| chat_allowlist | empty |
| min_interval_seconds | 300 |
| target | a Grok Bot routine webhook URL, `https://<routine-host>/automations/webhook/<id>` |
| auth header | `Authorization` with a Bearer value (redacted) |

**Header problem on the first save.** The header name was `Authorization`, and the header value itself also began with `Authorization: Bearer …`. The app sends the value verbatim (message-webhooks.ts:1211-1212), so the header would have gone out as `Authorization: Authorization: Bearer …`. This was fixed before the test.

## 2. Evolution subscription

- url: `http://web:3000/api/webhook/evolution`
- events: `[CONNECTION_UPDATE, MESSAGES_UPSERT]`

On each save, Evolution logs `webhook.events[2] is not one of enum values …`. This build sends `GROUPS_UPDATE`, which Evolution 3.6.6 (and earlier) rejects with a 400, and the app retries without it. The stored subscription keeps the two valid events. This is harmless.

## 3. Wake-word test: SUCCESS

- 22:59:51: a member message in `<group>@g.us`, from `<member-lid>@lid`, no participantAlt, mentionedJid empty. The text contained the wake word.
- 22:59:52.146: event `ba5931bd-6d0c-4897-91ea-c8f8623f6d3f` created for the group.
  - status: delivered
  - message_count: 1
  - attempts: 1
  - last_status: 200
  - error: none
  - delivered: 23:00:04.854
- 23:00:04.847: attempt 1, HTTP 200, 977 ms, no error. This is about 12 s after creation, the debounce.
- 23:01:09: the bot replied in the group.
- The web logs had no `[webhook]` or 401 lines.

## 4. The account's own fromMe group rows

The account's own fromMe group rows, for example the bot's post at 22:45:27 and its reply at 23:01:09, have `key.participant` and `key.participantAlt` both empty. So `readOwnLid` finds no own LID.

## 5. Earlier mention example (before the webhook existed)

- 22:32:44: from `<member2-lid>@lid`, no participantAlt, mentionedJid `["<own-lid>@lid"]`.
- Text: `@<own-lid> can you tell us any gap that still missing for the trip`
- This shows that members' @mentions of the account arrive addressed by its LID, not its phone JID.

## 6. @mention test: FAIL

- 23:35:13: message `<msg-id>`, from a member, mentionedJid `["<own-lid>@lid"]`.
- Text: `@<own-lid> test check tagging working or not`
- The message reached the deploy.
- No webhook event was created, and nothing was logged, even with "someone @mentions this account" ticked.
- The wake word still worked.

## 7. Not verified

- Whether `POST /chat/lidMapping/{instance}` on Evolution 3.6.6, called with the account's own phone JID, returns the account's own LID (`<own-lid>@lid`). The proposed fix depends on this.

## See also

- Root cause, proposed fix sketch and test plan: [docs/specs/381-own-lid-mention.md](381-own-lid-mention.md)
- Reproduction test (fails until the fix lands): `(32h)` in `apps/web/test/message-webhooks-db.test.mjs`
