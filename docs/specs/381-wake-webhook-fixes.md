# Spec: #381 wake-mode webhook review fixes

Branch: `feat/outbound-message-webhook` (issue #381, outbound message webhooks with wake mode).
Base commit: `6c27654` ("docs(webhooks): wake mode, per-chat interval, rotation, limits").
Written 16 Dec 2026 for a fresh implementer session. Everything needed to do the work is in this file.

## Problem Statement

Wake mode lets a webhook fire only when a message contains a wake word (default "mata", changeable per webhook) or, when mentions are on, mentions the paired WhatsApp account. Review of the branch found seven defects, all still unfixed:

- Two are high severity. LID mentions of the account can be missed entirely, because the account's own LID is read from only one of the two places WhatsApp stores it. Separately, clicking **Get token** on an approved token request silently replaces the webhook signing secret and shows the new one to nobody, so every delivery to an already configured receiver fails its signature check.
- Four are medium severity. A slow own-LID lookup can outlast the enqueue budget and lose the mention that started it. Wake confirmation only looks at the oldest 200 stored rows of a notice's window, so a later real trigger can be dropped. A late save in the webhook settings dialog can apply one token's settings and signing secret to another token's dialog. Overlapping token rotations on the tokens page can hide a newly minted secret.
- One is low severity. Text normalisation throws on an unpaired surrogate, and that drops every hint in the same upsert; on save it turns a bad wake word into a 500 instead of a validation error.

The per-connection webhook delivery rate is also still fixed at 30 per minute. Making it configurable was approved by the owner on 10 Dec 2026 but has not been built.

## Solution

Fix the seven review findings without changing the agreed behaviour of the feature, and add one deployment-wide operator setting for the per-connection delivery rate (default 30 per minute, the same as today). Each fix gets a regression test that fails before the fix and passes after it. Existing decisions stay as they are:

- The default wake word is "mata", and users can change it.
- The per-chat minimum interval (the 15-minute wake rate cap in the recommended setup) stays as built.
- Rotating a token still rotates its webhook signing secret, but only on an explicit rotation of a token whose secret was already issued. The new signing secret is shown once, to a manager.
- The limits stay at 3 enabled webhooks per connection and 10 per org.

## User Stories

1. As a WhatsApp user in a LID-addressed or phone-addressed group, I want an @mention of the paired account to wake the bot whichever form the account's LID is stored in, so that mentions are not silently missed.
2. As an operator, I want the account's own LID to be found from either the participant or the alternate participant of its own group messages, so that wake mode works across addressing modes.
3. As a developer, I want a database test where the account's LID appears only in the alternate participant, so that this regression cannot come back unnoticed.
4. As a member whose token request was approved, I want **Get token** to issue my token without changing my webhook's signing secret, so that a receiver a manager already configured keeps verifying deliveries.
5. As a manager who set up a webhook before the holder collected the token, I want the signing secret I copied to stay valid after **Get token**, so that I do not have to rotate it again and redistribute it.
6. As a token holder, I want an explicit rotation of my token to still rotate the webhook signing secret, so that a leaked token cannot leave a working webhook secret behind.
7. As a manager, I want the new webhook signing secret shown to me once when I explicitly rotate a token, so that I can update the receiver.
8. As a token holder who is not a manager, I want an explicit rotation to tell me that the webhook secret changed and to ask a manager, as today, so that I know the receiver needs updating.
9. As an admin who revokes a token while it is being rotated, I want the revoke to win, so that a revoked token's webhook is not re-keyed by a rotation that lost the race.
10. As a WhatsApp user, I want a mention to be kept when looking up the account's own ids is slow, so that the mention that triggers the lookup is not lost.
11. As a WhatsApp user, I want a message with mentions, whose own ids are not known yet, to be queued and decided at delivery, so that Evolution's acknowledged upsert is not thrown away.
12. As an operator, I want the own-LID lookup to be cancellable when its caller gives up, so that it does not keep a shared message-database connection after the caller moved on.
13. As an operator, I want a timed-out own-LID lookup cached only for the short retry period, not for ten minutes, so that mentions by LID recover quickly.
14. As an operator, I want the account's phone JID kept once it is known, even if the LID probe is slow or fails, so that mentions by phone number keep working.
15. As a bot owner using a long per-chat interval, I want wake confirmation to find a triggering message anywhere in the notice's window, so that a real wake later in the window is not dropped.
16. As a bot owner, I want the app's own replies and reaction or protocol records not to crowd out real messages in the confirmation read, so that busy chats still confirm correctly.
17. As a bot owner, I want duplicate stored copies of the same message not to use up the confirmation read, so that the read reaches further into the window.
18. As an operator, I want the confirmation read to load only the fields matching needs, so that busy chats are less likely to hit the read timeout.
19. As a developer, I want the app's own-send record to be written before the send handler returns, so that the echo of the app's own reply cannot be queued as a trigger before it is recorded.
20. As a manager, I want a slow save in one token's webhook dialog never to change another token's dialog, so that I cannot accidentally point one token's chats at another token's receiver.
21. As a manager, I want a signing secret minted by a save that finished after I switched tokens to be shown the next time I open that token's dialog, so that a one-time secret is not lost or shown on the wrong token.
22. As a token holder or manager, I want only one token rotation to run at a time on the tokens page, so that one rotation's new secrets cannot overwrite another's.
23. As a token holder or manager, I want every newly minted token and signing secret to stay on screen until I dismiss it, so that a secret that is shown only once is never lost.
24. As a WhatsApp user, I want a message containing an unpaired surrogate not to stop other chats in the same upsert from being processed, so that one malformed message cannot drop others.
25. As a manager saving wake words, I want a wake word containing an unpaired surrogate to be rejected as a validation error (422), not a server error (500), so that the problem is clear and fixable.
26. As an operator, I want to configure the per-connection webhook delivery rate, so that I can tune throughput for busy connections or protect a slow receiver.
27. As an operator who changes nothing, I want the per-connection delivery rate to stay at 30 per minute, so that upgrading changes no behaviour.
28. As an operator, I want an invalid or out-of-range rate setting to fall back to the default, so that a typo cannot stop or flood deliveries.
29. As a receiver, I want notices over the rate to stay queued and be postponed rather than failed, as today, so that configurability does not change delivery guarantees.
30. As a developer, I want each fix in its own commit with its test, so that review of the branch stays easy.

## Implementation Decisions

**Own-LID lookup (finding 1).** The own-LID lookup reads the newest own (`fromMe`) group message of the connection. Today it accepts a row only when the participant field itself is a LID. Change it to take the LID from either the participant or the alternate participant, using the same rule the sender resolution already applies: the LID is whichever of the two ends in the LID suffix. Keep newest-first ordering and the existing timeout. The existing fallback through other people's phone-to-LID links is not a substitute and stays unchanged.

**Token issuance and webhook secret (finding 2).** Token rotation re-keys the token's webhook signing secret in the same transaction. Keep that for explicit rotations of a token whose secret has already been issued. When the rotation is the first issuance of an approved request (the token's secret-issued flag is still false), do not re-key the webhook secret, and do not report a webhook secret rotation in the response. Guard the token update so it only applies to a token that is not revoked and not expired, so a concurrent revoke cannot be followed by a webhook re-key. The rotate endpoint's rule that only a manager receives the new signing secret stays.

