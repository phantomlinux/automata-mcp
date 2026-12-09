/**
 * Start the outbound message webhook worker (#381): one loop per server
 * process, claiming due hints from `app.message_webhook_events` every two
 * seconds and whenever a delivery from Evolution queues one. Claims are
 * serialized by an advisory lock and leased, so several replicas share the queue. Stopped on
 * shutdown; a delivery cut off there is claimed again once its lease lapses.
 * See server/utils/message-webhooks.ts.
 */
export default defineNitroPlugin((nitroApp) => {
  if (import.meta.prerender) return

  startMessageWebhookWorker()
  nitroApp.hooks.hook('close', () => {
    stopMessageWebhookWorker()
  })
})
