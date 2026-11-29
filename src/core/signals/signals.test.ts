import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { CaseId, ContractorId, CoreDeps, NewEvent, SignalRaised, TicketId } from '@core/contracts'
import { seedPolicyRules } from '@data/seed'
import { signalsApi } from './index'
import { Log, RSV, SNAPSHOT, makeDeps, plus } from './test-support'

const C = asId<CaseId>('case-1')
const T = asId<TicketId>('ticket-1')
const CONTRACTOR = asId<ContractorId>('ctr-test')

function evaluateAt(log: Log, now: string = log.now(), deps: CoreDeps = makeDeps()): NewEvent[] {
  deps.clock = { now: () => new Date(now) }
  return signalsApi.evaluate(log.world(), C, deps)
}

function raised(events: NewEvent[]): { signal: string; level: number }[] {
  return events.map((e) => {
    const p = e.payload as SignalRaised
    return { signal: p.signal, level: p.level }
  })
}

/** Evaluates, stores what was raised and returns it, like the engine after every batch. */
function step(log: Log, now: string = log.now()): { signal: string; level: number }[] {
  const events = evaluateAt(log, now)
  log.store(events)
  return raised(events)
}

/** S01 up to the confirmed plan: the guest reported the F.28 boiler, answered a question and confirmed. */
function loft31WithConfirmedPlan(): Log {
  return new Log()
    .open(C, RSV.loft31)
    .guest(C, 'No heating and no hot water, the boiler shows F.28.')
    .later(1)
    .agent(C, 'question', 'Does the boiler display still show F.28 after a reset?')
    .later(2)
    .guest(C, 'Yes, F.28 again after the reset.')
    .later(1)
    .planProposed(C)
    .later(1)
    .planConfirmed(C)
    .later(1)
    .agent(C, 'status', 'A technician from Haustechnik Kowalczyk is on the way, between 12:00 and 14:00.')
}

