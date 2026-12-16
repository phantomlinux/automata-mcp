/**
 * Every 10 minutes: delete upload slots an hour past expiry (send-uploads.ts),
 * whether or not a file arrived or was sent. Safe on several replicas: a second
 * run finds nothing left to delete.
 */
export default defineTask({
  meta: {
    name: 'uploads:prune',
    description: 'Delete expired upload links and their files',
  },
  async run() {
    const deleted = await pruneUploads()
    if (deleted) console.info(`[uploads] deleted ${deleted} expired upload slot(s)`)
    return { result: { deleted } }
  },
})
