<script setup lang="ts">
import { CheckIcon, FolderIcon, InfoIcon, MinusIcon, PlusIcon, SearchIcon, UsersIcon, XIcon } from '@lucide/vue'
import { assertNever, connectionFamily } from '#shared/connection'

/**
 * The scope editor, shared by the create and edit flows so the two cannot
 * drift into disagreeing about what a scope is. One step of the setup flow at a
 * time (`section`); `TokenSetupFlow` keeps it mounted across steps, so the
 * fetches below run once and a chat added by number is not forgotten.
 */
type ScopeSection = 'actions' | 'reach' | 'sending' | 'review'

const props = defineProps<{
  instanceId: string
  kind: InstanceKind
  section: ScopeSection
  /** Name, holder, expiry — shown first on the review step. */
  basics?: { label: string, value: string }[]
  /** Whether the scope can send (`allowsSending`), decided by the flow that shows the sending step. */
  canSend: boolean
}>()
const emit = defineEmits<{ goto: [step: 'basics' | 'actions' | 'reach' | 'sending'] }>()
const scope = defineModel<TokenScope>({ required: true })
/**
 * The line appended to every message this token sends; `null` is off. Shown
 * only while the scope allows sending — the parent drops it on submit otherwise
 * (`disclaimerToSubmit`), so nothing hidden is stored.
 */
const disclaimer = defineModel<string | null>('disclaimer', { default: null })

function toggleDisclaimer(on: boolean) {
  disclaimer.value = on ? DEFAULT_SEND_DISCLAIMER : null
}

/**
 * Which axis this connection has, asked as a family rather than as
 * `kind === 'postgres'`.
 *
 * A kind check here is a boolean a new database kind falls off the wrong side
 * of: it would read as "not a database", fetch `/chats` (404), and render the
 * chat axis for something that has no chats. `connectionFamily` fails to
 * compile until the new kind has been placed, which is the whole point.
 */
const isDatabase = computed(() => connectionFamily(props.kind) === 'database')

/**
 * The chat axis's words. A mailbox scopes by folder on the same axis — its
 * token stores folder paths in `chat_jids` — so the section is shared and only
 * the vocabulary changes. A switch so a new messaging kind has to say what its
 * conversations are called rather than inheriting WhatsApp's.
 */
const chatAxis = computed(() => {
  switch (props.kind) {
    case 'whatsapp':
    case 'telegram':
    // A database never renders this section (it has the table axis instead).
    case 'postgres':
      return { blurb: 'Which conversations this token can read and reply in.', all: 'All chats', some: 'Only selected chats', search: 'Search conversations', addable: true }
    case 'imap':
      return { blurb: 'Which folders this token can list, search and read emails in. Saving drafts also needs the Drafts folder.', all: 'All folders', some: 'Only selected folders', search: 'Search folders', addable: false }
    default:
      return assertNever(props.kind, 'connection kind')
  }
})

// Deliberately not awaited. A top-level await makes setup() async, and Vue then
// withholds the entire component until every fetch settles — so the chats call,
// which can spend eight seconds inside Evolution's group lookup, would keep the
// Actions section (whose data is in-process and instant) off the screen with it.
// The dialog mounts on click, so that stall reads as a click that did nothing.
const { data: toolData, status: toolStatus } = useToolCatalogue(props.instanceId)
// Only the axis this kind actually has is fetched. `immediate: false` on the
// other one matters: asking a WhatsApp connection for its tables answers 404,
// and a 404 in the console on every open reads as a bug.
const { data: chatData, status: chatStatus } = useFetch<{ chats: ScopedChat[] }>(
  () => `/api/instances/${props.instanceId}/chats`,
  { lazy: true, immediate: !isDatabase.value },
)
const { data: tableData, status: tableStatus } = useFetch<{ tables: ScopedTable[], hasMore: boolean }>(
  () => `/api/instances/${props.instanceId}/tables`,
  { lazy: true, immediate: isDatabase.value, query: { limit: 500 } },
)

// Chats picked by JID may not be in the fetched list — a number added by hand,
// or one whose conversation has since aged out. Keep our own record of them so
// the selection can always be rendered with a name.
const extraChats = ref<ScopedChat[]>([])
const search = ref('')
const tableSearch = ref('')
const manualNumber = ref('')
const resolving = ref(false)
const manualError = ref('')

