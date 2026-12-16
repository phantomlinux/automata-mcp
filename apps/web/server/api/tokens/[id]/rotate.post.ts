/**
 * Issue a new secret for a token, keeping its scope.
 *
 * Whoever manages the connection, or the member the token was issued to. A member
 * rotating their own credential needs no approval — a leaked key must be
 * replaceable the moment it is noticed, and waiting on an admin is how a leak
 * stays live over a weekend. What a member still cannot do is change what the
 * token reaches: that is `PATCH`, and it is admin-only.
 *
 * The old secret stops working immediately, and the new plaintext is in this
 * response and nowhere else. A token with a message webhook gets a new signing
 * secret for it too; that one is in the response only for a manager, who sees
 * webhook secrets anyway (rotateToken). Collecting an approved request's token
 * for the first time leaves the webhook's secret as it is.
 */
export default defineEventHandler(async (event) => {
  const { token, can } = await resolveTokenForActor(event, getRouterParam(event, 'id'))
  return await rotateToken(token, { revealWebhookSecret: can === 'manage' })
})
