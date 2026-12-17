# @mention by the account's own LID isn't recognised: upstream check, root cause, fix proposal

Date: 17 Dec 2026, about 23:55 MYT. Read-only research. Nothing was commented on, opened or reacted to upstream. No pushes, no deploys, no access to the test host.

Code examined:
- the test host runs 99237bb, which is f98dc6c (the 1.9.3 merge) plus a cookie patch. 99237bb is not in the local clone.
- The local f98dc6c was exported with git archive to /workspace/lid-mention-research/f98.
- Between fc315e9 and f98dc6c, the webhook files changed only in comments and one constant rename (WRAPPER_KEYS became HINT_WRAPPER_KEYS). The own-id logic is identical.
- Line numbers below are for f98dc6c.
- Evolution: the fork's source at tag v3.6.6 (Operational-Intelligence-Inc/evolution-api-reforged, a82991f), plus Baileys 7.2.3.

## 1. Upstream status (ju-li/automata-mcp)

**Short answer: upstream has no outbound message webhook at all, and nothing upstream raises this gap.**

- **The feature exists only in the fork.** No message-webhook file is in upstream/main, upstream/prod, or any of the 17 upstream branches. mentions_me, wake words and readOwnLid are fork-only too. So the gap lives entirely in the fork's #381 feature.
- **Issue #381** "Push new messages to agents: MCP Events and/or per-connection webhook" is open, created 4 Dec 2026 (12:14 MYT). It has 0 comments. https://github.com/ju-li/automata-mcp/issues/381
  - Its timeline has two entries: a cross-reference from #412 (11 Dec), and a reference by the fork's spec commit e5c881d (16 Dec 09:40 MYT).
  - Neither the issue nor #412 mentions LID mentions or the account's own ids. The "own ids" phrase in #412 is about callback URL paths.
- **Issue #412** "MCP Events (SEP-3415): wake agents on new messages" is open, created 11 Dec 2026. It covers per-chat events and has no mention trigger. https://github.com/ju-li/automata-mcp/issues/412
- **Related LID issues upstream, none about the account's own LID:**
  - #117 "No access to Baileys' authoritative LID ↔ phone-number mapping" is open (5 Nov 2026). https://github.com/ju-li/automata-mcp/issues/117
    - The Evolution side was tracked as ju-li/evolution-api-v2#12, which is closed. The fork now ships POST /chat/lidMapping/{instance} (CHANGELOG, and present in v3.6.6).
    - #117, the Automata half ("call it, cache it, and use it"), is still open. Neither upstream nor the fork calls lidMapping anywhere (git grep finds nothing on upstream/main or f98dc6c).
  - #116 "LID mapping is missing on history-imported messages" is open (5 Nov 2026). https://github.com/ju-li/automata-mcp/issues/116
  - #321 (open), #279 (closed), #222 (closed) and #118 (closed) are about naming group senders and merging LID/phone chats.
  - #417 "Native WhatsApp @mentions in outgoing group messages" is closed (13 Dec 2026). It is about *sending* mentions.
