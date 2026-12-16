<script setup lang="ts">
import { RotateCwIcon, SmartphoneIcon } from '@lucide/vue'
import type { RouteLocationRaw } from 'vue-router'

/**
 * "Having trouble connecting?" under a pairing QR (#386). Replaces the list of
 * likely causes WhatsApp's screen used to carry (#258): users who were stuck
 * did not get through by reading causes, they got through by refreshing the
 * page, or by deleting the connection and creating it again. So it offers
 * exactly those two, in that order, as buttons. WhatsApp adds a third: pairing
 * by phone-number code, for phones that refuse the QR (the panel only asks for
 * it; the pairing screen shows the number form).
 *
 * Managers only — the panels show a QR to nobody else, and delete is refused
 * to anyone who does not manage the connection.
 */
const props = withDefaults(defineProps<{
  id: string
  label?: string
  kind: InstanceKind
  /** First-run setup: delete returns to its form, and refresh stays inside the run. */
  setup?: boolean
  /** Offer "Link with phone number instead" (WhatsApp, while pairing by QR). */
  phoneCode?: boolean
}>(), { label: undefined, setup: false, phoneCode: false })

/**
 * `restart`: setup only — a reload would end the run (`welcome:active` is per
 * page load), so the panel restarts pairing in place.
 * `phoneCode`: the user chose to pair by phone-number code.
 */
const emit = defineEmits<{ restart: [], phoneCode: [] }>()

const open = defineModel<boolean>('open', { default: false })

function refreshPage() {
  if (props.setup) emit('restart')
  else window.location.reload()
}

/** Back to the create form, with this connector already picked. */
const next = computed<RouteLocationRaw>(() => ({
  path: props.setup ? '/welcome' : '/instances/new',
  query: { kind: props.kind },
}))
</script>

<template>
  <details
    class="w-full max-w-sm rounded-md border p-3 text-sm"
    :open="open"
    @toggle="open = ($event.target as HTMLDetailsElement).open"
  >
    <summary class="cursor-pointer font-medium">
      Having trouble connecting?
    </summary>
    <ol class="mt-3 space-y-3">
      <li class="flex items-center justify-between gap-3">
        <div>
          <p class="font-medium">
            1. Refresh the page
          </p>
          <p class="text-muted-foreground">
            Loads a fresh code.
          </p>
        </div>
        <Button variant="outline" size="sm" class="shrink-0" @click="refreshPage">
          <RotateCwIcon class="size-4" />
          Refresh
        </Button>
      </li>
      <li class="flex items-center justify-between gap-3">
        <div>
          <p class="font-medium">
            2. Delete it and try again
          </p>
          <p class="text-muted-foreground">
            If refreshing didn't help. Removes this connection and takes you back to set it up again.
          </p>
        </div>
        <div class="shrink-0">
          <DeleteConnectionDialog
            :id="id"
            :label="label"
            :kind="kind"
            :next="next"
            trigger-label="Delete and try again"
            trigger-variant="outline"
            trigger-size="sm"
          />
        </div>
      </li>
      <li v-if="phoneCode" class="flex items-center justify-between gap-3">
        <div>
          <p class="font-medium">
            3. Link with phone number instead
          </p>
          <p class="text-muted-foreground">
            If your phone won't scan the code. Enter a code on your phone instead.
          </p>
        </div>
        <Button variant="outline" size="sm" class="shrink-0" @click="emit('phoneCode')">
          <SmartphoneIcon class="size-4" />
          Use number
        </Button>
      </li>
    </ol>
    <p v-if="kind === 'whatsapp'" class="mt-3 text-xs text-muted-foreground">
      If WhatsApp itself says it couldn't link the device, wait a few hours before
      trying again: WhatsApp limits how often a number can link devices, and more
      attempts can extend the wait.
    </p>
  </details>
</template>
