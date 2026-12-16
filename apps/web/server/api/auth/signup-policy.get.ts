/**
 * Whether the signup page should show its form, ask for a signup code, or send
 * people to an invitation. Public: it says how to sign up, never the code.
 * `verification` tells the page a code will be mailed before the account exists.
 * `billing` tells it to ask for a plan first — only ever true on the hosted
 * offering; a self-hosted deployment never shows a plan picker. `promo` is the
 * running promotion (NUXT_PROMO, utils/promo.ts), hosted only, so the plan
 * picker can carry the same banner a signed-in Free organization sees, with
 * `discount` (from Stripe, via the cloud service) when the code is live there,
 * for the Pro price. Public on purpose: the banner exists to advertise the code.
 */
export default defineEventHandler(async () => {
  const promo = hostedMode() ? activePromo() : undefined
  const [selfSignup, discount] = await Promise.all([selfSignupPolicy(), promo && promoDiscount(promo.code)])
  return {
    selfSignup,
    verification: emailVerificationRequired(),
    billing: hostedMode(),
    ...(promo && { promo: { ...promo, ...(discount && { discount }) } }),
  }
})
