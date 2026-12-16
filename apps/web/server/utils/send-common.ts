import type { AppInstance } from './app-db'
import type { McpScope } from './mcp-scope'

/**
 * What every WhatsApp send tool shares: the recipient checks, in their one
 * order, and the shape a send answers with.
 *
 * Disclaimer placement lives in send-disclaimer.ts.
 */

/**
 * The checks every WhatsApp send runs before anything leaves: the bare-LID
 * guard first (digits this account has seen as a LID must not go out as a
 * phone number), then the token's chat scope. In this order because the guard
 * names the full `@lid` to use, which is the more useful refusal when both
 * would fail. Runs before any download or upload, so a refused recipient costs
 * nothing.
 */
export async function assertSendRecipient(instance: AppInstance, scope: McpScope, number: string): Promise<void> {
  await assertNotBareLid(instance, number)
  await assertNumberAllowed(instance, scope, number)
}

/** What a WhatsApp send tool answers with. A type, not an interface: tool results need an index signature. */
export type SendResult = {
  sent: true
  /** The chat the message went to, as WhatsApp addressed it: pass it to read-messages unchanged. */
  jid?: string
  /** The message's id, as reactions and read-messages name it. */
  id?: string
  timestamp?: string
  status: 'pending' | 'sent' | 'delivered' | 'read' | 'unknown'
  note: string
  disclaimerAppended?: string
}

const STATUS_WORDS: Record<string, SendResult['status']> = {
  PENDING: 'pending',
  SERVER_ACK: 'sent',
  DELIVERY_ACK: 'delivered',
  READ: 'read',
  PLAYED: 'read',
}

/**
 * Evolution's send answer, reduced to what a model can use (#246).
 *
 * **An explicit projection, never the body.** Evolution answers with its stored
 * row: `pushName: "Você"` (its hard-coded Portuguese "You", which a model reads
 * as a name), protobuf Longs serialized as `{ low, high }` objects, its internal
 * `instanceId`, and on the fork `message.messageContextInfo.messageSecret` —
 * the per-message key WhatsApp uses to encrypt later edits, reactions and poll
 * votes. Key material must never reach the client, and naming fields to keep is
 * the only way a new Evolution field cannot slip through.
 *
 * `watchSendAck` still gets the raw body; this is only what the caller sees.
 */
export function sendResult(evolution: Record<string, unknown>, disclaimer?: string): SendResult {
  const key = (evolution.key && typeof evolution.key === 'object' ? evolution.key : {}) as Record<string, unknown>
  const timestamp = isoFromEpochSeconds(evolution.messageTimestamp)
  const rawStatus = typeof evolution.status === 'string' ? evolution.status : undefined
  const status = (rawStatus && STATUS_WORDS[rawStatus]) || 'unknown'

  return {
    sent: true,
    ...(typeof key.remoteJid === 'string' && key.remoteJid && { jid: key.remoteJid }),
    ...(typeof key.id === 'string' && key.id && { id: key.id }),
    ...(timestamp && { timestamp }),
    status,
    note: status === 'pending' || status === 'unknown'
      ? 'Accepted for sending. WhatsApp has not confirmed delivery yet; that is normal right after a send.'
      : 'Accepted by WhatsApp.',
    ...disclaimerField(disclaimer),
  }
}
