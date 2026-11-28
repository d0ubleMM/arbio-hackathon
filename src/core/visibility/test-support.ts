import { asId } from '@core/contracts'
import type {
  Actor,
  BuildingId,
  CaseId,
  ContractorId,
  CraftsmanBrief,
  EventEnvelope,
  EventId,
  EventPayload,
  IdGenerator,
  IdKinds,
  IsoTime,
  ReservationId,
  SettableClock,
  StaffId,
  UnitId,
  ViewDeps,
  WorldState,
} from '@core/contracts'
import { playbookApi } from '@core/playbook'
import { stateApi } from '@core/state'
import { seedPlaybooks, seedPolicyRules, seedReference } from '@data/seed'
import { createDirectory } from '@server/directory'

/**
 * Test helpers of this module (not exported from index.ts): Arbio's real reference data, the seed playbooks and
 * policy, a fixed clock at the snapshot and a counting id generator. Worlds are built by replaying events
 * through the real fold.
 */

export const SNAPSHOT = '2026-11-28T09:00:00.000Z'

export const at = (iso: string): IsoTime => asId<IsoTime>(iso)

export function fixedClock(start: string = SNAPSHOT): SettableClock {
  let now = new Date(start)
  return {
    now: () => new Date(now.getTime()),
    set: (next: Date) => {
      now = new Date(next.getTime())
    },
  }
}

export function countingIds(): IdGenerator {
  const counts = new Map<string, number>()
  return {
    next<K extends keyof IdKinds>(kind: K): IdKinds[K] {
      const n = (counts.get(kind) ?? 0) + 1
      counts.set(kind, n)
      return asId<IdKinds[K]>(`${kind}_${n}`)
    },
  }
}

const playbooks = playbookApi.parse(seedPlaybooks)

export function viewDeps(clock: SettableClock = fixedClock()): ViewDeps & { clock: SettableClock } {
  return { directory: createDirectory(seedReference), playbooks, policyRules: seedPolicyRules, clock }
}

// ---------------------------------------------------------------------------------------------------
// The places and people of Arbio's situations
// ---------------------------------------------------------------------------------------------------

export interface Stay {
  reservationId: ReservationId
  unitId: UnitId
  buildingId: BuildingId
  language: string
}

/** S01: Anna Zielińska in Lindenhof Loft 31 (back building), gas boiler Vaillant ecoTEC shows F.28. */
export const S01: Stay = {
  reservationId: asId<ReservationId>('rsv-3eeb36b503f1'),
  unitId: asId<UnitId>('unt-a80ad179fd0b'),
  buildingId: asId<BuildingId>('bld-650cdd7b0c00'),
  language: 'en',
}

/** S02: Daniel Okafor arrives late at Lindenhof Studio 11, whose lock battery is running low. */
export const S02: Stay = {
  reservationId: asId<ReservationId>('rsv-198d6c3f0eda'),
  unitId: asId<UnitId>('unt-04d1cfc2733a'),
  buildingId: asId<BuildingId>('bld-c4dd6b9eba2c'),
  language: 'en',
}

/** S05: Kanalblick Loft, the washing machine is out of order (Tobias Keller, German, leaves today). */
export const S05: Stay = {
  reservationId: asId<ReservationId>('rsv-844fbcc19919'),
  unitId: asId<UnitId>('unt-01c572fed84c'),
  buildingId: asId<BuildingId>('bld-51c890fc63a9'),
  language: 'de',
}

/** S06: Markus Hoffmann in Hofgarten Top 7 (Family 7), smoke detector at night, late check-out, early check-in. */
export const S06: Stay = {
  reservationId: asId<ReservationId>('rsv-20f03ee86992'),
  unitId: asId<UnitId>('unt-7c8c5824772c'),
  buildingId: asId<BuildingId>('bld-9582c4544209'),
  language: 'de',
}

/** S08/S09: Kanalblick 1.2 (Work and Stay), Henrik Lund, router and a double booking. */
export const S09: Stay = {
  reservationId: asId<ReservationId>('rsv-c3c3c18f9dec'),
  unitId: asId<UnitId>('unt-467bd4d4d64f'),
  buildingId: asId<BuildingId>('bld-51c890fc63a9'),
  language: 'en',
}

export const KOWALCZYK = asId<ContractorId>('b70fe5232d0d2703da973a5d')
export const LENA = asId<StaffId>('80204b2637f39f058f9823c3')
export const TOMAS = asId<StaffId>('ce9f5895823b3860b75d7bc8')

export const SYSTEM: Actor = { kind: 'system', component: 'test' }
export const AGENT: Actor = { kind: 'agent', component: 'decision' }
export const RECONCILER: Actor = { kind: 'agent', component: 'reconciler' }
export const guestActor = (stay: Stay): Actor => ({ kind: 'guest', reservationId: stay.reservationId })

// ---------------------------------------------------------------------------------------------------
// A story: events in order, folded by the real state module
// ---------------------------------------------------------------------------------------------------

export class Story {
  readonly events: EventEnvelope[] = []
  readonly ids = countingIds()

  add(when: string, payload: EventPayload, actor: Actor = SYSTEM): EventEnvelope {
    const seq = this.events.length + 1
    const event: EventEnvelope = { id: asId<EventId>(`event_${seq}`), seq, at: at(when), actor, payload }
    this.events.push(event)
    return event
  }

  world(): WorldState {
    return stateApi.replay(this.events)
  }

  /** Opens a case for the stay and takes over its conversation from the channel manager. */
  openCase(stay: Stay, when: string, options: { source?: 'guest' | 'import' | 'proactive'; history?: boolean; issueKey?: string } = {}): CaseId {
    const caseId = this.ids.next('case')
    this.add(when, {
      type: 'case.opened',
      caseId,
      reservationId: stay.reservationId,
      unitId: stay.unitId,
      buildingId: stay.buildingId,
      channel: options.source === 'proactive' ? 'system' : 'channel_manager',
      language: stay.language,
      source: options.source ?? 'import',
      ...(options.issueKey === undefined ? {} : { issueKey: options.issueKey }),
    })
    if (options.history !== false) {
      const history = seedReference.history[stay.reservationId] ?? []
      this.add(when, {
        type: 'case.history_imported',
        caseId,
        source: 'channel_manager',
        messages: history.map((m) => ({ at: m.at, from: m.from, text: m.text, attachments: [...m.attachments], ...(m.sentBy === undefined ? {} : { sentBy: m.sentBy }) })),
      })
    }
    return caseId
  }
}

export function boilerBrief(window?: { from: IsoTime; to: IsoTime }): CraftsmanBrief {
  return {
    problem: ['Gastherme zeigt wieder F.28, Heizung und Warmwasser aus', '15 °C in der Wohnung, Kind 2 Jahre'],
    tried: [{ step: 'Reset-Taste einmal gedrückt', outcome: 'did_not_work' }],
    equipment: [{ key: 'boiler.description', label: 'Gastherme', value: 'Vaillant ecoTEC (2009)', source: 'unit_data' }],
    missingEquipment: [],
    evidence: [],
    access: { mode: 'guest_present', ...(window === undefined ? {} : { window }) },
    likelyParts: ['Zündelektrode'],
  }
}

