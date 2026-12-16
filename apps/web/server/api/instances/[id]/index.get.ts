/**
 * One connection, with whatever "state" means for its kind.
 *
 * The kinds answer with different fields on purpose — a QR code and a profile
 * picture have no analogue for a database, and inventing one would make the
 * dashboard render an empty version of the wrong panel. `connectionState()`
 * owns that split; the page picks its panel from `instance.kind`.
 *
 * Not tolerant, unlike the listing: asked for one connection by id, a
 * half-provisioned row should say so rather than report a state it does not
 * have.
 *
 * `?fresh=counts` asks for message, chat and contact counts no older than a
 * couple of seconds instead of the few minutes they are otherwise cached for
 * (`getInstanceStatus`). Sent by WhatsApp's history-import screen after
 * pairing, which decides the import is over when the counts stop moving, and
 * by the Telegram panel for a few minutes after a link (#363), so its counts
 * climb as sync fills the tables instead of sitting on the pre-link zeros.
 *
 * A WhatsApp connection also carries `historyLimitedByPlan`: whether its plan
 * imports only recent history, so the dashboard can say so and offer Billing
 * instead of a full-history import the server would refuse. Decided by
 * `historyLimited`, not by the browser. A policy, not a fact about the
 * stored history — that is `recentHistoryOnly()`, which the MCP tools report.
 *
 * A WhatsApp connection also carries `fullHistoryImported`: its current
 * pairing asked WhatsApp for the full history (`recentHistoryOnly()` false), so
 * the import has happened or is still arriving and Import full history would
 * only sign the device out and start it over. Absent when the setting could not
 * be read — unknown, and the button stays.
 *
 * A Telegram connection carries it too: linking
 * it now would fetch only the last `TELEGRAM_RECENT_HISTORY_DAYS` days. The
 * fact for an account already linked is the bridge's `sync.backfillDays`
 * (`historyDays` in `get-telegram-status`).
 */
export default defineEventHandler(async (event) => {
  const { instance } = await requireReadableInstance(event, getRouterParam(event, 'id'))
  const freshCounts = getQuery(event).fresh === 'counts'

  const [state, historyLimitedByPlan, recentOnly] = await Promise.all([
    connectionState(instance, { freshCounts }),
    historyLimited(instance),
    instanceKind(instance) === 'whatsapp' ? recentHistoryOnly(instance) : undefined,
  ])

  return {
    instance: toPublicInstance(instance),
    ...state,
    ...(historyLimitedByPlan !== undefined && { historyLimitedByPlan }),
    ...(recentOnly !== undefined && { fullHistoryImported: !recentOnly }),
  }
})
