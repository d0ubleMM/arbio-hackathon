import { readOffers } from '@adapters/mock/offers'
import type {
  BuildingId,
  CaseCategory,
  CaseState,
  EventEnvelope,
  ExternalIntent,
  ExternalMessageInterpreted,
  ExternalMessageReceived,
  NewEvent,
  PartyRole,
  TimeWindow,
  Money,
  WorldState,
} from '@core/contracts'
import { attempt, newEvent, PERCEPTION_ACTOR, type IoContext } from './context'
import { flag } from './flags'
import { buildingOfUnit, timezoneOf } from './lookup'
import { redactOutside } from './redact'
import { localNow } from './time'
import { checkCategory, checkMoney, checkWindow, clamp01, cleanText, oneOf } from './validate'

const INTENTS: readonly ExternalIntent[] = ['information', 'availability_offer', 'refusal', 'complaint', 'request', 'out_of_office', 'status_update', 'other']
const MAX_OPTIONS = 6
const FIRM_ROLES: readonly PartyRole[] = ['team', 'system', 'technician', 'cleaning_partner']

/** The open cases a message may concern, by the same order of references as the notes of the fold. */
export function relatedOpenCases(world: WorldState, relatesTo: ExternalMessageReceived['relatesTo'], directory: IoContext['deps']['directory']): CaseState[] {
  const open = Object.values(world.cases).filter(caseState => caseState.status !== 'resolved')
  if (relatesTo.caseId !== undefined) {
    const one = world.cases[relatesTo.caseId]
    return one === undefined ? [] : [one]
  }
  if (relatesTo.ticketId !== undefined) {
    const ticket = world.tickets[relatesTo.ticketId]
    if (ticket !== undefined) return open.filter(caseState => ticket.caseIds.includes(caseState.id))
  }
  if (relatesTo.reservationId !== undefined) return open.filter(caseState => caseState.reservationId === relatesTo.reservationId)
  if (relatesTo.unitId !== undefined) return open.filter(caseState => caseState.unitId === relatesTo.unitId)
  if (relatesTo.buildingId !== undefined) {
    const buildingId = relatesTo.buildingId
    return open.filter(caseState => caseState.buildingId === buildingId || buildingOfUnit(directory, caseState.unitId) === buildingId)
  }
  return []
}

function buildingOf(ctx: IoContext, relatesTo: ExternalMessageReceived['relatesTo'], cases: CaseState[]): BuildingId | undefined {
  const { directory } = ctx.deps
  if (relatesTo.buildingId !== undefined) return relatesTo.buildingId
  if (relatesTo.unitId !== undefined) return buildingOfUnit(directory, relatesTo.unitId)
  if (relatesTo.reservationId !== undefined) return buildingOfUnit(directory, directory.getReservation(relatesTo.reservationId)?.unitId)
  return cases[0]?.buildingId
}

function checkOptions(raw: unknown): { window?: TimeWindow; cost?: Money; note?: string }[] {
  if (!Array.isArray(raw)) return []
  return raw
    .slice(0, MAX_OPTIONS)
    .map(option => {
      if (typeof option !== 'object' || option === null) return {}
      const window = checkWindow(Reflect.get(option, 'window'))
      const cost = checkMoney(Reflect.get(option, 'cost'))
      const note = cleanText(Reflect.get(option, 'note'), 200)
      return { ...(window === undefined ? {} : { window }), ...(cost === undefined ? {} : { cost }), ...(note === undefined ? {} : { note }) }
    })
    .filter(option => Object.keys(option).length > 0)
}

export async function perceiveExternal(ctx: IoContext, event: EventEnvelope<ExternalMessageReceived>, world: WorldState): Promise<NewEvent[]> {
  const { deps } = ctx
  const { payload } = event
  const cases = relatedOpenCases(world, payload.relatesTo, deps.directory)
  const timezone = timezoneOf(deps.directory, buildingOf(ctx, payload.relatesTo, cases))
  const raw = [payload.subject, payload.text].filter((part): part is string => typeof part === 'string' && part.trim().length > 0).join('\n')
  if (raw.length === 0) return []
  // Every stay the message can concern: the one it names and those behind the open cases it relates to (a
  // message about a building relates to the cases of several guests). Each guest's name and data are removed.
  const stays = [payload.relatesTo.reservationId, ...cases.map(caseState => caseState.reservationId)]
  // The sender's own name, when the sender is a person the directory does not list (a caller, a neighbour).
  // Technicians and cleaning partners write as firms ("ElektroBlitz Berlin"); their names stay readable.
  const sender = FIRM_ROLES.includes(payload.party.role) ? [] : [payload.party.name]
  const text = redactOutside(raw, { directory: deps.directory, redactor: deps.security.redactor }, stays, sender)
  const openCategories = [...new Set(cases.map(caseState => checkCategory(caseState.category)).filter((category): category is CaseCategory => category !== undefined))]
  if (payload.availabilityEnquiry) {
    // For a cost approval use only the windows/prices explicitly present in the contractor's reply.
    // Unstructured replies remain attached to the ticket for a person to read. No model can add a price.
    const parsed = readOffers(text, localNow(event.at, timezone), timezone, /\b(?:today|tomorrow|monday|at|pm)\b/i.test(text), true)
    const options = checkOptions(parsed)
    const interpreted: ExternalMessageInterpreted = { type: 'external.message_interpreted', messageId: payload.messageId,
      availabilityEnquiry: payload.availabilityEnquiry, intent: 'availability_offer', options, requiresDecision: true,
      summary: 'The contractor replied to the availability enquiry. The original wording is in the ticket.',
      confidence: options.length ? 1 : 0, model: { provider: 'engine', model: 'explicit_contractor_offer' } }
    return [newEvent(PERCEPTION_ACTOR, interpreted, event)]
  }
  const result = await attempt(
    ctx,
    'external interpretation',
    { messageId: payload.messageId },
    () => deps.models.perception.interpretExternalMessage({ text, partyRole: payload.party.role, nowLocal: localNow(event.at, timezone), timezone, openCategories }),
    undefined,
  )
  if (result === undefined) return []
  const category = checkCategory(result.category)
  const interpreted: ExternalMessageInterpreted = {
    type: 'external.message_interpreted',
    messageId: payload.messageId,
    intent: oneOf(result.intent, INTENTS) ?? 'other',
    ...(category === undefined ? {} : { category }),
    summary: cleanText(result.summary, 400) ?? 'Message from an outside party.',
    options: checkOptions(result.options),
    requiresDecision: result.requiresDecision === true,
    confidence: clamp01(result.confidence),
    model: deps.models.perception.ref,
  }
  const events: NewEvent[] = [newEvent(PERCEPTION_ACTOR, interpreted, event)]
  if (result.suspectedInjection === true) events.push(flag('injection_suspected', 'external_message', cases.length === 1 ? cases[0]?.id : undefined, event))
  return events
}
