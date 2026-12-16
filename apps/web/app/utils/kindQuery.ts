import { parseInstanceKind } from '#shared/connection'
import type { InstanceKind } from '#shared/connection'

/**
 * The `?kind=` on the create flow (`/instances/new`, `/welcome`): set by
 * "Delete and try again" so the form reopens on the connector just removed.
 * Anything else — absent, repeated, a kind this build does not know — is
 * no preselection, and the picker shows as usual.
 */
export function kindFromQuery(value: unknown): InstanceKind | undefined {
  return parseInstanceKind(value)
}
