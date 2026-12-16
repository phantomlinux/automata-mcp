/**
 * A Telegram poll as `send-telegram-poll` takes it, and the cross-field rules
 * Telegram applies to one. Pure and import-free so the test loads it directly
 * (apps/web/test/telegram-poll.test.mjs); the bridge re-checks the same rules
 * in its own schema, since it cannot import from here.
 *
 * Limits are Telegram's: question 1–300 characters, 2–12 options of 1–100
 * characters, quiz explanation up to 200 characters with at most 2 line feeds.
 */

export const TELEGRAM_POLL_MAX_QUESTION = 300
export const TELEGRAM_POLL_MIN_OPTIONS = 2
export const TELEGRAM_POLL_MAX_OPTIONS = 12
export const TELEGRAM_POLL_MAX_OPTION = 100
export const TELEGRAM_POLL_MAX_EXPLANATION = 200

export type TelegramPollInput = {
  question: string
  options: string[]
  /** `quiz` reveals the correct answer once a voter answers. */
  type: 'quiz' | 'regular'
  /** 0-based index into `options`. Required for a quiz, refused for a regular poll. */
  correctOptionIndex?: number
  /** Shown on a wrong quiz answer. Quiz only. */
  explanation?: string
  /** Default true, Telegram's own default; false shows who voted for what. */
  isAnonymous?: boolean
  /** Regular polls only; a quiz takes one answer. Default false. */
  allowsMultipleAnswers?: boolean
}

/**
 * Why this poll cannot be sent, or undefined when it can. Lengths are the
 * schema's job; this is the part a per-field schema cannot say.
 */
export function telegramPollError(poll: TelegramPollInput): string | undefined {
  if (poll.type === 'quiz') {
    if (poll.correctOptionIndex === undefined) {
      return 'A quiz poll needs `correctOptionIndex`: the 0-based index of the correct option. Nothing was sent.'
    }
    if (!Number.isInteger(poll.correctOptionIndex)
      || poll.correctOptionIndex < 0
      || poll.correctOptionIndex >= poll.options.length) {
      return `\`correctOptionIndex\` must be an index into \`options\` (0–${poll.options.length - 1} for ${poll.options.length} options). Nothing was sent.`
    }
    if (poll.allowsMultipleAnswers) {
      return 'A quiz poll takes one answer; `allowsMultipleAnswers` is for regular polls. Nothing was sent.'
    }
    if (poll.explanation !== undefined && poll.explanation.split('\n').length > 3) {
      return 'A quiz `explanation` may have at most 2 line feeds. Nothing was sent.'
    }
  }
  else {
    if (poll.correctOptionIndex !== undefined) {
      return '`correctOptionIndex` is for quiz polls; pass `type: "quiz"` or drop it. Nothing was sent.'
    }
    if (poll.explanation !== undefined) {
      return '`explanation` is shown on a wrong quiz answer, so it needs `type: "quiz"`. Nothing was sent.'
    }
  }
  return undefined
}
