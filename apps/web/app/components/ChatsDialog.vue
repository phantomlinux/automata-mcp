<script setup lang="ts">
import { ArrowUpDownIcon, ChevronDownIcon, ChevronUpIcon, RefreshCwIcon, SearchIcon, UserIcon, UsersIcon } from '@lucide/vue'
import { TELEGRAM_HISTORY_MESSAGES_PER_CHAT } from '#shared/history'

/**
 * Every conversation on the account, as a paged table.
 *
 * Opened from the dashboard's "Chats" stat card. The two numbers do not measure
 * the same thing and must not be subtracted from one another: the card is
 * Evolution's `_count.Chat`, rows in its `Chat` table, while this list is
 * `DISTINCT ON (remoteJid)` over `"Message"`. History sync records a chat for
 * every conversation the phone lists but keeps only the messages it was actually
 * sent, so a shortfall here is usually conversations with nothing stored to show
 * — not a page boundary.
 *
 * Searching, sorting and paging all happen on the server, over the whole
 * account. They used to happen here over whatever had been fetched, which meant
 * a search answered about the loaded pool rather than about the account — and
 * the pool was capped. The server now walks the listing once into a short-lived
 * cache and answers from it, so a page is a page of everything.
 */
const props = defineProps<{
  instanceId: string
  /** WhatsApp shows a phone number beside each chat; Telegram shows its @username. */
  kind: InstanceKind
  open: boolean
  /** The dashboard's chat count. Explains a shortfall; never decides whether to fetch. */
  total?: number
  /**
   * Telegram only: what a chat whose history stopped at the per-chat message
   * limit offers. `load` = a button fetching more (a manager, on a plan that
   * allows it); `upgrade` = the Upgrade link (a manager whose plan does not —
   * `UpgradeLink` itself hides it from members); `view` = the fact alone.
   * Decided by the panel from `canManage` and `historyLimitedByPlan`; the
   * server refuses regardless.
   */
  moreHistory?: 'load' | 'upgrade' | 'view'
  /**
   * Telegram only: broadcast channels' older posts are not imported unless a
   * manager imports one channel at a time (the bridge's `channelHistory` false).
   * Said once at the top, beside the per-row line.
   */
  channelsSkipped?: boolean
}>()

const emit = defineEmits<{ 'update:open': [boolean] }>()

type SortKey = 'name' | 'number' | 'type' | 'last'

interface ChatPageResponse {
  chats: ScopedChat[]
  hasMore: boolean
  total?: number
  /** WhatsApp only: the cached listing is capped. */
  truncated?: boolean
  /** WhatsApp only: Evolution could not be asked for all of it. */
  incomplete?: boolean
}

const truncated = ref(false)
const incomplete = ref(false)

/**
 * Deferred, for the same reason as the token scope picker: a cold listing can
 * spend seconds inside Evolution's contact and group lookups, and awaiting it in
 * setup would hold the whole dialog off the screen — which reads as a click that
 * did nothing. Nothing is fetched until the dialog is actually opened.
 */
const table = useTablePage<ScopedChat, SortKey>({
  sort: 'last',
  dir: 'desc',
  descendingFirst: ['last'],
  async load({ page, limit, q, sort, dir }) {
    const response = await $fetch<ChatPageResponse>(
      `/api/instances/${props.instanceId}/chats`,
      { query: { page, limit, q, sort, dir } },
    )

    truncated.value = response.truncated === true
    incomplete.value = response.incomplete === true

    return { rows: response.chats, hasMore: response.hasMore, total: response.total }
  },
})

watch(() => props.open, (open) => {
  if (!open) return
  truncated.value = false
  incomplete.value = false
  table.reset()
})

/**
 * The list is short and there is no next page — so the missing conversations are
 * ones Evolution cannot list, not ones behind an offset.
 *
 * `total` has to have been measured for this to mean anything. Read as `?? 0` it
 * is true on every first render, which put "showing 0 conversations" under a
 * table that was still loading.
 */
