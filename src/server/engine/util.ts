import type { CaseId, EventEnvelope, EventId, Logger, NewEvent } from '@core/contracts'

const MAX_ERROR_TEXT = 200

/** Error name and a shortened message for a log line; never the stack or the object itself. */
export function describeError(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`.slice(0, MAX_ERROR_TEXT)
  return typeof error
}

/** Anything a core function or an I/O call returned, as a list of events (anything else counts as none). */
export function asEvents(value: unknown): NewEvent[] {
  return Array.isArray(value) ? (value as NewEvent[]) : []
}

/** Events without an explicit cause are attributed to the event that triggered them. */
export function causedBy(events: readonly NewEvent[], cause: EventId): NewEvent[] {
  return events.map((event) => (event.causedBy === undefined ? { ...event, causedBy: cause } : event))
}

/** Runs one unit of work; a throw is logged and yields no events, so one failing part cannot stop the loop. */
export async function guarded(logger: Logger, label: string, work: () => NewEvent[] | Promise<NewEvent[]>, fields: Record<string, string | number> = {}): Promise<NewEvent[]> {
  try {
    return asEvents(await work())
  } catch (error) {
    logger.error(`engine: ${label} failed`, { ...fields, error: describeError(error) })
    return []
  }
}

export function caseIdList(caseIds: Iterable<CaseId>, limit = 20): string {
  const list = [...caseIds]
  const shown = list.slice(0, limit).join(',')
  return list.length > limit ? `${shown},+${list.length - limit}` : shown
}

export const EFFECT_TYPES: ReadonlySet<string> = new Set(['outbound.requested', 'verification.requested', 'system_action.requested'])

export function isEffectRequest(event: EventEnvelope): boolean {
  return EFFECT_TYPES.has(event.payload.type)
}
