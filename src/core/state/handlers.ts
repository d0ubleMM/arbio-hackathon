import type { EventType } from '@core/contracts'
import { caseHandlers } from './case-events'
import { officeHandlers } from './office-events'
import { ticketHandlers } from './ticket-events'
import { worldHandlers } from './world-events'
import type { Handlers } from './world'

/** One handler per event type. A missing one is a compile error, so no event type goes unhandled. */
export const HANDLERS: Handlers = { ...caseHandlers, ...ticketHandlers, ...officeHandlers, ...worldHandlers }

/**
 * False for an event type this version does not know (a log written by a newer version) and for names
 * that only exist as inherited properties, such as "constructor".
 */
export function isKnownEventType(type: unknown): type is EventType {
  return typeof type === 'string' && Object.hasOwn(HANDLERS, type)
}
