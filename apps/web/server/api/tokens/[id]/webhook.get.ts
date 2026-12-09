/**
 * A token's outbound message webhook (#381) and its 50 newest events.
 *
 * Readable by whoever may see the token — its manager, or the member holding
 * it — since nothing secret is in the answer: the signing secret was shown
 * once at creation and the auth header's value never leaves the server
 * (`toPublicWebhook`). Every other actor gets 404 from `resolveTokenForActor`.
 */
export default defineEventHandler(async (event) => {
  const { token } = await resolveTokenForActor(event, getRouterParam(event, 'id'))

  const row = await getMessageWebhook(token.id)
  return {
    // False = NUXT_WEBHOOK_SECRET unset: nothing can be turned on or delivered.
    available: messageWebhooksAvailable(),
    webhook: row ? toPublicWebhook(row) : null,
    recent: row ? await listMessageWebhookEvents(token.id, 50) : [],
  }
})
