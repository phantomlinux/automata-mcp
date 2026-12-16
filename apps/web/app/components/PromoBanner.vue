<script setup lang="ts">
// The promotion banner, top of every page while a promotion runs.
//
// What it says comes from `NUXT_PROMO` (server/utils/promo.ts), and whether it
// shows at all is the server's call: `/api/auth/me` sends `promo` only on the
// hosted offering, only to organizations on Free, and only until its end date.
// Nothing here re-decides that. Hidden on the first-run setup (/welcome), a
// guided flow, not a page to sell on.
//
// Signed out, it shows on /signup only — the plan picker — from the signup
// policy, which carries the same promotion on the hosted offering. The page
// fetches that policy under the same key; this component fetches it too, since
// on a server render it is rendered before the page has run.
//
// The code is a Stripe promotion code, applied at Checkout for the customer
// while the promotion runs (billing/checkout.post.ts). Only admins can reach
// Billing; members are told to ask one.
const route = useRoute()
const { user, isAdmin } = useSession()
const { promo: orgPromo } = usePlan()

const onSignup = computed(() => route.path === '/signup')
if (!user.value && onSignup.value) useSignupPolicy()
const { data: policy } = useNuxtData<SignupPolicy>(SIGNUP_POLICY_KEY)

const promo = computed(() => {
  if (user.value) return route.path.startsWith('/welcome') ? undefined : orgPromo.value
  return onSignup.value ? policy.value?.promo : undefined
})
</script>

<template>
  <div v-if="promo" class="bg-primary text-primary-foreground">
    <p class="mx-auto max-w-5xl px-6 py-2 text-center text-sm">
      {{ promo.holiday }} offer: {{ promo.details }} with code
      <code class="rounded bg-primary-foreground/10 px-1.5 py-0.5 font-mono font-semibold">{{ promo.code }}</code>.
      <template v-if="!user">
        Choose Pro and it's applied at checkout.
      </template>
      <NuxtLink v-else-if="isAdmin" to="/billing" class="font-medium underline underline-offset-4">
        Upgrade to Pro
      </NuxtLink>
      <template v-else>
        Ask an admin to upgrade.
      </template>
    </p>
  </div>
</template>
