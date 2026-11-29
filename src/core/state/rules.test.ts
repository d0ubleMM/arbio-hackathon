import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { CaseId, EventPayload, FactAssertion, FactProvenance, PlanId, TicketId, WorldState } from '@core/contracts'
import {
  ALLOW,
  BUILDING_SCOPE,
  C1,
  C2,
  C3,
  COMP,
  CON1,
  CON2,
  E1,
  E2,
  K1,
  K2,
  LATER_WINDOW,
  M1,
  M2,
  M3,
  MODEL,
  P1,
  Q1,
  Q2,
  R1,
  R2,
  S1,
  SAMPLES,
  T1,
  T2,
  T3,
  U2,
  WINDOW,
  after,
  baseWorld,
  brief,
  eur,
  fact,
  guestMessage,
  knowledgeStored,
  mediaReceived,
  message,
  opened,
  outboundRequested,
  planProposed,
  questionAsked,
  ruleProposed,
  ticketCreated,
  time,
  worldOf,
} from './fixtures'

/** The field rules beyond the one sample per event type in events.test.ts: order, repetition, missing counterparts. */

const asserted = (assertions: FactAssertion[], over: Partial<Extract<EventPayload, { type: 'facts.asserted' }>> = {}): EventPayload => ({
  type: 'facts.asserted',
  caseId: C1,
  assertions,
  source: 'perception',
  ...over,
})

/** The case as it was, apart from the mark of the last event that touched it. */
const ignoringLastSeq = (world: WorldState, lastSeq: number) => ({ ...world.cases[C1], lastSeq })

/** The world without the marks an event leaves even when it changes nothing else: seq and lastSeq. */
function unmarked(world: WorldState): unknown {
  return { ...world, seq: 0, cases: Object.values(world.cases).map((c) => ({ ...c, lastSeq: 0 })) }
}

function lastSeqs(world: WorldState): Record<string, number> {
  return Object.fromEntries(Object.values(world.cases).map((c) => [c.id, c.lastSeq]))
}

describe('facts', () => {
  it('keeps the latest assertion per key and the whole history', () => {
    const first = fact('hot_water.status', 'cold', 'inferred', time(1))
    const second = fact('hot_water.status', 'none', 'inferred', time(2))
    const other = fact('boiler.light', 'off', 'inferred', time(2))
    const c = after(worldOf(opened()), asserted([first]), asserted([second, other])).cases[C1]

    expect(c.facts).toStrictEqual({ 'hot_water.status': second, 'boiler.light': other })
    expect(c.factHistory).toStrictEqual([first, second, other])
  })

  it('lets the later assertion of a key win within one event', () => {
    const early = fact('tap.location', 'kitchen')
    const late = fact('tap.location', 'bathroom')
    const c = after(worldOf(opened()), asserted([early, late])).cases[C1]
    expect(c.facts['tap.location']).toBe(late)
    expect(c.factHistory).toStrictEqual([early, late])
  })

  it('lets a confirmation replace an inference of the same value', () => {
    const inferred = fact('tap.drips', true, 'inferred', time(1))
    const confirmed = fact('tap.drips', true, 'guest_confirmed', time(2))
    const c = after(worldOf(opened()), asserted([inferred]), asserted([confirmed], { source: 'plan_confirmation' })).cases[C1]
    expect(c.facts['tap.drips']).toStrictEqual(confirmed)
  })

  const confirmedProvenances: FactProvenance[] = ['guest_confirmed', 'contractor_reported', 'staff_stated', 'system']

  it.each(confirmedProvenances)('does not let an inference of the same value take away a fact that is %s', (provenance) => {
    const confirmed = fact('tap.drips', true, provenance, time(1))
    const restated = fact('tap.drips', true, 'inferred', time(2))
    const c = after(worldOf(opened()), asserted([confirmed]), asserted([restated])).cases[C1]

    expect(c.facts['tap.drips']).toStrictEqual(confirmed)
    // Nothing is lost: the history still records that it was said again.
    expect(c.factHistory).toStrictEqual([confirmed, restated])
  })

  it.each(confirmedProvenances)('lets an inference of another value replace a fact that is %s', (provenance) => {
    const confirmed = fact('hot_water.status', 'none', provenance, time(1))
    const contradicting = fact('hot_water.status', 'lukewarm', 'inferred', time(2))
    const c = after(worldOf(opened()), asserted([confirmed]), asserted([contradicting])).cases[C1]
    expect(c.facts['hot_water.status']).toStrictEqual(contradicting)
  })

  it('lets a later confirmation replace an earlier one', () => {
    const byGuest = fact('tap.drips', true, 'guest_confirmed', time(1))
    const byContractor = fact('tap.drips', true, 'contractor_reported', time(2))
    const c = after(worldOf(opened()), asserted([byGuest]), asserted([byContractor], { source: 'contractor_report' })).cases[C1]
    expect(c.facts['tap.drips']).toStrictEqual(byContractor)
  })

  it('compares list values without regard to their order', () => {
    const confirmed = fact('rooms.affected', ['bathroom', 'kitchen'], 'guest_confirmed', time(1))
    const reordered = fact('rooms.affected', ['kitchen', 'bathroom'], 'inferred', time(2))
    const shorter = fact('rooms.affected', ['kitchen'], 'inferred', time(3))
    const longer = fact('rooms.affected', ['kitchen', 'bathroom', 'hall'], 'inferred', time(4))

    const base = after(worldOf(opened()), asserted([confirmed]))
    expect(after(base, asserted([reordered])).cases[C1].facts['rooms.affected']).toStrictEqual(confirmed)
    expect(after(base, asserted([shorter])).cases[C1].facts['rooms.affected']).toStrictEqual(shorter)
    expect(after(base, asserted([longer])).cases[C1].facts['rooms.affected']).toStrictEqual(longer)
  })

  it('does not mistake null, false, 0 and the empty string for one another', () => {
    const confirmed = fact('guest.requests_compensation', false, 'guest_confirmed', time(1))
    const base = after(worldOf(opened()), asserted([confirmed]))
    for (const value of [0, 'false', 'no']) {
      const other = fact('guest.requests_compensation', value, 'inferred', time(2))
      expect(after(base, asserted([other])).cases[C1].facts['guest.requests_compensation']).toStrictEqual(other)
    }
  })

  it.each([null, '', '   '])('does not let an inferred "could not tell" (%j) erase a known value', (value) => {
    const known = fact('tap.location', 'bathroom', 'inferred', time(1))
    const unsure = fact('tap.location', value, 'inferred', time(2))
    const c = after(worldOf(opened()), asserted([known]), asserted([unsure])).cases[C1]
    expect(c.facts['tap.location']).toStrictEqual(known)
    expect(c.factHistory).toStrictEqual([known, unsure])
  })

  it('records an unknown value for a key that has none yet, and lets a known value replace it', () => {
    const unsure = fact('tap.location', null, 'inferred', time(1))
    const known = fact('tap.location', 'kitchen', 'inferred', time(2))
    const first = after(worldOf(opened()), asserted([unsure]))
    expect(first.cases[C1].facts['tap.location']).toStrictEqual(unsure)
    expect(after(first, asserted([known])).cases[C1].facts['tap.location']).toStrictEqual(known)
  })

  it('lets a confirmed "unknown" replace a known value', () => {
    const known = fact('tap.location', 'bathroom', 'inferred', time(1))
    const stated = fact('tap.location', null, 'staff_stated', time(2))
    const c = after(worldOf(opened()), asserted([known]), asserted([stated], { source: 'staff_answer' })).cases[C1]
    expect(c.facts['tap.location']).toStrictEqual(stated)
  })

  it('takes over summary, tone and wantsHuman only when the event carries them', () => {
    const told = after(worldOf(opened()), asserted([], { guestSummary: ['Kein warmes Wasser'], tone: 'distressed', wantsHuman: true }))
    expect(told.cases[C1]).toMatchObject({ guestSummary: ['Kein warmes Wasser'], tone: 'distressed', wantsHuman: true })

    const silent = after(told, asserted([fact('boiler.light', 'off')]))
    expect(silent.cases[C1]).toMatchObject({ guestSummary: ['Kein warmes Wasser'], tone: 'distressed', wantsHuman: true })

    const calmer = after(silent, asserted([], { guestSummary: ['Kein warmes Wasser seit gestern'], tone: 'calm', wantsHuman: false }))
    expect(calmer.cases[C1]).toMatchObject({ guestSummary: ['Kein warmes Wasser seit gestern'], tone: 'calm', wantsHuman: false })
  })

  it('does not let an empty summary replace what is known about the situation', () => {
    const told = after(worldOf(opened()), asserted([], { guestSummary: ['Kein warmes Wasser'] }))
    expect(after(told, asserted([], { guestSummary: [] })).cases[C1].guestSummary).toStrictEqual(['Kein warmes Wasser'])
  })
})

