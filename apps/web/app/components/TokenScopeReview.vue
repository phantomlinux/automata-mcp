<script setup lang="ts">
/**
 * The last step of token setup, and the first one an edit opens on: every
 * answer on one screen, each with the step that changes it. Reads only — what
 * it shows is computed from the same scope the steps edit.
 */
const props = defineProps<{
  scope: TokenScope
  tools: readonly McpToolInfo[]
  /** A database token: its reach is the table axis, not chats or folders. */
  database: boolean
  /** "Chats", "Folders" or "Tables". */
  reachTitle: string
  /** What an open axis is called: "All chats", "All tables the connection can read". */
  allLabel: string
  /** Names of the selected chats or folders, for a chat-axis kind. */
  chatNames: string[]
  canSend: boolean
  disclaimer: string | null
  basics: { label: string, value: string }[]
}>()
const emit = defineEmits<{ goto: [step: 'basics' | 'actions' | 'reach' | 'sending'] }>()

const SHOWN = 8

/** Granted actions by category, in the order the Actions step lists them. */
const actionLines = computed(() => toolsByCategory(props.tools, props.scope)
  .map(group => ({ title: group.title, tools: group.tools.filter(tool => grantsTool(props.scope, tool)) }))
  .filter(line => line.tools.length > 0))

/** Opt-in actions "Everything" leaves out, named so the review says what it does not grant. */
const withheldOptIn = computed(() => props.tools.filter(tool => tool.optIn && !grantsTool(props.scope, tool)))

/** Granted actions a table-scoped token will not get (`allTablesOnly`). */
const unavailable = computed(() => props.scope.all_tables
  ? []
  : props.tools.filter(tool => tool.allTablesOnly && grantsTool(props.scope, tool)))

const reachOpen = computed(() => props.database ? props.scope.all_tables : props.scope.all_chats)
const reachNames = computed(() => props.database ? props.scope.table_names : props.chatNames)

function shortList(names: string[]): string {
  const shown = names.slice(0, SHOWN).join(', ')
  return names.length > SHOWN ? `${shown} and ${names.length - SHOWN} more` : shown
}
</script>

<template>
  <div class="min-h-0 flex-1 overflow-y-auto">
    <dl class="divide-y rounded-md border">
      <div v-for="row in basics" :key="row.label" class="flex items-start gap-4 p-3">
        <dt class="w-24 shrink-0 text-xs text-muted-foreground">
          {{ row.label }}
        </dt>
        <dd class="min-w-0 flex-1 truncate text-sm">
          {{ row.value }}
        </dd>
        <Button type="button" variant="ghost" size="xs" @click="emit('goto', 'basics')">
          Change
        </Button>
      </div>

      <div class="flex items-start gap-4 p-3">
        <dt class="w-24 shrink-0 text-xs text-muted-foreground">
          Actions
        </dt>
        <dd class="min-w-0 flex-1 space-y-1 text-sm">
          <p v-if="scope.all_tools" class="font-medium">
            Everything, including actions added by later updates
          </p>
          <p v-for="line in actionLines" :key="line.title">
            <span class="text-muted-foreground">{{ line.title }}:</span>
            {{ line.tools.map(tool => tool.title).join(', ') }}
          </p>
          <p v-if="withheldOptIn.length" class="text-xs text-muted-foreground">
            Not granted (opt-in): {{ withheldOptIn.map(tool => tool.title).join(', ') }}
          </p>
          <p v-if="unavailable.length" class="text-xs text-amber-700 dark:text-amber-400">
            {{ unavailable.map(tool => tool.title).join(', ') }} needs “All tables” and will not be
            available to this token.
          </p>
        </dd>
        <Button type="button" variant="ghost" size="xs" @click="emit('goto', 'actions')">
          Change
        </Button>
      </div>

      <div class="flex items-start gap-4 p-3">
        <dt class="w-24 shrink-0 text-xs text-muted-foreground">
          {{ reachTitle }}
        </dt>
        <dd class="min-w-0 flex-1 text-sm">
          <template v-if="reachOpen">
            {{ allLabel }}
          </template>
          <template v-else>
            {{ shortList(reachNames) || 'None selected' }}
          </template>
        </dd>
        <Button type="button" variant="ghost" size="xs" @click="emit('goto', 'reach')">
          Change
        </Button>
      </div>

      <div v-if="canSend" class="flex items-start gap-4 p-3">
        <dt class="w-24 shrink-0 text-xs text-muted-foreground">
          Disclaimer
        </dt>
        <dd class="min-w-0 flex-1 text-sm">
          <template v-if="disclaimer?.trim()">
            “{{ disclaimer.trim() }}” on every message it sends
          </template>
          <span v-else class="text-amber-700 dark:text-amber-400">Off — messages go out without one</span>
        </dd>
        <Button type="button" variant="ghost" size="xs" @click="emit('goto', 'sending')">
          Change
        </Button>
      </div>
    </dl>
  </div>
</template>
