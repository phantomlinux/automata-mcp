// Module resolve hook for loading the server's real .ts modules in plain Node
// (registered by nuxt-shim.mjs). Nuxt's bundler resolves two things Node can't:
//
//   - the aliases `#shared/*` (apps/web/shared) and `~~/*` / `@@/*` (apps/web);
//   - extensionless relative imports between .ts files (`./app-db`).
//
// Both are mapped to the .ts file; everything else goes to Node unchanged.
// Node itself strips the types (Node >= 22.18).

const WEB = new URL('../../', import.meta.url)

export async function resolve(specifier, context, next) {
  let target = specifier
  if (specifier.startsWith('#shared/')) target = new URL(`shared/${specifier.slice('#shared/'.length)}`, WEB).href
  else if (specifier.startsWith('~~/') || specifier.startsWith('@@/')) target = new URL(specifier.slice(3), WEB).href

  const relative = specifier.startsWith('./') || specifier.startsWith('../')
  const fromTs = context.parentURL?.endsWith('.ts') === true
  const aliased = target !== specifier
  if ((aliased || (relative && fromTs)) && !/\.[cm]?[jt]s$/.test(target)) {
    try {
      return await next(`${target}.ts`, context)
    }
    catch {
      // Not a .ts file: let Node report the original specifier.
    }
  }
  return next(target, context)
}