- **PRs:** all 321 upstream PRs were checked.
  - Open: #443, #428, #426, #423 and #420. None touches LID or mention matching.
  - Closed without merge: #414, #392, #391, #390, #380, #350, #296 and #288. None is relevant.
  - Merged PRs that mention LID (#121, #126, #236, #320, #348, #318 and others) deal with chats, names, indexes or the LID guard.
  - No PR mentions own LID, mentions_me, wake word or me.lid.
- **Discussions:** disabled on the repo.
- **Method:** I downloaded every issue and PR body (445) and every issue comment (250) through the API, then searched them for lid, mention, mentionedJid, participant/participantAlt, own id/jid/lid, fromMe, wake and webhook.
- **Upstream code since the merge base:**
  - The merge base of fc315e9 and upstream/main is 2f0057d (7 Dec 2026). Upstream/main is at 326e886 (17 Dec 2026 08:11 MYT).
  - The identity files changed since then are evolution-db.ts (read cursor, edit handling) and mentions.ts (groupMembers for the mention picker). Neither adds own-id or own-LID resolution.
  - No upstream branch adds own-LID logic.
- **The fork already knew part of this:**
  - The fork's spec docs/specs/381-wake-webhook-fixes.md (e5c881d), finding 1, fixed the own LID being read from only one of participant/participantAlt (726368b).
  - f82b0b0 made "LID links unreadable" count as not settled.
  - The spec says the links fallback "is not a substitute". It did not consider the case where the account's own group rows carry no participant at all.

## 2. How the code resolves the account's own ids today

readOwnIds (message-webhooks.ts:594-631) builds the set:

1. **Phone JID** from Evolution "Instance"."ownerJid" (:609-612). Evolution writes it from client.user.id on open (whatsapp.baileys.service.ts:768, :793), so it is always the phone JID.
2. **LID from lidLinks(instance).lidOf.get(phone)** (:616-617). lidLinks (whatsapp-identity.ts:73-131) is built only from key.remoteJidAlt on **1:1 LID chats** (evolution-db.ts:1609-1639). The account never has a 1:1 chat with itself, so this source essentially never holds the account's own LID. It is a fallback for other people.
3. **LID from readOwnLid** (:620; evolution-db.ts:701-722). This takes the newest fromMe group row whose key.participant or key.participantAlt ends in @lid.

Then completeness is decided:
- :629: if only the phone is known **and** the links read failed, the ids are incomplete and retried.
- :630: otherwise they are marked **complete**. That includes the case "links read fine, no own LID found".

Sources that exist but are **not** used:
- **Baileys creds.me.lid.** Baileys 7.2.3 keeps the account's own LID here (Types/Auth.d.ts, me?: Contact with lid).
  - Evolution stores creds in the "Session" table (creds text column, keyed by sessionId = instance id; use-multi-file-auth-state-prisma.ts).
  - That row holds the account's private keys. The documented read-only grants (docs/whatsapp.md) cover only "Message", "Instance" columns, "Chat" and "MessageUpdate". Reading "Session" would expose credentials, so it is not a good source.
- **POST /chat/lidMapping/{instance}** (Evolution fork, from #12, in 3.6.6).
  - Body { "pns": ["<owner phone jid>"] }. It answers { pns: { "<pn>": "<lid>" | null } } from Baileys' own per-instance signalRepository.lidMapping, and never from the shared IsOnWhatsapp table.
  - It is guarded like the other /chat routes and accepts the instance key.
  - Phone-number lookups need an open connection. For the account's own number the mapping should already be local.
- **GET /group/participants/{instance}?groupJid=…** This returns Baileys group metadata.
  - In a LID-addressed group each participant has id = LID and phoneNumber = phone JID. In a phone-addressed group it has id = phone and lid = LID (Baileys 7.2.3 groups.js, participant mapping).
  - Evolution passes the participant fields through and adds contact names (findParticipants, whatsapp.baileys.service.ts:5464).
  - The account is itself a participant, so its row pairs its phone with its LID.
  - mentions.ts already calls this endpoint (fetchParticipants, :388-440) and reads id, lid, phoneNumber and jid.
- **"IsOnWhatsapp"**: server-wide with no instanceId. Automata deliberately never uses it for links (evolution-db.ts:1576, CLAUDE.md).
- **"Contact"**: holds no LID pairing (evolution-db.ts:1577).

The "[names] … group read resolved none of N identities" log (mentions.ts:297) is only about display names for senders. It plays no part in mention triggering.

## 3. Why the 23:35 MYT mention failed

Evidence relayed by the host operator: A member's message <msg-id> at 23:35:13 had mentioned ["<own-lid>@lid"]. The account's own fromMe group rows (for example the bot's 22:45:27 post) have key.participant and key.participantAlt both empty.

1. **The own rows have no participant because the bot sends through the API.**
   - Baileys builds the key of a message it sends itself as { remoteJid, fromMe, id }, with no participant (Baileys 7.2.3 messages.js ~:762-768; participant sits on the message, not the key).
   - Evolution stores key "exactly as it comes from Baileys" (prepareMessage).
   - So readOwnLid (evolution-db.ts:708-717) finds no row and returns undefined. This holds for any account whose group posts all come from the API or a bot.
2. **The links fallback can't supply the own LID** (section 2, item 2). If there is no 1:1 "message yourself" chat stored under the own LID, lidOf.get(own phone) is empty.
3. **The ids are then marked complete with only the phone.** The links read succeeds (available: true) but has no own LID, and readOwnLid returns nothing, so jids.size === 1. Control reaches message-webhooks.ts:630, which marks the ids complete and caches that for 10 min (OWN_IDS_TTL_MS, :514).
4. **Enqueue drops the mention silently.**
   - messageTriggers (core:329-338) finds no wake word ("@<own-lid> test check tagging working or not") and no own id equal to the mentioned LID.
   - mentionUndecided (core:357-363) returns false because own.complete is true.
   - So no hint is inserted (message-webhooks.ts:747-750). There is no event row and no log.
5. Even if a row had been queued, the delivery re-check (triggersAmong, :1002-1013) would use the same complete, phone-only set and drop it.

This matches the earlier analysis in webhook-live-test-20261217.md §4. It is now confirmed as the mechanism, and the reason the fromMe rows are empty is the API-send key shape.

Not verified directly: I had no the test host access, so I could not read the own-id cache or confirm that the links held no own LID. A read-only check the host operator could relay:

~~~sql
-- Evolution DB: own fromMe group rows, and any 1:1 row stored under the own LID
SELECT key->>'participant', key->>'participantAlt', key->>'remoteJid', count(*)
FROM "Message" WHERE key->>'fromMe' = 'true' GROUP BY 1,2,3 ORDER BY 4 DESC LIMIT 20;
SELECT key->>'remoteJid', key->>'remoteJidAlt', count(*) FROM "Message"
WHERE key->>'remoteJid' = '<own-lid>@lid' GROUP BY 1,2;
~~~

## 4. Proposed fix (fork)

**Goal:** learn the account's own LID from a source that exists even when the account never posts in a group from its phone. Never treat "phone only" as complete.

**Recommended: ask Evolution's lidMapping for the own LID, and stop marking ids complete without a LID.**

Sketch, in readOwnIds (message-webhooks.ts):

~~~diff
   const links = await lidLinks(instance)
   const linked = links.lidOf.get(phone)
   if (linked) jids.add(bareJid(linked))
+  if (jids.size === 1) {
+    // Baileys' own mapping (Evolution fork: POST /chat/lidMapping), per instance.
+    try {
+      const mapped = await ownLidFromMapping(instance, phone, signal)   // new helper
+      if (mapped && LID_SHAPE.test(mapped)) jids.add(bareJid(mapped))
+    }
+    catch { /* older Evolution (404), disconnected (400), timeout: LID stays unknown */ }
+  }
   try {
     const lid = await readOwnLid(instance, signal)
     ...
   }
-  if (jids.size === 1 && !links.available) return keep({ complete: false, retry: true })
+  // Still no LID: "unknown", never "has none". Mentions by LID stay undecided and are retried.
+  if (jids.size === 1) return keep({ complete: false, retry: true })
   return keep({ complete: true, retry: false })
~~~

The new helper:

~~~ts
async function ownLidFromMapping(instance, phone, signal) {
  const creds = credentialsForInstance(instance)          // instance key, never the global key
  if (!creds) return undefined
  const res = await createEvolutionClient(creds)(
    '/chat/lidMapping/' + encodeURIComponent(instance.name),
    { method: 'POST', body: { pns: [phone] }, timeout: 2_000, signal })
  const lid = res?.pns?.[phone]
  return typeof lid === 'string' ? bareJid(lid) : undefined
}
~~~

Keep the existing order: mapping first, then readOwnLid as a fallback for Evolution servers without the route. Cache a found LID for the normal 10 min. Cache "no LID" with complete: false and the 60 s retry, the same as unreadable links today.

**Optional second source:** if lidMapping answers null, look up GET /group/participants for the group the mention came from, and take the LID of the participant whose phoneNumber (or id) equals the own phone JID. This needs the chat JID passed into the own-id lookup, so it is a bigger change. Keep it as a fallback only if the mapping turns out not to know the own LID.

**Safety net on its own is not enough.** With :630 changed so "phone only" is incomplete, a LID mention is queued as undecided instead of being dropped. Delivery retries it (undecided throws, retryOrFail) and marks it failed after 6 attempts (core:52), so it would show up as a failed event with a reason, not vanish. But every mention of *someone else* by LID in such an account would also retry and fail. So change :630 only together with a source that actually finds the LID.

**Tests** (pnpm test:webhooks-db, apps/web/test/message-webhooks-db.test.mjs, next to (32)–(32g)):
1. Reproduce the test host: own fromMe group rows with empty participant and participantAlt, links available with no own LID, and the mapping shim returning the own LID. A mention of the own LID is queued and delivered. Today it queues nothing.
2. Mapping unavailable (404 or error), no own LID anywhere: a mention of a LID is queued undecided, not dropped. Assert the event ends failed after retries with a reason, or is delivered once the LID becomes known.
3. Mapping returns the own LID: a mention of another LID is still not queued.
4. Keep (32), (32a) and (32g) passing: the fromMe-row sources still work.
5. Live check on the test host after a deploy that Chong approves:
   - Ask the host operator to call POST /chat/lidMapping/<instance> with {"pns":["<own phone jid>"]} from inside the compose network, using the instance key and without printing it. Confirm it returns <own-lid>@lid. This is the one fact the fix depends on, and it is unverified.
   - Then send an @mention without the wake word and check for an event row with status delivered and a 200 attempt.

**Risks:**
- lidMapping exists only on the Evolution fork. Stock Evolution 2.3.7 would answer 404, which the helper treats as "unknown".
- It needs the instance's session loaded. A disconnected instance may answer 400.
- It adds one HTTP call per connection per cache period (10 min when found, 60 s when not).
- Leaving ids incomplete means more delivery-time re-reads for LID mentions that turn out to be someone else. That is bounded by the 6 attempts.
- Don't read "Session".creds. It holds private keys.
- Don't use "IsOnWhatsapp", which is shared across tenants.
- A wrong LID would make mentions of someone else wake the bot. Accept only a @lid-shaped answer, and only for the account's own phone JID.

**Upstream or fork:** the bug is in fork-only code (message-webhooks.ts, readOwnLid), so the fix belongs in the fork's #381 branch. The approach relies on the Evolution fork's lidMapping route, which upstream #117 plans to adopt. If the webhook feature is later proposed upstream, the fix should go with it. Nothing should be opened upstream without Chong's approval.

**Workaround without code, unverified:** if the linked phone itself posts a message in a LID group, that fromMe row may carry the participant, and readOwnLid would then find the LID. Whether phone-sent group echoes store the participant on the test host is unknown. It is also fragile, because the newest own row wins.