const unlistable = computed(() =>
  !table.loading.value && table.total.value !== undefined
  && !table.hasMore.value && !truncated.value && !incomplete.value
  && !table.q.value.trim()
  && table.total.value < (props.total ?? 0),
)

/**
 * The identifier shown beside a chat's name: a phone number, or a Telegram
 * @username. A WhatsApp LID chat shows the number behind it when WhatsApp
 * revealed one; otherwise nothing, since its own digits are not a number.
 */
function secondaryId(chat: ScopedChat): string | undefined {
  return props.kind === 'telegram' ? chat.username : chat.number ?? chat.phoneNumber
}

const columns = computed<{ key: SortKey, label: string }[]>(() => [
  { key: 'name', label: 'Name' },
  { key: 'number', label: props.kind === 'telegram' ? 'Username' : 'Number' },
  { key: 'type', label: 'Type' },
  { key: 'last', label: 'Last message' },
])

/** The timestamp shown in the last column. */
function lastActivity(chat: ScopedChat): string | undefined {
  return chat.lastMessageAt ?? chat.updatedAt
}

const count = new Intl.NumberFormat()
const perChat = count.format(TELEGRAM_HISTORY_MESSAGES_PER_CHAT)

const day = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' })

/** "Synced back to 13 Nov 2026", or nothing when history has not stopped short. */
function historyLine(chat: ScopedChat): string | undefined {
  if (props.kind !== 'telegram' || !chat.historyStopped) return undefined
  const ms = chat.historyFrom ? Date.parse(chat.historyFrom) : Number.NaN
  const from = Number.isNaN(ms) ? undefined : day.format(ms)
  switch (chat.historyStopped) {
    case 'count':
      return from ? `Synced back to ${from} (${perChat} messages)` : `Stopped at ${perChat} older messages`
    case 'days':
      return from ? `Synced back to ${from} (this account's history limit)` : undefined
    case 'skipped':
      return 'Older posts not imported (channels are skipped by default)'
    case 'inaccessible':
      return 'Telegram does not allow reading older history here'
  }
}

/** A broadcast channel: fetching its history is what this warns about each time. */
function isChannel(chat: ScopedChat): boolean {
  return props.kind === 'telegram' && chat.telegramType === 'channel'
}

/**
 * The channel waiting on the warning. Asked **every time**, one channel at a
 * time — fetching many channels' history is the pattern Telegram restricts
 * accounts for, so nothing here imports more than the one row confirmed.
 */
const warningFor = ref<ScopedChat>()
// Apart from `warningFor`, so the title keeps its name while the dialog closes.
const warningOpen = ref(false)

function askToLoad(chat: ScopedChat) {
  if (!isChannel(chat)) return void loadMore(chat)
  warningFor.value = chat
  warningOpen.value = true
}

function confirmWarning() {
  warningOpen.value = false
  if (warningFor.value) void loadMore(warningFor.value)
}

/**
 * Asks the bridge for another page of this chat's history — or, for a channel
 * skipped by default, its history at all. The row is updated in place — it is
 * fetching again — rather than reloading the page, which would move the row if
 * anything arrived meanwhile.
 */
const loadingMore = ref(new Set<string>())
/**
 * The chat under the pointer, so its row and its history row highlight
 * together. Set only for a chat that has a history row: a single row highlights
 * in CSS, and setting this re-renders the whole table.
 */
const hovered = ref<string>()
const { run } = useApiAction()

async function loadMore(chat: ScopedChat) {
  if (loadingMore.value.has(chat.jid)) return
  loadingMore.value.add(chat.jid)
  const importing = chat.historyStopped === 'skipped'
  const done = await run(
    () => $fetch<{ chatId: string, count: number, limit: number }>(`/api/instances/${props.instanceId}/telegram/backfill`, {
      method: 'POST',
      body: { chatId: chat.jid, channel: importing },
    }),
    importing
      ? {
          success: `Importing up to ${perChat} older posts from ${chat.name}. They arrive gradually, alongside the rest of this account's history.`,
          failure: 'Could not import this channel\'s history',
        }
      : {
          success: `Loading up to ${perChat} more messages for ${chat.name}. They arrive over the next few minutes.`,
          failure: 'Could not load more history',
        },
  )
  if (done) {
    chat.historyStopped = undefined
    chat.historyFrom = undefined
  }
  loadingMore.value.delete(chat.jid)
}
/**
 * WhatsApp groups: ask for the group's name to be looked up again — a rename
 * otherwise shows only after the weekly refresh. The server queues it first in
 * the account's next paced lookup and never asks WhatsApp itself, so the new
 * name arrives later, not in this response. One pending per row here.
 */
