import { z } from 'zod'
// Explicit, not auto-imported: spread at module top level (the TDZ rule).
import { telegramRecipientSchema } from '~~/server/utils/telegram'
import {
  TELEGRAM_POLL_MAX_EXPLANATION,
  TELEGRAM_POLL_MAX_OPTION,
  TELEGRAM_POLL_MAX_OPTIONS,
  TELEGRAM_POLL_MAX_QUESTION,
  TELEGRAM_POLL_MIN_OPTIONS,
  telegramPollError,
} from '~~/server/utils/telegram-poll'

/**
 * Write tool: one native poll, quiz or regular. Its own tool, like
 * `send-telegram-image`, so a token scoped to text sends does not silently
 * gain polls. Recipient handling is `send-telegram-message`'s — a `username`
 * is resolved through the bridge before the scope check, failing closed.
 *
 * The send disclaimer is appended to the question (decided: every send carries
 * it unless the owner turned it off), so it spends part of the 300 characters.
 * Based on #390 by Nahom Hailu Estif.
 */
export default defineKindTool({
  name: 'send-telegram-poll',
  kind: 'telegram',
  category: 'send',
  summary: 'Sends a poll or quiz.',
  sends: true,
  title: 'Send Telegram poll',
  description:
    'Send a native Telegram poll from the connected account, addressed like '
    + 'send-telegram-message: a `chatId` from list-telegram-chats or a `username`, exactly one of '
    + 'the two. With `type: "quiz"` and `correctOptionIndex` (0-based) Telegram reveals the '
    + 'correct answer once someone answers, and shows `explanation` on a wrong answer; a regular '
    + 'poll has no correct answer. The question is at most 300 characters and there are 2–12 '
    + 'options of at most 100 characters each, sent exactly as written. The account must be in '
    + 'the `open` state; check with get-telegram-status first. Polls cannot be unsent from here. The account '
    + 'owner may have set a disclaimer line that is appended to the question automatically and counts toward its '
    + '300 characters; when one was, the response names it in `disclaimerAppended`.',
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  inputSchema: {
    ...telegramRecipientSchema,
    question: z.string().min(1).max(TELEGRAM_POLL_MAX_QUESTION)
      .describe('Poll question, sent exactly as written (Telegram\'s limit is 300 characters)'),
    options: z.array(z.string().min(1).max(TELEGRAM_POLL_MAX_OPTION))
      .min(TELEGRAM_POLL_MIN_OPTIONS).max(TELEGRAM_POLL_MAX_OPTIONS)
      .describe('Answer options, 2–12 of at most 100 characters each'),
    type: z.enum(['quiz', 'regular']).default('regular')
      .describe('"quiz" reveals the correct answer after voting; "regular" is a plain poll'),
    correctOptionIndex: z.number().int().min(0).max(TELEGRAM_POLL_MAX_OPTIONS - 1).optional()
      .describe('0-based index of the correct option. Required for a quiz, refused for a regular poll'),
    explanation: z.string().min(1).max(TELEGRAM_POLL_MAX_EXPLANATION).optional()
      .describe('Quiz only: shown when a voter picks a wrong answer (at most 200 characters, 2 line feeds)'),
    isAnonymous: z.boolean().default(true)
      .describe('Whether votes are anonymous (default true); false shows who voted for what'),
    allowsMultipleAnswers: z.boolean().default(false)
      .describe('Regular polls only: whether a voter may pick several options'),
  },
  handler: async ({ chatId, username, question, options, type, correctOptionIndex, explanation, isAnonymous, allowsMultipleAnswers }) => {
    const { scope, sendDisclaimer } = useMcpAuth()

    // The disclaimer rides on the question, the poll's only free text, and
    // counts against Telegram's 300 characters (refused, not clipped).
    const fullQuestion = pollQuestionWithDisclaimer(question, sendDisclaimer, TELEGRAM_POLL_MAX_QUESTION)
    const poll = { question: fullQuestion, options, type, correctOptionIndex, explanation, isAnonymous, allowsMultipleAnswers }
    const invalid = telegramPollError(poll)
    if (invalid) throw createError({ statusCode: 400, message: invalid })

    const bridge = useTelegramBridge()
    const target = await resolveTelegramSendTarget(bridge, scope, { chatId, username }, 'poll')

    try {
      const sent = await bridge.sendPoll(target, poll)
      return { ...sent, ...disclaimerField(sendDisclaimer) }
    }
    catch (error) {
      // An older bridge has no poll route: say so, rather than "Not found".
      refuseIfBridgeTooOld(error, 'send polls', true)
      relayBridgeError(error, 'send the poll')
    }
  },
})
