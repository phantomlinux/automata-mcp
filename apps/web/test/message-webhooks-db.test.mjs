// DB-backed checks for outbound message webhooks (#381): the claim, lease and
// fence, coalescing, the secret requirement, the live read and chat admission,
// the caps and rates — against a real Postgres, through the REAL
// server/utils/message-webhooks.ts.
//
//   TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5432/postgres pnpm test:webhooks-db
//
// TEST_DATABASE_URL = a postgres URL whose role may create and drop databases.
// The suite creates its own `automata_test_<pid>` database, applies the app's
// real migrations (app-db.ts' appDb(), pointed at it), creates a minimal
// `public."Message"` for the live read, and drops the database at the end.
// Unset = every test is skipped (green without a database).
//
// What is real and what is doubled: test/support/nuxt-shim.mjs (header).
// Deliveries go to a local HTTP receiver on 127.0.0.1.

import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { randomBytes, randomUUID } from 'node:crypto'

const BASE_URL = process.env.TEST_DATABASE_URL
const SKIP = BASE_URL ? false : 'TEST_DATABASE_URL is not set (a postgres URL whose role may create databases)'
const dbTest = (name, fn) => test(name, { skip: SKIP }, fn)

const HINT_KEYS = ['chatJid', 'connectionId', 'count', 'eventId', 'hint', 'since', 'timestamp', 'type', 'until']
const PHONE = '5511999990001@s.whatsapp.net'
const LID = '123456789012345@lid'

let admin, dbName, shim, mods, mw, core, sql, receiver

before(async () => {
  if (SKIP) return
  const postgres = (await import('postgres')).default
  dbName = `automata_test_${process.pid}`
  admin = postgres(BASE_URL, { max: 1, onnotice: () => {} })
  await admin.unsafe(`DROP DATABASE IF EXISTS ${dbName}`)
  await admin.unsafe(`CREATE DATABASE ${dbName}`)
  const url = new URL(BASE_URL)
  url.pathname = `/${dbName}`

  shim = await import('./support/nuxt-shim.mjs')
  shim.config.databaseUrl = url.href
  shim.config.evolutionDatabaseUrl = url.href
  mods = await shim.loadServer()
  mw = mods['message-webhooks']
  core = mods['message-webhook-core']
  // The app's own pool: migrates the fresh database with APP_MIGRATIONS.
  sql = await mods['app-db'].appDb()
  // Evolution's tables, only the columns the webhook reads touch:
  // readChatMessagesSince and readOwnLid ("Message"),
  // readInstanceRecord ("Instance", for the account's own number).
  await sql.unsafe(`
    CREATE TABLE public."Message" (
      id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
      "instanceId" text NOT NULL,
      key jsonb NOT NULL,
      "messageTimestamp" integer NOT NULL,
      message jsonb NOT NULL DEFAULT '{}'::jsonb,
      "contextInfo" jsonb
    )`)
  await sql.unsafe(`
    CREATE TABLE public."Instance" (
      id text PRIMARY KEY,
      "connectionStatus" text,
      "ownerJid" text,
      "profileName" text,
      "profilePicUrl" text,
      number text,
      "disconnectionAt" timestamp
    )`)
  receiver = await startReceiver()
})

after(async () => {
  if (SKIP) return
  mw?.stopMessageWebhookWorker()
  if (receiver) {
    receiver.server.closeAllConnections()
    await new Promise(resolve => receiver.server.close(resolve))
  }
  await mods?.['pg-pool'].closeKeyedPool('evo:default').catch(() => {})
  await mods?.['pg-pool'].closeKeyedPool('evo:default:status').catch(() => {})
  await sql?.end({ timeout: 5 })
  await admin.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`)
  await admin.end({ timeout: 5 })
})

beforeEach(async () => {
  if (SKIP) return
  // Every test starts from a queue holding nothing claimable, the default
  // config, no overrides, no links, a receiver answering 200.
  await sql`UPDATE app.message_webhook_events SET status = 'dropped', lease_until = NULL, lease_owner = NULL
            WHERE status IN ('pending', 'delivering')`
  Object.assign(shim.config, {
    webhookSecret: 'test-webhook-secret', allowPrivateTargets: true,
    messageWebhooksPerOrg: '', messageWebhooksPerConnection: '', messageWebhookConnectionRatePerMinute: '',
  })
  shim.config.evolutionDatabaseUrl = shim.config.databaseUrl
  for (const name of Object.keys(shim.override)) delete shim.override[name]
  shim.links.current = shim.NO_LINKS
  receiver.requests.length = 0
  receiver.status = 200
})

// ── receiver ───────────────────────────────────────────────────────────────

async function startReceiver() {
  const r = { requests: [], status: 200, server: undefined, url: '' }
  r.server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      r.requests.push({ headers: req.headers, body })
      res.statusCode = typeof r.status === 'function' ? r.status(r.requests.length) : r.status
      res.end('ok')
    })
  })
  await new Promise(resolve => r.server.listen(0, '127.0.0.1', resolve))
  r.url = `http://127.0.0.1:${r.server.address().port}/hook`
  return r
}

/** Signature, auth header, exact body keys; returns the parsed body. */
function assertSignedHint(request, signingSecret) {
  const h = request.headers
  assert.ok(core.verifyWebhook(signingSecret, {
    id: h['webhook-id'], timestamp: h['webhook-timestamp'], signature: h['webhook-signature'],
  }, request.body, Math.floor(Date.now() / 1000)), 'signature verifies with the signing secret')
  assert.equal(h.authorization, 'Bearer receiver-credential')
  const body = JSON.parse(request.body)
  assert.deepEqual(Object.keys(body).sort(), HINT_KEYS)
  assert.equal(body.eventId, h['webhook-id'])
  return body
}

// ── fixtures ───────────────────────────────────────────────────────────────

async function newOrg() {
  const [user] = await sql`
    INSERT INTO app.users (email, password_hash) VALUES (${`u-${randomUUID()}@example.test`}, 'scrypt$test') RETURNING id`
  const [org] = await sql`INSERT INTO app.organizations (name) VALUES ('Test org') RETURNING id`
  await sql`INSERT INTO app.memberships (org, user_id, role) VALUES (${org.id}, ${user.id}, 'admin')`
  return { user, org }
}

async function newInstance(f) {
  const [instance] = await sql`
    INSERT INTO app.instances (org, created_by, kind, name, instance_id, api_key, base_url)
    VALUES (${f.org.id}, ${f.user.id}, 'whatsapp', ${`wa-${randomUUID()}`}, ${`evo-${randomUUID()}`},
            'instance-key', 'http://evolution.invalid')
    RETURNING *`
  return instance
}

async function newToken(f, instance, over = {}) {
  const [token] = await sql`
    INSERT INTO app.mcp_tokens ${sql({
      assigned_to: f.user.id, created_by: f.user.id, instance: instance.id,
      token_hash: randomBytes(32).toString('hex'), ...over,
    })}
    RETURNING *`
  return token
}

/** Org + connection + token + an enabled webhook to the receiver: woken by "mata" (the default), spaced 10 s (the shortest), unless told otherwise. */
async function setup({ token: tokenOver = {}, webhook: webhookOver = {} } = {}) {
  const f = await newOrg()
  const instance = await newInstance(f)
  const token = await newToken(f, instance, tokenOver)
  const { signingSecret } = await mw.upsertMessageWebhook(token, {
    url: receiver.url, authHeader: { name: 'Authorization', value: 'Bearer receiver-credential' },
    minIntervalSeconds: 10, ...webhookOver,
  }, f.user.id)
  return { ...f, instance, token, signingSecret }
}

/** A received message in Evolution's table, `ageSec` before now; it calls the bot unless `message` says otherwise. */
async function addMessage(instance, jid, { ageSec = 5, fromMe = false, id = randomUUID(), message = { conversation: 'mata' }, contextInfo = null, participant, participantAlt } = {}) {
  const key = {
    remoteJid: jid, fromMe, id,
    ...(participant ? { participant } : {}), ...(participantAlt ? { participantAlt } : {}),
  }
  await sql`
    INSERT INTO public."Message" ("instanceId", key, "messageTimestamp", message, "contextInfo")
    VALUES (${instance.instance_id}, ${sql.json(key)},
            ${Math.floor(Date.now() / 1000) - ageSec}, ${sql.json(message)}, ${contextInfo === null ? null : sql.json(contextInfo)})`
}

/**
 * `count` received messages in `chatJid`, `ageSec` old, as the route hands
 * them to enqueue (extractMessageItems' shape); they call the bot unless `text`
 * or `mentioned` says otherwise. An array; `enqueue` flattens.
 */
function hint(chatJid, { ageSec = 5, count = 1, fromMe = false, mentioned = [], text = mentioned.length ? undefined : 'mata', id } = {}) {
  const at = Date.now() - ageSec * 1000
  return Array.from({ length: count }, (_, n) => ({
    chatJid, at, fromMe, mentioned,
    id: id ?? `MSG-${randomUUID()}-${n}`,
    ...(text !== undefined ? { text } : {}),
  }))
}

/** enqueueMessageHints over `hint()` groups. */
const enqueue = (instanceName, groups) => mw.enqueueMessageHints(instanceName, groups.flat())

async function eventsOf(token) {
  return await sql`SELECT * FROM app.message_webhook_events WHERE webhook = ${token.id} ORDER BY created, id`
}

async function rowOf(id) {
  const [row] = await sql`SELECT * FROM app.message_webhook_events WHERE id = ${id}`
  return row
}

/**
 * Make the token's pending rows due now (instead of waiting out the debounce),
 * and age its notices' first claims past any minimum interval — as if the
 * wait had passed, so the claim's interval gate (0035) lets them through.
 */
async function makeDue(token, id) {
  await sql`UPDATE app.message_webhook_events SET due_at = now() - interval '1 second'
            WHERE webhook = ${token.id} AND status = 'pending' AND (${id ?? null}::uuid IS NULL OR id = ${id ?? null}::uuid)`
  await sql`UPDATE app.message_webhook_events SET first_claimed_at = first_claimed_at - interval '2 days'
            WHERE webhook = ${token.id} AND first_claimed_at IS NOT NULL`
}

/** Enqueue one hint for `jid` (with its message in the DB), make it due, claim it. */
async function claimedEvent(s, jid = PHONE) {
  await addMessage(s.instance, jid)
  assert.equal(await enqueue(s.instance.name, [hint(jid)]), 1)
  await makeDue(s.token)
  const claimed = await mw.claimMessageWebhookEvents(10)
  assert.equal(claimed.length, 1)
  return claimed[0]
}

const deadline = () => AbortSignal.timeout(10_000)

async function rejectsWith(promise, statusCode, pattern) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.statusCode, statusCode, error.message)
    if (pattern) assert.match(error.statusMessage ?? error.message, pattern)
    return true
  })
}

