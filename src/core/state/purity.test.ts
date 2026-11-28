import { describe, expect, it } from 'vitest'
import type { CaseId, EventEnvelope, EventPayload, EventType } from '@core/contracts'
import { asId } from '@core/contracts'
import { reduce } from './apply'
import {
  ALL_CASE_STATUSES,
  C1,
  C2,
  B1,
  E1,
  EVENT_TYPES,
  ISSUE1,
  K1,
  K2,
  LOCK1,
  Q1,
  Q2,
  R1,
  RES1,
  SAMPLES,
  T1,
  T2,
  T3,
  U1,
  U2,
  X1,
  after,
  baseLog,
  baseWorld,
  caseIn,
  deepFreeze,
  envelope,
  history,
  opened,
  unchecked,
} from './fixtures'
import { stateApi } from './index'

describe('purity', () => {
  it.each(EVENT_TYPES)('%s: applies to a deep-frozen world and leaves world and event untouched', (type) => {
    const world = baseWorld()
    const event = envelope(world.seq + 1, SAMPLES[type])
    const worldBefore = structuredClone(world)
    const eventBefore = structuredClone(event)
    const fromMutableInput = reduce(structuredClone(world), structuredClone(event))

    deepFreeze(world)
    deepFreeze(event)
    // reduce has no safety net: a write into the frozen input throws here instead of being skipped.
    const fromFrozenInput = reduce(world, event)

    expect(fromFrozenInput).toStrictEqual(fromMutableInput)
    expect(world).toStrictEqual(worldBefore)
    expect(event).toStrictEqual(eventBefore)
    expect(stateApi.apply(world, event)).toStrictEqual(fromFrozenInput)
  })

  it.each(ALL_CASE_STATUSES)('applies every event type to a frozen world whose case is %s', (status) => {
    for (const type of EVENT_TYPES) {
      const world = caseIn(status)
      const event = envelope(world.seq + 1, SAMPLES[type])
      const expected = reduce(structuredClone(world), structuredClone(event))
      expect(reduce(deepFreeze(world), deepFreeze(event))).toStrictEqual(expected)
    }
  })

  it('folds a whole log while every intermediate world is frozen', () => {
    const log = history([...baseLog(), ...EVENT_TYPES.map((type) => SAMPLES[type])])
    const frozenFold = log.reduce((world, event) => reduce(deepFreeze(world), deepFreeze(event)), stateApi.empty())
    expect(frozenFold).toStrictEqual(stateApi.replay(structuredClone(log)))
  })

  it('returns a new world and shares what the event did not change', () => {
    const world = baseWorld()
    const next = stateApi.apply(world, envelope(world.seq + 1, SAMPLES['case.classified']))

    expect(next).not.toBe(world)
    expect(next.cases).not.toBe(world.cases)
    expect(next.cases[C1]).not.toBe(world.cases[C1])
    expect(next.cases[C2]).toBe(world.cases[C2])
    expect(next.cases[C1].transcript).toBe(world.cases[C1].transcript)
    expect(next.tickets).toBe(world.tickets)
    expect(next.questions).toBe(world.questions)
    expect(next.effects).toBe(world.effects)
  })

  it('hands out a fresh empty world every time', () => {
    const first = stateApi.empty()
    expect(first).toStrictEqual({
      seq: 0,
      cases: {},
      tickets: {},
      questions: {},
      knowledge: {},
      ruleProposals: {},
      effects: {},
      approvedRules: [],
      issues: {},
      devices: {},
    })
    expect(stateApi.empty()).not.toBe(first)
    expect(stateApi.empty().cases).not.toBe(first.cases)
    expect(stateApi.empty().approvedRules).not.toBe(first.approvedRules)
    expect(stateApi.empty().issues).not.toBe(first.issues)
    expect(stateApi.empty().devices).not.toBe(first.devices)
  })
})

