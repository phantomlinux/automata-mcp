<script setup lang="ts">
import { assertNever, connectionFamily } from '#shared/connection'

/**
 * Token setup as one question per screen: basics → actions → chats, folders or
 * tables → sending (only while the scope can send) → review. Shared by the
 * create, request, edit and approve dialogs, which supply the basics step
 * (name, holder, expiry differ between them) through the `basics` slot.
 *
 * An edit opens on the review step: the token already answers every question,
 * and the review is where each answer can be changed.
 *
 * Presentation only. Each step's check below says what the server would refuse
 * anyway (`scopeSchema`), earlier and next to the answer that causes it.
 */
type Step = 'basics' | 'actions' | 'reach' | 'sending' | 'review'

const props = withDefaults(defineProps<{
  instanceId: string
  kind: InstanceKind
  startAt?: 'basics' | 'review'
  /** The basics as the review lists them. */
  basics: { label: string, value: string }[]
  /** `true`, or why the basics step cannot be left yet. */
  basicsCheck?: true | string
  submitLabel: string
  busyLabel: string
  busy?: boolean
}>(), { startAt: 'basics', basicsCheck: true, busy: false })

const scope = defineModel<TokenScope>({ required: true })
const disclaimer = defineModel<string | null>('disclaimer', { default: null })
const emit = defineEmits<{ submit: [], cancel: [] }>()

const { data: toolData } = useToolCatalogue(props.instanceId)

const isDatabase = computed(() => connectionFamily(props.kind) === 'database')
const canSend = computed(() => allowsSending(scope.value, props.kind, toolData.value?.tools))

const steps = computed<Step[]>(() => ['basics', 'actions', 'reach', ...(canSend.value ? ['sending' as const] : []), 'review'])
const current = ref<Step>(props.startAt)
const problem = ref('')
const index = computed(() => steps.value.indexOf(current.value))

// Unticking every send action removes the sending step; never stay on a step that is gone.
watch(steps, (list) => {
  if (!list.includes(current.value)) current.value = 'review'
})

function stepCopy(step: Step): { short: string, question: string } {
  switch (step) {
    case 'basics':
      return { short: 'Basics', question: 'Name this token' }
    case 'actions':
      return { short: 'Actions', question: 'What may it do?' }
    case 'reach':
      return { short: reachNoun.value, question: `Which ${reachNoun.value.toLowerCase()} may it reach?` }
    case 'sending':
      return { short: 'Sending', question: 'How should its messages be signed?' }
    case 'review':
      return { short: 'Review', question: 'Check it over' }
    default:
      return assertNever(step, 'token setup step')
  }
}

const reachNoun = computed(() => reachNounOf(props.kind))

/** Why a step cannot be left, or `undefined`. */
function checkStep(step: Step): string | undefined {
  const s = scope.value
  switch (step) {
    case 'basics':
      return props.basicsCheck === true ? undefined : props.basicsCheck
    case 'actions':
      return s.all_tools || s.tool_names.length > 0 ? undefined : 'Pick a starting point or at least one action.'
    case 'reach':
      if (isDatabase.value) return s.all_tables || s.table_names.length > 0 ? undefined : 'Pick at least one table, or allow all of them.'
      return s.all_chats || s.chat_jids.length > 0 ? undefined : `Pick at least one, or allow all ${reachNoun.value.toLowerCase()}.`
    case 'sending':
    case 'review':
      return undefined
    default:
      return assertNever(step, 'token setup step')
  }
}

function goto(step: Step) {
  problem.value = ''
  current.value = step
}

function next() {
  const reason = checkStep(current.value)
  if (reason) {
    problem.value = reason
    return
  }
  goto(steps.value[index.value + 1] ?? 'review')
}

function back() {
  goto(steps.value[Math.max(0, index.value - 1)]!)
}

/** Every step checked, the first refusal shown where it can be fixed. */
function submit() {
  for (const step of steps.value) {
    const reason = checkStep(step)
    if (reason) {
      current.value = step
      problem.value = reason
      return
    }
  }
  emit('submit')
}
</script>

<template>
  <div class="flex min-h-0 min-w-0 flex-1 flex-col gap-4">
    <ol class="flex shrink-0 flex-wrap items-center gap-1 text-xs" aria-label="Steps">
      <li v-for="(step, i) in steps" :key="step" class="flex items-center gap-1">
        <button
          type="button"
          class="flex items-center gap-1.5 rounded-full px-2 py-1 transition-colors"
          :class="step === current ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:bg-accent'"
          :aria-current="step === current ? 'step' : undefined"
          @click="goto(step)"
        >
          <span class="tabular-nums">{{ i + 1 }}</span>
          <span>{{ stepCopy(step).short }}</span>
        </button>
        <span v-if="i < steps.length - 1" class="text-muted-foreground/50" aria-hidden="true">›</span>
      </li>
    </ol>

    <h3 class="shrink-0 text-lg font-semibold">
      {{ stepCopy(current).question }}
    </h3>

    <div v-if="current === 'basics'" class="min-h-0 flex-1 space-y-4 overflow-y-auto">
      <slot name="basics" />
    </div>

    <!-- Kept mounted across steps: its fetches and hand-added chats live in it. -->
    <TokenScopeFields
      v-show="current !== 'basics'"
      v-model="scope"
      v-model:disclaimer="disclaimer"
      :instance-id="instanceId"
      :kind="kind"
      :section="current === 'basics' ? 'actions' : current"
      :basics="basics"
      :can-send="canSend"
      @goto="goto"
    />

    <p v-if="problem" class="shrink-0 text-sm text-destructive" role="alert">
      {{ problem }}
    </p>

    <DialogFooter class="shrink-0">
      <Button type="button" variant="ghost" class="sm:mr-auto" @click="emit('cancel')">
        Cancel
      </Button>
      <Button v-if="index > 0" type="button" variant="outline" @click="back">
        Back
      </Button>
      <Button v-if="current !== 'review'" type="button" @click="next">
        Next
      </Button>
      <Button v-else type="button" :disabled="busy" @click="submit">
        {{ busy ? busyLabel : submitLabel }}
      </Button>
    </DialogFooter>
  </div>
</template>