describe('messages and media', () => {
  it('keeps the transcript in the order of the log and counts only guest messages as contacts', () => {
    const c = after(
      worldOf(opened()),
      guestMessage(C1, { messageId: message('1'), text: 'eins' }),
      { type: 'agent.message_sent', caseId: C1, messageId: message('2'), kind: 'holding', text: 'zwei' },
      { type: 'staff.message_sent', caseId: C1, staffId: S1, messageId: message('3'), text: 'drei' },
      guestMessage(C1, { messageId: message('4'), text: 'vier', via: 'plan_correction', structured: { factKey: 'tap.location', value: 'kitchen' } }),
    ).cases[C1]

    expect(c.transcript.map((entry) => [entry.from, entry.text, entry.at])).toStrictEqual([
      ['guest', 'eins', time(2)],
      ['agent', 'zwei', time(3)],
      ['staff', 'drei', time(4)],
      ['guest', 'vier', time(5)],
    ])
    expect(c.guestContactCount).toBe(2)
    expect(c.transcript[3]).toStrictEqual({ id: message('4'), from: 'guest', text: 'vier', at: time(5), via: 'plan_correction', mediaIds: [] })
    expect(c.transcript[1]).toStrictEqual({ id: message('2'), from: 'agent', text: 'zwei', at: time(3), kind: 'holding', mediaIds: [] })
    expect(c.lastGuestActivityAt).toBe(time(5))
    expect(c.lastAgentActivityAt).toBe(time(3))
  })

  it('attaches an analysis to its media entry and replaces it with a later one', () => {
    const analyzed = after(baseWorld(), SAMPLES['media.analyzed'])
    const again = after(analyzed, { ...SAMPLES['media.analyzed'], verdict: 'minor', findings: [], openPoints: [] })
    expect(again.cases[C1].media[0].analysis).toStrictEqual({ purpose: 'damage', verdict: 'minor', sameRoom: true, findings: [], openPoints: [] })
  })

  it('ignores an analysis of media the case does not hold', () => {
    const world = baseWorld()
    const next = after(world, { ...SAMPLES['media.analyzed'], mediaId: M3 })
    expect(next.cases[C1]).toStrictEqual(ignoringLastSeq(world, next.seq))
  })

  it('keeps the analysis when the same media item is announced again', () => {
    const analyzed = after(baseWorld(), SAMPLES['media.analyzed'])
    const again = after(analyzed, mediaReceived(C1, M1, { label: 'tap, second upload' }))
    expect(again.cases[C1].media).toHaveLength(1)
    expect(again.cases[C1].media[0].label).toBe('tap, second upload')
    expect(again.cases[C1].media[0].analysis).toStrictEqual(analyzed.cases[C1].media[0].analysis)
  })
})

describe('self-help', () => {
  it('records the result on the latest attempt of the step', () => {
    const c = after(
      worldOf(opened()),
      { type: 'self_help.attempted', caseId: C1, stepId: 'close_fully', attempt: 1, via: 'chat' },
      { type: 'self_help.result', caseId: C1, stepId: 'close_fully', worked: false, via: 'guest_report' },
      { type: 'self_help.attempted', caseId: C1, stepId: 'reset_boiler', attempt: 1, via: 'chat' },
      { type: 'self_help.attempted', caseId: C1, stepId: 'close_fully', attempt: 2, via: 'live_session' },
      { type: 'self_help.result', caseId: C1, stepId: 'close_fully', worked: true, observation: 'no more drops', via: 'live_session' },
    ).cases[C1]

    expect(c.selfHelp).toStrictEqual([
      { stepId: 'close_fully', attempt: 1, at: time(2), via: 'chat', worked: false },
      { stepId: 'reset_boiler', attempt: 1, at: time(4), via: 'chat' },
      { stepId: 'close_fully', attempt: 2, at: time(5), via: 'live_session', worked: true, observation: 'no more drops' },
    ])
  })

  it.each([
    ['guest_report', 'chat'],
    ['live_session', 'live_session'],
  ] as const)('adds an attempt when a result via %s arrives without one', (via, expectedVia) => {
    const c = after(worldOf(opened()), { type: 'self_help.result', caseId: C1, stepId: 'close_fully', worked: null, via }).cases[C1]
    expect(c.selfHelp).toStrictEqual([{ stepId: 'close_fully', attempt: 1, at: time(2), via: expectedVia, worked: null }])
  })

  it('a later result replaces the earlier one, including its observation', () => {
    const c = after(
      worldOf(opened()),
      { type: 'self_help.attempted', caseId: C1, stepId: 'close_fully', attempt: 1, via: 'chat' },
      { type: 'self_help.result', caseId: C1, stepId: 'close_fully', worked: false, observation: 'still dripping', via: 'guest_report' },
      { type: 'self_help.result', caseId: C1, stepId: 'close_fully', worked: true, via: 'guest_report' },
    ).cases[C1]
    expect(c.selfHelp).toStrictEqual([{ stepId: 'close_fully', attempt: 1, at: time(2), via: 'chat', worked: true }])
  })

  it('ignores an attempt that is already recorded', () => {
    const attempt: EventPayload = { type: 'self_help.attempted', caseId: C1, stepId: 'close_fully', attempt: 1, via: 'chat' }
    const once = after(worldOf(opened()), attempt, { type: 'self_help.result', caseId: C1, stepId: 'close_fully', worked: false, via: 'guest_report' })
    const twice = after(once, attempt)
    expect(twice.cases[C1]).toStrictEqual(ignoringLastSeq(once, twice.seq))
  })
})

