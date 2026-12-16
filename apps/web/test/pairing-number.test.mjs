// The phone number a WhatsApp pairing code is requested for
// (server/utils/pairing-number.ts): formatting dropped, nothing guessed.
//
//   pnpm test:pairing-number
//
// Node loads the .ts module directly (type stripping, Node >= 22.18); it
// imports nothing, for this reason.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pairingRefusalOf, parsePairingNumber } from '../server/utils/pairing-number.ts'

test('formatting a person types is dropped', () => {
  assert.deepEqual(parsePairingNumber('+1 (862) 241-0983'), { digits: '18622410983' })
  assert.deepEqual(parsePairingNumber('  +44 7700 900123 '), { digits: '447700900123' })
  assert.deepEqual(parsePairingNumber('0055.11.99999.9999'), { digits: '5511999999999' })
  assert.deepEqual(parsePairingNumber('5511999999999'), { digits: '5511999999999' })
})

test('a number without its country code is refused, not completed', () => {
  assert.ok('error' in parsePairingNumber('07700 900123'))
  assert.match(parsePairingNumber('07700 900123').error, /country code/)
})

test('anything that is not a phone number is refused', () => {
  for (const input of [undefined, null, 42, '', '   ', '+', '+1 555', '1234567890123456', 'abc', '+1 555 123 4567 ext 9', '5511999999999@s.whatsapp.net', '1'.repeat(41)]) {
    assert.ok('error' in parsePairingNumber(input), `accepted ${JSON.stringify(input)}`)
  }
})

test('bounds: 8 to 15 digits', () => {
  assert.deepEqual(parsePairingNumber('12345678'), { digits: '12345678' })
  assert.ok('error' in parsePairingNumber('1234567'))
  assert.deepEqual(parsePairingNumber('123456789012345'), { digits: '123456789012345' })
  assert.ok('error' in parsePairingNumber('1234567890123456'))
})

test('a refused code keeps WhatsApp\'s reason and code, with our wording', () => {
  const limited = pairingRefusalOf({ reason: 'rate-overlimit', code: 429 })
  assert.equal(limited.reason, 'rate-overlimit')
  assert.equal(limited.code, 429)
  assert.match(limited.message, /too many requests/)
  assert.match(pairingRefusalOf({ reason: 'bad-request', code: 400 }).message, /country code/)
  assert.match(pairingRefusalOf({ reason: 'not-allowed' }).message, /\(not-allowed\)/)
})

test('a refusal\'s free text and odd codes never pass through', () => {
  assert.equal(pairingRefusalOf({ reason: 'Error: <b>hi</b> call +15551234567' }).reason, 'unknown')
  assert.equal(pairingRefusalOf({ reason: 'x'.repeat(41) }).reason, 'unknown')
  assert.equal(pairingRefusalOf({ reason: 42 }).reason, 'unknown')
  assert.equal('code' in pairingRefusalOf({ reason: 'bad-request', code: '400' }), false)
  assert.equal('code' in pairingRefusalOf({ reason: 'bad-request', code: 4000 }), false)
  assert.equal('code' in pairingRefusalOf({ reason: 'bad-request', code: 1.5 }), false)
})

test('no refusal field means no refusal', () => {
  assert.equal(pairingRefusalOf(undefined), undefined)
  assert.equal(pairingRefusalOf(null), undefined)
  assert.equal(pairingRefusalOf('rate-overlimit'), undefined)
})
