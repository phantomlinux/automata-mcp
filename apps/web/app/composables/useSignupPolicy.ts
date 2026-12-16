/** `GET /api/auth/signup-policy`, as server/api/auth/signup-policy.get.ts answers it. */
export interface SignupPolicy {
  selfSignup: 'open' | 'code' | 'closed'
  verification?: boolean
  billing?: boolean
  /** The running promotion, hosted only. */
  promo?: SessionPromo
}

export const SIGNUP_POLICY_KEY = 'signup-policy'

/**
 * The signup policy, under one fixed key so the signup and login pages and the
 * layout's PromoBanner share a single request and its result (`useNuxtData` reads it).
 */
export function useSignupPolicy() {
  return useFetch<SignupPolicy>('/api/auth/signup-policy', { key: SIGNUP_POLICY_KEY, dedupe: 'defer' })
}