describe('plan', () => {
  const confirm = (over: Partial<Extract<EventPayload, { type: 'plan.confirmed' }>> = {}): EventPayload => ({
    type: 'plan.confirmed',
    caseId: C1,
    planId: P1,
    version: 1,
    answers: { access: 'yes' },
    ...over,
  })

  it.each([
    ['another plan', confirm({ planId: asId<PlanId>('plan_other') })],
    ['another version', confirm({ version: 2 })],
  ])('a confirmation of %s changes nothing', (_name, stale) => {
    const world = worldOf(opened(), planProposed())
    const next = after(world, stale)
    expect(next.cases[C1]).toStrictEqual(ignoringLastSeq(world, next.seq))
    expect(next.cases[C1].status).toBe('waiting_guest')
  })

  it('a confirmation without a plan changes nothing', () => {
    const world = worldOf(opened(), { type: 'agent.message_sent', caseId: C1, messageId: message('q'), kind: 'question', text: '?' })
    const next = after(world, confirm())
    expect(next.cases[C1]).toStrictEqual(ignoringLastSeq(world, next.seq))
  })

  it('a superseded plan cannot be confirmed', () => {
    const world = worldOf(opened(), planProposed(), { type: 'plan.correction_requested', caseId: C1, planId: P1, version: 1, text: 'falsch' })
    const next = after(world, confirm())
    expect(next.cases[C1]).toStrictEqual(ignoringLastSeq(world, next.seq))
    expect(next.cases[C1].plan?.status).toBe('superseded')
  })

  it('a second confirmation keeps the first answers and does not hand the turn back to the agent', () => {
    const confirmed = after(worldOf(opened(), planProposed()), confirm(), { type: 'human.offered', caseId: C1, reason: 'agent_choice' })
    const again = after(confirmed, confirm({ answers: { access: 'no' } }))
    expect(again.cases[C1]).toStrictEqual(ignoringLastSeq(confirmed, again.seq))
    expect(again.cases[C1].plan?.answers).toStrictEqual({ access: 'yes' })
    expect(again.cases[C1].status).toBe('waiting_guest')
  })

  it('a correction supersedes the plan on the table, whichever version the guest was looking at', () => {
    const second = worldOf(opened(), planProposed(), planProposed(C1, { version: 2 }))
    const corrected = after(second, { type: 'plan.correction_requested', caseId: C1, planId: P1, version: 1, text: 'Küche' })
    expect(corrected.cases[C1].plan).toMatchObject({ version: 2, status: 'superseded' })
    expect(corrected.cases[C1].status).toBe('open')
  })

  it('a correction also supersedes a confirmed plan', () => {
    const corrected = after(worldOf(opened(), planProposed()), confirm(), { type: 'plan.correction_requested', caseId: C1, planId: P1, version: 1, text: 'doch nicht' })
    expect(corrected.cases[C1].plan).toMatchObject({ status: 'superseded', answers: { access: 'yes' } })
  })

  it('a correction without a plan only hands the turn to the agent', () => {
    const world = worldOf(opened(), { type: 'agent.message_sent', caseId: C1, messageId: message('q'), kind: 'question', text: '?' })
    const next = after(world, { type: 'plan.correction_requested', caseId: C1, planId: P1, version: 1, text: 'x' })
    expect(next.cases[C1].plan).toBeUndefined()
    expect(next.cases[C1].status).toBe('open')
  })

  it('a new proposal replaces a confirmed plan and starts without answers', () => {
    const replaced = after(worldOf(opened(), planProposed()), confirm(), planProposed(C1, { version: 2 }))
    const plan = replaced.cases[C1].plan
    expect(plan).toMatchObject({ version: 2, status: 'proposed', answers: {}, proposedAt: time(4) })
    expect(plan !== undefined && 'confirmedAt' in plan).toBe(false)
  })
})

describe('resolution', () => {
  it('a new check clears the answer to the earlier one', () => {
    const c = after(
      worldOf(opened()),
      { type: 'resolution.check_sent', caseId: C1, ticketIds: [] },
      { type: 'resolution.reported', caseId: C1, worked: false },
      { type: 'resolution.check_sent', caseId: C1, ticketIds: [] },
    ).cases[C1]
    expect(c.resolution).toStrictEqual({ reopenCount: 0, checkSentAt: time(4) })
  })

  it('reopening clears the resolution fields and counts every time', () => {
    const resolved = after(
      worldOf(opened()),
      { type: 'resolution.check_sent', caseId: C1, ticketIds: [] },
      { type: 'resolution.reported', caseId: C1, worked: true },
      { type: 'case.resolved', caseId: C1, confirmedBy: 'guest' },
    )
    expect(resolved.cases[C1].resolution).toStrictEqual({ reopenCount: 0, checkSentAt: time(2), reportedWorked: true, resolvedAt: time(4), confirmedBy: 'guest' })

    const reopened = after(resolved, { type: 'case.reopened', caseId: C1, reason: 'guest_reported_again' })
    expect(reopened.cases[C1].resolution).toStrictEqual({ reopenCount: 1 })
    expect(reopened.cases[C1].status).toBe('open')

    const again = after(reopened, { type: 'case.resolved', caseId: C1, confirmedBy: 'timeout' }, { type: 'case.reopened', caseId: C1, reason: 'contractor_follow_up' })
    expect(again.cases[C1].resolution).toStrictEqual({ reopenCount: 2 })
  })

  it('a resolved case stays resolved when the guest writes again, until it is reopened', () => {
    const resolved = worldOf(opened(), { type: 'case.resolved', caseId: C1, confirmedBy: 'guest' })
    const written = after(resolved, guestMessage(C1, { messageId: message('again'), text: 'Es tropft wieder' }))
    expect(written.cases[C1].status).toBe('resolved')
    expect(written.cases[C1].guestContactCount).toBe(1)
    expect(written.cases[C1].transcript).toHaveLength(1)
    expect(after(written, { type: 'case.reopened', caseId: C1, reason: 'guest_reported_again' }).cases[C1].status).toBe('open')
  })

  it('lets staff resolve a case they took over, without changing who holds it', () => {
    const handed = worldOf(opened(), { type: 'case.taken_over', caseId: C1, staffId: S1 })
    const next = after(handed, { type: 'case.resolved', caseId: C1, confirmedBy: 'guest' })
    expect(next.cases[C1].status).toBe('resolved')
    expect(next.cases[C1].owner).toStrictEqual({ kind: 'staff', staffId: S1 })
    expect(next.cases[C1].resolution).toStrictEqual({ reopenCount: 0, resolvedAt: time(3), confirmedBy: 'guest' })
  })
})

describe('talking to a person', () => {
  it('an answer without an offer records the wish but invents no offer', () => {
    const c = after(worldOf(opened()), { type: 'human.offer_answered', caseId: C1, accepted: true }).cases[C1]
    expect(c.humanOffer).toBeUndefined()
    expect(c.wantsHuman).toBe(true)
  })

  it('declining an offer withdraws an earlier wish for a person', () => {
    const c = after(
      worldOf(opened()),
      { type: 'human.requested', caseId: C1 },
      { type: 'human.offered', caseId: C1, reason: 'negative_tone' },
      { type: 'human.offer_answered', caseId: C1, accepted: false },
    ).cases[C1]
    expect(c.wantsHuman).toBe(false)
    expect(c.humanOffer).toStrictEqual({ at: time(3), reason: 'negative_tone', accepted: false })
  })

  it('a new offer starts without an answer', () => {
    const c = after(
      worldOf(opened()),
      { type: 'human.offered', caseId: C1, reason: 'negative_tone' },
      { type: 'human.offer_answered', caseId: C1, accepted: false },
      { type: 'human.offered', caseId: C1, reason: 'repeat_contact' },
    ).cases[C1]
    expect(c.humanOffer).toStrictEqual({ at: time(4), reason: 'repeat_contact' })
  })

  it('walks through request, handover, takeover and return', () => {
    const requested = after(worldOf(opened()), { type: 'human.requested', caseId: C1 })
    expect(requested.cases[C1]).toMatchObject({ wantsHuman: true, status: 'open', owner: { kind: 'agent' } })

    const handed = after(requested, { type: 'case.handed_over', caseId: C1, reason: 'guest_requested', summary: ['Tap drips'] })
    expect(handed.cases[C1]).toMatchObject({ status: 'handed_over', owner: { kind: 'agent' }, wantsHuman: true })

    const taken = after(handed, { type: 'case.taken_over', caseId: C1, staffId: S1 })
    expect(taken.cases[C1]).toMatchObject({ status: 'handed_over', owner: { kind: 'staff', staffId: S1 } })

    const helped = after(taken, { type: 'staff.message_sent', caseId: C1, staffId: S1, messageId: message('s'), text: 'Ich kümmere mich.' }, guestMessage(C1, { messageId: message('g') }))
    expect(helped.cases[C1].status).toBe('handed_over')

    const returned = after(helped, { type: 'case.returned_to_agent', caseId: C1, staffId: S1 })
    expect(returned.cases[C1]).toMatchObject({ status: 'open', owner: { kind: 'agent' }, wantsHuman: false })
    // What the agent wrote when handing over stays on record.
    expect(returned.cases[C1].handover).toStrictEqual({ reason: 'guest_requested', summary: ['Tap drips'], at: time(3) })
  })

  it('reopening leaves the case with the person who holds it', () => {
    const c = after(worldOf(opened()), { type: 'case.taken_over', caseId: C1, staffId: S1 }, { type: 'case.reopened', caseId: C1, reason: 'staff' }).cases[C1]
    expect(c.status).toBe('open')
    expect(c.owner).toStrictEqual({ kind: 'staff', staffId: S1 })
  })
})

