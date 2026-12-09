/**
 * Remove a token's outbound message webhook (#381) and its delivery history.
 * Manager-only, like the PUT. 404 when there is none.
 */
export default defineEventHandler(async (event) => {
  const { token, can } = await resolveTokenForActor(event, getRouterParam(event, 'id'))

  if (can !== 'manage') {
    throw createError({
      statusCode: 403,
      statusMessage: 'Only an organization admin or the member who created this connection can remove a token\'s webhook.',
    })
  }

  if (!await deleteMessageWebhook(token.id)) {
    throw createError({ statusCode: 404, statusMessage: 'This token has no webhook.' })
  }
  return { ok: true }
})
