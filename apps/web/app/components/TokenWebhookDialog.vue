<script setup lang="ts">
import { toast } from 'vue-sonner'

/**
 * A token's outbound message webhook (#381, docs/webhooks.md): where "new
 * messages in chat X" hints go, and the last deliveries.
 *
 * Fetched when opened, like ToolCallsDialog. A manager edits; the token's
 * holder sees the same answer read-only — the GET carries nothing secret (the
 * header's value never leaves the server, the signing secret is shown once).
 * Presentation only: the server refuses every write by a non-manager itself.
 */
const props = defineProps<{
  open: boolean
  tokenId?: string
  label?: string
  canManage?: boolean
}>()

const emit = defineEmits<{ 'update:open': [value: boolean] }>()

interface WebhookView {
  url: string
  authHeaderName?: string
  authHeaderSet: boolean
  chatAllowlist: string[] | null
  enabled: boolean
  triggerMode: 'all' | 'wake'
  wakeWords: string[]
  mentionsMe: boolean
  minIntervalSeconds: number
  created?: string
  updated?: string
}

/** = the server's DEFAULT_WAKE_WORDS: what a new webhook, or switching to wake mode with no words, fills in. */
const DEFAULT_WAKE_WORDS = ['mata']
/** = MIN_ / MAX_ / DEFAULT_MIN_INTERVAL_SECONDS (message-webhook-core.ts). */
const MIN_INTERVAL = 10
const MAX_INTERVAL = 86_400
const DEFAULT_INTERVAL = 300
/** = DEFAULT_TRIGGER_MODE (message-webhook-core.ts). */
const DEFAULT_MODE = 'wake'

interface DeliveryView {
  id: string
  status: 'pending' | 'delivering' | 'delivered' | 'failed' | 'dropped'
  attempts: number
  message_count: number
  chat_jid: string
  last_status?: number
  last_error?: string
  delivered_at?: string
  created?: string
}

const webhook = ref<WebhookView | null>(null)
const recent = ref<DeliveryView[]>([])
const loading = ref(false)
const failed = ref(false)
/** False = NUXT_WEBHOOK_SECRET unset: the server refuses to turn one on. */
const available = ref(true)
/** = the server's 409 text (WEBHOOK_SECRET_REQUIRED_MESSAGE). */
const secretRequired = 'Message webhooks need NUXT_WEBHOOK_SECRET on this server. Ask the operator to set it.'
/** Shown once: only in the answer that minted it. */
const signingSecret = ref<string | null>(null)

const url = ref('')
const headerName = ref('Authorization')
const headerValue = ref('')
const removeHeader = ref(false)
const allowlistText = ref('')
const enabled = ref(true)
const triggerMode = ref<'all' | 'wake'>(DEFAULT_MODE)
const wakeWordsText = ref('')
const mentionsMe = ref(true)
const minIntervalSeconds = ref<number | string>(DEFAULT_INTERVAL)

/**
 * The user switching the mode (not fillForm, which may load a mentions-only
 * wake webhook): switching to wake mode with no words fills in the default,
 * shown so it can be changed or removed.
 */
function chooseTriggerMode(value: unknown) {
  const mode = value === 'wake' ? 'wake' : 'all'
  if (mode === 'wake' && triggerMode.value === 'all' && !wakeWordsText.value.trim()) {
    wakeWordsText.value = DEFAULT_WAKE_WORDS.join('\n')
  }
  triggerMode.value = mode
}

/** One word or phrase per line (commas also split). */
function wakeWordsToSubmit(): string[] {
  return wakeWordsText.value.split(/[\n,]/).map(word => word.trim()).filter(Boolean)
}

const intervalValid = computed(() => {
  const n = Number(minIntervalSeconds.value)
  return Number.isInteger(n) && n >= MIN_INTERVAL && n <= MAX_INTERVAL
})

/** Mirrors the server's refusal: wake mode with neither words nor mentions would never send. */
const wakeNeverTriggers = computed(() =>
  triggerMode.value === 'wake' && wakeWordsToSubmit().length === 0 && !mentionsMe.value)

function describeInterval(seconds: number): string {
  if (seconds <= MIN_INTERVAL) return 'no extra spacing (messages within 10 s are combined)'
  if (seconds % 3600 === 0) return `at most one notice per chat every ${seconds / 3600} h`
  if (seconds % 60 === 0) return `at most one notice per chat every ${seconds / 60} min`
  return `at most one notice per chat every ${seconds} s`
}

