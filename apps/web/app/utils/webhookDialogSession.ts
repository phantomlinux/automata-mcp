/**
 * Which opening of TokenWebhookDialog a request was sent from. One dialog
 * serves every token in the list, so an answer can arrive after it was closed
 * or opened for another token.
 */
export interface DialogOpening {
  tokenId?: string
  generation: number
}

/**
 * Keeps an answer out of any opening but its own, and a signing secret — in
 * one answer and nowhere else — for its own token until that dialog next opens.
 */
export function createWebhookDialogSession() {
  let current: DialogOpening = { generation: 0 }
  const keptSecrets = new Map<string, string>()

  const isCurrent = (sent: DialogOpening) =>
    current.tokenId !== undefined && sent.generation === current.generation

  return {
    /** A fresh opening; returns the secret kept for this token, once. */
    open(tokenId: string | undefined): string | undefined {
      current = { tokenId, generation: current.generation + 1 }
      if (tokenId === undefined) return undefined
      const kept = keptSecrets.get(tokenId)
      keptSecrets.delete(tokenId)
      return kept
    },
    close(): void {
      current = { generation: current.generation + 1 }
    },
    /** Taken before a request, handed back with its answer. */
    opening: (): DialogOpening => current,
    isCurrent,
    /** Whether to apply a save's answer to the dialog. If not, its secret is kept. */
    settle(sent: DialogOpening, signingSecret?: string): boolean {
      if (isCurrent(sent)) {
        // Newer than anything kept, which no longer signs.
        if (signingSecret) keptSecrets.delete(sent.tokenId!)
        return true
      }
      if (sent.tokenId !== undefined && signingSecret) keptSecrets.set(sent.tokenId, signingSecret)
      return false
    },
    /** The webhook was removed, or re-keyed elsewhere: a kept secret is void. */
    forget(tokenId: string): void {
      keptSecrets.delete(tokenId)
    },
  }
}
