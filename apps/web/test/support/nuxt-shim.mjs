// Loads the server's REAL modules in plain Node for DB-backed tests.
//
// Server code calls Nuxt/Nitro auto-imports (`appDb`, `getRow`, `createError`,
// `useRuntimeConfig`, …) as free identifiers, which at runtime are looked up on
// `globalThis`. This file:
//
//   1. registers nuxt-hooks.mjs (aliases, extensionless .ts imports);
//   2. reads which module exports each server auto-import from the generated
//      `.nuxt/types/nitro-imports.d.ts` (written by `nuxt prepare`, which
//      `pnpm install` runs) and defines a global getter per name that returns
//      the real export once `loadServer()` has imported that module;
//   3. replaces only what needs infrastructure the tests don't run:
//        useRuntimeConfig          → `config` below, a mutable object tests flip
//                                    (Nitro's runtime config needs a Nitro app)
//        createError               → an Error with statusCode/statusMessage (h3)
//        registerConnectionWebhook → no-op (it calls the Evolution API over HTTP)
//        lidLinks                  → `links` below (the real read needs Evolution's
//                                    chat indexes and its 30-min cache; the real
//                                    `linkedJidOf` still interprets the result)
//      plus `override[name]`, a per-test replacement of any auto-import (e.g. a
//      guard that never resolves, a database that never answers). Empty = real.
//
// Everything else is real: app-db's pool + migrations, mcp-auth's
// authorizeToken, entitlements, mcp-scope, net-guard (allowPrivateTargets on in
// `config`; its own-infrastructure check stays on), evolution-db's
// readChatMessagesSince over the test DB's `public."Message"`, deadline.ts.

import { register } from 'node:module'
import { readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'

register(new URL('./nuxt-hooks.mjs', import.meta.url))

const WEB = fileURLToPath(new URL('../../', import.meta.url))

export const config = {
  databaseUrl: '',
  evolutionUrl: '',
  evolutionDatabaseUrl: '',
  telegramUrl: '',
  telegramDatabaseUrl: '',
  telegramExtraBridges: '',
  allowPrivateTargets: true,
  webhookSecret: 'test-webhook-secret',
  messageWebhooksPerOrg: '',
  messageWebhooksPerConnection: '',
  messageWebhookConnectionRatePerMinute: '',
  public: {},
}

export const NO_LINKS = { pnOf: new Map(), lidOf: new Map(), unlinkedLids: 0, available: true }
/** What the `lidLinks` double answers; tests assign it. */
export const links = { current: NO_LINKS }

/** Per-test replacements of auto-imports by name. Tests delete what they set. */
export const override = {}

const doubles = {
  useRuntimeConfig: () => config,
  createError: (opts) => {
    const message = opts.statusMessage ?? opts.message ?? 'error'
    return Object.assign(new Error(message), { statusCode: opts.statusCode, statusMessage: message, data: opts.data, cause: opts.cause })
  },
  registerConnectionWebhook: async () => {},
  lidLinks: async () => links.current,
}

// name → absolute module path (without extension), from Nitro's generated list.
const source = new Map()
let generated
try {
  generated = readFileSync(`${WEB}.nuxt/types/nitro-imports.d.ts`, 'utf8')
}
catch {
  throw new Error('test harness: .nuxt/types/nitro-imports.d.ts is missing; run `pnpm install` (it runs nuxt prepare)')
}
for (const [, names, path] of generated.matchAll(/^export \{([^}]*)\} from '([^']+)'/gm)) {
  if (!path.startsWith(WEB)) continue
  for (const entry of names.split(',')) {
    const [name, alias] = entry.trim().split(/\s+as\s+/)
    if (name) source.set(alias ?? name, path)
  }
}

const loaded = new Map()

for (const name of new Set([...source.keys(), ...Object.keys(doubles)])) {
  if (name in globalThis) continue
  Object.defineProperty(globalThis, name, {
    configurable: true,
    get() {
      if (override[name]) return override[name]
      if (doubles[name]) return doubles[name]
      const path = source.get(name)
      const mod = loaded.get(path)
      if (!mod) throw new Error(`test harness: auto-import ${name} comes from ${path}, which loadServer() did not import`)
      return mod[name]
    },
  })
}

/**
 * Real server modules the code under test reaches through auto-imports. Order
 * matters only for a module calling an auto-import at its top level (mentions.ts
 * builds a cache with `staleWhileFailing`): its provider comes first.
 */
const MODULES = [
  'server/utils/lookup-cache', 'server/utils/app-db', 'server/utils/net-guard', 'server/utils/mcp-auth', 'server/utils/mcp-scope',
  'server/utils/whatsapp-identity', 'server/utils/evolution-db', 'server/utils/pg-pool',
  'server/utils/keyed-resource', 'server/utils/entitlements', 'server/utils/deadline', 'server/utils/org',
  'server/utils/tokens', 'server/utils/scope-schema', 'server/utils/tool-calls', 'server/utils/evolution', 'server/utils/telegram-bridges', 'server/utils/telegram',
  'server/utils/message-webhook-core', 'server/utils/message-webhooks',
]

/** Import the real modules; returns them keyed by basename. */
export async function loadServer() {
  const out = {}
  for (const rel of MODULES) {
    const mod = await import(pathToFileURL(`${WEB}${rel}.ts`).href)
    loaded.set(`${WEB}${rel}`, mod)
    out[rel.split('/').pop()] = mod
  }
  return out
}

/** The real export behind an auto-import name, bypassing `override`. */
export function real(name) {
  return loaded.get(source.get(name))?.[name]
}