// ── claim, lease, fence (H1) ───────────────────────────────────────────────

dbTest('(1) two concurrent claims over 30 due rows never return the same row', async () => {
  const s = await setup()
  await sql`
    INSERT INTO app.message_webhook_events (webhook, chat_jid, first_message_at, last_message_at, due_at)
    SELECT ${s.token.id}, '55119000' || lpad(n::text, 5, '0') || '@s.whatsapp.net', now(), now(), now() - interval '1 second'
    FROM generate_series(1, 30) n`
  const [a, b] = await Promise.all([mw.claimMessageWebhookEvents(20), mw.claimMessageWebhookEvents(20)])
  const ids = [...a, ...b].map(e => e.id)
  assert.equal(new Set(ids).size, ids.length, 'no row claimed twice')
  assert.equal(ids.length, 30, 'both claims together took every due row (20 + 10 under the 30/min budget)')
})

dbTest('(2) each claimed row has its own lease owner and attempts + 1', async () => {
  const s = await setup()
  await sql`
    INSERT INTO app.message_webhook_events (webhook, chat_jid, first_message_at, last_message_at, due_at)
    SELECT ${s.token.id}, '55119100' || lpad(n::text, 5, '0') || '@s.whatsapp.net', now(), now(), now() - interval '1 second'
    FROM generate_series(1, 5) n`
  const claimed = await mw.claimMessageWebhookEvents(10)
  assert.equal(claimed.length, 5)
  assert.equal(new Set(claimed.map(e => e.lease_owner)).size, 5, 'distinct owners')
  for (const e of claimed) {
    assert.match(e.lease_owner, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    assert.equal(e.attempts, 1)
    assert.equal(e.status, 'delivering')
    assert.ok(Date.parse(e.lease_until) > Date.now())
  }
})

dbTest('(3) a lapsed lease is reclaimed by a new owner; the first claim\'s closing write lands nowhere', async () => {
  const s = await setup()
  const first = await claimedEvent(s)
  await sql`UPDATE app.message_webhook_events SET lease_until = now() - interval '1 second' WHERE id = ${first.id}`
  const [second] = await mw.claimMessageWebhookEvents(10)
  assert.equal(second.id, first.id)
  assert.notEqual(second.lease_owner, first.lease_owner)
  assert.equal(second.attempts, first.attempts + 1)

  // Turned off: deliverEvent closes the row with finish('dropped'), fenced.
  await sql`UPDATE app.message_webhooks SET enabled = false WHERE token_id = ${s.token.id}`
  await mw.deliverEvent(first, deadline())
  let row = await rowOf(first.id)
  assert.equal(row.status, 'delivering', 'the stale claim wrote nothing')
  assert.equal(row.lease_owner, second.lease_owner)

  await mw.deliverEvent(second, deadline())
  row = await rowOf(first.id)
  assert.equal(row.status, 'dropped')
  assert.equal(row.last_error, 'the webhook is turned off')
  assert.equal(receiver.requests.length, 0)
})

dbTest('(4) an already-aborted signal sends nothing and leaves the row retryable', async () => {
  const s = await setup()
  const e = await claimedEvent(s)
  await mw.deliverEvent(e, AbortSignal.abort())
  assert.equal(receiver.requests.length, 0)
  const row = await rowOf(e.id)
  assert.equal(row.status, 'pending')
  assert.equal(row.attempts, 1)
  assert.ok(Date.parse(row.due_at) > Date.now(), 'backed off')
  assert.match(row.last_error, /deadline, nothing sent/)
})

dbTest('(5) a token revoked after the claim: no POST, row dropped', async () => {
  const s = await setup()
  const e = await claimedEvent(s)
  await sql`UPDATE app.mcp_tokens SET revoked = true WHERE id = ${s.token.id}`
  await mw.deliverEvent(e, deadline())
  assert.equal(receiver.requests.length, 0)
  const row = await rowOf(e.id)
  assert.equal(row.status, 'dropped')
  assert.match(row.last_error, /no longer authorizes/)
})

dbTest('(6) a lease that lapsed before the dial: the fence stops the POST', async () => {
  const s = await setup()
  const e = await claimedEvent(s)
  await sql`UPDATE app.message_webhook_events SET lease_until = now() - interval '1 second' WHERE id = ${e.id}`
  await mw.deliverEvent(e, deadline())
  assert.equal(receiver.requests.length, 0)
  const row = await rowOf(e.id)
  assert.equal(row.status, 'delivering', 'nothing written: left for the next claim')
  assert.equal(row.lease_owner, e.lease_owner)
})

dbTest('(7) a guard resolution that never settles is cut at the deadline: no POST, retryable', async () => {
  const s = await setup()
  const e = await claimedEvent(s)
  shim.override.assertPublicUrl = () => new Promise(() => {})
  const started = Date.now()
  await mw.deliverEvent(e, AbortSignal.timeout(150))
  assert.ok(Date.now() - started < 5_000)
  assert.equal(receiver.requests.length, 0)
  const row = await rowOf(e.id)
  assert.equal(row.status, 'pending')
  assert.match(row.last_error, /deadline, nothing sent/)
})

// ── no folding into a claimed row (M1) ─────────────────────────────────────

dbTest('(8) a message while a row is delivering starts a new pending row', async () => {
  const s = await setup()
  const e = await claimedEvent(s)
  assert.equal(await enqueue(s.instance.name, [hint(PHONE)]), 1)
  const rows = await eventsOf(s.token)
  assert.equal(rows.length, 2)
  const fresh = rows.find(r => r.id !== e.id)
  assert.equal(fresh.status, 'pending')
  assert.equal(fresh.attempts, 0)
  assert.equal((await rowOf(e.id)).message_count, 1, 'the delivering row is untouched')
})

dbTest('(9) a message while a row is retrying: new id, due no earlier than the retry', async () => {
  const s = await setup()
  receiver.status = 503
  const e = await claimedEvent(s)
  await mw.deliverEvent(e, deadline())
  const retrying = await rowOf(e.id)
  assert.equal(retrying.status, 'pending')
  assert.equal(retrying.attempts, 1)

  assert.equal(await enqueue(s.instance.name, [hint(PHONE)]), 1)
  const fresh = (await eventsOf(s.token)).find(r => r.id !== e.id)
  assert.ok(fresh, 'a second row')
  assert.equal(fresh.attempts, 0)
  assert.ok(Date.parse(fresh.due_at) >= Date.parse(retrying.due_at), 'not due before the retry')
})

dbTest('(10) two messages while pending and never claimed coalesce into one row', async () => {
  const s = await setup()
  await enqueue(s.instance.name, [hint(PHONE, { ageSec: 8 })])
  await enqueue(s.instance.name, [hint(PHONE, { ageSec: 3 })])
  const rows = await eventsOf(s.token)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].message_count, 2)
  assert.ok(Date.parse(rows[0].first_message_at) < Date.parse(rows[0].last_message_at))
})