**Own-id lookup timing (finding 3).** The own-LID lookup accepts the caller's abort signal and cancels its statement when the signal aborts, the same way the wake confirmation read already does. At enqueue, when a message carries mentions and the own ids are not ready within the enqueue budget (1.5 s), queue the hint anyway if mentions are enabled for that webhook, and let the delivery-time wake confirmation decide; confirmation re-reads the stored messages and the own ids. Cache the phone JID as soon as it is known, so a slow or failed LID probe cannot blank it. When the LID probe times out or fails, cache the result with the short retry period (60 s), not the normal ten-minute period.

**Wake confirmation window (finding 4).** The confirmation read currently returns the oldest 200 stored rows of the chat since the notice's first message, including full message documents, and confirmation accepts the notice if any of them still triggers. Change it so that: rows are deduplicated by message id; the app's own-send ids and reaction or protocol rows are excluded where practical; only the text, sender flags and mention lists are projected; and the read pages forward (for example in pages of 200) until one row triggers, the window ends, or a safety bound on scanned rows is reached. A safety bound reached without a trigger is treated as today (not confirmed), and a read error is still retried, not dropped. Also await the own-send insert in the text and image send handlers before they return, so the echo cannot be queued before it is recorded.

**Stale save in the webhook dialog (finding 5).** The dialog's load path already ignores results from an older open generation; its save path does not. Before a save, capture the token id and the open generation. When the response arrives, apply it to the dialog only if the dialog is still open and both still match. Otherwise do not touch the open dialog; if the response minted a signing secret, keep it keyed by the token id it belongs to and show it the next time that token's dialog opens. Loading another token must not display a secret kept for a different token.

