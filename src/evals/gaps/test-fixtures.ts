import { asId, isoTime } from '@core/contracts'
import type {
  Actor,
  Building,
  BuildingId,
  EvalDeps,
  EventEnvelope,
  EventId,
  EventPayload,
  IsoTime,
  KnowledgeArticle,
  Playbook,
  PlaybookSet,
  RedactedText,
  Redactor,
  ReservationId,
  Unit,
  UnitId,
} from '@core/contracts'

/** Hand-built fakes for the evals tests: a tiny directory, playbooks, a redactor and an event log builder. */

const BASE = Date.parse('2026-11-28T09:00:00.000Z')

export function at(minutes: number): IsoTime {
  return isoTime(new Date(BASE + minutes * 60000))
}

export class LogBuilder {
  readonly events: EventEnvelope[] = []

  add(payload: EventPayload, minutes: number, options: { causedBy?: EventId; actor?: Actor } = {}): EventEnvelope {
    const seq = this.events.length + 1
    const event: EventEnvelope = {
      id: asId<EventId>(`evt-${seq}`),
      seq,
      at: at(minutes),
      actor: options.actor ?? { kind: 'agent', component: 'decision' },
      payload,
    }
    if (options.causedBy !== undefined) event.causedBy = options.causedBy
    this.events.push(event)
    return event
  }
}

export const BUILDING = asId<BuildingId>('bld-1')
export const UNIT_A = asId<UnitId>('unit-a')
export const UNIT_B = asId<UnitId>('unit-b')
export const RES_1 = asId<ReservationId>('res-1')

export function makePlaybook(overrides: Partial<Playbook> & Pick<Playbook, 'id' | 'category'>): Playbook {
  return {
    version: 1,
    title: { en: overrides.id },
    description: `Playbook ${overrides.id}`,
    examples: [],
    safety: { emergency: false, alwaysHuman: false },
    facts: [],
    selfHelp: [],
    evidence: [],
    work: [],
    compensation: [],
    systemActions: [],
    guestMessaging: { neverSay: [] },
    handoverWhen: [],
    ...overrides,
  }
}

export function playbookSet(playbooks: Playbook[]): PlaybookSet {
  return { all: playbooks, byId: Object.fromEntries(playbooks.map((playbook) => [playbook.id, playbook])) }
}

export const wifiPlaybook = makePlaybook({
  id: 'wifi',
  category: 'wifi',
  facts: [
    { key: 'wifi.symptom', type: 'enum', options: ['no_signal', 'slow'], description: 'What is wrong', source: 'guest', requiredFor: ['self_help'] },
    { key: 'router.model', type: 'text', description: 'Router', source: 'unit_attribute', attributeKey: 'router.model', requiredFor: ['plan'] },
  ],
  selfHelp: [
    {
      id: 'restart_router',
      when: { always: true },
      instruction: { en: 'The router is {{unit.router.location}}.' },
      requiresAttributes: ['router.location'],
      maxAttempts: 1,
      liveCoachable: true,
    },
  ],
})

export const tapPlaybook = makePlaybook({
  id: 'tap',
  category: 'tap',
  facts: [
    { key: 'tap.symptom', type: 'enum', options: ['drips', 'leaks_at_base'], description: 'Symptom', source: 'guest', requiredFor: ['plan'] },
  ],
  work: [
    {
      id: 'plumber',
      when: { always: true },
      team: 'maintenance',
      scopeLevel: 'unit',
      title: { en: 'Fix tap' },
      guestLabel: { en: 'Plumber' },
      priority: 'normal',
      due: { kind: 'asap' },
      needsAccess: true,
      actFirst: false,
      equipment: ['bathroom.tap.model', 'router.location'],
      blockOnMissingEquipment: true,
      evidence: [],
    },
  ],
  compensation: [{ id: 'tap_discount', when: { always: true }, kind: 'discount', basis: { type: 'percent_of_nightly_rate', percent: 10 }, offer: 'on_request' }],
})

const building: Building = {
  id: BUILDING,
  name: 'Test House',
  address: { street: 'Teststraße 1', postalCode: '10115', city: 'Berlin', country: 'DE' },
  timezone: 'Europe/Berlin',
  operatingLanguage: 'de',
}

export const unitA: Unit = {
  id: UNIT_A,
  buildingId: BUILDING,
  label: 'A',
  attributes: { 'router.location': 'in the hallway', 'router.model': 'AVM FRITZ!Box 7530', 'bathroom.tap.model': '' },
  secrets: [],
  referenceMedia: [],
}

export const unitB: Unit = {
  id: UNIT_B,
  buildingId: BUILDING,
  label: 'B',
  attributes: { 'router.model': 'Vodafone Station', 'bathroom.tap.model': 'Grohe Eurosmart' },
  secrets: [],
  referenceMedia: [],
}

export function article(id: string, body: string): KnowledgeArticle {
  return { id, title: 'Wifi', bodyMarkdown: body, tags: ['wifi'], status: 'published', aiEligible: true, updatedAt: at(0), links: [] }
}

export function fakeDirectory(articles: Record<string, KnowledgeArticle[]> = {}): EvalDeps['directory'] {
  const units = [unitA, unitB]
  return {
    getReservation: () => undefined,
    getGuest: () => undefined,
    getUnit: (id) => units.find((unit) => unit.id === id),
    getBuilding: (id) => (id === BUILDING ? building : undefined),
    listBuildings: () => [building],
    listUnitsInBuilding: (id) => (id === BUILDING ? units : []),
    listReservations: () => [],
    listReservationsForUnit: () => [],
    nextCheckIn: () => undefined,
    previousCheckOut: () => undefined,
    listContractors: () => [],
    getContractor: () => undefined,
    findContractorByAddress: () => undefined,
    listParties: () => [],
    findPartyByName: () => undefined,
    partiesForUnit: () => [],
    listArticles: (unitId) => articles[unitId] ?? [],
    conversationHistory: () => [],
    listJobs: () => [],
    getJob: () => undefined,
    listLockDevices: () => [],
    getLockDevice: () => undefined,
    snapshotAt: () => at(0),
  }
}

/** Replaces the guest's name like the real redactor would, and masks digit runs. */
export const fakeRedactor: Redactor = {
  forReservation: () => (text) => fakeRedactor.generic(text.replace(/Maria Muster/g, '[GUEST_NAME]')),
  generic: (text) => text.replace(/\+?\d[\d\s]{6,}\d/g, '[PHONE]').replace(/\S+@\S+\.\w+/g, '[EMAIL]') as RedactedText,
}

export function fakeDeps(articles: Record<string, KnowledgeArticle[]> = {}): EvalDeps {
  return { directory: fakeDirectory(articles), playbooks: playbookSet([wifiPlaybook, tapPlaybook]), redactor: fakeRedactor }
}