describe('seq', () => {
  it.each(EVENT_TYPES)('%s: world.seq becomes event.seq', (type) => {
    expect(stateApi.apply(baseWorld(), envelope(4711, SAMPLES[type])).seq).toBe(4711)
  })

  it('takes the seq of the event as it is, also across a gap or backwards', () => {
    const world = baseWorld()
    expect(stateApi.apply(world, envelope(100, SAMPLES['case.classified'])).seq).toBe(100)
    expect(stateApi.apply(world, envelope(3, SAMPLES['case.classified'])).seq).toBe(3)
  })
})

describe('replay', () => {
  const log = (): EventEnvelope[] => history([...baseLog(), ...EVENT_TYPES.map((type) => SAMPLES[type])])

  it('starts from the empty world', () => {
    expect(stateApi.replay([])).toStrictEqual(stateApi.empty())
  })

  it('is deterministic: the same events always give the same world, down to the serialised form', () => {
    const first = stateApi.replay(log())
    const second = stateApi.replay(log())
    expect(second).toStrictEqual(first)
    expect(JSON.stringify(second)).toBe(JSON.stringify(first))
    expect(first.seq).toBe(baseLog().length + EVENT_TYPES.length)
  })

  it('gives the same world for events that went through JSON, as they do in the store', () => {
    const stored: EventEnvelope[] = unchecked(JSON.parse(JSON.stringify(log())))
    expect(stateApi.replay(stored)).toStrictEqual(stateApi.replay(log()))
    // The world itself is plain data: it survives JSON unchanged.
    expect(JSON.parse(JSON.stringify(stateApi.replay(log())))).toStrictEqual(stateApi.replay(log()))
  })

  it('equals folding with apply one event at a time, from any prefix', () => {
    const events = log()
    const whole = stateApi.replay(events)
    expect(events.reduce((world, event) => stateApi.apply(world, event), stateApi.empty())).toStrictEqual(whole)

    for (const cut of [1, 7, 14, 40, events.length]) {
      const resumed = events.slice(cut).reduce((world, event) => stateApi.apply(world, event), stateApi.replay(events.slice(0, cut)))
      expect(resumed).toStrictEqual(whole)
    }
  })

  it('accepts any iterable and reads it once', () => {
    let read = 0
    function* stream(): Generator<EventEnvelope> {
      for (const event of log()) {
        read += 1
        yield event
      }
    }
    expect(stateApi.replay(stream())).toStrictEqual(stateApi.replay(log()))
    expect(read).toBe(log().length)
    expect(stateApi.replay(new Set(log()))).toStrictEqual(stateApi.replay(log()))
  })

  it('does not depend on earlier replays', () => {
    const events = log()
    const first = stateApi.replay(events)
    const snapshot = structuredClone(first)
    stateApi.replay(events)
    stateApi.replay(history([opened(C1)]))
    expect(first).toStrictEqual(snapshot)
  })
})

// ---------------------------------------------------------------------------------------------------
// Events that cannot be applied
// ---------------------------------------------------------------------------------------------------

/** These create something; every other event type needs what it refers to. */
const CREATING: EventType[] = [
  'case.opened',
  'ticket.created',
  'question.asked',
  'knowledge.stored',
  'rule.proposed',
  'outbound.requested',
  'issue.detected',
]

/** Records the last state of the device whether or not any case is about it. */
const RECORDING: EventType[] = ['device.event_received']

/** Cases, tickets, questions, knowledge, rules, effects, the issue, and what notes are routed by. */
const KNOWN_IDS: string[] = [C1, C2, T1, T2, Q1, K1, R1, E1, ISSUE1, X1, RES1, U1, U2, B1]

/** The same event, referring to nothing that exists. */
function pointingNowhere<P extends EventPayload>(payload: P): P {
  const json = KNOWN_IDS.reduce((text, id) => text.replaceAll(`"${id}"`, `"${id}_unknown"`), JSON.stringify(payload))
  return unchecked<P>(JSON.parse(json))
}