describe('signals.evaluate: repeat_contact', () => {
  it('keeps work-check feedback and renewal commands out of the new-contact count', () => {
    const log = loft31WithConfirmedPlan().ticket(C, T)
    log.add({ type: 'ticket.work_reported', ticketId: T, contractorId: CONTRACTOR, outcome: 'done',
      details: { workDone: 'Heating repaired' }, sourceMessageId: asId('report'), confidence: 1 })
    log.add({ type: 'resolution.check_sent', caseId: C, ticketIds: [T] })
    for (let i = 0; i < 4; i++) {
      log.later(1).add({ type: 'guest.message_received', caseId: C, messageId: asId('old-check-' + i),
        text: 'Nein', supersededWorkCheck: 'resolution/older', via: 'chat', mediaIds: [] })
      log.later(1).guest(C, 'Ask the completion question again')
    }
    expect(step(log)).toEqual([])
    for (const text of ['Still waiting.', 'I also need towels.', 'Please get in touch.']) log.later(1).guest(C, text)
    expect(step(log)).toEqual([{ signal: 'repeat_contact', level: 1 }])
  })

  it('S01 Loft 31: offers a person at the third new guest message after the plan was confirmed', () => {
    const log = loft31WithConfirmedPlan()
    log.later(10).guest(C, 'When exactly will he come?')
    log.later(10).guest(C, 'The bedroom is very cold.')
    expect(step(log)).toEqual([])
    log.later(10).guest(C, 'Hello? Our son is 2 years old.')
    const events = evaluateAt(log)
    expect(raised(events)).toEqual([{ signal: 'repeat_contact', level: 1 }])
    const payload = events[0]?.payload as SignalRaised
    expect(payload.evidence).toContain('3 new guest messages since the plan was confirmed')
    expect(events[0]?.actor).toEqual({ kind: 'agent', component: 'signals' })
  })

  it('S01 Loft 31: a person takes over at the fifth new guest message', () => {
    const log = loft31WithConfirmedPlan()
    for (let i = 1; i <= 3; i += 1) log.later(5).guest(C, `Still cold (${i})`)
    expect(step(log)).toEqual([{ signal: 'repeat_contact', level: 1 }])
    log.later(5).guest(C, 'Still cold (4)')
    expect(step(log)).toEqual([])
    log.later(5).guest(C, 'Still cold (5)')
    expect(step(log)).toEqual([{ signal: 'repeat_contact', level: 2 }])
  })

  it('S01 Loft 31: messages before the plan confirmation do not count', () => {
    const log = new Log().open(C, RSV.loft31)
    for (let i = 1; i <= 4; i += 1) log.later(2).guest(C, `F.28 again (${i})`)
    log.later(1).planProposed(C).later(1).planConfirmed(C)
    log.later(5).guest(C, 'Any news?')
    expect(step(log)).toEqual([])
  })

  it('S01 Loft 31: a guest message that follows a question, instruction, check or offer is an answer', () => {
    const log = loft31WithConfirmedPlan()
    for (const kind of ['question', 'instruction', 'check', 'offer'] as const) {
      log.later(5).agent(C, kind, `Agent ${kind}`)
      log.later(1).guest(C, `Reply to ${kind}`)
    }
    expect(step(log)).toEqual([])
  })

  it('S01 Loft 31: a message after a status update is a new contact, and so is a second message after a question', () => {
    const log = loft31WithConfirmedPlan()
    log.later(5).guest(C, 'When will he come?')
    log.later(1).agent(C, 'question', 'Is someone at home at 13:00?')
    log.later(1).guest(C, 'Yes.')
    log.later(1).guest(C, 'But it is freezing.')
    log.later(1).agent(C, 'holding', 'I am checking with the team.')
    log.later(1).guest(C, 'Please hurry.')
    expect(step(log)).toEqual([{ signal: 'repeat_contact', level: 1 }])
  })

  it('S01 Loft 31: replies to the plan card, plan corrections and live-session talk are answers', () => {
    const log = new Log().open(C, RSV.loft31).guest(C, 'F.28 on the boiler.')
    log.later(1).planProposed(C)
    log.later(1).guest(C, 'Looks fine, but can he come earlier?')
    log.later(1).guest(C, 'The heater is in the bedroom, not the hallway.', 'plan_correction')
    log.later(1).guest(C, 'I am pointing the camera at the display now.', 'live_session')
    expect(step(log)).toEqual([])
  })

  it('S01 Loft 31: imported history from before the takeover does not count', () => {
    const log = new Log('2026-11-28T08:59:00.000Z').open(C, RSV.loft31)
    log.add({
      type: 'case.history_imported',
      caseId: C,
      source: 'channel_manager',
      messages: [
        { at: asId('2026-11-28T06:48:00.000Z'), from: 'guest', text: 'No heating, F.28, 15 degrees.', attachments: [] },
        { at: asId('2026-11-28T06:49:00.000Z'), from: 'automation', sentBy: 'Auto-reply', text: 'Press reset.', attachments: [] },
        { at: asId('2026-11-28T07:31:00.000Z'), from: 'guest', text: 'F.28 again.', attachments: [] },
        { at: asId('2026-11-28T07:32:00.000Z'), from: 'automation', sentBy: 'Auto-reply', text: 'Passed on.', attachments: [] },
        { at: asId('2026-11-28T08:04:00.000Z'), from: 'staff', sentBy: 'Lena Hartmann', text: 'Technician being organised.', attachments: [] },
        { at: asId('2026-11-28T08:11:00.000Z'), from: 'guest', text: 'One heater is not enough.', attachments: [] },
        { at: asId('2026-11-28T08:20:00.000Z'), from: 'guest', text: 'Hello?', attachments: [] },
      ],
    })
    expect(log.world().cases[C]?.transcript.filter((e) => e.from === 'guest')).toHaveLength(4)
    expect(step(log, SNAPSHOT)).toEqual([])
    log.later(5).guest(C, 'Is anyone there?')
    log.later(5).guest(C, 'The bedroom is very cold.')
    expect(step(log)).toEqual([])
  })

  it('S09 Kanalblick 1.2: counts from the resolution check, and the reply to the check is an answer', () => {
    const log = new Log().open(C, RSV.kanalblick12)
    for (let i = 1; i <= 4; i += 1) log.later(3).guest(C, `The router is still blinking red (${i})`)
    log.later(1).add({ type: 'resolution.check_sent', caseId: C, ticketIds: [] })
    log.agent(C, 'check', 'Is the internet working again?')
    log.later(2).guest(C, 'No, still down.')
    log.later(2).guest(C, 'My call starts at 14:00.')
    expect(step(log)).toEqual([])
  })

  it('S01 Loft 31: jumps straight to level 2 when five messages arrive between two evaluations', () => {
    const log = loft31WithConfirmedPlan()
    for (let i = 1; i <= 5; i += 1) log.later(1).guest(C, `Still cold (${i})`)
    expect(step(log)).toEqual([{ signal: 'repeat_contact', level: 2 }])
    log.later(1).guest(C, 'Still cold (6)')
    expect(step(log)).toEqual([])
  })

  it('uses the thresholds of the policy rules', () => {
    const log = loft31WithConfirmedPlan()
    log.later(1).guest(C, 'Any news?')
    const deps = makeDeps()
    const strict: CoreDeps = { ...deps, policyRules: { ...seedPolicyRules, signals: { ...seedPolicyRules.signals, repeatContactOffer: 1, repeatContactHandover: 2 } } }
    expect(raised(evaluateAt(log, log.now(), strict))).toEqual([{ signal: 'repeat_contact', level: 1 }])
  })
})

