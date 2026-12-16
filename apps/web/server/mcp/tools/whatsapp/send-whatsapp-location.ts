import { z } from 'zod'
// Explicit, not auto-imported: read at module top level (the TDZ rule).
import { whatsappRecipientSchema } from '~~/server/utils/chat-jid'

/**
 * Write tool: one map pin. Same recipient rules and checks as `send-text-message`
 * (`sendWhatsApp`). The token's disclaimer goes on its own line in the address,
 * the pin's free text. Based on #380 by Kush Patel.
 */
export default defineKindTool({
  name: 'send-whatsapp-location',
  kind: 'whatsapp',
  category: 'send',
  summary: 'Sends a map pin.',
  sends: true,
  title: 'Send WhatsApp location',
  description:
    'Send a map pin from the connected WhatsApp account. Recipient rules are those of send-text-message: pass a '
    + 'chat\'s `jid` exactly as returned, and never strip an `@lid` suffix. The account must be in the `open` '
    + 'state. A location cannot be unsent once delivered. The account owner may have set a disclaimer line that is '
    + 'appended to the address automatically; when one was, the response names it in `disclaimerAppended`.',
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  inputSchema: {
    number: whatsappRecipientSchema,
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180),
    name: z.string().min(1).max(200).describe('Name of the place'),
    address: z.string().min(1).max(500),
  },
  handler: async ({ number, latitude, longitude, name, address }) => {
    const { sendDisclaimer } = useMcpAuth()
    const result = await sendWhatsApp('/message/sendLocation', number, {
      number, latitude, longitude, name, address: withSendDisclaimer(address, sendDisclaimer),
    })
    return sendResult(result, sendDisclaimer)
  },
})