dbTest('(11) a retry resends the same id and body; the later message gets its own id', async () => {
  const s = await setup()
  receiver.status = n => (n === 1 ? 503 : 200)
  await addMessage(s.instance, PHONE)
  await enqueue(s.instance.name, [hint(PHONE, { count: 2 })])
  await makeDue(s.token)
  assert.equal(await mw.runMessageWebhookWorker(), 1)
  const [first] = await eventsOf(s.token)
  assert.equal(first.status, 'pending')
  assert.equal(first.attempts, 1)

  await addMessage(s.instance, PHONE, { ageSec: 1 })
  await enqueue(s.instance.name, [hint(PHONE, { ageSec: 1 })])
  const later = (await eventsOf(s.token)).find(r => r.id !== first.id)
  await makeDue(s.token, first.id)
  assert.equal(await mw.runMessageWebhookWorker(), 1, 'only the retry is due')
  assert.equal((await rowOf(first.id)).status, 'delivered')

  await makeDue(s.token, later.id)
  assert.equal(await mw.runMessageWebhookWorker(), 1)
  assert.equal(receiver.requests.length, 3)
  const [a1, a2, b] = receiver.requests.map(r => assertSignedHint(r, s.signingSecret))
  assert.equal(a1.eventId, first.id)
  assert.equal(a2.eventId, first.id, 'same webhook-id on attempt 2')
  assert.equal(receiver.requests[1].headers['webhook-id'], first.id)
  assert.equal(a2.since, a1.since)
  assert.equal(a2.count, 2)
  assert.equal(a1.count, 2)
  assert.equal(b.eventId, later.id)
  assert.notEqual(b.eventId, first.id)
})

// ── NUXT_WEBHOOK_SECRET required (item 1) ──────────────────────────────────

dbTest('(12) without the secret: enabling is 409, saving it off is allowed', async () => {
  shim.config.webhookSecret = ''
  const f = await newOrg()
  const instance = await newInstance(f)
  const token = await newToken(f, instance)
  await rejectsWith(mw.upsertMessageWebhook(token, { url: receiver.url }, f.user.id), 409, /NUXT_WEBHOOK_SECRET/)
  await rejectsWith(mw.upsertMessageWebhook(token, { url: receiver.url, enabled: true }, f.user.id), 409)
  const { webhook } = await mw.upsertMessageWebhook(token, { url: receiver.url, enabled: false }, f.user.id)
  assert.equal(webhook.enabled, false)
})

dbTest('(13) without the secret the worker claims and sends nothing; rows stay pending', async () => {
  const s = await setup()
  await addMessage(s.instance, PHONE)
  await enqueue(s.instance.name, [hint(PHONE)])
  await makeDue(s.token)
  shim.config.webhookSecret = ''
  assert.equal(await mw.runMessageWebhookWorker(), 0)
  assert.equal(receiver.requests.length, 0)
  const [row] = await eventsOf(s.token)
  assert.equal(row.status, 'pending')
  assert.equal(row.attempts, 0)
})

dbTest('(14) (15) held rows: older than 24 h dropped, newer kept, delivered once the secret is set', async () => {
  const s = await setup()
  await addMessage(s.instance, PHONE)
  await sql`
    INSERT INTO app.message_webhook_events (webhook, chat_jid, first_message_at, last_message_at, due_at, created)
    VALUES (${s.token.id}, '5511999990002@s.whatsapp.net', now() - interval '25 hours', now() - interval '25 hours',
            now() - interval '25 hours', now() - interval '25 hours')`
  await enqueue(s.instance.name, [hint(PHONE)])
  await makeDue(s.token)

  shim.config.webhookSecret = ''
  mw.resetHeldExpiryThrottleForTests()
  assert.equal(await mw.runMessageWebhookWorker(), 0)
  const rows = await eventsOf(s.token)
  const old = rows.find(r => r.chat_jid !== PHONE)
  const held = rows.find(r => r.chat_jid === PHONE)
  assert.equal(old.status, 'dropped')
  assert.equal(old.last_error, 'held 24 h without NUXT_WEBHOOK_SECRET')
  assert.equal(held.status, 'pending')
  assert.equal(receiver.requests.length, 0)

  // Throttled: a second pass within the minute does nothing more.
  assert.equal(await mw.expireHeldMessageWebhookEvents(), 0)

  shim.config.webhookSecret = 'test-webhook-secret'
  assert.equal(await mw.runMessageWebhookWorker(), 1)
  assert.equal((await rowOf(held.id)).status, 'delivered')
  assert.equal(receiver.requests.length, 1)
  assertSignedHint(receiver.requests[0], s.signingSecret)
})

dbTest('(16) without the secret enqueue queues nothing', async () => {
  const s = await setup()
  shim.config.webhookSecret = ''
  assert.equal(await enqueue(s.instance.name, [hint(PHONE)]), 0)
  assert.equal((await eventsOf(s.token)).length, 0)
})

// ── live read and chat admission (M2, M4) ──────────────────────────────────

dbTest('(17) live read: confirmed → delivered; none → dropped; read error → retry; no message DB → dropped', async () => {
  const s = await setup()
  // Confirmed.
  const e1 = await claimedEvent(s)
  await mw.deliverEvent(e1, deadline())
  assert.equal((await rowOf(e1.id)).status, 'delivered')
  assert.equal(receiver.requests.length, 1)
  const body = assertSignedHint(receiver.requests[0], s.signingSecret)
  assert.equal(body.chatJid, PHONE)
  assert.equal(body.connectionId, s.instance.id)
  assert.equal(body.type, 'whatsapp.messages.new')

  // No call in the chat since (only chatter, and an old call).
  const other = '5511999990003@s.whatsapp.net'
  await addMessage(s.instance, other, { ageSec: 3600 })
  await addMessage(s.instance, other, { ageSec: 1, message: { conversation: 'hello' } })
  await enqueue(s.instance.name, [hint(other)])
  await makeDue(s.token)
  const [e2] = await mw.claimMessageWebhookEvents(10)
  await mw.deliverEvent(e2, deadline())
  let row = await rowOf(e2.id)
  assert.equal(row.status, 'dropped')
  assert.match(row.last_error, /hint not confirmed/)
  assert.equal(receiver.requests.length, 1, 'no POST')

  // The read fails: retried with back-off.
  const third = '5511999990004@s.whatsapp.net'
  await enqueue(s.instance.name, [hint(third)])
  await makeDue(s.token)
  const [e3] = await mw.claimMessageWebhookEvents(10)
  await sql`ALTER TABLE public."Message" RENAME TO "MessageAway"`
  try {
    await mw.deliverEvent(e3, deadline())
  }
  finally {
    await sql`ALTER TABLE public."MessageAway" RENAME TO "Message"`
  }
  row = await rowOf(e3.id)
  assert.equal(row.status, 'pending')
  assert.equal(row.attempts, 1)
  assert.ok(Date.parse(row.due_at) > Date.now() + 5_000)
  assert.match(row.last_error, /message database unavailable/)

  // No message database at all: dropped.
  shim.config.evolutionDatabaseUrl = ''
  await makeDue(s.token, e3.id)
  const [e4] = await mw.claimMessageWebhookEvents(10)
  assert.equal(e4.id, e3.id)
  await mw.deliverEvent(e4, deadline())
  row = await rowOf(e3.id)
  assert.equal(row.status, 'dropped')
  assert.equal(row.last_error, 'message database not available')
  assert.equal(receiver.requests.length, 1)
})

dbTest('(18) the body carries the stored strict chat id; an odd stored id is dropped without POST', async () => {
  const s = await setup()
  const e = await claimedEvent(s, LID)
  await mw.deliverEvent(e, deadline())
  assert.equal(assertSignedHint(receiver.requests[0], s.signingSecret).chatJid, LID)

  const odd = 'not-a-number@s.whatsapp.net'
  await addMessage(s.instance, odd)
  await sql`
    INSERT INTO app.message_webhook_events (webhook, chat_jid, first_message_at, last_message_at, due_at)
    VALUES (${s.token.id}, ${odd}, now() - interval '5 seconds', now(), now() - interval '1 second')`
  const [claimed] = await mw.claimMessageWebhookEvents(10)
  await mw.deliverEvent(claimed, deadline())
  const row = await rowOf(claimed.id)
  assert.equal(row.status, 'dropped')
  assert.equal(row.last_error, 'the chat id is not a strict WhatsApp chat id')
  assert.equal(receiver.requests.length, 1)
})

dbTest('(19) allowlist holds the phone id, the event is its linked LID → delivered under the LID; unlinked → dropped', async () => {
  const s = await setup({ webhook: { chatAllowlist: [PHONE] } })
  shim.links.current = { pnOf: new Map([[LID, PHONE]]), lidOf: new Map([[PHONE, LID]]), unlinkedLids: 0, available: true }
  const e = await claimedEvent(s, LID)
  await mw.deliverEvent(e, deadline())
  assert.equal((await rowOf(e.id)).status, 'delivered')
  assert.equal(assertSignedHint(receiver.requests[0], s.signingSecret).chatJid, LID)

  shim.links.current = shim.NO_LINKS
  const lid2 = '223456789012345@lid'
  const e2 = await claimedEvent(s, lid2)
  await mw.deliverEvent(e2, deadline())
  const row = await rowOf(e2.id)
  assert.equal(row.status, 'dropped')
  assert.equal(row.last_error, 'the chat is not on the webhook\'s list')
  assert.equal(receiver.requests.length, 1)

  // Links unreadable: retried, never dropped as "not linked".
  shim.links.current = { ...shim.NO_LINKS, available: false }
  const lid3 = '323456789012345@lid'
  const e3 = await claimedEvent(s, lid3)
  await mw.deliverEvent(e3, deadline())
  assert.equal((await rowOf(e3.id)).status, 'pending')
})

