// TokenWebhookDialog's bookkeeping (app/utils/webhookDialogSession.ts): an
// answer belongs to the opening of the dialog it was asked from, and a signing
// secret — shown once — to its token. Run with `pnpm test:webhooks`.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createWebhookDialogSession } from '../app/utils/webhookDialogSession.ts'

test('an answer for the dialog still open is applied', () => {
  const session = createWebhookDialogSession()
  assert.equal(session.open('token-a'), undefined)
  const sent = session.opening()
  assert.equal(session.settle(sent, 'whsec_a'), true)
  session.close()
  assert.equal(session.open('token-a'), undefined, 'shown already, so not kept')
})

test('a save finishing after the switch to another token: kept for its own token, shown once when that reopens', () => {
  const session = createWebhookDialogSession()
  session.open('token-a')
  const sent = session.opening()
  session.close()
  assert.equal(session.open('token-b'), undefined)
  assert.equal(session.settle(sent, 'whsec_a'), false, 'token-b\'s dialog stays as it is')
  session.close()
  assert.equal(session.open('token-b'), undefined, 'never on another token')
  session.close()
  assert.equal(session.open('token-a'), 'whsec_a')
  session.close()
  assert.equal(session.open('token-a'), undefined, 'once')
})

test('a save finishing after the dialog closed is not applied, its secret kept', () => {
  const session = createWebhookDialogSession()
  session.open('token-a')
  const sent = session.opening()
  session.close()
  assert.equal(session.settle(sent, 'whsec_a'), false)
  assert.equal(session.open('token-a'), 'whsec_a')
})

test('the same token reopened meanwhile is a new opening', () => {
  const session = createWebhookDialogSession()
  session.open('token-a')
  const sent = session.opening()
  session.close()
  session.open('token-a')
  assert.equal(session.settle(sent), false)
})

test('a removed webhook\'s kept secret is forgotten', () => {
  const session = createWebhookDialogSession()
  session.open('token-a')
  const sent = session.opening()
  session.close()
  session.settle(sent, 'whsec_a')
  session.forget('token-a')
  assert.equal(session.open('token-a'), undefined)
})

test('a newer secret shown in the dialog replaces the one kept from an older answer', () => {
  const session = createWebhookDialogSession()
  session.open('token-a')
  const sent = session.opening()
  session.close()
  session.open('token-a')
  session.settle(sent, 'whsec_old')
  assert.equal(session.settle(session.opening(), 'whsec_new'), true)
  session.close()
  assert.equal(session.open('token-a'), undefined, 'the old one no longer signs anything')
})