describe('events that refer to something unknown', () => {
  it.each(EVENT_TYPES.filter((type) => !CREATING.includes(type) && !RECORDING.includes(type)))('%s: only the seq changes', (type) => {
    const world = baseWorld()
    const event = envelope(world.seq + 1, pointingNowhere(SAMPLES[type]))
    expect(reduce(world, event)).toStrictEqual({ ...world, seq: world.seq + 1 })
    expect(stateApi.apply(world, event)).toStrictEqual({ ...world, seq: world.seq + 1 })
  })

  it.each(EVENT_TYPES)('%s: applies to the empty world without throwing', (type) => {
    const next = reduce(stateApi.empty(), envelope(1, SAMPLES[type]))
    expect(next.seq).toBe(1)
    if (!CREATING.includes(type) && !RECORDING.includes(type)) expect(next).toStrictEqual({ ...stateApi.empty(), seq: 1 })
  })

  it('device.event_received for a device no case is about records the device and notes nothing', () => {
    const world = baseWorld()
    const next = after(world, pointingNowhere(SAMPLES['device.event_received']))
    expect(next.devices[LOCK1]?.lastKind).toBe('battery_low')
    expect(next.cases).toStrictEqual(world.cases)
  })

  it('ticket.created links only the cases that exist', () => {
    const world = baseWorld()
    const next = after(world, pointingNowhere(SAMPLES['ticket.created']))
    expect(next.tickets[T3].caseIds).toStrictEqual([])
    expect(next.cases).toStrictEqual(world.cases)
  })

  it('question.asked links only the cases and the ticket that exist', () => {
    const world = baseWorld()
    const next = after(world, pointingNowhere(SAMPLES['question.asked']))
    expect(next.questions[Q2].caseIds).toStrictEqual([])
    expect('ticketId' in next.questions[Q2]).toBe(false)
    expect(next.cases).toStrictEqual(world.cases)
  })

  it('knowledge.stored with an unknown predecessor stores the entry and retires nothing', () => {
    const world = baseWorld()
    const next = after(world, pointingNowhere(SAMPLES['knowledge.stored']))
    expect(next.knowledge[K2].retired).toBe(false)
    expect(next.knowledge[K1]).toBe(world.knowledge[K1])
  })

  it('creating something twice keeps the first', () => {
    for (const type of CREATING) {
      const once = after(baseWorld(), SAMPLES[type])
      const changed = { ...SAMPLES[type], ...(type === 'case.opened' ? { language: 'fr' } : {}) }
      const twice = after(once, changed)
      expect({ ...twice, seq: once.seq, cases: {} }).toStrictEqual({ ...once, cases: {} })
      for (const c of Object.values(twice.cases)) {
        const first = Object.values(once.cases).find((known) => known.id === c.id)
        expect({ ...c, lastSeq: 0 }).toStrictEqual({ ...first, lastSeq: 0 })
      }
    }
  })
})