**Overlapping rotations (finding 6).** On the tokens page, allow only one rotation in flight across the whole list; disable the rotate action on every row until the in-flight rotation has finished and its result is shown. Apply a result only if it belongs to the latest request. Reuse the existing list-wide busy state where possible.

**Unpaired surrogates (finding 7).** Normalising text to NFC throws a range error on an unpaired surrogate. In the wake-word matcher, catch that error and treat the message as not matching. In wake-word validation, catch it and return a validation problem, so the save answers 422. Keep the existing matching rules otherwise.

**Configurable per-connection delivery rate (feature).** Add a deployment-wide operator setting, following the pattern of the existing webhook count limits (a runtime config value fed by an environment variable, read by the delivery worker):
- Name: `NUXT_MESSAGE_WEBHOOK_CONNECTION_RATE_PER_MINUTE` (proposed).
- Default: 30 deliveries per minute per connection, today's fixed value.
- Bounds (proposed): an integer from 1 to 600. A blank, unreadable, non-integer or out-of-range value falls back to 30. Unlike the count limits, 0 does not mean "no limit", because an unlimited delivery rate removes protection for receivers.
- Scope: it replaces the constant used for the per-connection budget when a notice is picked for delivery, across replicas as today. The per-webhook rate stays fixed at 30 per minute unless the owner decides otherwise. Over-budget notices are still postponed, not failed.
- No schema change is needed for this setting. Document it in the webhooks documentation's limits table.

No migration is expected for the seven fixes. If one turns out to be needed, add it as a new migration after the existing trigger-mode migration and leave earlier migrations untouched.

## Testing Decisions

- A good test checks behaviour visible from outside the module: whether a mention wakes, whether a stored signing secret changes, whether a notice is delivered or dropped, which dialog shows a secret. It does not assert internal query text or component internals.
- Test at the highest existing seam. For server behaviour, that is the database-backed webhook test suite, which drives enqueue, delivery and token rotation against a real Postgres and a fake receiver. For pure matching and validation, that is the wake-mode unit test suite.
- Modules under test: the Evolution message database reader (own LID, confirmation read), the webhook enqueue and delivery logic (own ids, confirmation), the token rotation logic, the wake-word core (normalisation), the delivery rate budget, and the two Vue components (dialog save, list rotation).
- Prior art: database tests (30) wake confirmation, (31) own sends, (32) mentions by LID and phone, (33)–(35) minimum interval, (36) token rotation rotates the webhook secret and only a manager sees it, and (37) own-send pruning, all in the database-backed suite; the wake-mode unit tests for matching and validation. There is no existing component test harness for the Vue components, so for findings 5 and 6 either extract the decision (is this result still current?) into a small pure helper and unit-test it, or verify by typecheck plus a manual walkthrough, and say which in the report.
- The database-backed suite skips when no test database is configured. Run it with a database so the new tests actually run, and report that they ran.
- Run the webhook unit tests, the database-backed webhook tests and the web typecheck before finishing.

