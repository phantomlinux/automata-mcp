/**
 * Daily: delete finished message webhook events (delivered, failed, dropped)
 * older than seven days, and their attempts with them. They exist for the
 * deliveries view, not as a record. See server/utils/message-webhooks.ts.
 *
 * Safe on several replicas: a second run finds nothing left to delete.
 */
export default defineTask({
  meta: {
    name: 'webhooks:prune',
    description: 'Delete finished message webhook events past their retention',
  },
  async run() {
    const deleted = await pruneMessageWebhookEvents()
    if (deleted) console.info(`[message-webhooks] deleted ${deleted} finished event(s) past retention`)
    return { result: { deleted } }
  },
})
