import { asId } from '@core/contracts'
import type {
  Actor,
  BuildingId,
  CaseId,
  CoreDeps,
  EventEnvelope,
  EventId,
  EventPayload,
  FactAssertion,
  FactProvenance,
  FactValue,
  IdGenerator,
  IdKinds,
  IsoTime,
  KnowledgeApi,
  KnowledgeEntry,
  NewEvent,
  PlaybookSet,
  PolicyRules,
  Redactor,
  ReservationId,
  UnitId,
  WorldState,
} from '@core/contracts'
import { stateApi } from '@core/state'
import { playbookApi } from '@core/playbook'
import { policyApi } from '@core/policy'
import { seedPlaybooks, seedPolicyRules, seedReference } from '@data/seed'
import { createDirectory } from '@server/directory'
import { createRedactor, createSecretResolver } from '@server/security'

/** Helpers for this module's tests only. Not exported from index.ts. */

export const SNAPSHOT = '2026-11-28T09:00:00.000Z'

/** Arbio's situations, as ids in the seed reference. */
export const S01 = {
  reservationId: asId<ReservationId>('rsv-3eeb36b503f1'),
  unitId: asId<UnitId>('unt-a80ad179fd0b'),
  buildingId: asId<BuildingId>('bld-650cdd7b0c00'),
}
/** Lindenhof Studio 11 (front building): the smart lock with the dying battery. */
export const STUDIO_11 = {
  reservationId: asId<ReservationId>('rsv-198d6c3f0eda'),
  unitId: asId<UnitId>('unt-04d1cfc2733a'),
  buildingId: asId<BuildingId>('bld-c4dd6b9eba2c'),
}
/** Kanalblick Loft: the Miele washing machine that is out of order (S05). */
export const KANALBLICK_LOFT = {
  reservationId: asId<ReservationId>('rsv-844fbcc19919'),
  unitId: asId<UnitId>('unt-01c572fed84c'),
  buildingId: asId<BuildingId>('bld-51c890fc63a9'),
}
/** Kanalblick Work and Stay ("1.2"): the router and the double booking. */
export const KANALBLICK_12 = {
  reservationId: asId<ReservationId>('rsv-c3c3c18f9dec'),
  unitId: asId<UnitId>('unt-467bd4d4d64f'),
  buildingId: asId<BuildingId>('bld-51c890fc63a9'),
}
/** Hofgarten Family 7 ("Top 7"): the late check-out and the early check-in. */
export const HOFGARTEN_7 = {
  reservationId: asId<ReservationId>('rsv-20f03ee86992'),
  unitId: asId<UnitId>('unt-7c8c5824772c'),
  buildingId: asId<BuildingId>('bld-9582c4544209'),
}

export function countingIds(): IdGenerator {
  const counts: Partial<Record<keyof IdKinds, number>> = {}
  return {
    next<K extends keyof IdKinds>(kind: K): IdKinds[K] {
      const n = (counts[kind] ?? 0) + 1
      counts[kind] = n
      return `${kind}_${n}` as IdKinds[K]
    },
  }
}

export function playbookSet(): PlaybookSet {
  return playbookApi.parse(seedPlaybooks)
}

/** A small, faithful stand-in for the knowledge module (being built in parallel): unit data first, then stored entries. */
export function knowledgeStub(): KnowledgeApi {
  const applies = (entry: KnowledgeEntry, unitId: UnitId, buildingId: BuildingId | undefined): boolean =>
    !entry.retired &&
    (entry.scope.level === 'global' ||
      (entry.scope.level === 'unit' && entry.scope.unitId === unitId) ||
      (entry.scope.level === 'building' && entry.scope.buildingId === buildingId))
  const resolve: KnowledgeApi['resolve'] = (world, key, at, directory) => {
    const buildingId = directory.getUnit(at.unitId)?.buildingId
    const rank = { unit: 0, building: 1, global: 2 } as const
    return Object.values(world.knowledge)
      .filter(entry => entry.key === key && applies(entry, at.unitId, buildingId))
      .sort((a, b) => rank[a.scope.level] - rank[b.scope.level])[0]
  }
  return {
    react: () => [],
    resolve,
    lookupAttribute(world, unitId, attributeKey, directory) {
      const attributes = directory.getUnit(unitId)?.attributes ?? {}
      if (Object.hasOwn(attributes, attributeKey)) {
        const value = attributes[attributeKey]
        if (value !== undefined) return { value, source: 'unit_data' }
      }
      const entry = resolve(world, attributeKey, { unitId }, directory)
      if (entry === undefined || entry.value === null || Array.isArray(entry.value)) return undefined
      return { value: entry.value, source: 'knowledge' }
    },
    bundleKey: input => {
      const scope = input.scope.level === 'global' ? 'global' : input.scope.level === 'unit' ? `unit:${input.scope.unitId}` : `building:${input.scope.buildingId}`
      return `${input.kind}|${input.knowledgeKey ?? input.topic}|${scope}`
    },
    findOpenQuestion: (world, bundleKey) => Object.values(world.questions).find(q => q.bundleKey === bundleKey && q.status === 'open'),
    precedents: (world, key) => Object.values(world.knowledge).filter(entry => entry.kind === 'precedent' && entry.key === key && !entry.retired),
    proposeRules: () => [],
    list: () => [],
  }
}

