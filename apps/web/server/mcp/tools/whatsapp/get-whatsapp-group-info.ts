import { z } from 'zod'
// Explicit, not auto-imported: read at module top level (the TDZ rule).
import { GROUP_JID } from '~~/server/utils/chat-jid'

/**
 * Read tool: one group's members (for @mentions) and, on request, its live
 * settings.
 *
 * **Members come from the cached participant read the name directory already
 * uses** (`groupMembers`, mentions.ts: 5 minutes, stale on failure), and the
 * subject and size from the stored group names (`groupNamesFor`, never
 * WhatsApp). Group metadata queries are what WhatsApp throttled us for (#175),
 * so a model listing members before every mention must not cost one each time.
 * `details: true` adds the live `findGroupInfos` read (description, owner,
 * settings) and is the only expensive call.
 *
 * Members are named like authors everywhere else: contacts, then participant
 * links, then the names senders gave themselves (#279, #321). An unnamed member
 * stays unnamed, never labelled by its digits.
 *
 * Based on #380 by Kush Patel.
 */
export default defineKindTool({
  name: 'get-whatsapp-group-info',
  kind: 'whatsapp',
  category: 'read',
  summary: 'Lists a group\'s members, for @mentions.',
  title: 'Get WhatsApp group info',
  expensive: args => args?.details === true,
  description:
    'List a WhatsApp group\'s members, with their names where the account knows them and their admin role, '
    + 'plus the group\'s subject and size. Use it to find who to @mention: pass a member\'s `jid` in the '
    + '`mentions` of send-text-message or send-whatsapp-media and write its `mention` text (e.g. "@79972425314508") '
    + 'where the tag should appear. A member `jid` ending in `@lid` is a privacy alias: its digits are not a phone '
    + 'number. Pass `details: true` for the description, owner and admin-only settings, which costs a live query '
    + 'to WhatsApp. Pass a group `jid` (ending in `@g.us`) exactly as list-chats returns it.',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: {
    jid: z.string().regex(GROUP_JID, 'a group jid ending in @g.us').describe('Group identifier from list-chats, exactly as returned'),
    details: z.boolean().default(false).describe('Also read the description, owner and settings live from WhatsApp'),
  },
  handler: async ({ jid, details }) => {
    const { instance, scope } = useMcpAuth()
    assertChatAllowed(scope, jid)
    const evolution = useEvolutionClient()

    const [membership, groups, contacts, lidNames] = await Promise.all([
      groupMembers(instance, evolution, jid),
      groupNamesFor(instance, evolution, [jid]).catch(() => undefined),
      // Names are a nicety: a group without them still answers.
      contactDirectory(instance, evolution).catch(() => undefined),
      senderNames(instance).catch(() => undefined),
    ])
    if (membership.failed) {
      throw createError({
        statusCode: 503,
        message: 'Could not read this group\'s members from WhatsApp. The account may be disconnected; check get-connection-status.',
      })
    }

    const names = await mentionDirectory({
      instance,
      evolution,
      chatJids: [jid],
      contacts,
      needed: membership.members.map(member => member.jid).filter((value): value is string => Boolean(value)),
      senderNames: lidNames,
    })

    const participants = membership.members
      .filter(member => member.jid)
      .map((member) => {
        const name = member.name ?? member.identities.map(identity => names.get(identity)).find(Boolean)
        return {
          jid: member.jid!,
          mention: mentionTextOf(member.jid!),
          ...(name && { name }),
          ...(member.phoneJid && { phoneJid: member.phoneJid }),
          ...(member.admin && { admin: member.admin }),
        }
      })

    const stored = groups?.get(jid)
    const result: Record<string, unknown> = {
      jid,
      ...(stored?.subject && { subject: stored.subject }),
      size: participants.length || stored?.size,
      participants,
      unnamed: participants.filter(member => !member.name).length,
    }
    if (!details) return result

    let live: Record<string, unknown>
    try {
      live = await evolution<Record<string, unknown>>(
        `/group/findGroupInfos/${encodeURIComponent(instance.name)}?groupJid=${encodeURIComponent(jid)}`,
        { timeout: 30_000 },
      )
    }
    catch (error) {
      // The members are still good; losing them over the extras would be worse.
      console.warn(`[group-info] connection ${instance.id}: live group details failed:`, (error as Error)?.message ?? error)
      return { ...result, detailsUnavailable: 'WhatsApp did not answer the live details query; the members and subject above are still current.' }
    }
    return {
      ...result,
      ...(typeof live.subject === 'string' && { subject: live.subject }),
      description: live.desc,
      owner: live.owner,
      createdAt: isoFromEpochSeconds(live.creation),
      subjectChangedAt: isoFromEpochSeconds(live.subjectTime),
      onlyAdminsCanSend: live.announce,
      onlyAdminsCanEditSettings: live.restrict,
      isCommunity: live.isCommunity,
      linkedParent: live.linkedParent,
    }
  },
})