describe('live session', () => {
  const offered: EventPayload = { type: 'live.session_offered', caseId: C1, reason: 'media_unclear', openPoints: ['type plate'] }
  const started: EventPayload = { type: 'live.session_started', caseId: C1, sessionId: 'live_7' }
  const completed: EventPayload = {
    type: 'live.session_completed',
    caseId: C1,
    sessionId: 'live_7',
    endReason: 'cannot_see',
    summary: ['Typenschild nicht lesbar'],
    stillIds: [M1, M2, M2],
    clipIds: [M3],
    missingEvidence: ['type_plate'],
  }

  it('goes from offered to started to completed and keeps what was open', () => {
    const afterOffer = after(worldOf(opened()), offered)
    expect(afterOffer.cases[C1]).toMatchObject({ status: 'waiting_guest', liveSession: { status: 'offered', openPoints: ['type plate'], missingEvidence: [] } })

    const afterStart = after(afterOffer, started)
    expect(afterStart.cases[C1].liveSession).toStrictEqual({ status: 'started', startedAt: time(3), sessionId: 'live_7', openPoints: ['type plate'], missingEvidence: [] })
    expect(afterStart.cases[C1].status).toBe('waiting_guest')

    const afterEnd = after(afterStart, completed)
    expect(afterEnd.cases[C1].liveSession).toStrictEqual({
      status: 'completed',
      startedAt: time(3),
      sessionId: 'live_7',
      openPoints: ['type plate'],
      endReason: 'cannot_see',
      missingEvidence: ['type_plate'],
    })
    expect(afterEnd.cases[C1].status).toBe('open')
  })

  it('adds stills and clips once and leaves media that was already announced alone', () => {
    const announced = after(worldOf(opened()), mediaReceived(C1, M1, { origin: 'live_session', label: 'tap, close-up' }), {
      ...SAMPLES['media.analyzed'],
      mediaId: M1,
    })
    const c = after(announced, started, completed).cases[C1]

    expect(c.media).toStrictEqual([
      announced.cases[C1].media[0],
      { mediaId: M2, kind: 'photo', origin: 'live_session', capturedLive: true, at: time(5) },
      { mediaId: M3, kind: 'video', origin: 'live_session', capturedLive: true, at: time(5) },
    ])
    expect(c.media[0].analysis).toBeDefined()
  })

  it('a new offer and a new start forget the outcome of the earlier session', () => {
    const ended = after(worldOf(opened()), offered, started, completed)
    expect(after(ended, { ...offered, openPoints: [] }).cases[C1].liveSession).toStrictEqual({ status: 'offered', openPoints: [], missingEvidence: [] })
    expect(after(ended, { ...started, sessionId: 'live_8' }).cases[C1].liveSession).toStrictEqual({
      status: 'started',
      startedAt: time(5),
      sessionId: 'live_8',
      openPoints: ['type plate'],
      missingEvidence: [],
    })
  })
})

describe('verification', () => {
  it('keeps one entry per purpose and restarts the attempts with a new request', () => {
    const c = after(
      worldOf(opened()),
      { type: 'verification.requested', caseId: C1, purpose: 'entry_consent', channel: 'sms', effectId: E1 },
      { type: 'verification.completed', caseId: C1, purpose: 'entry_consent', ok: false, attempts: 3 },
      { type: 'verification.requested', caseId: C1, purpose: 'accept_compensation', channel: 'whatsapp', effectId: E2 },
      { type: 'verification.completed', caseId: C1, purpose: 'accept_compensation', ok: true, attempts: 1 },
      { type: 'verification.requested', caseId: C1, purpose: 'entry_consent', channel: 'sms', effectId: E1 },
    ).cases[C1]

    expect(c.verifications).toStrictEqual([
      { purpose: 'entry_consent', status: 'requested', attempts: 0, at: time(6) },
      { purpose: 'accept_compensation', status: 'passed', attempts: 1, at: time(5) },
    ])
  })

  it('records a result that arrives without a request', () => {
    const c = after(worldOf(opened()), { type: 'verification.completed', caseId: C1, purpose: 'reveal_access_secret', ok: false, attempts: 2 }).cases[C1]
    expect(c.verifications).toStrictEqual([{ purpose: 'reveal_access_secret', status: 'failed', attempts: 2, at: time(2) }])
  })
})

