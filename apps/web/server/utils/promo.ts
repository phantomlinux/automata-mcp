import type { Promo, PromoDiscount } from '#shared/promo'

/**
 * The promotion banner, configured by one env var, `NUXT_PROMO`:
 *
 *     NUXT_PROMO=Thanksgiving,2026-12-01,THANKSGIVING2026,50% off Pro for 6 months
 *
 * Four comma-separated fields — holiday, end date, code, details. Only the
 * first three commas split, so the details may contain commas. The end date is
 * inclusive and read as a US Eastern day (the day the revenue tables use too):
 * the banner shows through the end of that day in New York, then disappears
 * with no redeploy. Zero padding is optional (`2026-12-1` is fine).
 *
 * The code is a Stripe promotion code. While the promotion runs, Checkout applies
 * it for the customer (the web app sends it with the checkout request; the
 * cloud service applies it when Stripe has it as an active code open to
 * everyone, else shows the code field). Its validity and expiry are Stripe's,
 * and ending the banner does not end the code — only the automatic applying.
 * What it takes off is read from Stripe too (`promoDiscount`), never typed here.
 *
 * A malformed value shows nothing and is logged once per value, since an
 * unhandled typo would otherwise look exactly like "no promotion running".
 */

const PROMO_TIME_ZONE = 'America/New_York'

let parsedFor: string | undefined
let parsed: Promo | undefined

function parsePromo(raw: string): Promo | undefined {
  const parts = raw.split(',')
  if (parts.length < 4) return undefined
  const [holiday, date, code] = parts.slice(0, 3).map(part => part.trim())
  const details = parts.slice(3).join(',').trim()
  if (!holiday || !code || !details) return undefined
  // Stripe's code alphabet; the cloud service refuses anything else.
  if (!/^[A-Za-z0-9-]{1,100}$/.test(code)) return undefined

  const match = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(date ?? '')
  if (!match) return undefined
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])]
  // Round-trip through Date to refuse 2026-02-30 and the like.
  const check = new Date(Date.UTC(year, month - 1, day))
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return undefined

  const endsOn = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
  return { holiday: holiday!, endsOn, code: code!, details }
}

function configuredPromo(): Promo | undefined {
  const raw = String(useRuntimeConfig().promo ?? '').trim()
  if (raw === parsedFor) return parsed
  parsedFor = raw
  parsed = raw ? parsePromo(raw) : undefined
  if (raw && !parsed) {
    console.error(
      '[promo] NUXT_PROMO is not "Holiday,YYYY-MM-DD,CODE,details" (CODE: letters, digits, dashes); no promotion banner is shown. Value:',
      JSON.stringify(raw),
    )
  }
  return parsed
}

/** Today in US Eastern, `YYYY-MM-DD` (en-CA formats dates that way). */
// Built on first use and kept: it runs on every session read of a Free org
// while a promotion is set. Not at module load (the #287 boot-order TDZ shape).
let easternDate: Intl.DateTimeFormat | undefined

function easternToday(now: Date): string {
  easternDate ??= new Intl.DateTimeFormat('en-CA', {
    timeZone: PROMO_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
  return easternDate.format(now)
}

/** The configured promotion while it runs, else `undefined`. */
export function activePromo(now = new Date()): Promo | undefined {
  const promo = configuredPromo()
  if (!promo) return undefined
  return easternToday(now) <= promo.endsOn ? promo : undefined
}

/** A lookup (found or not) is kept this long; a failed one is retried after the shorter. */
const DISCOUNT_TTL_MS = 5 * 60_000
const DISCOUNT_RETRY_MS = 60_000

let discountCache: { code: string, until: number, value?: PromoDiscount } | undefined
let discountInFlight: { code: string, promise: Promise<PromoDiscount | undefined> } | undefined

/**
 * The running promotion's discount, for the signup page's price. `undefined`
 * when Stripe has no active code by that name open to everyone, or the cloud
 * service can't be asked — the page then shows the plain price. Cached and
 * single-flight per process: the signup policy is public, so a page load must
 * never become a call to the cloud service, let alone to Stripe.
 */
export async function promoDiscount(code: string): Promise<PromoDiscount | undefined> {
  if (discountCache?.code === code && Date.now() < discountCache.until) return discountCache.value
  if (discountInFlight?.code === code) return await discountInFlight.promise

  const promise = (async () => {
    try {
      const found = await cloudFetch<PromoDiscount & { code: string }>(`/promotions/${encodeURIComponent(code)}`, { timeout: 3_000 })
      const value: PromoDiscount = {
        ...(found.percentOff ? { percentOff: found.percentOff } : {}),
        ...(found.amountOff ? { amountOff: found.amountOff, currency: found.currency } : {}),
        duration: found.duration,
        ...(found.durationInMonths ? { durationInMonths: found.durationInMonths } : {}),
      }
      discountCache = { code, until: Date.now() + DISCOUNT_TTL_MS, value }
      return value
    }
    catch (error) {
      const status = (error as { statusCode?: number }).statusCode
      if (status === 404) {
        console.warn(`[promo] ${code} is not an active Stripe promotion code open to everyone; the signup page shows the plain price and Checkout the code field.`)
        discountCache = { code, until: Date.now() + DISCOUNT_TTL_MS }
      }
      else {
        // cloudFetch logged an unreachable service; a relayed 4xx/503 it didn't.
        if (status && status < 500) console.warn(`[promo] discount lookup for ${code} refused (${status})`)
        discountCache = { code, until: Date.now() + DISCOUNT_RETRY_MS }
      }
      return undefined
    }
    finally {
      discountInFlight = undefined
    }
  })()
  discountInFlight = { code, promise }
  return await promise
}
