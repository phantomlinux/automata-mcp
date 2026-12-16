import type { PromoDiscount } from '#shared/promo'

/** `$19`, `$9.50`: cents only when there are any. */
export function formatUsd(dollars: number): string {
  const cents = Math.round(dollars * 100)
  return cents % 100 === 0 ? `$${cents / 100}` : `$${(cents / 100).toFixed(2)}`
}

/**
 * A monthly price after a promotion's discount, and for how long, worded for
 * the plan picker: `{ price: '$9.50', term: 'for your first 6 months' }`.
 * `undefined` when the discount can't be worded honestly against a dollar
 * price (another currency, nothing off, or more off than the price).
 */
export function discountedPrice(baseUsd: number, discount: PromoDiscount): { price: string, term?: string } | undefined {
  let price: number | undefined
  if (discount.percentOff) price = baseUsd * (1 - discount.percentOff / 100)
  else if (discount.amountOff && discount.currency?.toLowerCase() === 'usd') price = baseUsd - discount.amountOff / 100
  if (price === undefined || price < 0 || price >= baseUsd) return undefined

  const months = discount.durationInMonths
  const term = discount.duration === 'once'
    ? 'for your first month'
    : discount.duration === 'repeating' && months
      ? `for your first ${months === 1 ? 'month' : `${months} months`}`
      : undefined
  // A repeating discount without a length can't be worded; say nothing rather than "forever".
  if (discount.duration === 'repeating' && !months) return undefined
  return { price: formatUsd(price), ...(term && { term }) }
}