dbTest('(20) token scoped to the phone id only, event on its linked LID → dropped, partner-only', async () => {
  const s = await setup({ token: { all_chats: false, chat_jids: sql.json([PHONE]) } })
  shim.links.current = { pnOf: new Map([[LID, PHONE]]), lidOf: new Map([[PHONE, LID]]), unlinkedLids: 0, available: true }
  const e = await claimedEvent(s, LID)
  await mw.deliverEvent(e, deadline())
  assert.equal(receiver.requests.length, 0)
  const row = await rowOf(e.id)
  assert.equal(row.status, 'dropped')
  assert.match(row.last_error, /its linked id is in scope/)
})

// ── caps and rates (M3, item 2) ────────────────────────────────────────────

dbTest('(21) org cap: the 11th webhook is 422, updating one at the cap is fine, concurrent creates at 9 → one wins', async () => {
  shim.config.messageWebhooksPerOrg = '10'
  const f = await newOrg()
  const instance = await newInstance(f)
  const tokens = []
  for (let i = 0; i < 11; i++) tokens.push(await newToken(f, instance))
  // Created off, so the per-connection enabled cap stays out of it.
  for (const token of tokens.slice(0, 10)) await mw.upsertMessageWebhook(token, { url: receiver.url, enabled: false }, f.user.id)
  await rejectsWith(mw.upsertMessageWebhook(tokens[10], { url: receiver.url, enabled: false }, f.user.id), 422, /limit/)
  const [{ n }] = await sql`SELECT count(*)::integer AS n FROM app.message_webhooks WHERE instance = ${instance.id}`
  assert.equal(n, 10, 'nothing inserted')
  await mw.upsertMessageWebhook(tokens[0], { url: `${receiver.url}?changed`, enabled: false }, f.user.id)

  const g = await newOrg()
  const gi = await newInstance(g)
  const gt = []
  for (let i = 0; i < 11; i++) gt.push(await newToken(g, gi))
  for (const token of gt.slice(0, 9)) await mw.upsertMessageWebhook(token, { url: receiver.url, enabled: false }, g.user.id)
  const results = await Promise.allSettled(gt.slice(9).map(token =>
    mw.upsertMessageWebhook(token, { url: receiver.url, enabled: false }, g.user.id)))
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
  const refused = results.filter(r => r.status === 'rejected')
  assert.equal(refused.length, 1)
  assert.equal(refused[0].reason.statusCode, 422)

  // 0 = no cap.
  shim.config.messageWebhooksPerOrg = '0'
  await mw.upsertMessageWebhook(tokens[10], { url: receiver.url, enabled: false }, f.user.id)
})

dbTest('(22) per-connection enabled cap: 4th on is 422, off is fine, dead tokens hold no slot', async () => {
  shim.config.messageWebhooksPerConnection = '3'
  const f = await newOrg()
  const instance = await newInstance(f)
  const t = []
  for (let i = 0; i < 6; i++) t.push(await newToken(f, instance))
  for (const token of t.slice(0, 3)) await mw.upsertMessageWebhook(token, { url: receiver.url }, f.user.id)
  await rejectsWith(mw.upsertMessageWebhook(t[3], { url: receiver.url }, f.user.id), 422, /turned on/)
  await mw.upsertMessageWebhook(t[3], { url: receiver.url, enabled: false }, f.user.id)
  await rejectsWith(mw.upsertMessageWebhook(t[3], { url: receiver.url, enabled: true }, f.user.id), 422, /turned on/)
  await mw.upsertMessageWebhook(t[0], { url: receiver.url, enabled: false }, f.user.id)
  await mw.upsertMessageWebhook(t[3], { url: receiver.url, enabled: true }, f.user.id)

  // On now: t1, t2, t3. Revoke one, expire another: two free slots.
  await sql`UPDATE app.mcp_tokens SET revoked = true WHERE id = ${t[1].id}`
  await sql`UPDATE app.mcp_tokens SET expires_at = now() - interval '1 minute' WHERE id = ${t[2].id}`
  await mw.upsertMessageWebhook(t[4], { url: receiver.url }, f.user.id)
  await mw.upsertMessageWebhook(t[5], { url: receiver.url }, f.user.id)
})

dbTest('(23) per-connection rate: two webhooks, 40 due rows → at most 30 POSTs in the minute, rest untouched', async () => {
  const f = await newOrg()
  const instance = await newInstance(f)
  const tokens = [await newToken(f, instance), await newToken(f, instance)]
  for (const token of tokens) await mw.upsertMessageWebhook(token, { url: receiver.url }, f.user.id)
  const now = Math.floor(Date.now() / 1000)
  await sql`
    INSERT INTO public."Message" ("instanceId", key, "messageTimestamp", message)
    SELECT ${instance.instance_id}, jsonb_build_object('remoteJid', '55119200' || lpad(n::text, 5, '0') || '@s.whatsapp.net', 'fromMe', false, 'id', n::text), ${now}, '{"conversation": "mata"}'::jsonb
    FROM generate_series(1, 20) n`
  for (const token of tokens) {
    await sql`
      INSERT INTO app.message_webhook_events (webhook, chat_jid, first_message_at, last_message_at, due_at)
      SELECT ${token.id}, '55119200' || lpad(n::text, 5, '0') || '@s.whatsapp.net', now() - interval '5 seconds', now(), now() - interval '1 second'
      FROM generate_series(1, 20) n`
  }
  let passes = 0
  while (await mw.runMessageWebhookWorker(8) > 0) passes++
  assert.ok(passes >= 4, 'several passes')
  assert.equal(receiver.requests.length, 30, 'the connection\'s 30/min')
  const rows = await sql`
    SELECT webhook, status, attempts FROM app.message_webhook_events WHERE webhook IN ${sql(tokens.map(t => t.id))}`
  for (const token of tokens) {
    assert.ok(rows.filter(r => r.webhook === token.id && r.status === 'delivered').length <= 30)
  }
  const rest = rows.filter(r => r.status !== 'delivered')
  assert.equal(rest.length, 10)
  for (const r of rest) {
    assert.equal(r.status, 'pending')
    assert.equal(r.attempts, 0)
  }
})

dbTest('(23a) a configured per-connection rate: notices beyond it wait, and go out once it is raised', async () => {
  const s = await setup()
  const chats = Array.from({ length: 5 }, (_, n) => `55119300000${n}@s.whatsapp.net`)
  for (const jid of chats) {
    await addMessage(s.instance, jid)
    await enqueue(s.instance.name, [hint(jid)])
  }
  await makeDue(s.token)
  shim.config.messageWebhookConnectionRatePerMinute = '2'
  while (await mw.runMessageWebhookWorker() > 0);
  assert.equal(receiver.requests.length, 2)
  const waiting = (await eventsOf(s.token)).filter(r => r.status === 'pending')
  assert.equal(waiting.length, 3)
  assert.ok(waiting.every(r => r.attempts === 0), 'postponed at no attempt cost')

  shim.config.messageWebhookConnectionRatePerMinute = 'typo'
  while (await mw.runMessageWebhookWorker() > 0);
  assert.equal(receiver.requests.length, 5, 'unreadable = the default 30')
})

dbTest('(24) expired token: enabling is 422; turning off and deleting are allowed', async () => {
  const f = await newOrg()
  const instance = await newInstance(f)
  const expired = await newToken(f, instance, { expires_at: new Date(Date.now() - 60_000) })
  await rejectsWith(mw.upsertMessageWebhook(expired, { url: receiver.url }, f.user.id), 422, /expired/)

  const token = await newToken(f, instance)
  await mw.upsertMessageWebhook(token, { url: receiver.url }, f.user.id)
  const [lapsed] = await sql`UPDATE app.mcp_tokens SET expires_at = now() - interval '1 minute' WHERE id = ${token.id} RETURNING *`
  await rejectsWith(mw.upsertMessageWebhook(lapsed, { url: receiver.url, enabled: true }, f.user.id), 422, /expired/)
  const { webhook } = await mw.upsertMessageWebhook(lapsed, { url: receiver.url, enabled: false }, f.user.id)
  assert.equal(webhook.enabled, false)
  assert.equal(await mw.deleteMessageWebhook(lapsed.id), true)
})

// ── other ──────────────────────────────────────────────────────────────────

dbTest('(25) prune removes old finished rows only', async () => {
  const s = await setup()
  const insert = (status, age) => sql`
    INSERT INTO app.message_webhook_events (webhook, chat_jid, first_message_at, last_message_at, due_at, status, created)
    VALUES (${s.token.id}, ${`55119300${String(Math.floor(Math.random() * 1e5)).padStart(5, '0')}@s.whatsapp.net`},
            now(), now(), now() + interval '1 hour', ${status}, now() - ${age}::interval)
    RETURNING id`
  const [oldDelivered] = await insert('delivered', '8 days')
  const [oldFailed] = await insert('failed', '8 days')
  const [oldDropped] = await insert('dropped', '8 days')
  const [oldPending] = await insert('pending', '8 days')
  const [recent] = await insert('delivered', '1 day')
  assert.ok(await mw.pruneMessageWebhookEvents() >= 3)
  for (const gone of [oldDelivered, oldFailed, oldDropped]) assert.equal(await rowOf(gone.id), undefined)
  assert.ok(await rowOf(oldPending.id), 'not finished: kept')
  assert.ok(await rowOf(recent.id), 'recent: kept')
})