describe('compensation', () => {
  const proposed: EventPayload = { type: 'compensation.proposed', caseId: C1, ruleId: COMP, kind: 'discount', requested: eur(4000), policy: ALLOW }

  it('walks from proposal to acceptance in one entry per rule', () => {
    const steps: [EventPayload, object][] = [
      [proposed, { status: 'proposed' }],
      [{ type: 'compensation.decided', caseId: C1, ruleId: COMP, approved: true, amount: eur(3000), by: S1 }, { status: 'approved', amount: eur(3000), decidedBy: S1 }],
      [{ type: 'compensation.offered', caseId: C1, ruleId: COMP, amount: eur(3000) }, { status: 'offered', amount: eur(3000), decidedBy: S1 }],
      [{ type: 'compensation.answered', caseId: C1, ruleId: COMP, accepted: true }, { status: 'accepted', amount: eur(3000), decidedBy: S1 }],
    ]
    let world = worldOf(opened())
    for (const [event, expected] of steps) {
      world = after(world, event)
      expect(world.cases[C1].compensation).toHaveLength(1)
      expect(world.cases[C1].compensation[0]).toMatchObject({ ruleId: COMP, kind: 'discount', requested: eur(4000), at: time(world.seq), ...expected })
    }
  })

  it('records a rejection and a decline', () => {
    const rejected = after(worldOf(opened()), proposed, { type: 'compensation.decided', caseId: C1, ruleId: COMP, approved: false, amount: eur(0), by: 'policy' })
    expect(rejected.cases[C1].compensation[0]).toMatchObject({ status: 'rejected', amount: eur(0), decidedBy: 'policy' })

    const declined = after(worldOf(opened()), proposed, { type: 'compensation.offered', caseId: C1, ruleId: COMP, amount: eur(4000) }, { type: 'compensation.answered', caseId: C1, ruleId: COMP, accepted: false })
    expect(declined.cases[C1].compensation[0]).toMatchObject({ status: 'declined', amount: eur(4000) })
  })

  it('keeps money that was decided or offered without a recorded proposal', () => {
    const decided = after(worldOf(opened()), { type: 'compensation.decided', caseId: C1, ruleId: COMP, approved: true, amount: eur(2500), by: 'policy' })
    expect(decided.cases[C1].compensation).toStrictEqual([
      { ruleId: COMP, kind: 'refund', requestReference: null, requested: eur(2500), amount: eur(2500), status: 'approved', decidedBy: 'policy', at: time(2) },
    ])

    const offered = after(worldOf(opened()), { type: 'compensation.offered', caseId: C1, ruleId: COMP, amount: eur(2500) })
    expect(offered.cases[C1].compensation).toStrictEqual([{ ruleId: COMP, kind: 'refund', requestReference: null, requested: eur(2500), amount: eur(2500), status: 'offered', at: time(2) }])
  })

  it('an answer about a rule nobody proposed creates nothing', () => {
    const c = after(worldOf(opened()), { type: 'compensation.answered', caseId: C1, ruleId: COMP, accepted: true }).cases[C1]
    expect(c.compensation).toStrictEqual([])
  })

  it('a new proposal after a rejection starts over; other rules are untouched', () => {
    const c = after(
      worldOf(opened()),
      proposed,
      { type: 'compensation.proposed', caseId: C1, ruleId: 'comp_other', kind: 'voucher', requested: eur(1000), policy: ALLOW },
      { type: 'compensation.decided', caseId: C1, ruleId: COMP, approved: false, amount: eur(3000), by: 'policy' },
      { ...proposed, requested: eur(6000) },
    ).cases[C1]

    expect(c.compensation).toStrictEqual([
      { ruleId: COMP, kind: 'discount', requestReference: null, requested: eur(6000), status: 'proposed', at: time(5) },
      { ruleId: 'comp_other', kind: 'voucher', requestReference: null, requested: eur(1000), status: 'proposed', at: time(3) },
    ])
  })

  it('a new proposal after a grant keeps the granted entry', () => {
    const c = after(
      worldOf(opened()),
      proposed,
      { type: 'compensation.decided', caseId: C1, ruleId: COMP, approved: true, amount: eur(3000), by: 'policy' },
      { ...proposed, requested: eur(6000) },
    ).cases[C1]

    expect(c.compensation).toHaveLength(1)
    expect(c.compensation[0]).toMatchObject({ ruleId: COMP, status: 'approved', amount: eur(3000) })
  })
})

describe('system actions', () => {
  it('keeps one entry per rule, from request to outcome', () => {
    const requested: EventPayload = { type: 'system_action.requested', caseId: C1, action: 'grant_late_checkout', ruleId: 'late_checkout', effectId: E1, policy: ALLOW }
    const failed = after(worldOf(opened()), requested, { type: 'system_action.completed', caseId: C1, action: 'grant_late_checkout', ruleId: 'late_checkout', ok: false, detail: 'precondition_failed' })
    expect(failed.cases[C1].systemActions).toStrictEqual([
      { ruleId: 'late_checkout', action: 'grant_late_checkout', status: 'failed', detail: 'precondition_failed', at: time(3) },
    ])

    const again = after(failed, requested)
    expect(again.cases[C1].systemActions).toStrictEqual([{ ruleId: 'late_checkout', action: 'grant_late_checkout', status: 'requested', at: time(4) }])

    const done = after(again, { type: 'system_action.completed', caseId: C1, action: 'grant_late_checkout', ruleId: 'late_checkout', ok: true })
    expect(done.cases[C1].systemActions).toStrictEqual([{ ruleId: 'late_checkout', action: 'grant_late_checkout', status: 'done', at: time(5) }])
  })
})

describe('signals and decisions', () => {
  it('appends every signal and keeps only the latest decision', () => {
    const c = after(
      worldOf(opened()),
      { type: 'signal.raised', caseId: C1, signal: 'repeat_contact', level: 1, evidence: '3 contacts' },
      { type: 'signal.raised', caseId: C1, signal: 'repeat_contact', level: 2, evidence: '5 contacts' },
      { ...SAMPLES['decision.recorded'] },
      { ...SAMPLES['decision.recorded'], chosen: { type: 'handover', reason: 'policy_block' }, executed: false, fallback: 'policy' },
    ).cases[C1]

    expect(c.signals).toStrictEqual([
      { kind: 'repeat_contact', level: 1, at: time(2), evidence: '3 contacts' },
      { kind: 'repeat_contact', level: 2, at: time(3), evidence: '5 contacts' },
    ])
    expect(c.lastDecision).toStrictEqual({ decisionId: SAMPLES['decision.recorded'].decisionId, chosen: { type: 'handover', reason: 'policy_block' }, executed: false, at: time(5) })
    expect(MODEL.provider).toBe('mock')
  })
})

