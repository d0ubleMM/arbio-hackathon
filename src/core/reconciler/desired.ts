import { newArrivalCleaning } from '../live-cleanliness'
import { guestRequestedCompensation, isCompensationWork } from '../compensation-request'
import { failedWifiCheck, WIFI_CHECK } from '../wifi'
import type { CaseState, CoreDeps, DueRule, FactSet, FactValue, IsoTime, Playbook, Scope, WorkRule, WorldState } from '@core/contracts'
import { isoTime } from '@core/contracts'
import { dedupeKey, scopeFor } from './keys'
import { HOUR_MS, iso, toMs } from './time'

/**
 * The work that the facts of the open cases require.
 *
 * - Rules with actFirst count as soon as their condition holds on all facts, confirmed or not (emergencies).
 * - Other rules count once their condition holds on confirmed facts only. A ticket is created for them only
 *   after the guest confirmed the plan; an existing ticket stays as long as its condition holds, also while
 *   a corrected plan waits for confirmation, so that a new plan card does not cancel a booked craftsman.
 */
export interface DesiredItem {
  case: CaseState
  playbook: Playbook
  rule: WorkRule
  scope: Scope
  key: string
  /** May create a ticket (plan confirmed, or actFirst). Otherwise it only keeps and updates one. */
  create: boolean
}

function isKnownValue(value: FactValue | undefined): boolean {
  if (value === undefined || value === null) return false
  if (typeof value === 'string') return value.trim() !== ''
  if (Array.isArray(value)) return value.length > 0
  return true
}

/**
 * The case with the unit attributes its playbook reads (FactSpec source unit_attribute: "looked up, never
 * asked") filled in from the unit data or stored knowledge, as system facts. Asserted facts always win.
 * The decision module evaluates the same way, so the plan card and the tickets agree: Loft 31 heats with
 * its own boiler (repair by our technician), Balcony 21 with the building's (call the building management).
 */
export function withLookups(world: WorldState, c: CaseState, playbook: Playbook, deps: CoreDeps): CaseState {
  const at = isoTime(deps.clock.now())
  let facts: FactSet | undefined
  for (const spec of playbook.facts) {
    if (spec.source !== 'unit_attribute' || spec.attributeKey === undefined) continue
    if (isKnownValue(c.facts[spec.key]?.value)) continue
    const found = deps.knowledge.lookupAttribute(world, c.unitId, spec.attributeKey, deps.directory)
    if (found === undefined || !isKnownValue(found.value)) continue
    facts = { ...(facts ?? c.facts), [spec.key]: { key: spec.key, value: found.value, provenance: 'system', at } }
  }
  return facts === undefined ? c : { ...c, facts }
}

export function playbookOf(c: CaseState, deps: CoreDeps): Playbook | undefined {
  return c.playbookId === null ? undefined : deps.playbooks.byId[c.playbookId]
}

export function desiredForCase(world: WorldState, stored: CaseState, deps: CoreDeps): DesiredItem[] {
  if (stored.status === 'resolved') return []
  const playbook = playbookOf(stored, deps)
  if (playbook === undefined) return []
  const c = withLookups(world, stored, playbook, deps)
  const planConfirmed = c.plan?.status === 'confirmed'
  // An official communal outage and its escalation are office work that never requires a guest to approve entry.
  const notice = c.facts['building.heating_notice']
  const communalNotice = notice?.provenance === 'system' && typeof notice.value === 'string'
  const actFirst = deps.playbook.applicableWork(playbook, c.facts, { confirmedOnly: false }).filter(rule =>
    rule.actFirst || (communalNotice && rule.scopeLevel === 'building' && (rule.skill === 'building_management' || rule.skill === 'on_call_lead')))
  const confirmed = deps.playbook.applicableWork(playbook, c.facts, { confirmedOnly: true })
  const rules = new Map<string, { rule: WorkRule; create: boolean }>()
  for (const rule of actFirst) rules.set(rule.id, { rule, create: true })
  for (const rule of confirmed) if (!rules.has(rule.id)) rules.set(rule.id, { rule, create: planConfirmed })
  // A remote check needs no entry, dispatch or guest approval. Field repair stays on its normal plan.
  if (playbook.id === 'wifi' && c.facts['wifi.restored']?.value !== true && c.selfHelp.at(-1)?.worked !== true &&
      c.resolution.reportedWorked !== true && (failedWifiCheck(c) || c.ticketIds.some(id => {
        const ticket = world.tickets[id]
        return ticket?.derivedFrom.workRuleId === WIFI_CHECK && ticket.status !== 'closed'
      }))) {
    rules.set(WIFI_CHECK, { create: true, rule: {
      id: WIFI_CHECK, when: { always: true }, team: 'central_ops', scopeLevel: 'reservation',
      title: { de: 'WLAN-Ferndiagnose und Störungsmeldungen prüfen', en: 'Check Wi-Fi diagnostics and outage reports' },
      guestLabel: { de: 'Wir prüfen die Internetverbindung', en: 'We are checking the internet connection' },
      priority: 'normal', due: { kind: 'asap' }, needsAccess: false, actFirst: false,
      equipment: [], evidence: [], blockOnMissingEquipment: false,
    } })
  }
  const requested = guestRequestedCompensation(c)
  return [...rules.values()].filter(({ rule }) => (requested || !isCompensationWork(rule)) && !newArrivalCleaning(c, rule, world)).map(({ rule, create }) => {
    const scope = scopeFor(rule.scopeLevel, c)
    return { case: c, playbook, rule, scope, key: dedupeKey({ workRuleId: rule.id, category: playbook.category, scope }), create }
  })
}

export function desiredWork(world: WorldState, deps: CoreDeps): DesiredItem[] {
  return Object.values(world.cases)
    .sort((a, b) => (a.openedAt === b.openedAt ? (a.id < b.id ? -1 : 1) : a.openedAt < b.openedAt ? -1 : 1))
    .flatMap((c) => desiredForCase(world, c, deps))
}

/** Hours added when a flat has no next check-in on record. */
const NO_CHECKIN_FALLBACK_HOURS = 48

/**
 * When the work is due. `base` is the moment the ticket came about (now for a new ticket, its creation time
 * for an existing one), so that "asap" and "within N hours" do not move every time the reconciler runs.
 */
export function dueFor(rule: DueRule, c: CaseState, base: number, now: number, deps: CoreDeps): IsoTime {
  switch (rule.kind) {
    case 'asap':
      return iso(base)
    case 'within_hours':
      return iso(base + rule.hours * HOUR_MS)
    case 'before_next_checkin': {
      // New bookings are part of the live directory, so a booking that arrives later moves the due time.
      const next = deps.directory.nextCheckIn(c.unitId, iso(now))
      if (next === undefined) return iso(base + NO_CHECKIN_FALLBACK_HOURS * HOUR_MS)
      return iso(Math.max(base, toMs(next.checkIn) - rule.bufferHours * HOUR_MS))
    }
    case 'before_checkout': {
      const reservation = deps.directory.getReservation(c.reservationId)
      return reservation === undefined ? iso(base + NO_CHECKIN_FALLBACK_HOURS * HOUR_MS) : reservation.checkOut
    }
  }
}
