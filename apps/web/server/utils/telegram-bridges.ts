/**
 * Which Telegram bridges belong to this deployment — the rules, with no I/O and
 * no imports, so test/telegram-bridges.test.mjs can load them into plain Node.
 * `deploymentTelegramBridges()` in telegram.ts feeds them runtimeConfig.
 *
 * A deployment has one bridge (`NUXT_TELEGRAM_URL`, `_ADMIN_KEY`,
 * `_DATABASE_URL`), and may list more in `NUXT_TELEGRAM_EXTRA_BRIDGES` — the
 * hosted offering does, once one bridge's database is big enough. Unset, the
 * list is the one bridge and nothing behaves differently: self-hosted installs
 * never set it.
 *
 * Every bridge in the list is "ours" exactly as the primary is: its rows are
 * not host-guarded, read its database unguarded, get its admin key and nobody
 * else's, and count as the deployment's backend for plan limits. A row whose
 * `base_url` matches none of them is bring-your-own. That is why a malformed
 * value must refuse to start rather than be skipped: dropping an entry silently
 * turns every connection on that bridge into a guarded bring-your-own one —
 * refused as a private address, unreadable, and after the alert grace period
 * reported to its users as down.
 *
 * Errors name the entry and the field, never a value: the values are admin keys
 * and database URLs.
 */

export interface DeploymentTelegramBridge {
  /** Short id for logs and pool keys. `default` is the primary. Never shown to users. */
  name: string
  url: string
  adminKey: string
  /** Read-only reader URL for this bridge's database; '' when not configured. */
  databaseUrl: string
  /** Whether new Telegram connections are created on this bridge. Exactly one is. */
  newSessions: boolean
}

export const PRIMARY_TELEGRAM_BRIDGE = 'default'

const NAME = /^[a-z0-9-]{1,20}$/
const FIELDS = new Set(['name', 'url', 'adminKey', 'databaseUrl', 'newSessions'])
/** The bridge refuses a shorter admin key (apps/telegram-bridge/src/config.ts). */
const MIN_ADMIN_KEY = 24

/**
 * Compare two bridge URLs by origin, the way `sameEvolutionServer` compares
 * Evolution's (restated here because this file imports nothing): a trailing
 * slash, a path or the case of the host must not turn one bridge into another.
 */
function sameBridgeOrigin(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false
  try {
    return new URL(a).origin.toLowerCase() === new URL(b).origin.toLowerCase()
  }
  catch {
    return a.trim().replace(/\/+$/, '') === b.trim().replace(/\/+$/, '')
  }
}

function isUrlWith(value: string, protocols: readonly string[]): boolean {
  try {
    const url = new URL(value)
    return protocols.includes(url.protocol) && Boolean(url.hostname)
  }
  catch {
    return false
  }
}

/** Same database: host, port and database name. Credentials don't make it another one. */
function sameDatabase(a: string, b: string): boolean {
  try {
    const x = new URL(a)
    const y = new URL(b)
    return x.hostname.toLowerCase() === y.hostname.toLowerCase()
      && (x.port || '5432') === (y.port || '5432')
      && x.pathname === y.pathname
  }
  catch {
    return a === b
  }
}

/**
 * The deployment's bridges: the primary first, then `extraRaw`'s entries.
 *
 * Throws on anything malformed, with a message fit for a boot log. An empty
 * `extraRaw` is no extras — today's single bridge, and the primary takes new
 * sessions. No primary URL with no extras is no bridges at all (Telegram is
 * bring-your-own only, as before); extras without a primary are refused, since
 * every rule here and every existing row assumes the primary exists.
 */