const { busy: saving, run: runSave } = useApiAction()
const { busy: deleting, run: runDelete } = useApiAction()

/** So an answer for a previous token, or a previous opening, cannot land. */
const session = createWebhookDialogSession()

function fillForm(w: WebhookView | null) {
  url.value = w?.url ?? ''
  headerName.value = w?.authHeaderName ?? 'Authorization'
  headerValue.value = ''
  removeHeader.value = false
  allowlistText.value = (w?.chatAllowlist ?? []).join('\n')
  // Unavailable: saves go out as off, the only kind the server accepts.
  enabled.value = available.value && (w?.enabled ?? true)
  wakeWordsText.value = (w?.wakeWords ?? DEFAULT_WAKE_WORDS).join('\n')
  triggerMode.value = w?.triggerMode ?? DEFAULT_MODE
  mentionsMe.value = w?.mentionsMe ?? true
  minIntervalSeconds.value = w?.minIntervalSeconds ?? DEFAULT_INTERVAL
}

async function load() {
  if (!props.tokenId) return
  const mine = session.opening()
  loading.value = true
  failed.value = false
  try {
    const result = await $fetch<{ available: boolean, webhook: WebhookView | null, recent: DeliveryView[] }>(
      `/api/tokens/${props.tokenId}/webhook`,
    )
    if (!session.isCurrent(mine)) return
    available.value = result.available
    webhook.value = result.webhook
    recent.value = result.recent
    fillForm(result.webhook)
  }
  catch {
    if (session.isCurrent(mine)) failed.value = true
  }
  finally {
    if (session.isCurrent(mine)) loading.value = false
  }
}

watch(() => [props.open, props.tokenId] as const, ([open, tokenId]) => {
  webhook.value = null
  recent.value = []
  signingSecret.value = null
  if (open) signingSecret.value = session.open(tokenId) ?? null
  else session.close()
  failed.value = false
  available.value = true
  fillForm(null)
  if (open) load()
}, { immediate: true })

/** One chat id per line; none = every chat the token reaches (`null`). */
function allowlistToSubmit(): string[] | null {
  const lines = allowlistText.value.split('\n').map(line => line.trim()).filter(Boolean)
  return lines.length ? lines : null
}

/**
 * The header as the PUT reads it: `null` removes it, absent keeps the stored
 * one, a value replaces it. An empty value keeps what is stored — name and
 * value together, since the server never shows the value back.
 */
function headerToSubmit(): { name: string, value: string } | null | undefined {
  if (removeHeader.value) return null
  if (headerValue.value) return { name: headerName.value.trim(), value: headerValue.value }
  return undefined
}

/** Mirrors the server's rule: a stored header value never follows a URL change. */
const headerNeedsReentry = computed(() =>
  Boolean(webhook.value?.authHeaderSet) && url.value.trim() !== webhook.value?.url
  && !removeHeader.value && !headerValue.value)

async function save(rotateSecret = false) {
  if (!props.tokenId) return
  const tokenId = props.tokenId
  const label = props.label
  const mine = session.opening()
  const result = await runSave(
    () => $fetch<{ webhook: WebhookView, signingSecret?: string }>(`/api/tokens/${tokenId}/webhook`, {
      method: 'PUT',
      body: rotateSecret
        // Rotation changes the secret only; the stored settings stay.
        ? { url: webhook.value?.url ?? url.value, rotateSecret: true }
        : {
            url: url.value,
            authHeader: headerToSubmit(),
            chatAllowlist: allowlistToSubmit(),
            enabled: enabled.value,
            triggerMode: triggerMode.value,
            wakeWords: wakeWordsToSubmit(),
            mentionsMe: mentionsMe.value,
            minIntervalSeconds: Number(minIntervalSeconds.value),
          },
    }),
    {
      success: rotateSecret ? 'New signing secret issued' : 'Webhook saved',
      failure: rotateSecret ? 'Could not issue a new signing secret' : 'Could not save the webhook',
    },
  )
  if (!result) return
  if (!session.settle(mine, result.signingSecret)) {
    if (result.signingSecret) {
      toast.info(`The webhook for “${label}” has a new signing secret. Open it to copy the secret.`)
    }
    return
  }
  webhook.value = result.webhook
  if (result.signingSecret) signingSecret.value = result.signingSecret
  fillForm(result.webhook)
}