## Out of Scope

- Deploying anywhere.
- Opening or updating an upstream pull request, or commenting on the issue.
- Reviewing the delivery worker area: the worker chunk of the last review produced no output, so that area has not been independently reviewed. Do not change worker behaviour beyond what the configurable rate requires.
- Changing the agreed feature decisions listed under Solution.
- Making the per-webhook delivery rate configurable.

## Further Notes

- One pass of the wake review rated the confirmation-window finding (finding 4) high; its final summary rated it medium. This spec follows the final summary (medium) but treats it as important.
- The review could not confirm on a live account that own group messages store the account's LID in the alternate participant. The fix covers both fields, so it is correct either way.
- Severity order for implementation: finding 1 (high), finding 2 (high), then the medium findings 3, 4, 5 and 6, then finding 7 (low), then the rate feature.
- Keep personal data out of commits: use placeholder ids only, and no hostnames, phone numbers or secrets.

## Appendix: Fix checklist for implementer

Suggested: one commit per finding, with its test, keeps review easy.

### 1. High: own LID ignores the alternate participant
- Where: `apps/web/server/utils/evolution-db.ts`, `readOwnLid` (around lines 666–693; the query filters `m.key->>'participant' LIKE '%@lid'`). Compare `senderOf` (around line 1999), which picks the LID from `participant` or `participantAlt`.
- Expected: the account's own LID is found when it is in either `key.participant` or `key.participantAlt` of its newest own group rows. A mention of that LID wakes.
- Test: in `apps/web/test/message-webhooks-db.test.mjs`, extend or add next to test (32): insert an own group row with the phone JID in `participant` and the LID in `participantAlt`; assert `readOwnLid` returns the LID and a mention of it produces a delivery. Placeholders only, for example `5511900000099@s.whatsapp.net`, `111111111111111@lid`, `120363000000000001@g.us`.

### 2. High: "Get token" re-keys the webhook signing secret and shows it to nobody
- Where: `apps/web/server/utils/tokens.ts`, `rotateToken` (around lines 250–257, which always calls `rotateWebhookSecretIn`); `apps/web/server/api/tokens/[id]/rotate.post.ts` (around line 17, reveals the secret only to managers); the **Get token** action in `apps/web/app/components/McpTokens.vue` (around lines 575–600).
- Expected: first issuance of an approved request (`secret_issued` false) issues the token and leaves the webhook signing secret unchanged. A later explicit rotation still re-keys it, returns it once to a manager, and tells a holder that it changed. A revoked or expired token is not updated and its webhook is not re-keyed.
- Test: database test next to (36): create a webhook on an approved, not-yet-collected request; call `rotateToken` without `revealWebhookSecret`; assert the stored signing secret is unchanged, `secret_issued` is true, and the response has no `webhookSecretRotated`. Then rotate again and assert the secret changed. Add a case where the token is revoked before the update and assert no re-key.

### 3. Medium: own-LID lookup is slow and uncancellable versus the 1.5 s enqueue budget
- Where: `readOwnLid` in `apps/web/server/utils/evolution-db.ts` (3 s statement timeout, no signal; compare `readChatMessagesSince`, which cancels on its signal); `apps/web/server/utils/message-webhooks.ts` own-id cache and enqueue wait (around lines 522–530 and 565–578, and the enqueue call around line 674); `messageTriggers` in `apps/web/server/utils/message-webhook-core.ts` (around line 341, matches no mention when own ids are unknown).
- Expected: the lookup takes and honours an abort signal. A message with mentions whose own ids are not ready at enqueue is queued (when mentions are on) and decided at delivery. The phone JID is cached even if the LID probe fails. A failed or timed-out probe is cached for the short retry period.
- Test: database test that makes the own-id read slow or unresolved at enqueue (for example by injecting a delayed reader or a cold cache) and asserts a mention is still queued and later delivered. Unit or database test that aborting the signal cancels `readOwnLid`.

