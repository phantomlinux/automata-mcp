import { z } from 'zod'
// Explicit, not auto-imported: read at module top level (the TDZ rule).
import { GROUP_JID } from '~~/server/utils/chat-jid'

const body = z.object({
  jid: z.string().regex(GROUP_JID, 'Not a WhatsApp group id').max(64),
})

/**
 * The Chats list's Refresh name: ask WhatsApp for this group's name again,
 * first in the account's next paced lookup run (`requestGroupRefresh` in
 * whatsapp-groups.ts). Nothing here talks to WhatsApp itself, so pressing it
 * repeatedly costs no more than the run's own pacing allows.
 *
 * Any member who can read the connection may ask: the name is something they
 * already see, and a request only reorders the account's own queue. No role
 * check, same as the chat list itself.
 *
 * Answers `{ queued: true }`; the new name shows in the list once the lookup
 * has run — seconds when the account's lookup lease is free, else at its next
 * run, at most 15 minutes after the last.
 */
export default defineEventHandler(async (event) => {
  const { instance } = await requireReadableInstanceOfKind(event, getRouterParam(event, 'id'), 'whatsapp')
  const { jid } = await parseBody(event, body)

  const queued = await requestGroupRefresh(instance, [jid])
  if (queued === undefined) {
    // Logged by requestGroupRefresh with its cause.
    throw createError({ statusCode: 503, statusMessage: 'Could not queue the refresh. Try again shortly.' })
  }
  if (queued === 0) {
    throw createError({ statusCode: 404, statusMessage: 'This group is not known to this account yet' })
  }
  return { queued: true }
})
