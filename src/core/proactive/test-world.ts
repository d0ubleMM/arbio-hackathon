import { asId } from '@core/contracts'
import type {
  CaseId,
  CaseState,
  CoreDeps,
  EventEnvelope,
  EventId,
  EventPayload,
  IdGenerator,
  IsoTime,
  IssueDetected,
  KnowledgeApi,
  LiveDirectory,
  NewEvent,
  ReferenceSnapshot,
  WorldState,
} from '@core/contracts'
import { playbookApi } from '@core/playbook'
import { policyApi } from '@core/policy'
import { stateApi } from '@core/state'
import { seedPlaybooks, seedPolicyRules, seedReference } from '@data/seed'
import { createDirectory } from '@server/directory'
import { proactiveApi } from './index'

/**
 * Test support only (imported by *.test.ts): a world built by replaying events through stateApi, Arbio's pack
 * in the live directory, a settable clock that starts at the snapshot and a counting id generator.
 */

export const SNAPSHOT = '2026-11-28T09:00:00.000Z'

/** Minimal stand-in for the knowledge module (built in parallel): only what the proactive layer calls. */
export const knowledgeStub: KnowledgeApi = {
  react: () => [],
  resolve: () => undefined,
  lookupAttribute: (_world, unitId, attributeKey, directory) => {
    const value = directory.getUnit(unitId)?.attributes[attributeKey]
    return value === undefined ? undefined : { value, source: 'unit_data' }
  },
  bundleKey: (input) => {
    const scope = input.scope.level === 'global' ? 'global' : input.scope.level === 'unit' ? input.scope.unitId : input.scope.buildingId
    return [input.kind, input.knowledgeKey ?? '', input.topic, scope].join('|')
  },
  findOpenQuestion: (world, bundleKey) => Object.values(world.questions).find((question) => question.bundleKey === bundleKey && question.status === 'open'),
  precedents: () => [],
  proposeRules: () => [],
  list: () => [],
}

export interface Harness {
  deps: CoreDeps
  directory: LiveDirectory
  log: EventEnvelope[]
  world(): WorldState
  setTime(at: string): void
  /** Stores events: the directory sees them first (as in the engine), then the world is replayed. */
  append(events: (NewEvent | EventPayload)[]): EventEnvelope[]
  /** scan, store what it returns, and return the stored events. */
  scan(): EventEnvelope[]
  /** react to each stored event, store the result, and return it. */
  react(events: EventEnvelope[]): EventEnvelope[]
  caseOf(issueKey: string): CaseState | undefined
}

function isNewEvent(event: NewEvent | EventPayload): event is NewEvent {
  return 'payload' in event && 'actor' in event
}

export function harness(reference: ReferenceSnapshot = seedReference): Harness {
  const directory = createDirectory(reference)
  let nowMs = Date.parse(SNAPSHOT)
  let counter = 0
  const ids: IdGenerator = { next: (kind) => asId(`${kind}-${(counter += 1)}`) }
  const deps: CoreDeps = {
    directory,
    playbooks: playbookApi.parse(seedPlaybooks),
    policyRules: seedPolicyRules,
    clock: { now: () => new Date(nowMs) },
    ids,
    state: stateApi,
    playbook: playbookApi,
    policy: policyApi,
    knowledge: knowledgeStub,
  }
  const log: EventEnvelope[] = []
  const world = (): WorldState => stateApi.replay(log)

  function append(events: (NewEvent | EventPayload)[]): EventEnvelope[] {
    const stored = events.map((event): EventEnvelope => {
      const seq = log.length + 1
      const base = isNewEvent(event) ? event : { actor: { kind: 'system' as const, component: 'test' }, payload: event }
      const envelope: EventEnvelope = {
        id: asId<EventId>(`event-${seq}`),
        seq,
        at: new Date(nowMs).toISOString() as IsoTime,
        actor: base.actor,
        ...(base.causedBy === undefined ? {} : { causedBy: base.causedBy }),
        payload: base.payload,
      }
      directory.applyEvent(envelope)
      log.push(envelope)
      return envelope
    })
    return stored
  }

  return {
    deps,
    directory,
    log,
    world,
    setTime: (at) => {
      nowMs = Date.parse(at)
    },
    append,
    scan: () => append(proactiveApi.scan(world(), deps)),
    react: (events) => events.flatMap((event) => append(proactiveApi.react(world(), event, deps))),
    caseOf: (issueKey) => Object.values(world().cases).find((caseState) => caseState.issueKeys.includes(issueKey)),
  }
}

export function detectedIn(events: EventEnvelope[]): IssueDetected[] {
  return events.flatMap((event) => (event.payload.type === 'issue.detected' ? [event.payload] : []))
}

export function keysOf(events: EventEnvelope[]): string[] {
  return detectedIn(events).map((issue) => issue.issueKey)
}

export function caseId(value: string): CaseId {
  return asId<CaseId>(value)
}