const refreshing = ref(new Set<string>())

async function refreshName(chat: ScopedChat) {
  if (refreshing.value.has(chat.jid)) return
  refreshing.value.add(chat.jid)
  await run(
    () => $fetch<{ queued: boolean }>(`/api/instances/${props.instanceId}/chats/refresh-name`, { method: 'POST', body: { jid: chat.jid } }),
    {
      success: `Asking WhatsApp for this group's current name. It shows here within 15 minutes — reopen the list to see it.`,
      failure: 'Could not refresh the group name',
    },
  )
  refreshing.value.delete(chat.jid)
}

const stamp = new Intl.DateTimeFormat(undefined, {
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
})

function formatLastActivity(chat: ScopedChat): string {
  const iso = lastActivity(chat)
  if (!iso) return '—'
  const ms = Date.parse(iso)
  return Number.isNaN(ms) ? '—' : stamp.format(ms)
}
</script>

<template>
  <Dialog :open="open" @update:open="value => emit('update:open', value)">
    <DialogContent class="max-h-[85vh] sm:max-w-3xl">
      <DialogHeader>
        <DialogTitle>Chats</DialogTitle>
        <DialogDescription v-if="kind === 'telegram'">
          Every chat synced for this account — new messages as they arrive, and older
          history within this connection's sync limits.
          <template v-if="channelsSkipped">
            Broadcast channels are the exception: only posts that arrived after linking
            are imported, unless you import a channel's older posts from its row.
          </template>
        </DialogDescription>
        <DialogDescription v-else>
          Every conversation this account has recorded — the history imported at
          pairing plus everything since.
        </DialogDescription>
      </DialogHeader>

      <div class="relative">
        <SearchIcon class="absolute top-1/2 left-2 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          v-model="table.q.value"
          :placeholder="kind === 'telegram' ? 'Search by name or username' : 'Search by name or number'"
          class="pl-8"
        />
      </div>

      <!--
        The max height goes on the table's own container, not on this wrapper:
        that container is the scrolling element, and a sticky header only sticks
        to its nearest scrolling ancestor.
      -->
      <div class="min-h-0 rounded-md border [&_[data-slot=table-container]]:max-h-[60vh]">
        <Table>
          <TableHeader class="sticky top-0 z-10 bg-background">
            <TableRow>
              <TableHead
                v-for="column in columns"
                :key="column.key"
                :aria-sort="table.ariaSort(column.key)"
              >
                <button
                  type="button"
                  class="flex w-full cursor-pointer items-center gap-1.5 rounded-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
                  @click="table.toggleSort(column.key)"
                >
                  {{ column.label }}
                  <ChevronUpIcon v-if="table.sort.value === column.key && table.dir.value === 'asc'" class="size-3.5" />
                  <ChevronDownIcon v-else-if="table.sort.value === column.key" class="size-3.5" />
                  <ArrowUpDownIcon v-else class="size-3.5 text-muted-foreground/50" />
                </button>
              </TableHead>
            </TableRow>
          </TableHeader>

          <TableBody>
            <template v-if="table.loading.value">
              <TableRow v-for="n in 6" :key="n">
                <TableCell>
                  <div class="flex items-center gap-3">
                    <Skeleton class="size-8 shrink-0 rounded-full" />
                    <Skeleton class="h-4 w-36" />
                  </div>
                </TableCell>
                <TableCell><Skeleton class="h-4 w-28" /></TableCell>
                <TableCell><Skeleton class="h-4 w-16" /></TableCell>
                <TableCell><Skeleton class="h-4 w-32" /></TableCell>
              </TableRow>
            </template>

            <TableRow v-else-if="!table.rows.value.length && table.q.value.trim()">
              <TableCell colspan="4" class="py-8 text-center text-sm text-muted-foreground">
                Nothing matches “{{ table.q.value }}”.
              </TableCell>
            </TableRow>

            <TableRow v-else-if="!table.rows.value.length">
              <TableCell colspan="4" class="py-8 text-center text-sm text-muted-foreground">
                <template v-if="kind === 'telegram'">
                  No chats synced yet. They appear here once the account is linked and
                  its chat list has synced.
                </template>
                <template v-else>
                  No conversations recorded yet. They appear here once messages are
                  exchanged, or once a history import completes.
                </template>
              </TableCell>
            </TableRow>

            <!-- v-for and v-else cannot share an element: v-if wins the priority
                 contest and the v-else loses its adjacent branch. -->
            <template v-else>
              <template v-for="chat in table.rows.value" :key="chat.jid">
                <!--
                  A chat whose history stopped short gets a second, full-width row
                  for that line: inside the name cell it overflowed into the next
                  columns. The pair hovers as one and shares one bottom border.
                -->
                <TableRow
                  :class="[historyLine(chat) && 'border-b-0', hovered === chat.jid && 'bg-muted/50']"
                  @mouseenter="hovered = historyLine(chat) ? chat.jid : undefined"
                  @mouseleave="hovered = undefined"
                >
                  <TableCell class="max-w-[18rem]">
                    <div class="flex items-center gap-3">
                      <img
                        v-if="chat.profilePicUrl"
                        :src="chat.profilePicUrl"
                        alt=""
                        class="size-8 shrink-0 rounded-full object-cover"
                      >
                      <span v-else class="flex size-8 shrink-0 items-center justify-center rounded-full bg-muted">
                        <UsersIcon v-if="chat.isGroup" class="size-3.5 text-muted-foreground" />
                        <UserIcon v-else class="size-3.5 text-muted-foreground" />
                      </span>
                      <div class="min-w-0">
                        <span class="flex items-center gap-1.5">
                          <span class="truncate" :title="chat.name">{{ chat.name }}</span>
                          <button
                            v-if="kind === 'whatsapp' && chat.isGroup"
                            type="button"
                            class="shrink-0 cursor-pointer rounded-sm p-0.5 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-default disabled:opacity-50"
                            title="Refresh name — renamed in WhatsApp? Ask for the current name"
                            aria-label="Refresh group name"
                            :disabled="refreshing.has(chat.jid)"
                            @click="refreshName(chat)"
                          >
                            <RefreshCwIcon class="size-3" :class="{ 'animate-spin': refreshing.has(chat.jid) }" />
                          </button>
                        </span>
                      </div>
                    </div>
                  </TableCell>

                  <!--
                    Digits only, deliberately. Formatting a number for reading needs
                    country-specific rules, and this app never applies those locally.
                  -->
                  <TableCell class="tabular-nums">
                    <template v-if="kind === 'telegram'">
                      {{ chat.username ? `@${chat.username}` : '—' }}
                    </template>
                    <template v-else>
                      <span
                        v-if="!chat.number && chat.phoneNumber"
                        :title="(chat.jids?.length ?? 0) > 1
                          ? 'WhatsApp stored this person\'s messages under two ids, their privacy alias (LID) and their phone number. Both are shown here as one conversation.'
                          : 'This chat is addressed by a WhatsApp privacy alias (LID). WhatsApp revealed this number on a message in it.'"
                      >
                        +{{ chat.phoneNumber }}
                        <span class="text-xs text-muted-foreground">{{ (chat.jids?.length ?? 0) > 1 ? '2 ids' : 'via LID' }}</span>
                      </span>
                      <template v-else>
                        {{ secondaryId(chat) ? `+${secondaryId(chat)}` : '—' }}
                      </template>
                    </template>
                  </TableCell>

                  <TableCell>
                    <Badge :variant="chat.isGroup ? 'outline' : 'secondary'" class="text-[10px]">
                      {{ isChannel(chat) ? 'channel' : chat.isGroup ? 'group' : 'contact' }}
                    </Badge>
                  </TableCell>

                  <TableCell class="tabular-nums" :title="lastActivity(chat) ?? ''">
                    {{ formatLastActivity(chat) }}
                  </TableCell>
                </TableRow>
                <TableRow
                  v-if="historyLine(chat)"
                  :class="hovered === chat.jid && 'bg-muted/50'"
                  @mouseenter="hovered = chat.jid"
                  @mouseleave="hovered = undefined"
                >
                  <!-- pl lines the text up under the name, past the avatar. -->
                  <TableCell colspan="4" class="pt-0 pl-[3.25rem] text-xs whitespace-normal text-muted-foreground">
                    {{ historyLine(chat) }}
                    <template v-if="chat.historyStopped === 'count' || chat.historyStopped === 'skipped'">
                      <button
                        v-if="moreHistory === 'load'"
                        type="button"
                        class="cursor-pointer underline underline-offset-2 disabled:cursor-default disabled:opacity-50"
                        :disabled="loadingMore.has(chat.jid)"
                        @click="askToLoad(chat)"
                      >
                        {{ chat.historyStopped === 'skipped' ? 'Import history' : `Load ${perChat} more` }}
                      </button>
                      <UpgradeLink v-else-if="moreHistory === 'upgrade'">
                        {{ chat.historyStopped === 'skipped' ? 'to import this channel\'s history.' : 'to load more.' }}
                      </UpgradeLink>
                    </template>
                  </TableCell>
                </TableRow>
              </template>
            </template>
          </TableBody>
        </Table>
      </div>

      <!--
        Out here rather than in a TableFooter: the scrolling element is the
        table's own container, so a footer row would scroll out of sight exactly
        when it is needed.
      -->
      <div class="space-y-2">
        <TablePagination
          :page="table.page.value"
          :page-size="table.pageSize"
          :row-count="table.rows.value.length"
          :total="table.total.value"
          :has-more="table.hasMore.value"
          :loading="table.loading.value"
          noun="chats"
          @update:page="value => table.page.value = value"
        />

        <p v-if="table.failed.value" class="text-xs text-destructive">
          That page could not be loaded. Try again.
        </p>
        <p v-else-if="incomplete" class="text-xs text-muted-foreground">
          Evolution could not be asked for the whole list, so this may be short.
        </p>
        <p v-else-if="truncated" class="text-xs text-muted-foreground">
          This account has more conversations than this list holds.
        </p>
        <p v-else-if="unlistable" class="text-xs text-muted-foreground">
          Showing {{ count.format(table.total.value ?? 0) }} conversations with recorded
          messages. The Chats card counts {{ count.format(total ?? 0) }} chat
          records; the rest have no messages stored, so there is nothing to list.
        </p>
      </div>

      <!-- One channel per confirmation, every time: never remembered, never batched. -->
      <AlertDialog v-model:open="warningOpen">
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {{ warningFor?.historyStopped === 'skipped' ? `Import ${warningFor?.name}'s history?` : `Load more of ${warningFor?.name}'s history?` }}
            </AlertDialogTitle>
            <AlertDialogDescription class="space-y-2">
              <span class="block">
                Fetching a channel's older posts sends many requests to Telegram from your
                account. Telegram watches unofficial clients like this one closely, and heavy
                history fetching can get an account restricted.<template v-if="warningFor?.historyStopped === 'skipped'">
                  That is why channels are not imported by default.
                </template>
              </span>
              <span class="block">
                Import only the channels you need, one at a time. Up to {{ perChat }} posts
                arrive gradually, at the same slow pace as the rest of your history.
              </span>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction @click="confirmWarning">
              {{ warningFor?.historyStopped === 'skipped' ? 'Import history' : 'Load more' }}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </DialogContent>
  </Dialog>
</template>