describe('tickets', () => {
  const twoCases = (): WorldState => worldOf(opened(C1), opened(C2, { unitId: U2 }), opened(C3))

  it('lists a case only once, however often the event names it', () => {
    const world = after(twoCases(), ticketCreated(T1, [C1, C2, C1]))
    expect(world.tickets[T1].caseIds).toStrictEqual([C1, C2])
    expect(world.cases[C1].ticketIds).toStrictEqual([T1])
  })

  it('creates a ticket without optional fields when the event has none', () => {
    const { skill: _skill, dueBy: _dueBy, ...bare } = ticketCreated(T1, [])
    const ticket = after(twoCases(), bare).tickets[T1]
    expect('skill' in ticket).toBe(false)
    expect('dueBy' in ticket).toBe(false)
    expect(ticket.caseIds).toStrictEqual([])
  })

  it('applies each change, clears with null and keeps what the event does not mention', () => {
    const scheduled = after(twoCases(), ticketCreated(T1, [C1]), { type: 'ticket.scheduled', ticketId: T1, window: WINDOW, source: 'contractor' })
    const before = scheduled.tickets[T1]

    const renamed = after(scheduled, { type: 'ticket.updated', ticketId: T1, changes: { guestLabel: 'Der Installateur kommt', scope: BUILDING_SCOPE }, reason: 'incident' })
    expect(renamed.tickets[T1]).toStrictEqual({ ...before, guestLabel: 'Der Installateur kommt', scope: BUILDING_SCOPE, changes: [{ at: time(6), reason: 'incident' }], updatedAt: time(6) })

    const newBrief = { ...brief(), likelyParts: ['cartridge', 'seal'] }
    const moved = after(renamed, { type: 'ticket.updated', ticketId: T1, changes: { dueBy: time(900), window: LATER_WINDOW, brief: newBrief }, reason: 'moved' })
    expect(moved.tickets[T1]).toMatchObject({ dueBy: time(900), window: LATER_WINDOW, brief: newBrief, guestLabel: 'Der Installateur kommt' })

    const cleared = after(moved, { type: 'ticket.updated', ticketId: T1, changes: { dueBy: null, window: null }, reason: 'cancelled appointment' })
    expect('dueBy' in cleared.tickets[T1]).toBe(false)
    expect('window' in cleared.tickets[T1]).toBe(false)
    expect(cleared.tickets[T1].changes.map((change) => change.reason)).toStrictEqual(['incident', 'moved', 'cancelled appointment'])
    expect(cleared.tickets[T1].status).toBe('scheduled')
  })

  it('records an update that changes nothing', () => {
    const world = after(twoCases(), ticketCreated(T1, [C1]))
    const next = after(world, { type: 'ticket.updated', ticketId: T1, changes: {}, reason: 'reviewed' })
    expect(next.tickets[T1]).toStrictEqual({ ...world.tickets[T1], changes: [{ at: time(5), reason: 'reviewed' }], updatedAt: time(5) })
  })

  it('links a case once and ignores a link to something unknown', () => {
    const world = after(twoCases(), ticketCreated(T1, [C1]))
    const linked = after(world, { type: 'ticket.case_linked', ticketId: T1, caseId: C2 }, { type: 'ticket.case_linked', ticketId: T1, caseId: C2 })
    expect(linked.tickets[T1].caseIds).toStrictEqual([C1, C2])
    expect(linked.cases[C2].ticketIds).toStrictEqual([T1])

    // A link to an unknown ticket or case links nothing. The cases the event names are still marked as touched.
    const toUnknownTicket = after(world, { type: 'ticket.case_linked', ticketId: T2, caseId: C2 })
    expect(unmarked(toUnknownTicket)).toStrictEqual(unmarked(world))
    expect(toUnknownTicket.tickets).toBe(world.tickets)
    expect(lastSeqs(toUnknownTicket)).toStrictEqual({ [C1]: 4, [C2]: 5, [C3]: 3 })

    const toUnknownCase = after(world, { type: 'ticket.case_linked', ticketId: T1, caseId: asId<CaseId>('case_none') })
    expect(unmarked(toUnknownCase)).toStrictEqual(unmarked(world))
    expect(toUnknownCase.tickets).toBe(world.tickets)
    expect(lastSeqs(toUnknownCase)).toStrictEqual({ [C1]: 5, [C2]: 2, [C3]: 3 })
  })

  it('remembers who declined, once each, and frees the ticket', () => {
    const t = after(
      twoCases(),
      ticketCreated(T1, [C1]),
      { type: 'ticket.dispatch_requested', ticketId: T1, contractorId: CON1, effectId: E1 },
      { type: 'ticket.declined', ticketId: T1, contractorId: CON1, reason: 'busy' },
      { type: 'ticket.dispatch_requested', ticketId: T1, contractorId: CON2, effectId: E2 },
      { type: 'ticket.declined', ticketId: T1, contractorId: CON2 },
      { type: 'ticket.declined', ticketId: T1, contractorId: CON1 },
    ).tickets[T1]

    expect(t.declinedBy).toStrictEqual([CON1, CON2])
    expect('contractorId' in t).toBe(false)
    expect(t.status).toBe('declined')
  })

  it('names the contractor from the dispatch request on and frees the ticket when the dispatch fails', () => {
    const requested = after(twoCases(), ticketCreated(T1, [C1]), { type: 'ticket.dispatch_requested', ticketId: T1, contractorId: CON1, effectId: E1 })
    expect(requested.tickets[T1].contractorId).toBe(CON1)

    const failed = after(requested, { type: 'ticket.dispatch_failed', ticketId: T1, contractorId: CON1, reason: 'undeliverable' })
    expect('contractorId' in failed.tickets[T1]).toBe(false)
    expect(failed.tickets[T1].declinedBy).toStrictEqual([])
  })

  it('collects the ids of the job messages without duplicates', () => {
    const t = after(
      twoCases(),
      ticketCreated(T1, [C1]),
      { type: 'ticket.dispatched', ticketId: T1, contractorId: CON1, channelMessageId: 'wamid.1' },
      { type: 'ticket.dispatched', ticketId: T1, contractorId: CON1, channelMessageId: 'wamid.1' },
      { type: 'ticket.dispatched', ticketId: T1, contractorId: CON2, channelMessageId: 'wamid.2' },
    ).tickets[T1]

    expect(t.channelMessageIds).toStrictEqual(['wamid.1', 'wamid.2'])
    expect(t.contractorId).toBe(CON2)
    expect(t.dispatchedAt).toBe(time(7))
  })

  it('appends every report and takes over a follow-up window only when the report has one', () => {
    const report = (outcome: 'partial' | 'done', details: object): EventPayload => ({
      type: 'ticket.work_reported',
      ticketId: T1,
      contractorId: CON1,
      outcome,
      details,
      sourceMessageId: message(`report_${outcome}`),
      confidence: 0.9,
    })
    const first = after(
      twoCases(),
      ticketCreated(T1, [C1]),
      { type: 'ticket.scheduled', ticketId: T1, window: WINDOW, source: 'contractor' },
      report('partial', { partNeeded: 'cartridge', followUpWindow: LATER_WINDOW }),
    )
    expect(first.tickets[T1].window).toStrictEqual(LATER_WINDOW)

    const second = after(first, report('done', { workDone: 'cartridge replaced' }))
    expect(second.tickets[T1].window).toStrictEqual(LATER_WINDOW)
    expect(second.tickets[T1].reports).toStrictEqual([
      { at: time(6), contractorId: CON1, outcome: 'partial', details: { partNeeded: 'cartridge', followUpWindow: LATER_WINDOW } },
      { at: time(7), contractorId: CON1, outcome: 'done', details: { workDone: 'cartridge replaced' } },
    ])
    expect(second.tickets[T1].status).toBe('done_unconfirmed')
  })

  it('counts reminders', () => {
    const reminder: EventPayload = { type: 'ticket.reminder_sent', ticketId: T1, contractorId: CON1, attempt: 1, effectId: E1 }
    const t = after(twoCases(), ticketCreated(T1, [C1]), reminder, { ...reminder, attempt: 2 }, { ...reminder, attempt: 3 }).tickets[T1]
    expect(t.remindersSent).toBe(3)
  })

  it('reopening removes the traces of closing', () => {
    const closed = after(twoCases(), ticketCreated(T1, [C1]), ticketCreated(T2, [C2]), { type: 'ticket.merged', survivorTicketId: T2, mergedTicketIds: [T1], scope: BUILDING_SCOPE, reason: 'incident' })
    expect(closed.tickets[T1]).toMatchObject({ status: 'closed', mergedInto: T2, closedReason: 'merged', closedAt: time(6) })

    const reopened = after(closed, { type: 'ticket.reopened', ticketId: T1, reason: 'not the same defect after all' }).tickets[T1]
    expect(reopened.status).toBe('open')
    expect('mergedInto' in reopened || 'closedReason' in reopened || 'closedAt' in reopened).toBe(false)
  })

  describe('merging', () => {
    const three = (): WorldState =>
      after(twoCases(), ticketCreated(T1, [C1]), ticketCreated(T2, [C2, C1]), ticketCreated(T3, [C3]), { type: 'ticket.accepted', ticketId: T1, contractorId: CON1 })

    it('gives the survivor the new scope and the cases of all merged tickets, each once', () => {
      const world = three()
      const merged = after(world, { type: 'ticket.merged', survivorTicketId: T1, mergedTicketIds: [T2, T3], scope: BUILDING_SCOPE, reason: 'no hot water in the building' })

      expect(merged.tickets[T1]).toStrictEqual({
        ...world.tickets[T1],
        scope: BUILDING_SCOPE,
        caseIds: [C1, C2, C3],
        changes: [{ at: time(8), reason: 'no hot water in the building' }],
        updatedAt: time(8),
      })
      expect(merged.tickets[T1].status).toBe('accepted')
      for (const ticketId of [T2, T3]) {
        expect(merged.tickets[ticketId]).toMatchObject({ status: 'closed', mergedInto: T1, closedReason: 'merged', closedAt: time(8) })
      }
      // The merged tickets keep their own cases; every case of the union now also lists the survivor.
      expect(merged.tickets[T2].caseIds).toStrictEqual([C2, C1])
      expect(merged.cases[C1].ticketIds).toStrictEqual([T1, T2])
      expect(merged.cases[C2].ticketIds).toStrictEqual([T2, T1])
      expect(merged.cases[C3].ticketIds).toStrictEqual([T3, T1])
    })

    it('merges nothing when the survivor does not exist', () => {
      const world = three()
      const unknown = asId<TicketId>('ticket_none')
      const next = after(world, { type: 'ticket.merged', survivorTicketId: unknown, mergedTicketIds: [T1, T2], scope: BUILDING_SCOPE, reason: 'x' })

      expect(unmarked(next)).toStrictEqual(unmarked(world))
      expect(next.tickets).toBe(world.tickets)
      // The cases of the tickets the event names are marked; C3 has nothing to do with it.
      expect(lastSeqs(next)).toStrictEqual({ [C1]: 8, [C2]: 8, [C3]: 6 })
    })

    it('never closes the survivor and skips tickets that do not exist', () => {
      const unknown = asId<TicketId>('ticket_none')
      const merged = after(three(), { type: 'ticket.merged', survivorTicketId: T1, mergedTicketIds: [T1, unknown, T2, T2], scope: BUILDING_SCOPE, reason: 'x' })
      expect(merged.tickets[T1].status).toBe('accepted')
      expect('mergedInto' in merged.tickets[T1]).toBe(false)
      expect(merged.tickets[T2].mergedInto).toBe(T1)
      expect(merged.tickets[T3].status).toBe('open')
      expect(Object.keys(merged.tickets)).toStrictEqual([T1, T2, T3])
    })

    it('lets later events of the survivor reach the cases it took in', () => {
      const merged = after(three(), { type: 'ticket.merged', survivorTicketId: T1, mergedTicketIds: [T3], scope: BUILDING_SCOPE, reason: 'x' })
      expect(merged.cases[C3].status).toBe('open')
      const scheduled = after(merged, { type: 'ticket.scheduled', ticketId: T1, window: WINDOW, source: 'contractor' })
      expect(scheduled.cases[C3].status).toBe('waiting_contractor')
      expect(scheduled.cases[C3].lastSeq).toBe(scheduled.seq)
      // C2 belongs to T2 only, which was not part of this merge.
      expect(scheduled.cases[C2].status).toBe('open')
      expect(scheduled.cases[C2].lastSeq).toBe(merged.cases[C2].lastSeq)
    })
  })
})

