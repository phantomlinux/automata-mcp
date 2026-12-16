/**
 * Text of WhatsApp's interactive messages — the prompts business accounts and
 * bots send with buttons or a pick list, and the replies people send by
 * pressing them.
 *
 * These carry their question and their choices in fields `previewOf()` in
 * `chats.ts` never looked at, so `read-messages` returned such rows with no
 * text at all: a caller could see that the bot answered, but not what it asked
 * or which answers it offers. Reported by a customer automating replies to one.
 *
 * Shapes are WAProto's (`ButtonsMessage`, `ListMessage`, `TemplateMessage`,
 * `InteractiveMessage` and their `*Response*` counterparts), as Evolution
 * stores them: plain JSON, camelCase, every field optional. Nothing here
 * trusts a field to be present or of the right type.
 *
 * The result is display text for the model, never an address or an id it
 * should act on: a prompt's button and row ids are left out, since a caller can
 * only answer with text anyway and an id reads like something to send (a reply
 * carrying no label falls back to its id — that is all it says). Labels are
 * the sender's choice and are passed through as text, like any message body.
 *
 * No imports, so it can be exercised in plain Node (`pnpm test:interactive`).
 */

/** Payload keys this module reads, prompts first. */
const INTERACTIVE_KEYS = [
  'buttonsMessage',
  'listMessage',
  'templateMessage',
  'interactiveMessage',
  'buttonsResponseMessage',
  'listResponseMessage',
  'templateButtonReplyMessage',
  'interactiveResponseMessage',
] as const

/**
 * The `viewOnceMessage*` wrappers. Bots built on Baileys send interactive
 * messages inside one — a carrier, not a view-once message anyone chose —
 * which is why `viewOnceInteractive` looks through it for these types only.
 */
const VIEW_ONCE_KEYS = ['viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension'] as const

/** Bounds on what one message can make us render. WhatsApp's own limits are lower. */
const MAX_OPTIONS = 50
const MAX_CARDS = 10
/** `buttonParamsJson` is the sender's JSON string; parse only a sane size. */
const MAX_PARAMS_JSON = 10_000

type Rec = Record<string, any>

function rec(value: unknown): Rec | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Rec : undefined
}