// 'idle' counts as loading: it is what status reads for the tick before the
// request is dispatched, and treating it as settled flashes the empty state.
const loading = (status: Ref<string>) => computed(() => status.value === 'idle' || status.value === 'pending')
const toolsLoading = loading(toolStatus)

const catalogue = computed(() => toolData.value?.tools ?? [])

/** The Actions step's groups. */
const toolGroups = computed(() => toolsByCategory(catalogue.value, scope.value))

const presets = computed(() => presetsFor(catalogue.value))
const preset = computed(() => presetOf(scope.value, catalogue.value))

function presetCopy(choice: ToolPreset): { title: string, blurb: string } {
  switch (choice) {
    case 'read':
      return { title: 'Read only', blurb: isDatabase.value ? 'Look at tables and run read-only queries. Nothing is changed.' : 'List, read and search. Nothing is sent or changed.' }
    case 'readSend':
      return { title: 'Read and send', blurb: 'Read, plus send messages and files as the account.' }
    case 'all':
      return { title: 'Everything', blurb: 'Every action, including ones added by later updates. Opt-in actions still need ticking.' }
    case 'custom':
      return { title: 'Custom', blurb: 'Pick actions one by one below.' }
    default:
      return assertNever(choice, 'tool preset')
  }
}

function pickPreset(choice: ToolPreset) {
  scope.value = applyPreset(scope.value, choice, catalogue.value)
}

/**
 * Tick or untick one action. Unticking an ordinary action under "All actions"
 * turns the token into a custom one holding every other ordinary action, which
 * is what the screen showed ticked a moment before.
 */
function setTools(tools: McpToolInfo[], on: boolean) {
  let next = scope.value
  // Ticking under "All actions" changes nothing for an ordinary action; unticking does.
  if (next.all_tools && !on && tools.some(tool => !tool.optIn)) next = applyPreset(next, 'custom', catalogue.value)
  const names = new Set(next.tool_names)
  for (const tool of tools) {
    if (next.all_tools && !tool.optIn) continue
    if (on) names.add(tool.name)
    else names.delete(tool.name)
  }
  scope.value = { ...next, tool_names: [...names] }
}

/** A group's own checkbox acts on its ordinary actions; opt-in ones are ticked one by one. */
function groupState(tools: McpToolInfo[]): boolean | 'indeterminate' {
  const ordinary = tools.filter(isOrdinaryTool)
  const held = ordinary.filter(tool => grantsTool(scope.value, tool)).length
  if (held === 0) return false
  return held === ordinary.length ? true : 'indeterminate'
}

const chatsLoading = loading(chatStatus)
const tablesLoading = loading(tableStatus)

const visibleTables = computed(() => {
  const rows = tableData.value?.tables ?? []
  const q = tableSearch.value.trim().toLowerCase()
  if (!q) return rows
  return rows.filter(t => t.qname.toLowerCase().includes(q))
})

const knownChats = computed<ScopedChat[]>(() => {
  const seen = new Map<string, ScopedChat>()
  for (const chat of [...(chatData.value?.chats ?? []), ...extraChats.value]) {
    if (!seen.has(chat.jid)) seen.set(chat.jid, chat)
  }
  return [...seen.values()]
})

const visibleChats = computed(() => {
  const q = search.value.trim().toLowerCase()
  if (!q) return knownChats.value
  return knownChats.value.filter(c =>
    c.name.toLowerCase().includes(q)
    || membersOf(c).some(jid => jid.toLowerCase().includes(q))
    || (c.phoneNumber?.includes(q) ?? false),
  )
})

/**
 * Every JID a picker row stands for. One, except for a WhatsApp person stored
 * under both a privacy alias (LID) and a phone number, whom the listing folds
 * into one row carrying both in `jids`.
 *
 * Scope stays a list of literal JIDs: ticking such a row writes both, so the
 * admin grants exactly the ids the row showed them, and nothing on the server
 * widens a token past what was ticked.
 */
function membersOf(chat: ScopedChat): string[] {
  return chat.jids?.length ? chat.jids : [chat.jid]
}

/** The row a stored JID belongs to, if it is listed. */
function chatFor(jid: string): ScopedChat | undefined {
  return knownChats.value.find(c => membersOf(c).includes(jid))
}