describe('back-office questions', () => {
  const answered = (questionId = Q1, answerText = 'Grohe'): EventPayload => ({
    type: 'question.answered',
    questionId,
    staffId: S1,
    via: 'text',
    answerText,
    understoodAs: `Understood: ${answerText}`,
    decision: 'approve',
    amount: eur(1200),
    store: { as: 'precedent', scope: { level: 'global' } },
  })

  it('makes every listed case wait and releases each when its last open question closes', () => {
    const world = worldOf(opened(C1), opened(C2), questionAsked(Q1, [C1, C2]), questionAsked(Q2, [C2]))
    expect(world.cases[C1].status).toBe('waiting_staff')
    expect(world.cases[C2].status).toBe('waiting_staff')
    expect(world.cases[C2].questionIds).toStrictEqual([Q1, Q2])

    const first = after(world, answered(Q1))
    expect(first.cases[C1].status).toBe('open')
    expect(first.cases[C2].status).toBe('waiting_staff')

    const second = after(first, { type: 'question.withdrawn', questionId: Q2, reason: 'no_longer_needed' })
    expect(second.cases[C2].status).toBe('open')
  })

  it('stores the answer with everything the staff member decided', () => {
    const q = after(worldOf(opened(C1), questionAsked(Q1, [C1])), answered()).questions[Q1]
    expect(q.answer).toStrictEqual({
      staffId: S1,
      via: 'text',
      answerText: 'Grohe',
      understoodAs: 'Understood: Grohe',
      decision: 'approve',
      amount: eur(1200),
      store: { as: 'precedent', scope: { level: 'global' } },
      at: time(3),
    })
  })

  it('keeps the first outcome: a closed question is neither answered nor withdrawn again', () => {
    const world = after(worldOf(opened(C1), questionAsked(Q1, [C1])), answered(Q1, 'first'), planProposed(C1))
    expect(world.cases[C1].status).toBe('waiting_guest')

    for (const late of [answered(Q1, 'second'), { type: 'question.withdrawn', questionId: Q1, reason: 'no_longer_needed' } as const]) {
      const next = after(world, late)
      expect(next.questions[Q1]).toBe(world.questions[Q1])
      expect(next.cases[C1].status).toBe('waiting_guest')
    }

    const withdrawn = after(worldOf(opened(C1), questionAsked(Q1, [C1])), { type: 'question.withdrawn', questionId: Q1, reason: 'case_resolved' })
    const answeredLate = after(withdrawn, answered())
    expect(answeredLate.questions[Q1].status).toBe('withdrawn')
    expect(answeredLate.questions[Q1].answer).toBeUndefined()
  })

  it('adds a case to a question once and ignores unknown cases and questions', () => {
    const world = worldOf(opened(C1), opened(C2), questionAsked(Q1, [C1]))
    const added = after(world, { type: 'question.case_added', questionId: Q1, caseId: C2 }, { type: 'question.case_added', questionId: Q1, caseId: C2 })
    expect(added.questions[Q1].caseIds).toStrictEqual([C1, C2])
    expect(added.cases[C2].questionIds).toStrictEqual([Q1])

    // Joining an unknown question, or an unknown case joining, links nothing. The cases named are still marked.
    const toUnknownQuestion = after(world, { type: 'question.case_added', questionId: Q2, caseId: C2 })
    expect(unmarked(toUnknownQuestion)).toStrictEqual(unmarked(world))
    expect(toUnknownQuestion.questions).toBe(world.questions)
    expect(lastSeqs(toUnknownQuestion)).toStrictEqual({ [C1]: 3, [C2]: 4 })

    const unknownCase = after(world, { type: 'question.case_added', questionId: Q1, caseId: C3 })
    expect(unmarked(unknownCase)).toStrictEqual(unmarked(world))
    expect(unknownCase.questions).toBe(world.questions)
    expect(lastSeqs(unknownCase)).toStrictEqual({ [C1]: 4, [C2]: 2 })
  })

  it('a case added to a question is released by its answer like the others', () => {
    const world = after(
      worldOf(opened(C1), opened(C2), questionAsked(Q1, [C1])),
      { type: 'question.case_added', questionId: Q1, caseId: C2 },
      { type: 'agent.message_sent', caseId: C2, messageId: message('wait'), kind: 'question', text: '?' },
    )
    expect(world.cases[C2].status).toBe('waiting_guest')
    const next = after(world, answered())
    expect(next.cases[C2].status).toBe('open')
    expect(next.cases[C2].lastSeq).toBe(next.seq)
  })

  it('lists no case twice', () => {
    const world = worldOf(opened(C1), questionAsked(Q1, [C1, C1]))
    expect(world.questions[Q1].caseIds).toStrictEqual([C1])
    expect(world.cases[C1].questionIds).toStrictEqual([Q1])
  })
})