dbTest('(26) a new token_hash on the same row keeps delivering (rotation itself: test 36)', async () => {
  const s = await setup()
  await sql`UPDATE app.mcp_tokens SET token_hash = ${randomBytes(32).toString('hex')} WHERE id = ${s.token.id}`
  const e = await claimedEvent(s)
  await mw.deliverEvent(e, deadline())
  assert.equal((await rowOf(e.id)).status, 'delivered')
  assertSignedHint(receiver.requests[0], s.signingSecret)
})

// ── what wakes, minimum interval, rotation (0035) ───────────────────────────

const GROUP = '120363000000000001@g.us'
const OWN_PHONE = '5511900000099@s.whatsapp.net'
const OWN_LID = '111111111111111@lid'
const OTHER_LID = '222222222222222@lid'
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))

dbTest('(27) a new webhook\'s defaults: ["mata"], mentions on, 5 min; stored settings are kept', async () => {
  const f = await newOrg()
  const token = await newToken(f, await newInstance(f))
  await mw.upsertMessageWebhook(token, { url: receiver.url }, f.user.id)
  const row = await mw.getMessageWebhook(token.id)
  assert.deepEqual(row.wake_words, ['mata'])
  assert.equal(row.mentions_me, true)
  assert.equal(row.min_interval_seconds, 300)
  const view = mw.toPublicWebhook(row)
  assert.deepEqual([view.wakeWords, view.mentionsMe, view.minIntervalSeconds], [['mata'], true, 300])

  const s = await setup({ webhook: { wakeWords: [], minIntervalSeconds: 10 } })
  const { webhook } = await mw.upsertMessageWebhook(s.token, { url: receiver.url }, s.user.id)
  assert.deepEqual([webhook.wakeWords, webhook.minIntervalSeconds], [[], 10])
})

dbTest('(28) settings: [] stays empty; neither words nor mentions → 422; interval bounds', async () => {
  const s = await setup()
  const put = input => mw.upsertMessageWebhook(s.token, { url: receiver.url, ...input }, s.user.id)
  let { webhook } = await put({ wakeWords: ['Mata', ' Bot ', 'mata'] })
  assert.deepEqual(webhook.wakeWords, ['Mata', 'Bot'])
  ;({ webhook } = await put({ wakeWords: [] }))
  assert.deepEqual(webhook.wakeWords, [], 'removed: mentions only')
  ;({ webhook } = await put({}))
  assert.deepEqual(webhook.wakeWords, [], 'a save leaving words out keeps them (no refill)')
  await rejectsWith(put({ mentionsMe: false }), 422, /wake word/)
  await rejectsWith(put({ wakeWords: ['x'.repeat(41)] }), 422, /Wake words/)
  await rejectsWith(put({ wakeWords: Array.from({ length: 21 }, (_, i) => `w${i}`) }), 422, /at most 20/)
  await rejectsWith(put({ minIntervalSeconds: 9 }), 422, /Minimum interval/)
  await rejectsWith(put({ minIntervalSeconds: 86_401 }), 422, /Minimum interval/)
  ;({ webhook } = await put({ minIntervalSeconds: 900, wakeWords: ['mata'] }))
  assert.equal(webhook.minIntervalSeconds, 900)
})

dbTest('(28a) a wake word with an unpaired surrogate: 422, not a database error', async () => {
  const s = await setup()
  await rejectsWith(mw.upsertMessageWebhook(s.token, { url: receiver.url, wakeWords: ['mata\uD83D'] }, s.user.id), 422, /Wake words/)
})

dbTest('(28b) a message with an unpaired surrogate does not hold back the other chats in its upsert', async () => {
  const s = await setup({ webhook: { wakeWords: ['mata'] } })
  assert.equal(await enqueue(s.instance.name, [hint(PHONE, { text: 'broken \uD83D' }), hint(GROUP, { text: 'mata?' })]), 1)
  assert.deepEqual((await eventsOf(s.token)).map(r => r.chat_jid), [GROUP])
})

dbTest('(29) non-matching messages queue nothing; count = triggering messages', async () => {
  const s = await setup({ webhook: { wakeWords: ['mata'] } })
  assert.equal(await enqueue(s.instance.name, [hint(PHONE, { text: 'hello' }), hint(PHONE, { text: 'automata rocks' })]), 0)
  assert.equal((await eventsOf(s.token)).length, 0)
  assert.equal(await enqueue(s.instance.name, [
    hint(PHONE, { text: 'hi', count: 3 }), hint(PHONE, { text: 'Mata, help', count: 2 }),
  ]), 1)
  const [row] = await eventsOf(s.token)
  assert.equal(row.message_count, 2)
})

dbTest('(30) delivery confirms a triggering stored message, not just any message', async () => {
  const s = await setup({ webhook: { wakeWords: ['mata'] } })
  // Stored: a received message without the word only.
  await addMessage(s.instance, PHONE, { message: { conversation: 'plain' } })
  await enqueue(s.instance.name, [hint(PHONE, { text: 'mata?' })])
  await makeDue(s.token)
  const [e] = await mw.claimMessageWebhookEvents(10)
  await mw.deliverEvent(e, deadline())
  let row = await rowOf(e.id)
  assert.equal(row.status, 'dropped')
  assert.match(row.last_error, /no triggering message/)
  assert.equal(receiver.requests.length, 0)

  // The word in an image caption inside an ephemeral wrapper → delivered.
  await addMessage(s.instance, GROUP, {
    message: { ephemeralMessage: { message: { imageMessage: { caption: 'look, MATA' } } } },
    participant: OTHER_LID,
  })
  await enqueue(s.instance.name, [hint(GROUP, { text: 'look, MATA' })])
  await makeDue(s.token)
  const [g] = await mw.claimMessageWebhookEvents(10)
  await mw.deliverEvent(g, deadline())
  row = await rowOf(g.id)
  assert.equal(row.status, 'delivered')
  const body = assertSignedHint(receiver.requests[0], s.signingSecret)
  assert.equal(body.count, 1)
  assert.ok(!receiver.requests[0].body.includes('MATA'), 'no content in the payload')
})

/** `count` stored rows in `jid`, one per second from `fromAgeSec` ago; `row(n)` gives each one's addMessage options. */
async function addMessages(instance, jid, count, fromAgeSec, row) {
  for (let n = 0; n < count; n++) await addMessage(instance, jid, { ageSec: fromAgeSec - n, ...row(n) })
}

dbTest('(30a) the triggering message is found however many others the window holds before it', async () => {
  const s = await setup({ webhook: { wakeWords: ['mata'] } })
  await sql`INSERT INTO app.message_webhook_own_sends (instance, message_id)
            SELECT ${s.instance.id}, 'SENT-' || n FROM generate_series(0, 99) n`
  // The app's own replies naming the bot, reactions, one message stored many times over, plain talk.
  await addMessages(s.instance, PHONE, 100, 900, n => ({ fromMe: true, id: `SENT-${n}`, message: { conversation: 'Mata here' } }))
  await addMessages(s.instance, PHONE, 100, 800, () => ({ message: { reactionMessage: { text: 'mata' } } }))
  await addMessages(s.instance, PHONE, 100, 700, () => ({ id: 'SAME', message: { conversation: 'copy' } }))
  await addMessages(s.instance, PHONE, 250, 600, () => ({ ageSec: 600, message: { conversation: 'all in one second' } }))
  await addMessage(s.instance, PHONE, { ageSec: 5, message: { extendedTextMessage: { text: 'mata, summarise' } } })

  await enqueue(s.instance.name, [hint(PHONE, { text: 'mata', ageSec: 900 })])
  await makeDue(s.token)
  assert.equal(await mw.runMessageWebhookWorker(), 1)
  assert.equal((await eventsOf(s.token))[0].status, 'delivered')
})

dbTest('(30b) a long window without a trigger is still dropped', async () => {
  const s = await setup({ webhook: { wakeWords: ['mata'] } })
  await addMessages(s.instance, PHONE, 450, 900, () => ({ message: { conversation: 'plain' } }))
  await enqueue(s.instance.name, [hint(PHONE, { text: 'mata', ageSec: 900 })])
  await makeDue(s.token)
  await mw.runMessageWebhookWorker()
  const [row] = await eventsOf(s.token)
  assert.equal(row.status, 'dropped')
  assert.match(row.last_error, /no triggering message/)
})

dbTest('(30c) confirmation reads text and mentions wherever enqueue does, and never a quoted message', async () => {
  const cases = [
    [{ conversation: 'mata' }, 'delivered'],
    [{ messageContextInfo: { x: 1 }, conversation: 'mata' }, 'delivered'],
    [{ videoMessage: { caption: 'for mata', jpegThumbnail: 'AAAA' } }, 'delivered'],
    [{ ephemeralMessage: { message: { viewOnceMessageV2: { message: { imageMessage: { caption: 'mata' } } } } } }, 'delivered'],
    [{ stickerMessage: { contextInfo: { mentionedJid: [OWN_PHONE] } } }, 'delivered'],
    [{ extendedTextMessage: { text: 'ok', contextInfo: { quotedMessage: { conversation: 'mata' } } } }, 'dropped'],
    [{ documentMessage: { caption: 'mata', fileName: 'mata.pdf' } }, 'dropped'],
  ]
  for (const [message, expected] of cases) {
    const s = await setup({ webhook: { wakeWords: ['mata'] } })
    await sql`INSERT INTO public."Instance" (id, "connectionStatus", "ownerJid") VALUES (${s.instance.instance_id}, 'open', ${OWN_PHONE})`
    await addMessage(s.instance, PHONE, { message })
    await enqueue(s.instance.name, [hint(PHONE, { text: 'mata' })])
    await makeDue(s.token)
    await mw.runMessageWebhookWorker()
    assert.equal((await eventsOf(s.token))[0].status, expected, JSON.stringify(message))
  }
})