/** One chip per row, however many of its JIDs are in scope. */
const selectedChats = computed(() => {
  const chips = new Map<string, ScopedChat>()
  for (const jid of scope.value.chat_jids) {
    const chat = chatFor(jid) ?? { jid, name: jid.split('@')[0]! }
    if (!chips.has(chat.jid)) chips.set(chat.jid, chat)
  }
  return [...chips.values()]
})

/**
 * Ticked, unticked, or `indeterminate` when a token holds only some of a row's
 * JIDs — a token scoped before the two ids were linked, or by number. Shown,
 * never repaired silently: what an existing token reaches changes only when the
 * admin ticks the row, which then includes every JID it shows.
 */
function chatState(chat: ScopedChat): boolean | 'indeterminate' {
  const members = membersOf(chat)
  const held = members.filter(jid => scope.value.chat_jids.includes(jid)).length
  if (held === 0) return false
  return held === members.length ? true : 'indeterminate'
}

/**
 * Add or remove ids on one axis.
 *
 * One function rather than one per axis: the set-dedupe is the only logic here,
 * and it was being maintained in three copies that differed solely in which key
 * they rebuilt. A chat row passes every JID it shows, so they tick together.
 * Actions have their own (`setTools`): "All actions" changes what a tick means.
 */
type ScopeList = 'chat_jids' | 'table_names'

function toggle(key: ScopeList, values: string | string[], on: boolean) {
  const next = new Set(scope.value[key])
  for (const value of Array.isArray(values) ? values : [values]) on ? next.add(value) : next.delete(value)
  scope.value = { ...scope.value, [key]: [...next] }
}

/**
 * Check all / Uncheck all on one axis. They act on the rows on screen, so a
 * search narrows them: search "Family", Uncheck all, and only the Family rows
 * lose their tick — everything else picked stays picked.
 *
 * With no search, Uncheck all empties the axis outright, including entries no
 * row shows (a chat aged out of the listing, a table past the 500 listed), since
 * the chips above still list those and "all" should mean what it says.
 */
interface BulkState { shown: string[], filtered: boolean, canCheck: boolean, canUncheck: boolean }

function bulkState(key: ScopeList, shown: string[], query: string): BulkState {
  const held = new Set(scope.value[key])
  const filtered = query.trim() !== ''
  const checked = shown.filter(v => held.has(v)).length
  return {
    shown,
    filtered,
    canCheck: checked < shown.length,
    canUncheck: filtered ? checked > 0 : held.size > 0,
  }
}

function applyBulk(key: ScopeList, state: BulkState, on: boolean) {
  if (!on && !state.filtered) scope.value = { ...scope.value, [key]: [] }
  else toggle(key, state.shown, on)
}

const tableBulk = computed(() => bulkState('table_names', visibleTables.value.map(t => t.qname), tableSearch.value))
const chatBulk = computed(() => bulkState('chat_jids', visibleChats.value.flatMap(membersOf), search.value))

/**
 * The muted line under a chat's name: a number for a person, a size for a group.
 * Two chats can share a display name, and this is what tells them apart.
 *
 * Digits only, deliberately. Formatting a number for reading needs
 * country-specific rules, and this app never applies those locally.
 */
function secondaryLine(chat: ScopedChat): string {
  if (chat.synced === false) return 'not synced'
  if (chat.messages !== undefined) return chat.messages === 1 ? '1 email synced' : `${chat.messages} emails synced`
  if (chat.username) return `@${chat.username}`
  if (chat.isGroup) {
    if (!chat.participantCount) return ''
    return chat.participantCount === 1 ? '1 member' : `${chat.participantCount} members`
  }
  if (chat.number) return `+${chat.number}`
  // One person stored under a LID and a phone number: ticking writes both ids.
  if (membersOf(chat).length > 1) return `+${chat.phoneNumber ?? '?'} · 2 chats, LID and phone number`
  // A LID chat: the scope entry is the alias, not this number, so say so.
  return chat.phoneNumber ? `+${chat.phoneNumber} (via LID)` : ''
}