describe('knowledge and rules', () => {
  it('retires the entry a new one supersedes, along a chain', () => {
    const world = worldOf(knowledgeStored(K1), knowledgeStored(K2, { supersedes: K1, value: 'Hansgrohe Focus' }))
    expect(world.knowledge[K1].retired).toBe(true)
    expect(world.knowledge[K2]).toMatchObject({ retired: false, supersedes: K1, at: time(2) })

    const retired = after(world, { type: 'knowledge.retired', knowledgeId: K2, staffId: S1, reason: 'tap removed' }, { type: 'knowledge.retired', knowledgeId: K2, staffId: S1, reason: 'again' })
    expect(retired.knowledge[K2].retired).toBe(true)
  })

  it('stores an entry without optional fields when the event has none', () => {
    const entry = worldOf(knowledgeStored(K1)).knowledge[K1]
    expect(Object.keys(entry).sort()).toStrictEqual(['at', 'author', 'id', 'key', 'kind', 'retired', 'scope', 'trust', 'value'])
  })

  it('adds an approved rule to the policy once and a rejected one never', () => {
    const autoAnswer = { kind: 'auto_answer', key: 'bathroom.tap.model', value: 'Grohe', scope: { level: 'global' } } as const
    const world = worldOf(ruleProposed(R1), ruleProposed(R2, { effect: autoAnswer }))

    const rejected = after(world, { type: 'rule.decided', ruleProposalId: R1, staffId: S1, approved: false })
    expect(rejected.ruleProposals[R1]).toMatchObject({ status: 'rejected', decidedBy: S1 })
    expect(rejected.approvedRules).toStrictEqual([])

    const approved = after(rejected, { type: 'rule.decided', ruleProposalId: R2, staffId: S1, approved: true })
    expect(approved.approvedRules).toStrictEqual([autoAnswer])

    const repeated = after(approved, { type: 'rule.decided', ruleProposalId: R2, staffId: S1, approved: true }, { type: 'rule.decided', ruleProposalId: R1, staffId: S1, approved: true })
    expect(repeated.approvedRules).toStrictEqual([autoAnswer])
    expect(repeated.ruleProposals[R1].status).toBe('rejected')
  })

  it('keeps approved rules in the order they were approved', () => {
    const world = after(
      worldOf(ruleProposed(R1), ruleProposed(R2, { effect: { kind: 'auto_approve_compensation', category: 'wifi', max: eur(1000) } })),
      { type: 'rule.decided', ruleProposalId: R2, staffId: S1, approved: true },
      { type: 'rule.decided', ruleProposalId: R1, staffId: S1, approved: true },
    )
    expect(world.approvedRules.map((rule) => (rule.kind === 'auto_approve_compensation' ? rule.category : rule.key))).toStrictEqual(['wifi', 'hot_water'])
  })
})

describe('outbox', () => {
  it('follows a side effect from pending through a failed attempt to delivered', () => {
    const pending = worldOf(outboundRequested(E1))
    expect(pending.effects[E1]).toStrictEqual({ id: E1, request: outboundRequested(E1), status: 'pending', requestedAt: time(1) })

    const failed = after(pending, { type: 'outbound.failed', effectId: E1, reason: 'timeout', retryable: true })
    expect(failed.effects[E1]).toMatchObject({ status: 'failed', failure: { reason: 'timeout', retryable: true } })

    const delivered = after(failed, { type: 'outbound.delivered', effectId: E1 })
    expect(delivered.effects[E1]).toStrictEqual({ id: E1, request: outboundRequested(E1), status: 'delivered', requestedAt: time(1) })

    const bounced = after(delivered, { type: 'outbound.failed', effectId: E1, reason: 'undeliverable', retryable: false })
    expect(bounced.effects[E1]).toMatchObject({ status: 'failed', failure: { reason: 'undeliverable', retryable: false } })
  })

  it('keeps the pending effects apart from the finished ones', () => {
    const world = after(worldOf(outboundRequested(E1), outboundRequested(E2)), { type: 'outbound.delivered', effectId: E1, providerMessageId: 'wamid.9' })
    const pending = Object.values(world.effects).filter((effect) => effect.status === 'pending')
    expect(pending.map((effect) => effect.id)).toStrictEqual([E2])
  })
})

describe('lastSeq', () => {
  it('marks every case of a ticket, of a question and of an outbound message, and no other', () => {
    const world = worldOf(opened(C1), opened(C2), opened(C3), ticketCreated(T1, [C1, C2]), questionAsked(Q1, [C2, C3]), outboundRequested(E1, { relatesTo: { caseId: C3 } }))
    expect([world.cases[C1].lastSeq, world.cases[C2].lastSeq, world.cases[C3].lastSeq]).toStrictEqual([4, 5, 6])

    const byTicket = after(world, { type: 'ticket.external_synced', ticketId: T1, system: 'simulated', externalId: 'X', operation: 'create' })
    expect([byTicket.cases[C1].lastSeq, byTicket.cases[C2].lastSeq, byTicket.cases[C3].lastSeq]).toStrictEqual([7, 7, 6])

    const byQuestion = after(byTicket, { type: 'question.withdrawn', questionId: Q1, reason: 'no_longer_needed' })
    expect([byQuestion.cases[C1].lastSeq, byQuestion.cases[C2].lastSeq, byQuestion.cases[C3].lastSeq]).toStrictEqual([7, 8, 8])

    const byEffect = after(byQuestion, { type: 'outbound.delivered', effectId: E1 })
    expect([byEffect.cases[C1].lastSeq, byEffect.cases[C2].lastSeq, byEffect.cases[C3].lastSeq]).toStrictEqual([7, 8, 9])

    const byNothing = after(byEffect, knowledgeStored(K1), ruleProposed(R1))
    expect([byNothing.cases[C1].lastSeq, byNothing.cases[C2].lastSeq, byNothing.cases[C3].lastSeq]).toStrictEqual([7, 8, 9])
    expect(byNothing.seq).toBe(11)
  })

  it('marks a case even when the event changes nothing else about it', () => {
    const world = worldOf(opened(C1), planProposed(C1))
    const next = after(world, { type: 'plan.confirmed', caseId: C1, planId: P1, version: 99, answers: {} })
    expect(next.cases[C1]).toStrictEqual({ ...world.cases[C1], lastSeq: 3 })
  })
})

describe('"Ist es das?" answers on findings', () => {
  it('records the guest answer on the right finding and changes nothing for a wrong index', () => {
    const analyzed = after(baseWorld(), SAMPLES['media.analyzed'])
    const confirmed = after(analyzed, { type: 'finding.confirmed', caseId: C1, mediaId: M1, index: 0, confirmed: true })
    expect(confirmed.cases[C1].media[0].analysis?.findings[0].confirmedByGuest).toBe(true)
    const rejected = after(confirmed, { type: 'finding.confirmed', caseId: C1, mediaId: M1, index: 0, confirmed: false })
    expect(rejected.cases[C1].media[0].analysis?.findings[0].confirmedByGuest).toBe(false)
    const outOfRange = after(rejected, { type: 'finding.confirmed', caseId: C1, mediaId: M1, index: 7, confirmed: true })
    // Every event about a case moves its lastSeq, so compare what the answer could have changed.
    expect(outOfRange.cases[C1].media).toStrictEqual(rejected.cases[C1].media)
  })
})

describe('compensation that was already granted', () => {
  it('is not erased by a second proposal for the same rule', () => {
    const proposed = after(baseWorld(), SAMPLES['compensation.proposed'])
    const ruleId = SAMPLES['compensation.proposed'].ruleId
    const amount = { amountMinor: 3000, currency: 'EUR' as const }
    const offered = after(
      proposed,
      { type: 'compensation.decided', caseId: C1, ruleId, approved: true, amount, by: 'policy' },
      { type: 'compensation.offered', caseId: C1, ruleId, amount },
    )
    const again = after(offered, SAMPLES['compensation.proposed'])
    const entry = again.cases[C1].compensation.find((e) => e.ruleId === ruleId)
    expect(entry?.status).toBe('offered')
    expect(entry?.amount).toStrictEqual(amount)
  })
})
