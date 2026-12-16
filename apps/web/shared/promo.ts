/** The running promotion (`NUXT_PROMO`), as server/utils/promo.ts parses it. */
export interface Promo {
  holiday: string
  /** Last day shown, `YYYY-MM-DD`, US Eastern. */
  endsOn: string
  code: string
  details: string
}

/** What a promotion takes off, as the cloud service read it from Stripe. */
export interface PromoDiscount {
  percentOff?: number
  /** Smallest currency unit, with `currency`. */
  amountOff?: number
  currency?: string
  duration: 'once' | 'repeating' | 'forever'
  durationInMonths?: number
}