dbTest('(31) fromMe with a wake word counts; the app\'s own send never does', async () => {
  const s = await setup({ webhook: { wakeWords: ['mata'] } })
  // The owner, from their phone.
  await addMessage(s.instance, PHONE, { fromMe: true, id: 'OWNER-1', message: { conversation: 'mata summarise' }, ageSec: 30 })
  assert.equal(await enqueue(s.instance.name, [hint(PHONE, { fromMe: true, id: 'OWNER-1', text: 'mata summarise', ageSec: 30 })]), 1)
  await makeDue(s.token)
  let [e] = await mw.claimMessageWebhookEvents(10)
  await mw.deliverEvent(e, deadline())
  assert.equal((await rowOf(e.id)).status, 'delivered')

  // The bot's reply through send-text-message, naming itself, recorded first.
  await mw.noteOwnSend(s.instance, { key: { id: 'APP-1' } })
  assert.equal(await enqueue(s.instance.name, [hint(PHONE, { fromMe: true, id: 'APP-1', text: 'Mata here: done' })]), 0,
    'known at enqueue: nothing queued')

  // Recorded only after enqueue: the delivery check drops it.
  await addMessage(s.instance, PHONE, { fromMe: true, id: 'APP-2', message: { conversation: 'Mata again' }, ageSec: 1 })
  assert.equal(await enqueue(s.instance.name, [hint(PHONE, { fromMe: true, id: 'APP-2', text: 'Mata again', ageSec: 1 })]), 1)
  await mw.noteOwnSend(s.instance, { key: { id: 'APP-2' } })
  await makeDue(s.token)
  ;[e] = await mw.claimMessageWebhookEvents(10)
  // OWNER-1 is older than this notice's since, so only APP-2 is read.
  await mw.deliverEvent(e, deadline())
  const row = await rowOf(e.id)
  assert.equal(row.status, 'dropped')
  assert.match(row.last_error, /no triggering message/)
  assert.equal(receiver.requests.length, 1)
})

dbTest('(32) mentions of the account by LID (from its own group rows) or phone wake; others and fromMe do not', async () => {
  const s = await setup({ webhook: { wakeWords: [] } })
  mw.forgetOwnIdsForTests()
  await sql`INSERT INTO public."Instance" (id, "connectionStatus", "ownerJid") VALUES (${s.instance.instance_id}, 'open', ${OWN_PHONE})`
  // The account once posted in a LID group: its LID is that row's participant.
  await addMessage(s.instance, GROUP, { fromMe: true, participant: '111111111111111:3@lid', message: { conversation: 'hi' }, ageSec: 3600 })

  assert.equal(await enqueue(s.instance.name, [hint(GROUP, { mentioned: [OTHER_LID] })]), 0, 'someone else mentioned')
  assert.equal(await enqueue(s.instance.name, [hint(GROUP, { mentioned: [OWN_LID] })]), 1, 'own LID')
  await addMessage(s.instance, GROUP, { message: { conversation: '@111 look' }, contextInfo: { mentionedJid: [OWN_LID] }, participant: OTHER_LID })
  await makeDue(s.token)
  const [e] = await mw.claimMessageWebhookEvents(10)
  await mw.deliverEvent(e, deadline())
  assert.equal((await rowOf(e.id)).status, 'delivered')

  assert.equal(await enqueue(s.instance.name, [hint(PHONE, { mentioned: [OWN_PHONE] })]), 1, 'own phone JID')
  assert.equal(await enqueue(s.instance.name, [hint(PHONE, { fromMe: true, mentioned: [OWN_PHONE] })]), 0,
    'the account mentioning itself is not a trigger')
  const pending = (await eventsOf(s.token)).find(r => r.chat_jid === PHONE)
  assert.equal(pending.message_count, 1)

  await mw.upsertMessageWebhook(s.token, { url: receiver.url, mentionsMe: false, wakeWords: ['mata'] }, s.user.id)
  assert.equal(await enqueue(s.instance.name, [hint(GROUP, { mentioned: [OWN_LID] })]), 0, 'mentions off')
})

dbTest('(32a) the account\'s LID stored only as the alternate participant of its group rows: a mention of it wakes', async () => {
  const s = await setup({ webhook: { wakeWords: [] } })
  await sql`INSERT INTO public."Instance" (id, "connectionStatus", "ownerJid") VALUES (${s.instance.instance_id}, 'open', ${OWN_PHONE})`
  // A phone-addressed group: the phone JID is the participant, the LID rides beside it.
  await addMessage(s.instance, GROUP, {
    fromMe: true, participant: OWN_PHONE, participantAlt: OWN_LID, message: { conversation: 'hi' }, ageSec: 3600,
  })
  assert.equal(await mods['evolution-db'].readOwnLid(s.instance, deadline()), OWN_LID)

  assert.equal(await enqueue(s.instance.name, [hint(GROUP, { mentioned: [OTHER_LID] })]), 0, 'someone else mentioned')
  assert.equal(await enqueue(s.instance.name, [hint(GROUP, { mentioned: [OWN_LID] })]), 1, 'own LID')
  await addMessage(s.instance, GROUP, { message: { conversation: '@111 look' }, contextInfo: { mentionedJid: [OWN_LID] }, participant: OTHER_LID })
  await makeDue(s.token)
  assert.equal(await mw.runMessageWebhookWorker(), 1)
  assert.equal((await eventsOf(s.token))[0].status, 'delivered')
})

/**
 * Run `work` while every read of Evolution's "Message" waits on a lock — the
 * message database being slow, for real. `"Instance"` still answers.
 */
async function whileMessagesAreSlow(work) {
  let release
  const released = new Promise((resolve) => { release = resolve })
  let locked
  const isLocked = new Promise((resolve) => { locked = resolve })
  const holder = sql.begin(async (tx) => {
    await tx`LOCK TABLE public."Message" IN ACCESS EXCLUSIVE MODE`
    locked()
    await released
  })
  await isLocked
  try {
    return await work()
  }
  finally {
    release()
    await holder
  }
}

/** Statements still waiting for the lock above = message-database reads nobody cancelled. */
async function waitingMessageReads() {
  const [row] = await admin`
    SELECT count(*)::int AS n FROM pg_stat_activity
    WHERE datname = ${dbName} AND wait_event_type = 'Lock' AND query LIKE '%"Message"%'`
  return row.n
}

dbTest('(32b) the own-LID lookup is slow at enqueue: the mention is queued, the read cancelled, delivery decides', async () => {
  const s = await setup({ webhook: { wakeWords: [] } })
  await sql`INSERT INTO public."Instance" (id, "connectionStatus", "ownerJid") VALUES (${s.instance.instance_id}, 'open', ${OWN_PHONE})`
  await addMessage(s.instance, GROUP, { fromMe: true, participant: OWN_LID, message: { conversation: 'hi' }, ageSec: 3600 })
  await addMessage(s.instance, GROUP, { message: { conversation: '@111 look' }, contextInfo: { mentionedJid: [OWN_LID] }, participant: OTHER_LID })

  await whileMessagesAreSlow(async () => {
    assert.equal(await enqueue(s.instance.name, [hint(GROUP, { mentioned: [OWN_LID] })]), 1, 'kept: not known yet is not "no"')
    await pause(100)
    assert.equal(await waitingMessageReads(), 0, 'the lookup was cancelled when enqueue gave up')

    // The phone number is known regardless, so mentions by number are still decided here.
    assert.equal(await enqueue(s.instance.name, [hint(PHONE, { mentioned: [OWN_PHONE] })]), 1, 'own number')
    assert.equal(await enqueue(s.instance.name, [hint(PHONE, { mentioned: [PHONE] })]), 0, 'someone else\'s number')
    assert.equal(await enqueue(s.instance.name, [hint(PHONE, { text: 'no mention' })]), 0)
  })

  await makeDue(s.token, (await eventsOf(s.token)).find(r => r.chat_jid === GROUP).id)
  assert.equal(await mw.runMessageWebhookWorker(), 1)
  const row = (await eventsOf(s.token)).find(r => r.chat_jid === GROUP)
  assert.equal(row.status, 'delivered', 'delivery looked the ids up again')
})