describe('signals.evaluate: reopened_after_done', () => {
  function resolveAndReopen(log: Log): Log {
    return log.later(30).add({ type: 'case.resolved', caseId: C, confirmedBy: 'guest' }).later(60).add({
      type: 'case.reopened',
      caseId: C,
      reason: 'guest_reported_again',
    })
  }

  it('S09 Kanalblick 1.2: level 1 after the router case was reopened once, level 2 after twice', () => {
    const log = new Log().open(C, RSV.kanalblick12).guest(C, 'The internet is down.')
    expect(step(log)).toEqual([])
    resolveAndReopen(log)
    const first = evaluateAt(log)
    expect(raised(first)).toEqual([{ signal: 'reopened_after_done', level: 1 }])
    expect((first[0]?.payload as SignalRaised).evidence).toBe('Reopened 1 time after it was marked done')
    log.store(first)
    expect(step(log)).toEqual([])
    resolveAndReopen(log)
    expect(step(log)).toEqual([{ signal: 'reopened_after_done', level: 2 }])
    expect(step(log)).toEqual([])
  })
})

describe('signals.evaluate: window_missed', () => {
  const FROM = '2026-11-28T12:00:00.000Z'
  const TO = '2026-11-28T13:00:00.000Z'

  /** S02: the lock battery of Studio 11 is to be replaced before the late arrival. */
  function studio11Scheduled(): Log {
    const log = new Log().open(C, RSV.studio11).guest(C, 'I arrive at 23:30, will the door code work?')
    return log.later(1).ticket(C, T, 'local_ops').later(1).scheduled(T, CONTRACTOR, FROM, TO)
  }

  it('S02 Studio 11: nothing up to 30 minutes after the window ended', () => {
    const log = studio11Scheduled()
    expect(step(log, plus(TO, 30))).toEqual([])
  })

  it('S02 Studio 11: level 1 more than 30 minutes after the window without a report, level 2 after two hours', () => {
    const log = studio11Scheduled()
    const events = evaluateAt(log, plus(TO, 31))
    expect(raised(events)).toEqual([{ signal: 'window_missed', level: 1 }])
    expect((events[0]?.payload as SignalRaised).evidence).toContain('Ticket ticket-1 (local_ops): window ended 31 min ago')
    log.at(plus(TO, 31)).store(events)
    expect(step(log, plus(TO, 119))).toEqual([])
    expect(step(log, plus(TO, 120))).toEqual([{ signal: 'window_missed', level: 2 }])
    expect(step(log, plus(TO, 300))).toEqual([])
  })

  it('S02 Studio 11: a report from the craftsman during the window keeps it silent', () => {
    const log = studio11Scheduled().at(plus(FROM, 40))
    log.add({
      type: 'ticket.work_reported',
      ticketId: T,
      contractorId: CONTRACTOR,
      outcome: 'needs_part',
      details: { partNeeded: 'CR123A battery' },
      sourceMessageId: asId('msg-c1'),
      confidence: 0.9,
    })
    expect(step(log, plus(TO, 180))).toEqual([])
  })

  it('S02 Studio 11: a closed ticket is no longer awaited', () => {
    const log = studio11Scheduled().add({ type: 'ticket.closed', ticketId: T, reason: 'cancelled' })
    expect(step(log, plus(TO, 180))).toEqual([])
  })
})

describe('signals.evaluate: negative_tone', () => {
  function kanalblickLoft(tone: 'calm' | 'frustrated' | 'distressed'): Log {
    return new Log()
      .open(C, RSV.kanalblickLoft)
      .guest(C, 'You told us there is a washing machine. It does not spin!')
      .add({ type: 'facts.asserted', caseId: C, assertions: [], source: 'perception', tone })
  }

  it('S05 Kanalblick Loft: level 1 when the guest with the broken washing machine is frustrated', () => {
    const log = kanalblickLoft('frustrated')
    const events = evaluateAt(log)
    expect(raised(events)).toEqual([{ signal: 'negative_tone', level: 1 }])
    expect((events[0]?.payload as SignalRaised).evidence).toBe('The guest sounds frustrated')
    log.store(events)
    expect(step(log)).toEqual([])
  })

  it('S05 Kanalblick Loft: nothing while the tone is calm', () => {
    expect(step(kanalblickLoft('calm'))).toEqual([])
  })
})