async function remove() {
  if (!props.tokenId) return
  const tokenId = props.tokenId
  const mine = session.opening()
  const ok = await runDelete(
    () => $fetch<{ ok: boolean }>(`/api/tokens/${tokenId}/webhook`, { method: 'DELETE' }),
    { success: 'Webhook removed', failure: 'Could not remove the webhook' },
  )
  if (ok === undefined) return
  session.forget(tokenId)
  if (!session.isCurrent(mine)) return
  webhook.value = null
  recent.value = []
  signingSecret.value = null
  fillForm(null)
}

function statusVariant(status: DeliveryView['status']) {
  switch (status) {
    case 'delivered': return 'default' as const
    case 'failed': return 'destructive' as const
    case 'dropped': return 'outline' as const
    default: return 'secondary' as const
  }
}

/** Rotating the token re-keyed its webhook, so a secret kept here is void. */
defineExpose({ forgetSecret: (tokenId: string) => session.forget(tokenId) })

function close() {
  emit('update:open', false)
}
</script>

<template>
  <Dialog :open="open" @update:open="value => $emit('update:open', value)">
    <DialogContent class="flex max-h-[90vh] flex-col overflow-hidden sm:max-w-2xl md:max-w-4xl">
      <DialogHeader class="shrink-0">
        <DialogTitle>Webhook for “{{ label }}”</DialogTitle>
        <DialogDescription>
          When new messages arrive in a chat this token can read, Automata POSTs
          a short notice to this address — which chat, how many, since when. It
          carries no message content: whatever it wakes reads the messages with
          this token.
        </DialogDescription>
      </DialogHeader>

      <div class="min-h-0 flex-1 space-y-6 overflow-y-auto">
        <!-- Shown once, from the answer that minted it: also while the
             settings load, or fail to. -->
        <div v-if="signingSecret" class="space-y-2 rounded-md border p-4">
          <p class="text-sm font-medium">
            Signing secret
          </p>
          <CopyableSnippet :value="signingSecret" aria-label="Copy signing secret" wrap />
          <p class="text-xs text-muted-foreground">
            Shown only now. Your receiver uses it to check the
            <code>webhook-signature</code> header; if you lose it, issue a new one.
          </p>
        </div>

        <p v-if="failed" class="text-sm text-destructive">
          Could not load the webhook. Try again in a moment.
        </p>
        <p v-else-if="loading && !webhook" class="text-sm text-muted-foreground">
          Loading…
        </p>

        <template v-else>
          <NoticeCard v-if="!available" title="Message webhooks are off on this server">
            <template #description>
              <p class="text-sm text-muted-foreground">
                {{ secretRequired }} Until then nothing is delivered, and
                notices already queued are dropped after 24 hours.
              </p>
            </template>
          </NoticeCard>

          <!-- Managers edit. -->
          <div v-if="canManage" class="space-y-4">
            <div class="space-y-2">
              <Label for="webhook-url">Webhook URL</Label>
              <Input id="webhook-url" v-model="url" placeholder="https://example.com/hooks/whatsapp" />
            </div>

            <div class="grid gap-4 sm:grid-cols-2">
              <div class="space-y-2">
                <Label for="webhook-header-name">Auth header name</Label>
                <Input id="webhook-header-name" v-model="headerName" :disabled="removeHeader" />
              </div>
              <div class="space-y-2">
                <Label for="webhook-header-value">Auth header value</Label>
                <Input
                  id="webhook-header-value"
                  v-model="headerValue"
                  type="password"
                  autocomplete="off"
                  :disabled="removeHeader"
                  :placeholder="webhook?.authHeaderSet ? 'unchanged' : 'Bearer …'"
                />
              </div>
            </div>
            <div class="flex flex-wrap items-center justify-between gap-2">
              <p class="text-xs text-muted-foreground">
                Optional. Leave the value empty to keep the stored header; to
                rename it, enter the value again.
                <template v-if="headerNeedsReentry">
                  <br><span class="text-destructive">The URL changed: enter the header value again (it is only ever sent to the URL it was entered for), or remove the header.</span>
                </template>
              </p>
              <Button
                v-if="webhook?.authHeaderSet"
                variant="ghost"
                size="sm"
                @click="removeHeader = !removeHeader"
              >
                {{ removeHeader ? 'Keep header' : 'Remove header' }}
              </Button>
            </div>

            <div class="space-y-2">
              <Label for="webhook-chats">Chats</Label>
              <textarea
                id="webhook-chats"
                v-model="allowlistText"
                rows="3"
                spellcheck="false"
                placeholder="5511999999999@s.whatsapp.net"
                class="w-full min-w-0 rounded-md border border-input bg-transparent px-3 py-2 font-mono text-sm shadow-xs outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30"
              />
              <p class="text-xs text-muted-foreground">
                One full chat id per line. Empty = every chat the token can read.
                This only narrows the token's scope, never widens it.
              </p>
            </div>

            <div class="space-y-2">
              <Label for="webhook-trigger">Notify on</Label>
              <Select :model-value="triggerMode" @update:model-value="chooseTriggerMode">
                <SelectTrigger id="webhook-trigger" class="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="wake">
                    Only when woken (wake word or mention)
                  </SelectItem>
                  <SelectItem value="all">
                    Every new message
                  </SelectItem>
                </SelectContent>
              </Select>
              <p class="text-xs text-muted-foreground">
                <template v-if="triggerMode === 'all'">
                  Every message someone else sends counts; your own never do.
                </template>
                <template v-else>
                  Only messages containing a wake word (as a whole word, any
                  case — your own messages too, so you can wake it from your
                  phone, but never messages sent through Automata), or mentioning this
                  account, count. Others don't queue anything.
                </template>
              </p>
            </div>

            <template v-if="triggerMode === 'wake'">
              <div class="space-y-2">
                <Label for="webhook-wake-words">Wake words</Label>
                <textarea
                  id="webhook-wake-words"
                  v-model="wakeWordsText"
                  rows="3"
                  spellcheck="false"
                  placeholder="Usually your bot's name"
                  class="w-full min-w-0 rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-xs outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30"
                />
                <p class="text-xs text-muted-foreground">
                  Usually your bot's name. One per line, up to 20, each at most
                  40 characters. Chinese, Japanese, Korean or Thai words match
                  anywhere in the text.
                </p>
              </div>
              <div class="flex items-start gap-2">
                <Checkbox
                  id="webhook-mentions-me"
                  :model-value="mentionsMe"
                  @update:model-value="value => mentionsMe = value === true"
                />
                <Label for="webhook-mentions-me" class="font-normal">
                  Also when someone @mentions this WhatsApp account
                </Label>
              </div>
              <p v-if="wakeNeverTriggers" class="text-xs text-destructive">
                With no wake word and mentions off, nothing would ever be sent.
              </p>
            </template>

            <div class="space-y-2">
              <Label for="webhook-interval">Minimum interval (seconds)</Label>
              <Input
                id="webhook-interval"
                v-model="minIntervalSeconds"
                type="number"
                :min="MIN_INTERVAL"
                :max="MAX_INTERVAL"
                step="1"
              />
              <p class="text-xs" :class="intervalValid ? 'text-muted-foreground' : 'text-destructive'">
                <template v-if="intervalValid">
                  {{ describeInterval(Number(minIntervalSeconds)) }}. Messages
                  in between are combined into one notice sent when the
                  interval ends. 900 (15 min) suits a chat bot.
                </template>
                <template v-else>
                  Whole seconds from {{ MIN_INTERVAL }} to {{ MAX_INTERVAL }}.
                </template>
              </p>
            </div>

            <div class="flex items-start gap-2">
              <Checkbox
                id="webhook-enabled"
                :model-value="enabled"
                :disabled="!available"
                @update:model-value="value => enabled = value === true"
              />
              <Label for="webhook-enabled" class="font-normal">
                Enabled
                <span v-if="!available" class="text-muted-foreground">(needs NUXT_WEBHOOK_SECRET)</span>
              </Label>
            </div>
          </div>

          <!-- The holder: what is set up, nothing to change. -->
          <div v-else class="space-y-2 text-sm">
            <p v-if="!webhook" class="text-muted-foreground">
              No webhook is set up for this token. Whoever manages this connection
              can add one.
            </p>
            <template v-else>
              <div class="flex flex-wrap items-center gap-2">
                <Badge :variant="webhook.enabled ? 'default' : 'outline'">
                  {{ webhook.enabled ? 'Enabled' : 'Off' }}
                </Badge>
                <span class="break-all font-mono text-xs">{{ webhook.url }}</span>
              </div>
              <p class="text-muted-foreground">
                Auth header: {{ webhook.authHeaderSet ? webhook.authHeaderName : 'none' }}
              </p>
              <p class="text-muted-foreground">
                Chats:
                {{ webhook.chatAllowlist ? webhook.chatAllowlist.join(', ') : 'every chat the token can read' }}
              </p>
              <p class="text-muted-foreground">
                Notify on:
                <template v-if="webhook.triggerMode === 'wake'">
                  wake words ({{ webhook.wakeWords.length ? webhook.wakeWords.join(', ') : 'none' }}){{ webhook.mentionsMe ? ' or mentions of this account' : '' }}
                </template>
                <template v-else>
                  every new message
                </template>
              </p>
              <p class="text-muted-foreground">
                Minimum interval: {{ describeInterval(webhook.minIntervalSeconds) }}
              </p>
            </template>
          </div>

          <div v-if="webhook" class="space-y-2">
            <h3 class="text-sm font-medium">
              Recent deliveries
            </h3>
            <p v-if="!recent.length" class="text-sm text-muted-foreground">
              Nothing sent yet. Deliveries are kept for 7 days.
            </p>
            <Table v-else>
              <TableHeader>
                <TableRow>
                  <TableHead>Created</TableHead>
                  <TableHead>Chat</TableHead>
                  <TableHead class="text-right">
                    Messages
                  </TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead class="text-right">
                    Attempts
                  </TableHead>
                  <TableHead>Last answer</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                <TableRow v-for="event in recent" :key="event.id">
                  <TableCell class="align-top whitespace-nowrap text-muted-foreground">
                    {{ event.created ? formatDateTime(event.created) : '—' }}
                  </TableCell>
                  <TableCell class="max-w-48 align-top font-mono text-xs break-all">
                    {{ event.chat_jid }}
                  </TableCell>
                  <TableCell class="text-right align-top tabular-nums">
                    {{ event.message_count }}
                  </TableCell>
                  <TableCell class="align-top">
                    <Badge :variant="statusVariant(event.status)">
                      {{ event.status }}
                    </Badge>
                  </TableCell>
                  <TableCell class="text-right align-top tabular-nums">
                    {{ event.attempts }}
                  </TableCell>
                  <TableCell class="max-w-64 align-top text-xs whitespace-normal text-muted-foreground [overflow-wrap:anywhere]">
                    <span v-if="event.last_status">{{ event.last_status }}</span>
                    <span v-if="event.last_status && event.last_error"> · </span>
                    <span v-if="event.last_error">{{ event.last_error }}</span>
                    <span v-if="!event.last_status && !event.last_error">—</span>
                  </TableCell>
                </TableRow>
              </TableBody>
            </Table>
          </div>
        </template>
      </div>

      <DialogFooter class="shrink-0 flex-wrap gap-2">
        <template v-if="canManage && webhook">
          <AlertDialog>
            <AlertDialogTrigger as-child>
              <Button variant="ghost" :disabled="deleting || saving">
                Delete webhook
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Delete this webhook?</AlertDialogTitle>
                <AlertDialogDescription>
                  Nothing more is sent, and its delivery history goes with it.
                  The token itself keeps working.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction @click="remove">
                  Delete
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
          <AlertDialog>
            <AlertDialogTrigger as-child>
              <Button variant="ghost" :disabled="saving">
                Rotate signing secret
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Issue a new signing secret?</AlertDialogTitle>
                <AlertDialogDescription>
                  Deliveries are signed with the new secret at once; a receiver
                  still checking the old one will reject them until it is updated.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction @click="save(true)">
                  Issue a new secret
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </template>
        <Button variant="ghost" @click="close">
          Close
        </Button>
        <Button v-if="canManage && !failed" :disabled="saving || loading || headerNeedsReentry || !intervalValid || wakeNeverTriggers" @click="save()">
          {{ saving ? 'Saving…' : webhook ? 'Save' : 'Create webhook' }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