dbTest('(32c) a mention kept undecided that turns out to be someone else is dropped at delivery', async () => {
  const s = await setup({ webhook: { wakeWords: [] } })
  await sql`INSERT INTO public."Instance" (id, "connectionStatus", "ownerJid") VALUES (${s.instance.instance_id}, 'open', ${OWN_PHONE})`
  await addMessage(s.instance, GROUP, { fromMe: true, participant: OWN_LID, message: { conversation: 'hi' }, ageSec: 3600 })
  await addMessage(s.instance, GROUP, { message: { conversation: '@222 look' }, contextInfo: { mentionedJid: [OTHER_LID] }, participant: OTHER_LID })
  await whileMessagesAreSlow(async () => {
    assert.equal(await enqueue(s.instance.name, [hint(GROUP, { mentioned: [OTHER_LID] })]), 1)
  })
  await makeDue(s.token)
  await mw.runMessageWebhookWorker()
  assert.equal((await eventsOf(s.token))[0].status, 'dropped')
  assert.equal(receiver.requests.length, 0)
})

dbTest('(32d) with mentions off, a slow lookup queues nothing', async () => {
  const s = await setup({ webhook: { wakeWords: ['mata'], mentionsMe: false } })
  await whileMessagesAreSlow(async () => {
    assert.equal(await enqueue(s.instance.name, [hint(GROUP, { mentioned: [OWN_LID] })]), 0)
  })
})

dbTest('(32e) readOwnLid stops at its caller\'s signal', async () => {
  const s = await setup()
  await whileMessagesAreSlow(async () => {
    const started = Date.now()
    await assert.rejects(mods['evolution-db'].readOwnLid(s.instance, AbortSignal.timeout(100)))
    assert.ok(Date.now() - started < 1_500, 'well before its own 3 s timeout')
    assert.equal(await waitingMessageReads(), 0)
  })
})

/**
 * Run `work` while only the own-LID lookup is slow: `"Message"` is a view whose
 * `fromMe` group rows take 4 s, past the lookup's own 3 s timeout.
 */
async function whileOwnLidIsSlow(work) {
  await sql.unsafe(`
    CREATE FUNCTION public.slow_own(k jsonb) RETURNS jsonb LANGUAGE plpgsql VOLATILE AS $$
      BEGIN IF current_query() LIKE '%AS lid%' THEN PERFORM pg_sleep(4); END IF; RETURN k; END $$;
    ALTER TABLE public."Message" RENAME TO "MessageRows";
    CREATE VIEW public."Message" AS
      SELECT id, "instanceId", public.slow_own(key) AS key, "messageTimestamp", message, "contextInfo" FROM public."MessageRows"`)
  try {
    return await work()
  }
  finally {
    await sql.unsafe(`
      DROP VIEW public."Message";
      DROP FUNCTION public.slow_own(jsonb);
      ALTER TABLE public."MessageRows" RENAME TO "Message"`)
  }
}

dbTest('(32f) the own LID can\'t be read in time at delivery: the mention is retried, not dropped', async () => {
  const s = await setup({ webhook: { wakeWords: ['mata'] } })
  await sql`INSERT INTO public."Instance" (id, "connectionStatus", "ownerJid") VALUES (${s.instance.instance_id}, 'open', ${OWN_PHONE})`
  await addMessage(s.instance, GROUP, { fromMe: true, participant: OWN_LID, message: { conversation: 'hi' }, ageSec: 3600 })
  await addMessage(s.instance, GROUP, { message: { conversation: '@111 look' }, contextInfo: { mentionedJid: [OWN_LID] }, participant: OTHER_LID })
  // Another chat whose undecided mention is followed by a wake word: nothing to wait for.
  await addMessage(s.instance, PHONE, { ageSec: 5, message: { conversation: '@222' }, contextInfo: { mentionedJid: [OTHER_LID] } })
  await addMessage(s.instance, PHONE, { ageSec: 4, message: { conversation: 'mata' } })
  const inChat = async jid => (await eventsOf(s.token)).find(r => r.chat_jid === jid)

  await whileOwnLidIsSlow(async () => {
    await enqueue(s.instance.name, [hint(GROUP, { mentioned: [OWN_LID] }), hint(PHONE, { mentioned: [OTHER_LID] })])
    await makeDue(s.token)
    await mw.runMessageWebhookWorker()
    assert.equal((await inChat(GROUP)).status, 'pending', 'waits for a retry')
    assert.equal((await inChat(PHONE)).status, 'delivered')
  })
  // The timed-out lookup isn't repeated for a minute; a retry before then waits again.
  mw.forgetOwnIdsForTests()
  await makeDue(s.token)
  await mw.runMessageWebhookWorker()
  assert.equal((await inChat(GROUP)).status, 'delivered')
})

dbTest('(32g) LID links that could not be read leave the own ids open, not settled', async () => {
  const s = await setup({ webhook: { wakeWords: [] } })
  await sql`INSERT INTO public."Instance" (id, "connectionStatus", "ownerJid") VALUES (${s.instance.instance_id}, 'open', ${OWN_PHONE})`
  await addMessage(s.instance, GROUP, { message: { conversation: '@111' }, contextInfo: { mentionedJid: [OWN_LID] }, participant: OTHER_LID })
  shim.links.current = { ...shim.NO_LINKS, available: false }
  assert.equal(await enqueue(s.instance.name, [hint(GROUP, { mentioned: [OWN_LID] })]), 1)
  shim.links.current = { ...shim.NO_LINKS, lidOf: new Map([[OWN_PHONE, OWN_LID]]) }
  await makeDue(s.token)
  await mw.runMessageWebhookWorker()
  assert.equal((await eventsOf(s.token))[0].status, 'delivered')
})

// Own-LID @mention miss (docs/specs/381-own-lid-mention.md). Ids are placeholders.
const MISS_GROUP = '120363000000000000@g.us'
const MISS_OWN_PHONE = '6500000000@s.whatsapp.net'
const MISS_OWN_LID = '100000000000001@lid'
const MISS_MEMBER_LID = '100000000000002@lid'

/** Evolution's messages.upsert for a LID-group member message that @mentions `mentionedJid`. */
function ownLidMentionUpsert(instanceName, mentionedJid) {
  return {
    event: 'messages.upsert',
    instance: instanceName,
    data: {
      key: { remoteJid: MISS_GROUP, fromMe: false, id: 'PLACEHOLDERMSGID0001', participant: MISS_MEMBER_LID },
      pushName: 'Someone',
      message: { conversation: '@100000000000001 test check tagging working or not' },
      contextInfo: { mentionedJid: [mentionedJid], expiration: 0, groupMentions: [] },
      messageType: 'conversation',
      messageTimestamp: Math.floor(Date.now() / 1000) - 2,
    },
  }
}

// EXPECTED TO FAIL until the own-LID fix lands (Chong writes it; see
// docs/specs/381-own-lid-mention.md §4). When the fix is in, this should pass;
// remove the "FAILS today" note then. Today the account's own LID is never
// learned: its fromMe group rows (sent through the API) carry no participant or
// participantAlt, and the LID links hold no own LID, yet readOwnIds marks the
// own ids complete with only the phone JID (message-webhooks.ts ~:630). A
// mention of the own LID then matches nothing and is dropped silently.
dbTest('(32h) FAILS today: own fromMe group rows without a participant, links without the own LID: a mention of the own LID is queued', async () => {
  const s = await setup({ webhook: { wakeWords: ['mata'], mentionsMe: true } })
  mw.forgetOwnIdsForTests()
  await sql`INSERT INTO public."Instance" (id, "connectionStatus", "ownerJid") VALUES (${s.instance.instance_id}, 'open', ${MISS_OWN_PHONE})`
  // The account's own group posts, as stored when sent through the API: no participant, no participantAlt.
  await addMessage(s.instance, MISS_GROUP, { fromMe: true, message: { conversation: 'hello group' }, ageSec: 3600 })
  await addMessage(s.instance, MISS_GROUP, { fromMe: true, message: { conversation: 'reply' }, ageSec: 1800 })
  const [own] = await sql`SELECT key FROM public."Message" WHERE "instanceId" = ${s.instance.instance_id} AND key->>'fromMe' = 'true' LIMIT 1`
  assert.ok(!('participant' in own.key) && !('participantAlt' in own.key), 'own rows carry no participant')
  assert.equal(await mods['evolution-db'].readOwnLid(s.instance, deadline()), undefined, 'readOwnLid finds no own LID')
  // The LID links read succeeds (available) but has no link for the account's own number.
  shim.links.current = shim.NO_LINKS
  assert.equal(shim.links.current.available, true)

  // A member @mentions the account by its LID, with no wake word in the text.
  const { items } = core.extractMessageItems(ownLidMentionUpsert(s.instance.name, MISS_OWN_LID), Date.now())
  assert.equal(items.length, 1)
  assert.deepEqual(items[0].mentioned, [MISS_OWN_LID])
  const queued = await mw.enqueueMessageHints(s.instance.name, items)
  assert.equal(queued, 1,
    'a group @mention of the account by its own LID should queue a webhook event (wake mode, mentions on, no wake word); today it queues nothing')
  assert.equal((await eventsOf(s.token)).length, 1, 'one event row for the mention')
})