describe('signals.evaluate: long_wait', () => {
  /** S06: the late check-out in Hofgarten Top 7 needs the back office, because the next guest arrives early. */
  function hofgartenAsked(askedAt: string): Log {
    const log = new Log(plus(askedAt, -1)).open(C, RSV.hofgartenLate).guest(C, 'Can we leave at 14:00 instead of 10:00?')
    return log.at(askedAt).question(C, 'q-1')
  }

  it('S06 Hofgarten Top 7: level 1 once the wait during office hours is longer than longWaitMinutes', () => {
    const log = hofgartenAsked(SNAPSHOT)
    expect(log.world().cases[C]?.status).toBe('waiting_staff')
    expect(step(log, plus(SNAPSHOT, 10))).toEqual([])
    const events = evaluateAt(log, plus(SNAPSHOT, 11))
    expect(raised(events)).toEqual([{ signal: 'long_wait', level: 1 }])
    expect((events[0]?.payload as SignalRaised).evidence).toContain('Waiting 11 min for the back office on question q-1')
    log.at(plus(SNAPSHOT, 11)).store(events)
    expect(step(log, plus(SNAPSHOT, 600))).toEqual([])
  })

  it('S06 Hofgarten Top 7: the night does not count (asked 22:55, Berlin time)', () => {
    const asked = '2026-11-28T21:55:00.000Z'
    const log = hofgartenAsked(asked)
    expect(step(log, '2026-11-29T03:00:00.000Z')).toEqual([])
    // 5 minutes before 23:00 and 4 after 07:00.
    expect(step(log, '2026-11-29T06:04:00.000Z')).toEqual([])
    expect(step(log, '2026-11-29T06:06:00.000Z')).toEqual([{ signal: 'long_wait', level: 1 }])
  })

  it('S06 Hofgarten Top 7: nothing once the back office has answered', () => {
    const log = hofgartenAsked(SNAPSHOT).later(5)
    log.add({
      type: 'question.answered',
      questionId: asId('q-1'),
      staffId: asId('stf-1'),
      via: 'tap',
      answerText: 'Yes, 13:00 at the latest.',
      understoodAs: 'Late check-out until 13:00',
      decision: 'approve',
      store: { as: 'none', scope: { level: 'case' } },
    })
    expect(step(log, plus(SNAPSHOT, 120))).toEqual([])
  })
})

describe('signals.evaluate: idempotence and silence', () => {
  /** S01 with everything at once: five new messages, frustration, a missed window and a long wait. */
  function loft31Everything(): Log {
    const log = loft31WithConfirmedPlan()
    for (let i = 1; i <= 5; i += 1) log.later(1).guest(C, `Still cold (${i})`)
    log.add({ type: 'facts.asserted', caseId: C, assertions: [], source: 'perception', tone: 'frustrated' })
    log.ticket(C, T).scheduled(T, CONTRACTOR, '2026-11-28T09:30:00.000Z', '2026-11-28T10:00:00.000Z')
    return log.question(C, 'q-1')
  }

  const EVERYTHING = [
    { signal: 'repeat_contact', level: 2 },
    { signal: 'window_missed', level: 2 },
    { signal: 'negative_tone', level: 1 },
    { signal: 'long_wait', level: 1 },
  ]

  it('S01 Loft 31: raises every kind that fires, in a fixed order, and nothing more once stored', () => {
    const log = loft31Everything()
    const later = '2026-11-28T13:00:00.000Z'
    expect(raised(evaluateAt(log, later))).toEqual(EVERYTHING)
    expect(raised(evaluateAt(log, later))).toEqual(EVERYTHING)
    log.at(later)
    step(log)
    expect(step(log)).toEqual([])
    expect(step(log, '2026-11-28T20:00:00.000Z')).toEqual([])
  })

  it('S01 Loft 31: does not change the world it is given', () => {
    const log = loft31Everything()
    const world = log.world()
    const before = structuredClone(world)
    evaluateAt(log, '2026-11-28T13:00:00.000Z')
    signalsApi.evaluate(world, C, makeDeps())
    expect(world).toEqual(before)
  })

  it('S01 Loft 31: stays silent for a resolved case', () => {
    const log = loft31Everything().add({ type: 'case.resolved', caseId: C, confirmedBy: 'staff' })
    expect(step(log, '2026-11-28T13:00:00.000Z')).toEqual([])
  })

  it('S08 Kanalblick 1.2: stays silent for the double booking once it is handed over', () => {
    const log = new Log().open(C, RSV.kanalblick12)
    for (let i = 1; i <= 6; i += 1) log.later(1).guest(C, `Somebody else is in our flat (${i})`)
    log.add({ type: 'facts.asserted', caseId: C, assertions: [], source: 'perception', tone: 'frustrated' })
    log.add({ type: 'case.handed_over', caseId: C, reason: 'always_human', summary: ['Double booking in Kanalblick 1.2'] })
    expect(step(log)).toEqual([])
    log.add({ type: 'case.taken_over', caseId: C, staffId: asId('stf-1') })
    expect(step(log)).toEqual([])
  })

  it('returns nothing for an unknown case', () => {
    expect(signalsApi.evaluate(new Log().world(), asId<CaseId>('case-missing'), makeDeps())).toEqual([])
  })
})
