import { z } from 'zod'

const body = z.object({
  // A marked chat id as a string: a JS number would round a 64-bit id into a different chat.
  chatId: z.string().regex(/^-?\d{1,20}$/, 'a chat id as a string of digits'),
  // A broadcast channel whose history is skipped by default: the owner opting
  // in to this one channel, after the warning the chats table shows each time.
  channel: z.boolean().default(false),
})

/**
 * Load more of one chat's older history: up to another
 * `TELEGRAM_BACKFILL_MAX_PER_CHAT` messages, for a chat whose history stopped
 * at that count. The day limit stays — a chat that reaches it stops there.
 *
 * Managers only, like pairing: it spends requests on the linked account, and an
 * account that hammers history is how Telegram restricts one. Refused with 402
 * `plan_limit` where the plan syncs recent history only (`historyLimited`), so a
 * bring-your-own bridge and every self-hosted connection may always ask.
 *
 * With `channel`, also starts the history of one broadcast channel, which the
 * bridge skips by default (`TELEGRAM_BACKFILL_BROADCAST`): fetching many
 * channels' history is the pattern Telegram restricts accounts for, so the owner
 * picks channels one at a time. Same plan rule as loading more.
 *
 * Answers once the bridge has stored it; the messages arrive at backfill's own
 * pace, newest chat first among whatever else is still being fetched.
 */
export default defineEventHandler(async (event) => {
  const { instance } = await requireManagedInstanceOfKind(event, getRouterParam(event, 'id'), 'telegram')
  const { chatId, channel } = await parseBody(event, body)
  if (await historyLimited(instance)) throw moreHistoryLimitError()

  const bridge = telegramBridgeForInstance(instance)
  try {
    return await bridge.backfill(chatId, channel)
  }
  catch (error) {
    // Would otherwise pass through as "Not found." — read as the chat missing.
    if (isBridgeRouteMissing(error)) {
      console.error(`[telegram] could not load more history for connection ${instance.id}: the Telegram bridge is too old to extend a chat's history. Update the bridge to the same release as the app.`)
      throw createError({ statusCode: 503, statusMessage: 'Loading more history is not available yet on this deployment. Try again later.' })
    }
    relayBridgeError(error, 'load more history')
  }
})