async function addByNumber() {
  manualError.value = ''
  const number = manualNumber.value.trim()
  if (!number) return

  resolving.value = true
  try {
    // WhatsApp resolves a phone number; Telegram an @username, t.me link or phone.
    const result = await $fetch<{ jid: string, name?: string, username?: string }>(
      `/api/instances/${props.instanceId}/chats/resolve`,
      { method: 'POST', body: props.kind === 'telegram' ? { query: number } : { number } },
    )
    if (props.kind === 'telegram') {
      if (!chatFor(result.jid)) {
        extraChats.value.push({ jid: result.jid, name: result.name?.trim() || result.jid, username: result.username })
      }
    }
    else if (!chatFor(result.jid)) {
      // The number under the name comes off the resolved JID, not what was typed:
      // Evolution's rules may have rewritten it, and the JID is what scope matches.
      const resolvedNumber = result.jid.split('@')[0]!
      extraChats.value.push({
        jid: result.jid,
        name: result.name?.trim() || resolvedNumber,
        isGroup: false,
        number: resolvedNumber,
      })
    }
    toggle('chat_jids', result.jid, true)
    manualNumber.value = ''
  }
  catch (err: any) {
    manualError.value = apiErrorMessage(err, 'Could not add that number')
  }
  finally {
    resolving.value = false
  }
}
</script>

