import type { CoreDeps, EventEnvelope, KnowledgeScope, NewEvent, TicketState, TicketWorkReported, WorldState } from '@core/contracts'
import { emit, storedEvent } from './events'
import { entriesAt } from './lookup'
import { knowledgeScopeOfTicket } from './scope'
import { looksSecret } from './secrets'
import { sameValue } from './values'

const ATTRIBUTE_KEY = /^[a-z0-9_]+(\.[a-z0-9_]+){0,5}$/
const MAX_KEY_LENGTH = 80
const MAX_VALUE_LENGTH = 200

/** A craftsman's report is untrusted: only well-formed keys and short, plain values are kept. */
function cleanLearned(raw: unknown): { attributeKey: string; value: string } | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const attributeKey = 'attributeKey' in raw ? raw.attributeKey : undefined
  const value = 'value' in raw ? raw.value : undefined
  if (typeof attributeKey !== 'string' || typeof value !== 'string') return undefined
  const key = attributeKey.trim()
  // Control characters are dropped, whitespace is collapsed.
  const text = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (key.length > MAX_KEY_LENGTH || !ATTRIBUTE_KEY.test(key)) return undefined
  if (text === '' || text.length > MAX_VALUE_LENGTH) return undefined
  if (looksSecret(key, text)) return undefined
  return { attributeKey: key, value: text }
}

/** Already known: the unit data or a live entry at this scope says the same. */
function alreadyKnown(world: WorldState, scope: KnowledgeScope, key: string, value: string, deps: CoreDeps): boolean {
  if (scope.level === 'unit') {
    const fromUnit = deps.directory.getUnit(scope.unitId)?.attributes[key]
    if (fromUnit !== undefined && sameValue(String(fromUnit), value)) return true
  }
  return entriesAt(world, key, scope).some((entry) => sameValue(entry.value, value))
}

function learnedOne(
  world: WorldState,
  event: EventEnvelope<TicketWorkReported>,
  ticket: TicketState,
  item: { attributeKey: string; value: string },
  deps: CoreDeps,
): NewEvent | undefined {
  const scope = knowledgeScopeOfTicket(ticket.scope)
  const key = item.attributeKey
  if (alreadyKnown(world, scope, key, item.value, deps)) return undefined
  const atScope = entriesAt(world, key, scope)
  const confirmed = atScope.find((entry) => entry.trust === 'confirmed')
  // A report never overrides what the back office confirmed; a person decides.
  if (confirmed !== undefined) {
    return emit({ type: 'knowledge.conflict_detected', key, scope, existingId: confirmed.id, incomingValue: item.value }, event)
  }
  const reported = atScope.find((entry) => entry.trust === 'reported')
  return storedEvent(
    deps,
    {
      kind: 'fact',
      key,
      value: item.value,
      scope,
      author: { kind: 'contractor', contractorId: event.payload.contractorId },
      trust: 'reported',
      sourceTicketId: ticket.id,
      ...(reported === undefined ? {} : { supersedes: reported.id }),
    },
    event,
  )
}

export function reactToWorkReport(world: WorldState, event: EventEnvelope<TicketWorkReported>, deps: CoreDeps): NewEvent[] {
  const ticket: TicketState | undefined = world.tickets[event.payload.ticketId]
  const learned: unknown = event.payload.details.learned
  if (ticket === undefined || !Array.isArray(learned)) return []
  const items: readonly unknown[] = learned
  const seen = new Set<string>()
  const events: NewEvent[] = []
  for (const raw of items) {
    const item = cleanLearned(raw)
    // One report, one value per key: the first mention counts.
    if (item === undefined || seen.has(item.attributeKey)) continue
    seen.add(item.attributeKey)
    const produced = learnedOne(world, event, ticket, item, deps)
    if (produced !== undefined) events.push(produced)
  }
  return events
}