describe('events the fold cannot read', () => {
  const unknownTypes = ['case.exploded', 'constructor', 'toString', '__proto__', 'hasOwnProperty', '']

  it.each(unknownTypes)('ignores the unknown event type "%s"', (type) => {
    const world = baseWorld()
    const event: EventEnvelope = unchecked({ ...envelope(world.seq + 1, SAMPLES['case.resolved']), payload: { type, caseId: C1 } })
    expect(reduce(world, event)).toStrictEqual({ ...world, seq: world.seq + 1 })
    expect(stateApi.apply(world, event)).toStrictEqual({ ...world, seq: world.seq + 1 })
    expect(stateApi.refsOf(event.payload, world)).toStrictEqual({ caseIds: [], ticketIds: [], questionIds: [] })
  })

  it.each(EVENT_TYPES)('%s without any field does not throw', (type) => {
    const world = baseWorld()
    const event: EventEnvelope = unchecked({ ...envelope(world.seq + 1, SAMPLES[type]), payload: { type } })
    expect(() => stateApi.apply(world, event)).not.toThrow()
    expect(stateApi.apply(world, event).seq).toBe(world.seq + 1)
    expect(() => stateApi.refsOf(event.payload, world)).not.toThrow()
  })

  const unreadable: [string, Record<string, unknown>][] = [
    ['a payload that is null', { payload: null }],
    ['a payload that is a string', { payload: 'case.opened' }],
    ['no payload', {}],
    ['a message whose mediaIds are missing', { payload: { type: 'guest.message_received', caseId: C1, messageId: 'm', text: 'x', via: 'chat' } }],
    ['facts that are not a list', { payload: { type: 'facts.asserted', caseId: C1, assertions: 'tap.drips', source: 'perception' } }],
    ['a merge without a list of tickets', { payload: { type: 'ticket.merged', survivorTicketId: T1, scope: { level: 'building' }, reason: 'x' } }],
    ['a report without details', { payload: { type: 'ticket.work_reported', ticketId: T1, contractorId: 'c', outcome: 'done' } }],
    ['a question without a subject', { payload: { type: 'question.asked', questionId: 'q', caseIds: [C1] } }],
  ]

  it.each(unreadable)('skips %s and leaves the world as it was', (_name, broken) => {
    const world = deepFreeze(baseWorld())
    const event: EventEnvelope = unchecked({ ...envelope(world.seq + 1, SAMPLES['case.resolved']), ...broken })
    if (!('payload' in broken)) Reflect.deleteProperty(event, 'payload')
    expect(stateApi.apply(world, event)).toStrictEqual({ ...world, seq: world.seq + 1 })
  })

  it('does not throw for something that is not an event at all, and keeps the seq', () => {
    const world = baseWorld()
    for (const nonsense of [null, undefined, 42, 'event', [], { seq: 'seven' }]) {
      expect(stateApi.apply(world, unchecked(nonsense))).toStrictEqual(world)
    }
  })

  it('an unknown outcome keeps the status of the ticket but records the report', () => {
    const world = baseWorld()
    const report = unchecked<EventPayload>({ ...SAMPLES['ticket.work_reported'], outcome: 'exploded' })
    const next = after(world, report)
    expect(next.tickets[T1].status).toBe(world.tickets[T1].status)
    expect(next.tickets[T1].reports).toHaveLength(1)
  })
})

describe('ids that collide with inherited property names', () => {
  const hostile = ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf']

  it.each(hostile)('an event for the unknown case "%s" changes nothing', (name) => {
    const world = baseWorld()
    const payload: EventPayload = { ...SAMPLES['case.resolved'], caseId: asId<CaseId>(name) }
    expect(reduce(world, envelope(world.seq + 1, payload))).toStrictEqual({ ...world, seq: world.seq + 1 })
    expect(stateApi.ticketsOfCase(world, asId<CaseId>(name))).toStrictEqual([])
    expect(stateApi.openQuestionsOfCase(world, asId<CaseId>(name))).toStrictEqual([])
    expect(stateApi.compensationGranted(world, { caseId: asId<CaseId>(name) })).toStrictEqual({ amountMinor: 0, currency: 'EUR' })
  })

  it.each(hostile)('a case named "%s" is an ordinary entry', (name) => {
    const caseId = asId<CaseId>(name)
    const world = after(baseWorld(), opened(caseId), { type: 'case.resolved', caseId, confirmedBy: 'staff' })

    expect(Object.hasOwn(world.cases, name)).toBe(true)
    expect(Object.getPrototypeOf(world.cases)).toBe(Object.prototype)
    expect(Object.keys(world.cases)).toStrictEqual([C1, C2, name])
    const stored = stateApi.casesOfReservation(world, world.cases[C1].reservationId).find((c) => c.id === caseId)
    expect(stored?.status).toBe('resolved')
    expect(stored?.lastSeq).toBe(world.seq)
    // Nothing leaked into objects in general.
    expect(Object.hasOwn(Object.prototype, 'status')).toBe(false)
    expect(Reflect.get({}, 'status')).toBeUndefined()
  })

  it('a fact named "__proto__" is an ordinary entry', () => {
    const world = after(baseWorld(), {
      type: 'facts.asserted',
      caseId: C1,
      assertions: [{ key: '__proto__', value: 'polluted', provenance: 'inferred', at: envelope(1, opened()).at }],
      source: 'perception',
    })
    expect(Object.keys(world.cases[C1].facts)).toStrictEqual(['__proto__'])
    expect(Object.getPrototypeOf(world.cases[C1].facts)).toBe(Object.prototype)
  })
})