<template>
  <!--
    One step at a time; the flow around it supplies the question and the
    buttons. Each section fills the space left and scrolls inside itself, and
    every min-w-0 on the way down is what lets a long name truncate rather than
    widen the dialog.
  -->
  <div class="flex min-h-0 min-w-0 flex-1 flex-col">
    <!-- ── actions ─────────────────────────────────────────────────────── -->
    <section v-if="section === 'actions'" class="flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-y-auto pr-1">
      <div v-if="toolsLoading" class="space-y-3" aria-busy="true">
        <span class="sr-only">Loading actions…</span>
        <Skeleton v-for="n in 4" :key="n" class="h-14 w-full" />
      </div>

      <template v-else>
        <RadioGroup
          :model-value="preset"
          class="grid gap-2 sm:grid-cols-2"
          @update:model-value="pickPreset($event as ToolPreset)"
        >
          <Label
            v-for="choice in presets"
            :key="choice"
            :for="`preset-${choice}`"
            class="flex cursor-pointer items-start gap-3 rounded-md border p-3 font-normal has-[[data-state=checked]]:border-primary has-[[data-state=checked]]:bg-accent/50"
          >
            <RadioGroupItem :id="`preset-${choice}`" :value="choice" class="mt-0.5" />
            <span class="min-w-0 flex-1">
              <span class="block text-sm font-medium">{{ presetCopy(choice).title }}</span>
              <span class="block text-xs text-muted-foreground">{{ presetCopy(choice).blurb }}</span>
            </span>
          </Label>
        </RadioGroup>

        <TooltipProvider :delay-duration="150">
          <div
            v-for="group in toolGroups"
            :key="group.category"
            class="space-y-2 rounded-md border p-3"
          >
            <div class="flex items-start gap-3">
              <Checkbox
                v-if="group.tools.some(isOrdinaryTool)"
                :id="`group-${group.category}`"
                :model-value="groupState(group.tools)"
                class="mt-0.5"
                @update:model-value="setTools(group.tools.filter(isOrdinaryTool), $event === true)"
              >
                <template #default="{ state }">
                  <MinusIcon v-if="state === 'indeterminate'" class="size-3.5" />
                  <CheckIcon v-else class="size-3.5" />
                </template>
              </Checkbox>
              <span v-else class="size-4 shrink-0" />
              <div class="min-w-0 flex-1">
                <Label :for="`group-${group.category}`" class="text-sm font-medium">{{ group.title }}</Label>
                <p class="text-xs text-muted-foreground">
                  {{ group.blurb }}
                </p>
              </div>
            </div>

            <div
              v-for="tool in group.tools"
              :key="tool.name"
              class="flex items-start gap-3 pl-7"
            >
              <Checkbox
                :id="`tool-${tool.name}`"
                :model-value="grantsTool(scope, tool)"
                class="mt-0.5"
                @update:model-value="setTools([tool], $event === true)"
              />
              <div class="min-w-0 flex-1">
                <div class="flex flex-wrap items-center gap-1.5">
                  <Label :for="`tool-${tool.name}`" class="font-normal">{{ tool.title }}</Label>
                  <Badge :variant="tool.readOnly ? 'secondary' : 'outline'" class="text-[10px]">
                    {{ tool.readOnly ? 'read' : 'write' }}
                  </Badge>
                  <Badge v-if="tool.optIn" variant="outline" class="border-dashed text-[10px]">
                    opt-in
                  </Badge>
                  <!-- Outside the label, so asking what it does never ticks it. -->
                  <Tooltip>
                    <TooltipTrigger as-child>
                      <button
                        type="button"
                        class="rounded-full text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        :aria-label="`What ${tool.title} does`"
                      >
                        <InfoIcon class="size-3.5" />
                      </button>
                    </TooltipTrigger>
                    <TooltipContent side="top" class="max-w-64 space-y-1 text-left">
                      <p>{{ tool.summary }}</p>
                      <p v-if="tool.optIn" class="opacity-70">
                        Not included in "Everything": granted only when ticked here.
                      </p>
                      <p v-if="tool.deprecated" class="opacity-70">
                        An older name kept so existing connectors keep working. Untick once nothing uses it.
                      </p>
                    </TooltipContent>
                  </Tooltip>
                </div>
                <p
                  v-if="tool.allTablesOnly && !scope.all_tables && grantsTool(scope, tool)"
                  class="mt-0.5 text-xs text-amber-700 dark:text-amber-400"
                >
                  Needs “All tables”: unavailable while this token is limited to selected tables.
                </p>
              </div>
            </div>
          </div>
        </TooltipProvider>
      </template>
    </section>

    <!-- ── tables (databases only) ─────────────────────────────────────── -->
    <section v-if="section === 'reach' && isDatabase" class="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
      <div class="shrink-0">
        <p class="text-xs text-muted-foreground">
          Which tables this token can reach. Checked against the query plan before
          any row is read, so a query that joins outside this list is refused
          rather than silently returning less.
        </p>
      </div>

      <ScopeModeRadio
        class="shrink-0"
        :model-value="scope.all_tables"
        name="tables"
        all-label="All tables the connection can read"
        some-label="Only selected tables"
        :bulk="tableBulk"
        @update:model-value="scope = { ...scope, all_tables: $event }"
        @bulk="applyBulk('table_names', tableBulk, $event)"
      />

      <div v-if="!scope.all_tables" class="flex min-h-0 min-w-0 flex-1 flex-col gap-3 rounded-md border p-3">
        <div v-if="scope.table_names.length" class="flex max-h-20 shrink-0 flex-wrap gap-1.5 overflow-y-auto">
          <Badge
            v-for="qname in scope.table_names"
            :key="qname"
            variant="secondary"
            class="max-w-full gap-1 font-mono text-[10px]"
            :title="qname"
          >
            <span class="truncate">{{ qname }}</span>
            <button type="button" class="shrink-0" aria-label="Remove table" @click="toggle('table_names', qname, false)">
              <XIcon class="size-3" />
            </button>
          </Badge>
        </div>

        <div class="relative shrink-0">
          <SearchIcon class="absolute left-2.5 top-2.5 size-4 text-muted-foreground" />
          <Input v-model="tableSearch" placeholder="Search tables" class="pl-8" />
        </div>

        <div v-if="tablesLoading" class="space-y-2" aria-busy="true">
          <span class="sr-only">Loading tables…</span>
          <Skeleton v-for="n in 4" :key="n" class="h-8 w-full" />
        </div>

        <p v-else-if="!visibleTables.length" class="py-2 text-xs text-muted-foreground">
          No tables to show. If this database is reachable but empty here, the role
          it connects as has no SELECT grant on anything.
        </p>

        <div v-else class="min-h-28 flex-1 space-y-1 overflow-y-auto">
          <div
            v-for="table in visibleTables"
            :key="table.qname"
            class="flex items-start gap-3 rounded-sm px-1 py-1.5 hover:bg-accent"
          >
            <Checkbox
              :id="`table-${table.qname}`"
              :model-value="scope.table_names.includes(table.qname)"
              class="mt-0.5"
              @update:model-value="toggle('table_names', table.qname, $event === true)"
            />
            <Label :for="`table-${table.qname}`" class="block min-w-0 flex-1 font-normal" :title="table.qname">
              <span class="block truncate font-mono text-xs">{{ table.qname }}</span>
              <span class="block text-xs text-muted-foreground">{{ table.kind }}</span>
            </Label>
          </div>
        </div>

        <p v-if="tableData?.hasMore" class="shrink-0 text-xs text-muted-foreground">
          More tables exist than are listed. Search to narrow the list.
        </p>
      </div>
    </section>

    <!-- ── chats (WhatsApp and Telegram), folders (IMAP) ───────────────── -->
    <section v-else-if="section === 'reach'" class="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
      <div class="shrink-0">
        <p class="text-xs text-muted-foreground">
          {{ chatAxis.blurb }}
        </p>
      </div>

      <ScopeModeRadio
        class="shrink-0"
        :model-value="scope.all_chats"
        name="chats"
        :all-label="chatAxis.all"
        :some-label="chatAxis.some"
        :bulk="chatBulk"
        @update:model-value="scope = { ...scope, all_chats: $event }"
        @bulk="applyBulk('chat_jids', chatBulk, $event)"
      />

      <div v-if="!scope.all_chats" class="flex min-h-0 min-w-0 flex-1 flex-col gap-3 rounded-md border p-3">
        <div v-if="selectedChats.length" class="flex max-h-20 shrink-0 flex-wrap gap-1.5 overflow-y-auto">
          <Badge
            v-for="chat in selectedChats"
            :key="chat.jid"
            variant="secondary"
            class="max-w-full gap-1"
            :title="chat.name"
          >
            <span class="truncate">{{ chat.name }}</span>
            <button type="button" class="shrink-0" :aria-label="`Remove ${chat.name}`" @click="toggle('chat_jids', membersOf(chat), false)">
              <XIcon class="size-3" />
            </button>
          </Badge>
        </div>

        <div class="relative shrink-0">
          <SearchIcon class="absolute top-1/2 left-2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input v-model="search" :placeholder="chatAxis.search" class="pl-8" />
        </div>

        <div class="min-h-28 flex-1 space-y-1 overflow-y-auto">
          <div v-if="chatsLoading" class="space-y-1" aria-busy="true" aria-live="polite">
            <span class="sr-only">Loading conversations…</span>
            <div v-for="n in 4" :key="n" class="flex items-center gap-3 px-2 py-1.5">
              <Skeleton class="size-4 rounded-sm" />
              <Skeleton class="size-8 rounded-full" />
              <div class="min-w-0 flex-1 space-y-1">
                <Skeleton class="h-3.5 w-32" />
                <Skeleton class="h-3 w-20" />
              </div>
            </div>
          </div>

          <p v-else-if="!knownChats.length" class="py-2 text-xs text-muted-foreground">
            <template v-if="kind === 'telegram'">
              No chats synced yet — they appear once the account is linked. Add one by
              username below.
            </template>
            <template v-else-if="kind === 'imap'">
              No folders yet — they appear after the mailbox's first sync, a minute or
              two after it is connected.
            </template>
            <template v-else>
              No conversations recorded yet — they appear here once messages are
              exchanged. Add a number directly below.
            </template>
          </p>

          <p v-else-if="!visibleChats.length" class="py-2 text-xs text-muted-foreground">
            Nothing matches “{{ search }}”.
          </p>

          <label
            v-for="chat in visibleChats"
            :key="chat.jid"
            class="flex cursor-pointer items-center gap-3 rounded-md px-2 py-1.5 hover:bg-accent"
          >
            <Checkbox
              :model-value="chatState(chat)"
              @update:model-value="toggle('chat_jids', membersOf(chat), $event === true)"
            >
              <template #default="{ state }">
                <MinusIcon v-if="state === 'indeterminate'" class="size-3.5" />
                <CheckIcon v-else class="size-3.5" />
              </template>
            </Checkbox>
            <img v-if="chat.profilePicUrl" :src="chat.profilePicUrl" alt="" class="size-8 rounded-full object-cover">
            <span v-else class="flex size-8 items-center justify-center rounded-full bg-muted">
              <FolderIcon v-if="kind === 'imap'" class="size-3.5" />
              <UsersIcon v-else-if="chat.isGroup" class="size-3.5" />
            </span>
            <span class="min-w-0 flex-1">
              <span class="block truncate text-sm">{{ chat.name }}</span>
              <span
                v-if="secondaryLine(chat)"
                class="block truncate text-xs text-muted-foreground tabular-nums"
              >{{ secondaryLine(chat) }}</span>
              <span
                v-if="chatState(chat) === 'indeterminate'"
                class="block text-xs text-amber-700 dark:text-amber-400"
              >Only one of this person's two chats is included. Tick to include both.</span>
            </span>
            <Badge v-if="chat.isGroup" variant="outline" class="text-[10px]">
              group
            </Badge>
          </label>
        </div>

        <div v-if="chatAxis.addable" class="shrink-0 space-y-1 border-t pt-3">
          <Label for="manual-number" class="text-xs">{{ kind === 'telegram' ? 'Add by @username or t.me link' : 'Add by phone number' }}</Label>
          <div class="flex gap-2">
            <Input
              id="manual-number"
              v-model="manualNumber"
              :placeholder="kind === 'telegram' ? '@username' : '5511999999999'"
              class="min-w-0 flex-1"
              @keydown.enter.prevent="addByNumber"
            />
            <Button
              type="button"
              variant="outline"
              size="icon"
              class="shrink-0"
              :disabled="resolving"
              :aria-label="kind === 'telegram' ? 'Add chat' : 'Add number'"
              @click="addByNumber"
            >
              <PlusIcon class="size-4" />
            </Button>
          </div>
          <p v-if="manualError" class="text-xs text-destructive">
            {{ manualError }}
          </p>
          <p v-else-if="kind === 'telegram'" class="text-xs text-muted-foreground">
            A person, group or channel with a public username. Checked with Telegram
            before it is added, so the account must be connected.
          </p>
          <p v-else class="text-xs text-muted-foreground">
            International format, no “+”. Checked against WhatsApp before it is added.
          </p>
        </div>
      </div>
    </section>

    <!-- ── sending (only while the scope can send) ─────────────────────── -->
    <section v-else-if="section === 'sending'" class="flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-y-auto">
      <NoticeCard title="Sending can get this account banned">
        <template #description>
          <p class="mt-1 text-xs text-muted-foreground">
            Your AI assistant will send from your real {{ kind === 'telegram' ? 'Telegram' : 'WhatsApp' }}
            account. Sending many messages, messaging people who have not
            messaged you first, or repeating the same text can get the account
            restricted or permanently banned. Keep volume low, and consider
            limiting the token to selected chats.
          </p>
        </template>
      </NoticeCard>

      <div class="space-y-2 rounded-md border p-3">
        <div class="flex items-start gap-3">
          <Checkbox
            id="send-disclaimer-on"
            :model-value="disclaimer !== null"
            class="mt-0.5"
            @update:model-value="toggleDisclaimer($event === true)"
          />
          <div class="min-w-0 flex-1">
            <Label for="send-disclaimer-on" class="font-normal">
              Add a disclaimer to sent messages
            </Label>
            <p class="mt-0.5 text-xs text-muted-foreground">
              Added on its own line at the end of every message, caption and
              forwarded message this token sends, and to a poll's question, so
              recipients know it came through an assistant. Reactions carry none.
            </p>
          </div>
        </div>
        <div v-if="disclaimer !== null" class="space-y-1 pl-7">
          <Input
            :model-value="disclaimer"
            aria-label="Disclaimer text"
            maxlength="200"
            :placeholder="DEFAULT_SEND_DISCLAIMER"
            @update:model-value="disclaimer = String($event)"
          />
          <p v-if="!disclaimer.trim()" class="text-xs text-muted-foreground">
            Blank — messages will be sent without a disclaimer.
          </p>
        </div>
      </div>
    </section>

    <!-- ── review ──────────────────────────────────────────────────────── -->
    <TokenScopeReview
      v-else-if="section === 'review'"
      :database="isDatabase"
      :scope="scope"
      :tools="catalogue"
      :reach-title="reachNounOf(kind)"
      :all-label="isDatabase ? 'All tables the connection can read' : chatAxis.all"
      :chat-names="selectedChats.map(chat => chat.name)"
      :can-send="canSend"
      :disclaimer="disclaimer"
      :basics="basics ?? []"
      @goto="emit('goto', $event)"
    />
  </div>
</template>
