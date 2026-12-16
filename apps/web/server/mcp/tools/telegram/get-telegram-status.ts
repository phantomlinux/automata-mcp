export default defineKindTool({
  name: 'get-telegram-status',
  kind: 'telegram',
  category: 'status',
  summary: 'Checks the account is linked and connected.',
  title: 'Check Telegram connection',
  description:
    'Report whether the connected Telegram account is online, which account it is '
    + 'signed in as, how many chats and messages have been synced, and whether older '
    + 'history is still being fetched. `sync.historyDays` is how many days back older '
    + 'history is fetched at all: messages older than that were never synced and cannot '
    + 'be read or searched, so say so rather than treating the oldest synced message as '
    + 'where a conversation began. `sync.channelHistory` false means broadcast channels\' '
    + 'posts from before the account was linked are not imported unless whoever manages '
    + 'the connection imports that channel from its Chats list in the web app. `stats` is absent when the counts could not be read '
    + 'just now: that means unknown, not zero, so do not report an empty account; '
    + '`stats.asOf` is when they were counted. Call this before sending: only an account in the '
    + '`open` state can send. `sessionLost` means the account is still linked and its '
    + 'connection dropped; `revoked` means the session was ended from Telegram, and the '
    + 'account has to be linked again by scanning a QR code in the web app.',
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  inputSchema: {},
  handler: async () => {
    const { instance } = useMcpAuth()
    return await getTelegramStatus(instance)
  },
})