### 4. Medium: wake confirmation keeps only the oldest 200 rows, no dedupe
- Where: `apps/web/server/utils/evolution-db.ts`, `WAKE_CHECK_ROWS` and `readChatMessagesSince` (around lines 608–657); the confirmation step in `apps/web/server/utils/message-webhooks.ts` (around lines 934–953); own-send recording in `apps/web/server/utils/message-webhooks.ts` (around lines 593–604) called from the text and image send handlers.
- Expected: confirmation finds a triggering message anywhere in the notice's window, deduplicated by message id, not crowded out by own sends, reactions or duplicates, and loads only the needed fields. Own-send ids are recorded before the send handler returns.
- Test: database test with more than 200 stored rows in the window, the first 200 non-triggering (own send, reactions, duplicates), and a wake word after row 200; assert the notice is delivered. Keep tests (30) and (31) passing.

### 5. Medium: stale save in the webhook dialog
- Where: `apps/web/app/components/TokenWebhookDialog.vue`, `save` (around lines 184–212); compare the generation guard in the open watcher and `load` (around lines 134–159). The secret banner is outside the manager-only block (around line 275).
- Expected: a save result is applied only if the dialog is open for the same token and generation. A signing secret from a stale result is kept for its own token and shown when that token's dialog next opens.
- Test: unit-test an extracted "is this result current" helper, or typecheck plus a manual walkthrough: start a save on token A, close, open token B, let A's save finish; B's form and secret banner must not change, and A's secret appears when A is reopened.

### 6. Medium: overlapping rotations on the tokens page
- Where: `apps/web/app/components/McpTokens.vue`, `rotate` (around lines 362–379).
- Expected: only one rotation in flight across the list; other rows' rotate actions are disabled until the result is shown; a result is applied only if it is the latest.
- Test: as for finding 5 (helper unit test or typecheck plus manual walkthrough of two quick rotations on different rows).

### 7. Low: normalisation throws on an unpaired surrogate
- Where: `apps/web/server/utils/message-webhook-core.ts`, `wakeWordMatcher` (around lines 311–312) and `validateWakeWords` (around line 363); `hintsFrom` runs outside the per-hint try in `enqueueMessageHints` (`apps/web/server/utils/message-webhooks.ts`, around line 705).
- Expected: a message with an unpaired surrogate does not match and does not stop other hints in the same upsert. A wake word with an unpaired surrogate is a validation problem (422 on save).
- Test: unit tests in `apps/web/test/message-webhook-wake.test.mjs`: matcher returns false for text containing `"\\uD800"`; validation returns a problem for such a wake word. Optionally a database test that an upsert with one such message still queues the other chats' hints.

### 8. Feature: configurable per-connection delivery rate
- Where: `apps/web/server/utils/message-webhook-core.ts` (`CONNECTION_RATE_PER_MINUTE`, around line 15; `webhookLimit`, around line 23, is the parsing prior art); `apps/web/server/utils/message-webhooks.ts` (around lines 1231–1280, where the budget is applied); `apps/web/nuxt.config.ts` runtime config (around lines 180–181); `docs/webhooks.md` limits table.
- Expected: `NUXT_MESSAGE_WEBHOOK_CONNECTION_RATE_PER_MINUTE` sets the per-connection budget; default 30; allowed 1–600; invalid values fall back to 30. Per-webhook rate stays 30. Over-budget notices are postponed as today.
- Test: unit test for the parser (default, valid, bounds, invalid, 0); database test that a configured lower rate postpones the notice beyond it while the default behaves as before.

### Checks before finishing
- `pnpm test:webhooks`, `pnpm test:webhooks-db` (with a test database configured), and `pnpm --filter web typecheck`.
- Scan the diff for personal data.
- Do not push to main or master, do not deploy, do not open a pull request.