function str(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function parseParams(json: unknown): Rec | undefined {
  if (typeof json !== 'string' || json.length > MAX_PARAMS_JSON) return undefined
  try {
    return rec(JSON.parse(json))
  } catch {
    return undefined
  }
}

/** `label — description`, or whichever half exists. */
function labelled(label: string | undefined, description: string | undefined): string | undefined {
  if (label && description) return `${label} — ${description}`
  return label ?? description
}

/** Lines in order, empty ones dropped; `[options]` line last when there are any. */
function render(tag: string, lines: Array<string | undefined>, options: string[]): string | undefined {
  const body = lines.filter((line): line is string => Boolean(line))
  const shown = options.slice(0, MAX_OPTIONS)
  if (options.length > shown.length) shown.push(`… ${options.length - shown.length} more`)
  if (!body.length && !shown.length) return undefined
  const out = [`[${tag}]${body.length ? ` ${body[0]}` : ''}`, ...body.slice(1)]
  if (shown.length) out.push(`[options] ${shown.join(' | ')}`)
  return out.join('\n')
}

function buttons(m: Rec): string | undefined {
  const options = list(m.buttons)
    .map(button => str(rec(rec(button)?.buttonText)?.displayText))
    .filter((label): label is string => Boolean(label))
  return render('buttons', [str(m.text), str(m.contentText), str(m.footerText)], options)
}

function listPrompt(m: Rec): string | undefined {
  const options: string[] = []
  for (const section of list(m.sections)) {
    const title = str(rec(section)?.title)
    for (const row of list(rec(section)?.rows)) {
      const r = rec(row)
      const item = labelled(str(r?.title), str(r?.description))
      if (item) options.push(title ? `${title}: ${item}` : item)
    }
  }
  const button = str(m.buttonText)
  return render(
    'list',
    [str(m.title), str(m.description), str(m.footerText), button && options.length ? `(opened with "${button}")` : undefined],
    options,
  )
}

function hydratedTemplate(t: Rec): string | undefined {
  const options = list(t.hydratedButtons)
    .map((button) => {
      const b = rec(button)
      const quick = rec(b?.quickReplyButton)
      const url = rec(b?.urlButton)
      const call = rec(b?.callButton)
      if (quick) return str(quick.displayText)
      if (url) return labelled(str(url.displayText), str(url.url) && `link ${str(url.url)}`)
      if (call) return labelled(str(call.displayText), str(call.phoneNumber) && `call ${str(call.phoneNumber)}`)
      return undefined
    })
    .filter((label): label is string => Boolean(label))
  return render('template', [str(t.hydratedTitleText), str(t.hydratedContentText), str(t.hydratedFooterText)], options)
}

function template(m: Rec): string | undefined {
  const hydrated = rec(m.hydratedTemplate) ?? rec(m.hydratedFourRowTemplate)
  if (hydrated) return hydratedTemplate(hydrated)
  const interactive = rec(m.interactiveMessageTemplate)
  if (interactive) return interactivePrompt(interactive, 'template')
  // `fourRowTemplate` carries only HighlyStructuredMessage references to a
  // template the client looks up — no text of its own to show.
  return undefined
}

/** One `nativeFlowMessage` button, from its `buttonParamsJson`. */
function nativeFlowOptions(button: unknown): string[] {
  const b = rec(button)
  const params = parseParams(b?.buttonParamsJson)
  if (!params) return []
  switch (b?.name) {
    case 'single_select': {
      const out: string[] = []
      for (const section of list(params.sections)) {
        const title = str(rec(section)?.title)
        for (const row of list(rec(section)?.rows)) {
          const r = rec(row)
          const item = labelled(str(r?.title) ?? str(r?.header), str(r?.description))
          if (item) out.push(title ? `${title}: ${item}` : item)
        }
      }
      return out
    }
    case 'cta_url': {
      const label = labelled(str(params.display_text), str(params.url) && `link ${str(params.url)}`)
      return label ? [label] : []
    }
    case 'cta_call': {
      const label = labelled(str(params.display_text), str(params.phone_number) && `call ${str(params.phone_number)}`)
      return label ? [label] : []
    }
    case 'cta_copy': {
      const label = labelled(str(params.display_text), str(params.copy_code) && `copies "${str(params.copy_code)}"`)
      return label ? [label] : []
    }
    default: {
      // quick_reply and every flow type not named above: the label is all a
      // person sees on the button.
      const label = str(params.display_text) ?? str(params.title)
      return label ? [label] : []
    }
  }
}

function interactivePrompt(m: Rec, tag = 'interactive'): string | undefined {
  const header = rec(m.header)
  const lines = [str(header?.title), str(header?.subtitle), str(rec(m.body)?.text), str(rec(m.footer)?.text)]
  const options = list(rec(m.nativeFlowMessage)?.buttons).flatMap(nativeFlowOptions)

  const cards = list(rec(m.carouselMessage)?.cards).slice(0, MAX_CARDS)
  cards.forEach((card, index) => {
    const text = rec(card) && interactivePrompt(card as Rec, `card ${index + 1}`)
    if (text) lines.push(text)
  })

  return render(tag, lines, options)
}

function reply(tag: string, text: string | undefined): string | undefined {
  return text ? `[${tag}] ${text}` : undefined
}

/**
 * The text of an interactive message, or undefined when the payload is not one
 * or carries nothing readable. Prompts render as `[buttons] question` …
 * `[options] A | B`; replies as `[button reply] A`.
 */
export function interactivePreview(payload: Record<string, any>): string | undefined {
  for (const key of INTERACTIVE_KEYS) {
    const m = rec(payload[key])
    if (!m) continue
    switch (key) {
      case 'buttonsMessage': return buttons(m)
      case 'listMessage': return listPrompt(m)
      case 'templateMessage': return template(m)
      case 'interactiveMessage': return interactivePrompt(m)
      case 'buttonsResponseMessage':
        return reply('button reply', str(m.selectedDisplayText) ?? str(m.selectedButtonId))
      case 'listResponseMessage':
        return reply('list reply', labelled(str(m.title), str(m.description)))
      case 'templateButtonReplyMessage':
        return reply('button reply', str(m.selectedDisplayText) ?? str(m.selectedId))
      case 'interactiveResponseMessage':
        return reply('reply', str(rec(m.body)?.text) ?? str(rec(m.nativeFlowResponseMessage)?.name))
    }
  }
  return undefined
}

/**
 * The inner payload when this one is a `viewOnceMessage*` wrapper around an
 * interactive message, else undefined. Only interactive content is looked
 * through: a view-once photo stays wrapped (see `WRAPPER_KEYS` in `evolution-db.ts`).
 */
export function viewOnceInteractive(payload: Record<string, any>): Record<string, any> | undefined {
  for (const key of VIEW_ONCE_KEYS) {
    const inner = rec(rec(payload[key])?.message)
    if (inner && INTERACTIVE_KEYS.some(k => rec(inner[k]))) return inner
  }
  return undefined
}