export function parseTelegramBridges(
  primary: { url: string, adminKey: string, databaseUrl: string },
  extraRaw: string,
): DeploymentTelegramBridge[] {
  const raw = extraRaw.trim()
  if (!raw) {
    return primary.url
      ? [{ name: PRIMARY_TELEGRAM_BRIDGE, url: primary.url, adminKey: primary.adminKey, databaseUrl: primary.databaseUrl, newSessions: true }]
      : []
  }

  const fail = (why: string): never => {
    throw new Error(`NUXT_TELEGRAM_EXTRA_BRIDGES: ${why}`)
  }

  if (!primary.url) fail('extra bridges need the primary bridge too — set NUXT_TELEGRAM_URL')

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  }
  catch {
    fail('not valid JSON (expected an array of {name, url, adminKey, databaseUrl, newSessions?})')
  }
  if (!Array.isArray(parsed)) fail('expected a JSON array')
  const entries = parsed as unknown[]

  const extras: DeploymentTelegramBridge[] = entries.map((entry, index) => {
    const at = `entry ${index + 1}`
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail(`${at} is not an object`)
    const record = entry as Record<string, unknown>

    for (const key of Object.keys(record)) {
      // A typo such as "newSession" would otherwise do nothing, silently.
      if (!FIELDS.has(key)) fail(`${at} has an unknown field "${key.slice(0, 40)}"`)
    }
    const { name, url, adminKey, databaseUrl, newSessions } = record

    if (typeof name !== 'string' || !NAME.test(name)) fail(`${at}: "name" must be 1–20 of a-z, 0-9, -`)
    if (name === PRIMARY_TELEGRAM_BRIDGE) fail(`${at}: "name" may not be "${PRIMARY_TELEGRAM_BRIDGE}" (that is NUXT_TELEGRAM_URL)`)
    const label = `bridge "${name as string}"`
    if (typeof url !== 'string' || !isUrlWith(url, ['http:', 'https:'])) fail(`${label}: "url" must be an http(s) URL`)
    if (typeof adminKey !== 'string' || adminKey.length < MIN_ADMIN_KEY) fail(`${label}: "adminKey" must be at least ${MIN_ADMIN_KEY} characters`)
    if (typeof databaseUrl !== 'string' || !isUrlWith(databaseUrl, ['postgres:', 'postgresql:'])) fail(`${label}: "databaseUrl" must be a postgres:// URL`)
    if (newSessions !== undefined && typeof newSessions !== 'boolean') fail(`${label}: "newSessions" must be true or false`)

    return {
      name: name as string,
      url: url as string,
      adminKey: adminKey as string,
      databaseUrl: databaseUrl as string,
      newSessions: newSessions === true,
    }
  })

  const all: DeploymentTelegramBridge[] = [
    { name: PRIMARY_TELEGRAM_BRIDGE, url: primary.url, adminKey: primary.adminKey, databaseUrl: primary.databaseUrl, newSessions: false },
    ...extras,
  ]

  for (let i = 0; i < all.length; i++) {
    for (let j = i + 1; j < all.length; j++) {
      const [a, b] = [all[i]!, all[j]!]
      if (a.name === b.name) fail(`two bridges are named "${b.name}"`)
      if (sameBridgeOrigin(a.url, b.url)) fail(`bridges "${a.name}" and "${b.name}" have the same URL`)
      if (a.databaseUrl && b.databaseUrl && sameDatabase(a.databaseUrl, b.databaseUrl)) {
        fail(`bridges "${a.name}" and "${b.name}" name the same database; each bridge owns its own`)
      }
    }
  }

  const takingNew = extras.filter(bridge => bridge.newSessions)
  if (takingNew.length > 1) fail(`only one bridge may set "newSessions" (${takingNew.map(b => `"${b.name}"`).join(', ')} do)`)
  if (takingNew.length === 0) all[0]!.newSessions = true

  return all
}

/**
 * The shared reader pool's key for this bridge's database: the primary keeps
 * `tg:default`, an extra bridge gets `tg:default:<name>`. One key per database
 * matters — the pool cache treats a different URL under one key as a rotated
 * secret and would rebuild the pool on every alternating read.
 */
export function telegramBridgePoolKey(bridge: DeploymentTelegramBridge): string {
  return bridge.name === PRIMARY_TELEGRAM_BRIDGE ? 'tg:default' : `tg:default:${bridge.name}`
}

/** The setting that holds this bridge's reader URL, for error messages. */
export function telegramBridgeDatabaseSetting(bridge: DeploymentTelegramBridge | undefined): string {
  return !bridge || bridge.name === PRIMARY_TELEGRAM_BRIDGE
    ? 'NUXT_TELEGRAM_DATABASE_URL'
    : `"databaseUrl" of bridge "${bridge.name}" in NUXT_TELEGRAM_EXTRA_BRIDGES`
}

/** The bridge a connection's `base_url` names, or undefined (bring-your-own). */
export function findTelegramBridge(
  bridges: readonly DeploymentTelegramBridge[],
  baseUrl: string | undefined,
): DeploymentTelegramBridge | undefined {
  if (!baseUrl) return undefined
  return bridges.find(bridge => sameBridgeOrigin(bridge.url, baseUrl))
}

/** Where new connections are created. Undefined only when there is no bridge at all. */
export function newSessionTelegramBridge(
  bridges: readonly DeploymentTelegramBridge[],
): DeploymentTelegramBridge | undefined {
  return bridges.find(bridge => bridge.newSessions)
}

/** One line for the boot log: names and hosts, never keys or database URLs. */
export function describeTelegramBridges(bridges: readonly DeploymentTelegramBridge[]): string {
  const host = (url: string) => {
    try {
      return new URL(url).host
    }
    catch {
      return '(unparseable)'
    }
  }
  return bridges
    .map(bridge => `${bridge.name}=${host(bridge.url)}${bridge.databaseUrl ? '' : ' (no database URL)'}${bridge.newSessions ? ' [new connections]' : ''}`)
    .join(', ')
}
