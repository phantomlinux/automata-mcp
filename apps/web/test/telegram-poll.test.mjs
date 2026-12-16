// Checks for the cross-field rules of a Telegram poll
// (server/utils/telegram-poll.ts): a quiz needs exactly its correct answer,
// a regular poll must not carry one.
//
//   pnpm test:telegram-poll
//
// Node loads the .ts module directly (type stripping, Node >= 22.18); it
// imports nothing, for this reason.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { telegramPollError } from '../server/utils/telegram-poll.ts'

const quiz = {
  question: 'Which planet is known as the Red Planet?',
  options: ['Venus', 'Mars', 'Jupiter', 'Saturn'],
  type: 'quiz',
  correctOptionIndex: 1,
}

test('a quiz with a correct option is accepted', () => {
  assert.equal(telegramPollError(quiz), undefined)
  assert.equal(telegramPollError({ ...quiz, explanation: 'Mars is red with iron oxide.' }), undefined)
})

test('a quiz without a correct option is refused', () => {
  const { correctOptionIndex, ...noAnswer } = quiz
  assert.match(telegramPollError(noAnswer), /correctOptionIndex/)
})

test('a correct option outside the options is refused', () => {
  assert.match(telegramPollError({ ...quiz, correctOptionIndex: 4 }), /index into/)
  assert.match(telegramPollError({ ...quiz, correctOptionIndex: -1 }), /index into/)
  assert.match(telegramPollError({ ...quiz, correctOptionIndex: 1.5 }), /index into/)
})

test('a quiz takes one answer and a short explanation', () => {
  assert.match(telegramPollError({ ...quiz, allowsMultipleAnswers: true }), /one answer/)
  assert.match(telegramPollError({ ...quiz, explanation: 'a\nb\nc\nd' }), /line feeds/)
  assert.equal(telegramPollError({ ...quiz, explanation: 'a\nb\nc' }), undefined)
})

test('a regular poll is accepted, with multiple answers', () => {
  const regular = { question: 'Tea or coffee?', options: ['Tea', 'Coffee'], type: 'regular' }
  assert.equal(telegramPollError(regular), undefined)
  assert.equal(telegramPollError({ ...regular, allowsMultipleAnswers: true }), undefined)
})

test('a regular poll carrying quiz fields is refused', () => {
  const regular = { question: 'Tea or coffee?', options: ['Tea', 'Coffee'], type: 'regular' }
  assert.match(telegramPollError({ ...regular, correctOptionIndex: 0 }), /quiz/)
  assert.match(telegramPollError({ ...regular, explanation: 'Because.' }), /quiz/)
})
