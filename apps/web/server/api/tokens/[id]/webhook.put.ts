import { z } from 'zod'

const body = z.object({
  url: z.string().trim().min(1, 'Enter the address to notify').max(2000),
  /** Absent keeps the stored header; `null` clears it. */
  authHeader: z.object({
    name: z.string().trim().min(1).max(64),
    value: z.string().min(1).max(4096),
  }).nullable().optional(),
  /** Absent keeps the stored list; `null` = every chat the token reaches. */
  chatAllowlist: z.array(z.string().max(200)).max(200).nullable().optional(),
  enabled: z.boolean().optional(),
  /** The only trigger there is; still accepted so that asking for the removed 'all' is refused, not ignored. */
  triggerMode: z.literal('wake').optional(),
  /** Absent keeps the stored value (for a new one: ["mata"]; below, true and 300). Shape only here; length, count and characters are checked by validateWakeWords (422 naming the word). */
  wakeWords: z.array(z.string().max(200)).max(100).optional(),
  mentionsMe: z.boolean().optional(),
  minIntervalSeconds: z.number().int().min(10).max(86_400).optional(),
  rotateSecret: z.boolean().optional(),
})

/**
 * Create or change a token's outbound message webhook (#381).
 *
 * Manager-only, like scope edits: where a token's hints go is a decision about
 * what it reaches. The signing secret is in the answer only when it was minted
 * by this call — a new webhook, or `rotateSecret` — and never again.
 */
export default defineEventHandler(async (event) => {
  const { token, actor, can } = await resolveTokenForActor(event, getRouterParam(event, 'id'))
  const parsed = await parseBody(event, body)

  if (can !== 'manage') {
    throw createError({
      statusCode: 403,
      statusMessage: 'Only an organization admin or the member who created this connection can set up a token\'s webhook.',
    })
  }

  // Refuses dead tokens and saves over the caps itself (it knows whether the
  // save leaves the webhook on).
  const { triggerMode: _, ...input } = parsed
  return await upsertMessageWebhook(token, input, actor.user.id)
})