dbTest('(33) minimum interval across two workers: later triggers fold into one notice at the interval end, new id', async () => {
  const s = await setup({ webhook: { minIntervalSeconds: 900 } })
  await addMessage(s.instance, PHONE)
  // First trigger after a quiet period: normal coalescing only.
  await enqueue(s.instance.name, [hint(PHONE)])
  const [first] = await eventsOf(s.token)
  assert.ok(Date.parse(first.due_at) - Date.now() <= 11_000, 'prompt: due within the 10 s window')
  await sql`UPDATE app.message_webhook_events SET due_at = now() - interval '1 second' WHERE id = ${first.id}`
  assert.equal(await mw.runMessageWebhookWorker(), 1)
  const sent = await rowOf(first.id)
  assert.equal(sent.status, 'delivered')
  assert.ok(sent.first_claimed_at)

  // Three more triggers inside the interval: one row, count 3, due at first claim + 900 s.
  for (let n = 0; n < 3; n++) await enqueue(s.instance.name, [hint(PHONE, { ageSec: 1 })])
  const later = (await eventsOf(s.token)).filter(r => r.id !== first.id)
  assert.equal(later.length, 1)
  assert.equal(later[0].message_count, 3)
  const expected = Date.parse(sent.first_claimed_at) + 900_000
  assert.ok(Math.abs(Date.parse(later[0].due_at) - expected) < 2_000, 'due when the interval ends')

  // Forced due early (= an enqueue that raced the claim): two workers, neither takes it.
  await sql`UPDATE app.message_webhook_events SET due_at = now() - interval '1 second' WHERE id = ${later[0].id}`
  const early = await Promise.all([mw.claimMessageWebhookEvents(10), mw.claimMessageWebhookEvents(10)])
  assert.equal(early.flat().length, 0, 'the claim holds it until the interval ends')

  // Interval over: two workers race, exactly one claims; one more POST, a new webhook-id.
  await sql`UPDATE app.message_webhook_events SET first_claimed_at = first_claimed_at - interval '901 seconds' WHERE id = ${first.id}`
  const [a, b] = await Promise.all([mw.claimMessageWebhookEvents(10), mw.claimMessageWebhookEvents(10)])
  const claimed = [...a, ...b]
  assert.equal(claimed.length, 1)
  await addMessage(s.instance, PHONE, { ageSec: 1 })
  await mw.deliverEvent(claimed[0], deadline())
  assert.equal(receiver.requests.length, 2)
  const bodies = receiver.requests.map(r => assertSignedHint(r, s.signingSecret))
  assert.notEqual(bodies[0].eventId, bodies[1].eventId)
  assert.equal(bodies[1].count, 3)
})

dbTest('(34) minimum interval: a dropped notice holds nothing back; other chats are independent', async () => {
  const s = await setup({ webhook: { minIntervalSeconds: 900 } })
  await enqueue(s.instance.name, [hint(PHONE)])
  const [first] = await eventsOf(s.token)
  await sql`UPDATE app.message_webhook_events SET due_at = now() - interval '1 second' WHERE id = ${first.id}`
  // No stored message: dropped at the live read.
  assert.equal(await mw.runMessageWebhookWorker(), 1)
  assert.equal((await rowOf(first.id)).status, 'dropped')
  await enqueue(s.instance.name, [hint(PHONE, { ageSec: 1 })])
  const again = (await eventsOf(s.token)).find(r => r.id !== first.id)
  assert.ok(Date.parse(again.due_at) - Date.now() <= 11_000, 'not pushed out by a dropped notice')
  await enqueue(s.instance.name, [hint(GROUP)])
  const group = (await eventsOf(s.token)).find(r => r.chat_jid === GROUP)
  assert.ok(Date.parse(group.due_at) - Date.now() <= 11_000)
})

dbTest('(35) shortest interval, 10 s: a notice while the previous is delivering is due 10 s after its claim, as before', async () => {
  const s = await setup()
  const e = await claimedEvent(s)
  await enqueue(s.instance.name, [hint(PHONE)])
  const fresh = (await eventsOf(s.token)).find(r => r.id !== e.id)
  const lower = Date.parse((await rowOf(e.id)).claimed_at) + 10_000
  assert.ok(Date.parse(fresh.due_at) >= lower - 5)
  assert.ok(Date.parse(fresh.due_at) <= Math.max(lower, Date.now() + 10_000) + 1_000)
})

dbTest('(36) rotating the token rotates the webhook secret: new one signs, old fails, only a manager sees it', async () => {
  const s = await setup()
  const rotated = await mods.tokens.rotateToken(s.token, { revealWebhookSecret: true })
  assert.equal(rotated.webhookSecretRotated, true)
  assert.match(rotated.webhookSigningSecret, /^whsec_/)
  assert.notEqual(rotated.webhookSigningSecret, s.signingSecret)
  const e = await claimedEvent(s)
  await mw.deliverEvent(e, deadline())
  assert.equal((await rowOf(e.id)).status, 'delivered', 'keeps delivering')
  const request = receiver.requests[0]
  assertSignedHint(request, rotated.webhookSigningSecret)
  const h = request.headers
  assert.equal(core.verifyWebhook(s.signingSecret, {
    id: h['webhook-id'], timestamp: h['webhook-timestamp'], signature: h['webhook-signature'],
  }, request.body, Math.floor(Date.now() / 1000)), false, 'old secret stopped')

  const [token] = await sql`SELECT * FROM app.mcp_tokens WHERE id = ${s.token.id}`
  const byHolder = await mods.tokens.rotateToken(token)
  assert.equal(byHolder.webhookSecretRotated, true)
  assert.equal(byHolder.webhookSigningSecret, undefined, 'not revealed without manage')

  const plain = await setup()
  await mw.deleteMessageWebhook(plain.token.id)
  const none = await mods.tokens.rotateToken(plain.token, { revealWebhookSecret: true })
  assert.equal(none.webhookSecretRotated, undefined)
  assert.ok(none.token)
})

/** The signing secret as stored; no API ever reads it back. */
async function storedSigningSecret(token) {
  const [row] = await sql`SELECT signing_secret FROM app.message_webhooks WHERE token_id = ${token.id}`
  return row.signing_secret
}

dbTest('(36a) collecting an approved request\'s token leaves the webhook secret alone; a later rotation replaces it', async () => {
  const s = await setup({ token: { requested_at: new Date(), approved_at: new Date(), secret_issued: false } })
  const collected = await mods.tokens.rotateToken(s.token)
  assert.ok(collected.token)
  assert.equal(collected.record.secretIssued, true)
  assert.equal(collected.webhookSecretRotated, undefined)
  assert.equal(collected.webhookSigningSecret, undefined)
  assert.equal(await storedSigningSecret(s.token), s.signingSecret, 'the receiver a manager configured keeps verifying')

  const [issued] = await sql`SELECT * FROM app.mcp_tokens WHERE id = ${s.token.id}`
  const rotated = await mods.tokens.rotateToken(issued)
  assert.equal(rotated.webhookSecretRotated, true)
  assert.notEqual(await storedSigningSecret(s.token), s.signingSecret)
})

dbTest('(36b) a revoke or expiry that lands before the rotation wins: 422, token and webhook keep their secrets', async () => {
  for (const [change, pattern] of [
    [tx => tx`UPDATE app.mcp_tokens SET revoked = true WHERE id = ${tx.tokenId}`, /revoked/],
    [tx => tx`UPDATE app.mcp_tokens SET expires_at = now() - interval '1 minute' WHERE id = ${tx.tokenId}`, /expired/],
  ]) {
    const s = await setup()
    // The change holds the row while the rotation, which read it before, waits.
    let rotation
    await sql.begin(async (tx) => {
      tx.tokenId = s.token.id
      await change(tx)
      rotation = mods.tokens.rotateToken(s.token, { revealWebhookSecret: true })
      rotation.catch(() => {})
      await pause(100)
    })
    await rejectsWith(rotation, 422, pattern)
    const [after] = await sql`SELECT token_hash FROM app.mcp_tokens WHERE id = ${s.token.id}`
    assert.equal(after.token_hash, s.token.token_hash)
    assert.equal(await storedSigningSecret(s.token), s.signingSecret)
  }
})

dbTest('(31a) noteOwnSend: recorded once awaited; a database that can\'t take it never fails the send', async () => {
  const s = await setup()
  shim.override.appDb = async () => { await pause(150); return sql }
  await mw.noteOwnSend(s.instance, { key: { id: 'NOW' } })
  delete shim.override.appDb
  const rows = await sql`SELECT 1 FROM app.message_webhook_own_sends WHERE instance = ${s.instance.id} AND message_id = 'NOW'`
  assert.equal(rows.length, 1)
  await mw.noteOwnSend(s.instance, undefined)
  shim.override.appDb = async () => { throw new Error('database down') }
  await mw.noteOwnSend(s.instance, { key: { id: 'LATER' } })
  shim.override.appDb = () => new Promise(() => {})
  const started = Date.now()
  await mw.noteOwnSend(s.instance, { key: { id: 'STUCK' } })
  assert.ok(Date.now() - started < 4_000, 'bounded')
})

dbTest('(37) prune removes the app\'s own-send ids after two days', async () => {
  const s = await setup()
  await sql`INSERT INTO app.message_webhook_own_sends (instance, message_id, at)
            VALUES (${s.instance.id}, 'OLD', now() - interval '3 days'), (${s.instance.id}, 'NEW', now())`
  await mw.pruneMessageWebhookEvents()
  const ids = (await sql`SELECT message_id FROM app.message_webhook_own_sends WHERE instance = ${s.instance.id}`).map(r => r.message_id)
  assert.deepEqual(ids, ['NEW'])
})
