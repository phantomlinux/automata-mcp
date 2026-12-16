/**
 * The token's send disclaimer, appended on its own line to a message the model
 * wrote.
 *
 * Applied here, in the send handlers, rather than asked of the model: a model
 * told to sign its messages can forget, reword or drop the line, and the people
 * receiving them are exactly who it is for. The tool's response names what was
 * appended, so the model can tell the user and does not add a sign-off of its
 * own.
 */
export function withSendDisclaimer(text: string, disclaimer: string | undefined): string {
  return disclaimer ? `${text}\n\n${disclaimer}` : text
}

/** A photo caption with the disclaimer: the disclaimer alone when there is no caption, nothing when neither. */
export function captionWithDisclaimer(caption: string | undefined, disclaimer: string | undefined): string | undefined {
  return caption?.trim() ? withSendDisclaimer(caption, disclaimer) : disclaimer || undefined
}

/**
 * A poll question with the disclaimer on its own line. Polls have no caption,
 * so the question carries it, and the platform's question limit then covers
 * both.
 */
export function pollQuestionWithDisclaimer(question: string, disclaimer: string | undefined, limit: number): string {
  return withinLimit(withSendDisclaimer(question, disclaimer), limit, 'poll question')
}

/**
 * `text` (disclaimer included) if it fits the platform's `limit`, counted in
 * code points; else 400 naming the cut. Refused rather than clipped: clipping
 * would cut the caller's text or the disclaimer, and the caller can shorten it.
 */
export function withinLimit(text: string, limit: number, what: string): string {
  const length = [...text].length
  if (length > limit) {
    throw createError({
      statusCode: 400,
      message: `With the disclaimer this account appends to every message, the ${what} is ${length} characters — `
        + `over the limit of ${limit}. Shorten it by at least ${length - limit} characters. Nothing was sent.`,
    })
  }
  return text
}

/** How a send's answer names the disclaimer it appended; nothing when there is none. */
export function disclaimerField(disclaimer: string | undefined): { disclaimerAppended?: string } {
  return disclaimer ? { disclaimerAppended: disclaimer } : {}
}
