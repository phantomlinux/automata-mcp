<script setup lang="ts">
import { TriangleAlertIcon } from '@lucide/vue'

// The operator's status note, top of every page — signed in or out, setup
// included — while `NUXT_PUBLIC_STATUS_NOTE` holds text. For incidents that
// reach every user at once (an upstream WhatsApp outage, planned maintenance),
// where per-connection alerts would each tell one person what everyone needs
// to hear.
//
// Public runtime config, so Nitro reads the variable at startup: changing it
// takes a restart, never a rebuild. Rendered as text through interpolation,
// never as HTML, so whatever the variable holds can't inject markup.
const note = computed(() => {
  const text = useRuntimeConfig().public.statusNote
  return typeof text === 'string' ? text.trim() : ''
})
</script>

<template>
  <div v-if="note" role="status" class="border-b border-amber-500/40 bg-amber-500/10">
    <p class="mx-auto flex max-w-5xl items-start gap-2 px-6 py-2 text-sm">
      <TriangleAlertIcon class="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" />
      <span class="whitespace-pre-line">{{ note }}</span>
    </p>
  </div>
</template>
