import type { NuxtApp } from '#app'

/**
 * Whatever this page load already fetched, unless a refresh was asked for. The
 * catalogue only changes with a deploy, and Nuxt would otherwise fetch it again
 * each time a dialog mounts. Nothing is stored for a failed fetch, so opening
 * the dialog again retries it.
 */
function fetchedCatalogue(key: string, nuxtApp: NuxtApp, context: { cause: string }) {
  return context.cause.startsWith('refresh') ? undefined : nuxtApp.payload.data[key]
}

/**
 * A connection's tool catalogue (`GET /api/instances/:id/mcp-tools`). One key
 * per connection, so the token list and the setup dialogs share a single
 * request and its result.
 */
export function useToolCatalogue(instanceId: string) {
  return useFetch<{ tools: McpToolInfo[] }>(`/api/instances/${instanceId}/mcp-tools`, {
    key: `mcp-tools-${instanceId}`,
    lazy: true,
    dedupe: 'defer',
    getCachedData: fetchedCatalogue,
  })
}