export function makeDeps(over: { now?: string; policyRules?: PolicyRules } = {}): CoreDeps {
  const now = new Date(over.now ?? SNAPSHOT)
  return {
    directory: createDirectory(seedReference),
    playbooks: playbookSet(),
    policyRules: over.policyRules ?? seedPolicyRules,
    clock: { now: () => new Date(now.getTime()) },
    ids: countingIds(),
    state: stateApi,
    playbook: playbookApi,
    policy: policyApi,
    knowledge: knowledgeStub(),
  }
}

export function makeRedactor(deps: CoreDeps): Redactor {
  return createRedactor({ directory: deps.directory, secrets: createSecretResolver(seedReference.secrets) })
}

const GUEST_ACTOR = (reservationId: ReservationId): Actor => ({ kind: 'guest', reservationId })
const SYSTEM_ACTOR: Actor = { kind: 'system', component: 'test' }

/** Builds a world by folding events through the real state module, one second apart before the snapshot. */
export class WorldBuilder {
  private readonly events: EventEnvelope[] = []
  private seq = 0
  private readonly ids = countingIds()

  constructor(private clock = Date.parse(SNAPSHOT) - 3_600_000) {}

  at(iso: string): this {
    this.clock = Date.parse(iso)
    return this
  }

  add(payload: EventPayload, actor: Actor = SYSTEM_ACTOR): this {
    this.seq += 1
    this.clock += 1000
    this.events.push({ id: asId<EventId>(`event_${this.seq}`), seq: this.seq, at: new Date(this.clock).toISOString() as IsoTime, actor, payload })
    return this
  }

  /** Appends what a core function returned, as the engine would. */
  addAll(events: NewEvent[]): this {
    for (const event of events) this.add(event.payload, event.actor)
    return this
  }

  openCase(input: { caseId?: string; ref: typeof S01; source?: 'guest' | 'import' | 'proactive'; language?: string; channel?: 'web' | 'channel_manager' | 'system'; issueKey?: string }): this {
    return this.add({
      type: 'case.opened',
      caseId: asId<CaseId>(input.caseId ?? 'case_1'),
      reservationId: input.ref.reservationId,
      unitId: input.ref.unitId,
      buildingId: input.ref.buildingId,
      channel: input.channel ?? 'web',
      language: input.language ?? 'en',
      source: input.source ?? 'guest',
      ...(input.issueKey === undefined ? {} : { issueKey: input.issueKey }),
    })
  }

  classify(playbookId: string | null, caseId = 'case_1'): this {
    return this.add({
      type: 'case.classified',
      caseId: asId<CaseId>(caseId),
      playbookId,
      category: playbookId === null ? null : playbookSet().byId[playbookId]?.category ?? null,
      confidence: 0.9,
      model: { provider: 'test', model: 'test' },
    })
  }

  guestSays(text: string, reservationId: ReservationId, caseId = 'case_1'): this {
    return this.add(
      { type: 'guest.message_received', caseId: asId<CaseId>(caseId), messageId: this.ids.next('message'), text, via: 'chat', mediaIds: [] },
      GUEST_ACTOR(reservationId),
    )
  }

  facts(values: Record<string, FactValue>, provenance: FactProvenance = 'inferred', caseId = 'case_1'): this {
    const at = new Date(this.clock + 1000).toISOString() as IsoTime
    const assertions: FactAssertion[] = Object.entries(values).map(([key, value]) => ({
      key,
      value,
      provenance,
      at,
      ...(provenance === 'inferred' ? { confidence: 0.9 } : {}),
    }))
    return this.add({
      type: 'facts.asserted',
      caseId: asId<CaseId>(caseId),
      assertions,
      source: provenance === 'inferred' ? 'perception' : provenance === 'guest_confirmed' ? 'plan_confirmation' : 'lookup',
    })
  }

  world(): WorldState {
    return stateApi.replay(this.events)
  }

  now(): string {
    return new Date(this.clock).toISOString()
  }
}

export const CASE_1 = asId<CaseId>('case_1')
