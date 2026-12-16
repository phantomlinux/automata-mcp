/**
 * What a tool does, as the token setup screens group it. Declared on every
 * tool (`category` on `defineKindTool`) and served with the tool catalogue, so
 * the browser never keeps its own list of which tool belongs where.
 *
 * Grouping only: nothing authorizes on it. The gate is still `isToolAllowed`.
 */
export const TOOL_CATEGORIES = ['status', 'read', 'search', 'send', 'media', 'write', 'diagnose'] as const

export type ToolCategory = typeof TOOL_CATEGORIES[number]

/** Words for one category on the setup screens, in display order. */
export const TOOL_CATEGORY_COPY: Record<ToolCategory, { title: string, blurb: string }> = {
  status: { title: 'Status', blurb: 'Check whether the connection works.' },
  read: { title: 'Read', blurb: 'List and read what the connection holds.' },
  search: { title: 'Search', blurb: 'Find things by their content.' },
  send: { title: 'Send', blurb: 'Send messages and act in chats as the account.' },
  media: { title: 'Files and media', blurb: 'Download attachments and upload files to send.' },
  write: { title: 'Write', blurb: 'Change data or save drafts.' },
  diagnose: { title: 'Diagnostics', blurb: 'Inspect performance and health.' },
}
