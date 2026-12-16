import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { afterEach, test } from 'node:test'
import { ImapFlow } from 'imapflow'
import { boundedUidSearch, UidCollector } from '../server/utils/imap-uid-search.ts'

/*
 * The ceiling on what a user-chosen mail server may answer a search with
 * (GHSA-45v7-j48h-hc52), driven through a real imapflow client, since it
 * rests on imapflow internals: `exec`, three `imapflow/lib` modules, and the
 * shape of an untagged answer. Run: pnpm test:imap-search
 */

const open = []
afterEach(() => {
  for (const close of open.splice(0)) close()
})

/** A client with a folder open on a server whose SEARCH answers are `answer(tag, criteria)`. */
async function connect(answer, completion = 'OK done') {
  const searches = []
  const server = createServer((socket) => {
    let buffered = ''
    socket.on('error', () => {})
    socket.write('* OK [CAPABILITY IMAP4rev1] ready\r\n')
    socket.on('data', (data) => {
      buffered += data
      for (let end; (end = buffered.indexOf('\r\n')) >= 0;) {
        const [tag, ...rest] = buffered.slice(0, end).split(' ')
        buffered = buffered.slice(end + 2)
        const command = rest.join(' ')
        let done = 'OK done'
        if (command.startsWith('LIST')) socket.write('* LIST () "/" INBOX\r\n')
        if (command.startsWith('EXAMINE')) {
          socket.write('* 4294967295 EXISTS\r\n* OK [UIDVALIDITY 1] x\r\n* OK [UIDNEXT 4294967295] x\r\n')
        }
        if (command.startsWith('UID SEARCH')) {
          searches.push(command)
          for (const line of answer(tag, command)) socket.write(`${line}\r\n`)
          done = completion
        }
        socket.write(`${tag} ${done}\r\n`)
      }
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const client = new ImapFlow({
    host: '127.0.0.1',
    port: server.address().port,
    secure: false,
    doSTARTTLS: false,
    auth: { user: 'a', pass: 'b' },
    logger: false,
    maxLineLength: 1024 * 1024,
  })
  client.on('error', () => {})
  open.push(() => {
    client.close()
    server.close()
  })
  await client.connect()
  await client.mailboxOpen('INBOX', { readOnly: true })
  return { client, searches }
}

const tooLarge = { code: 'ResponseTooLarge' }

test('answers SEARCH and ESEARCH alike, ascending and once each', async () => {
  const { client, searches } = await connect(tag => ['* SEARCH 9 3 5', `* ESEARCH (TAG "${tag}") UID ALL 4:6,12`])
  assert.deepEqual(await boundedUidSearch(client, {}, { low: 1, high: 50 }), [3, 4, 5, 6, 9, 12])
  assert.deepEqual(searches, ['UID SEARCH UID 1:50'])
})

test('reads a SEARCH line imapflow tokenizes like one it reads as plain numbers', async () => {
  // Two spaces, and a CONDSTORE list: neither is a plain line of numbers.
  const { client } = await connect(() => ['* SEARCH 3  5', '* SEARCH 7 (MODSEQ 12)'])
  assert.deepEqual(await boundedUidSearch(client, {}, { low: 1, high: 50 }), [3, 5, 7])
})

test('an answer that is not whole throws: a line that does not parse, a message limit', async () => {
  const broken = await connect(() => ['* SEARCH 3 5', '* SEARCH 7 (8'])
  await assert.rejects(boundedUidSearch(broken.client, {}, { low: 1, high: 50 }), /incomplete/)
  const limited = await connect(() => ['* SEARCH 40 41'], 'OK [MESSAGELIMIT 2 40] partial')
  await assert.rejects(boundedUidSearch(limited.client, {}, { low: 1, high: 50 }), /incomplete/)
  assert.equal(limited.client.usable, true)
})

test('sends the other criteria with the range, and none without one', async () => {
  const { client, searches } = await connect(() => ['* SEARCH 3'])
  await boundedUidSearch(client, { since: new Date('2026-01-02T00:00:00Z') }, { low: 1, high: 9 })
  await boundedUidSearch(client, { body: 'invoice' })
  assert.deepEqual(searches, ['UID SEARCH SINCE 02-Jan-2026 UID 1:9', 'UID SEARCH BODY invoice'])
})

test('no match is an empty answer, and the connection takes the next command', async () => {
  const { client } = await connect(() => ['* SEARCH'])
  assert.deepEqual(await boundedUidSearch(client, {}, { low: 1, high: 9 }), [])
  assert.deepEqual(await boundedUidSearch(client, {}, { low: 1, high: 9 }), [])
})

test('a refused search throws, never reading as no match', async () => {
  const { client } = await connect(() => [], 'NO not today')
  await assert.rejects(boundedUidSearch(client, {}, { low: 1, high: 9 }))
  assert.equal(client.usable, true)
})

test('drops UIDs outside the range asked for', async () => {
  const { client } = await connect(() => ['* SEARCH 1 10 11 20 21', '* ESEARCH UID ALL 1:4294967295'])
  assert.deepEqual(await boundedUidSearch(client, {}, { low: 10, high: 12 }), [10, 11, 12])
})

test('one short line naming millions of UIDs is refused and the connection closed', async () => {
  const { client } = await connect(() => ['* ESEARCH UID ALL 1:16777216'])
  await assert.rejects(boundedUidSearch(client, {}), tooLarge)
  assert.equal(client.usable, false)
})

test('one range repeated is refused: numbers read are counted, not numbers kept', async () => {
  const { client } = await connect(() => [`* ESEARCH UID ALL ${Array(60_000).fill('1:9999999').join(',')}`])
  const started = performance.now()
  await assert.rejects(boundedUidSearch(client, {}, { low: 1, high: 50_000 }), tooLarge)
  assert.ok(performance.now() - started < 5000)
})

test('answers spread over many SEARCH lines add up', async () => {
  const line = `* SEARCH ${Array.from({ length: 60_000 }, (_, i) => i + 1).join(' ')}`
  const { client } = await connect(() => [line, line, line])
  await assert.rejects(boundedUidSearch(client, {}, { low: 1, high: 60_000 }), tooLarge)
})

test('the budget is spent by duplicates, invalid entries and UIDs out of range, and allows exactly its size', () => {
  const range = { low: 1, high: 5 }
  const exact = new UidCollector(range, 4)
  assert.ok(['1', '1', 'x', '99'].every(value => exact.add(value)))
  assert.equal(exact.overflowed, false)
  assert.deepEqual(exact.uids(), [1])
  assert.equal(exact.add('2'), false)
  assert.equal(exact.overflowed, true)
})

test('only UIDs a server can assign are read', () => {
  const collector = new UidCollector(undefined, 100)
  for (const value of ['0', '-1', '2.5', '1e3', 'Infinity', '4294967296', undefined, 4294967296, NaN, 0, 2.5]) collector.add(value)
  collector.add(7)
  collector.addSet('*,0:3,5:*,9:8,4294967295')
  assert.deepEqual(collector.uids(), [7, 8, 9, 4294967295])
})
