import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { AgentMessageKind, CaseId, IsoTime, MessageId, NewEvent, QuestionId, ReservationId } from '@core/contracts'
import { deliverEvent } from './events'
import { openCaseOf, type SimContext } from './lookup'
import { createSimTestRig, packEvents, type SimTestRig } from './test-support'

/** Daniel Kim, S02: arrives at night, the smart lock of the apartment is dead. */
const DANIEL = asId<ReservationId>('rsv-198d6c3f0eda')
const agent = { kind: 'agent', component: 'decision' } as const
const system = { kind: 'system', component: 'test' } as const

interface Stage {
  rig: SimTestRig
  ctx: SimContext
  /** Moves the simulated clock to this time of Saturday night, Berlin time. */
  at(time: string): void
  open(): Promise<CaseId>
  say(caseId: CaseId, kind: AgentMessageKind, text: string): void
  guest(caseId: CaseId, text: string): void
  chosen(): CaseId | undefined
}

function stage(): Stage {
  const rig = createSimTestRig()
  const ctx: SimContext = { deps: rig.deps, situations: rig.situations }
  let counter = 0
  const messageId = (): MessageId => asId<MessageId>(`msg-${(counter += 1)}`)
  return {
    rig,
    ctx,
    at: (time) => rig.clock.set(new Date(`2026-11-28T${time}:00+01:00`)),
    open: () => rig.engine.openCase({ reservationId: DANIEL, channel: 'channel_manager', language: 'en', source: 'guest' }),
    say: (caseId, kind, text) => void rig.engine.append([{ actor: agent, payload: { type: 'agent.message_sent', caseId, messageId: messageId(), kind, text } }]),
    guest: (caseId, text) =>
      void rig.engine.append([
        { actor: { kind: 'guest', reservationId: DANIEL }, payload: { type: 'guest.message_received', caseId, messageId: messageId(), text, via: 'chat', mediaIds: [] } },
      ]),
    chosen: () => openCaseOf(ctx, DANIEL)?.id,
  }
}

/** The access case is opened first, the arrival-info case after it: the order of the real run of S02. */
async function twoCases(s: Stage): Promise<{ access: CaseId; arrivalInfo: CaseId }> {
  s.at('23:30')
  const access = await s.open()
  s.at('23:40')
  const arrivalInfo = await s.open()
  return { access, arrivalInfo }
}

function questionAsked(caseId: CaseId): NewEvent {
  return {
    actor: system,
    payload: {
      type: 'question.asked',
      questionId: asId<QuestionId>('q-1'),
      caseIds: [caseId],
      kind: 'knowledge',
      subject: { kind: 'free' },
      team: 'guest_comms',
      urgency: 'now',
      text: 'Which code opens the backup key box?',
      why: 'The guest stands in front of the box.',
      bundleKey: 'b1',
      scopeHint: { level: 'global' },
    },
  }
}

describe('openCaseOf: the case that is in conversation with the guest', () => {
  it('S02: the case that sent Daniel to the key box gets his next messages, not the case opened last', async () => {
    const s = stage()
    const { access, arrivalInfo } = await twoCases(s)
    s.at('23:46')
    s.say(access, 'instruction', 'The backup key box is in the bike room on the ground floor. Tell me when you are there.')
    expect(s.chosen()).toBe(access)

    const followUps = packEvents().filter((event) => event.situationId === 'S02' && event.kind === 'guest_message' && Date.parse(event.at) > Date.parse('2026-11-28T23:46:00+01:00'))
    expect(followUps.length).toBeGreaterThan(0)
    for (const event of followUps) {
      s.rig.clock.set(new Date(Date.parse(event.at)))
      expect(await deliverEvent(s.ctx, event), event.id).toEqual({ ok: true, caseIds: [access] })
    }
    expect(s.rig.engine.world().cases[arrivalInfo]?.guestContactCount).toBe(0)
  })

  it('a pending ask to the guest outweighs a later message of another case that asks nothing', async () => {
    const s = stage()
    const { access, arrivalInfo } = await twoCases(s)
    s.at('23:46')
    s.say(access, 'question', 'Is the keypad blinking red or is it dark?')
    s.at('23:50')
    s.say(arrivalInfo, 'holding', 'I will come back to you about the house rules.')
    expect(s.chosen()).toBe(access)
  })

  it('the ask stays pending while the case waits for the back office', async () => {
    const s = stage()
    const { access, arrivalInfo } = await twoCases(s)
    s.at('23:46')
    s.say(access, 'instruction', 'Please go to the bike room on the ground floor.')
    s.rig.engine.append([questionAsked(access)])
    expect(s.rig.engine.world().cases[access]?.status).toBe('waiting_staff')
    s.at('23:50')
    s.say(arrivalInfo, 'status', 'Your arrival information is on its way.')
    expect(s.chosen()).toBe(access)
  })

  it('among several pending asks the latest one counts', async () => {
    const s = stage()
    const { access, arrivalInfo } = await twoCases(s)
    s.at('23:46')
    s.say(access, 'question', 'Is the keypad blinking red?')
    expect(s.chosen()).toBe(access)
    s.at('23:48')
    s.rig.engine.append([{ actor: agent, payload: { type: 'human.offered', caseId: arrivalInfo, reason: 'agent_choice' } }])
    expect(s.chosen()).toBe(arrivalInfo)
  })

  it('an ask the guest has written past no longer holds the conversation', async () => {
    const s = stage()
    const { access, arrivalInfo } = await twoCases(s)
    // The arrival-info case offers a person and never gets an answer to that.
    s.at('23:41')
    s.rig.engine.append([{ actor: agent, payload: { type: 'human.offered', caseId: arrivalInfo, reason: 'agent_choice' } }])
    s.at('23:46')
    s.say(access, 'instruction', 'The backup key box is in the bike room on the ground floor.')
    s.at('23:47')
    s.guest(access, 'The door of the apartment does not open.')
    // The access case answers without asking anything. The old offer must not take the next message.
    s.say(access, 'holding', 'I am getting the code of the key box for you.')
    expect(s.rig.engine.world().cases[arrivalInfo]?.status).toBe('waiting_guest')
    expect(s.chosen()).toBe(access)
  })

  it('without a pending ask: the case whose message to the guest is the latest', async () => {
    const s = stage()
    const { access, arrivalInfo } = await twoCases(s)
    s.at('23:46')
    s.say(access, 'info', 'The backup key box is in the bike room.')
    expect(s.chosen()).toBe(access)
    s.at('23:50')
    s.say(arrivalInfo, 'info', 'Check-out is at 11:00.')
    expect(s.chosen()).toBe(arrivalInfo)
  })

  it('without any message to the guest: the case the guest last wrote in', async () => {
    const s = stage()
    const { access, arrivalInfo } = await twoCases(s)
    s.at('23:44')
    s.guest(arrivalInfo, 'Where do I park?')
    s.at('23:46')
    s.guest(access, 'The door does not open.')
    expect(s.chosen()).toBe(access)
  })

  it('with nothing said on either side: the case opened last', async () => {
    const s = stage()
    const { arrivalInfo } = await twoCases(s)
    expect(s.chosen()).toBe(arrivalInfo)
  })

  it('never a resolved case, even when it spoke last; with every case resolved there is none', async () => {
    const s = stage()
    const { access, arrivalInfo } = await twoCases(s)
    s.at('23:46')
    s.say(arrivalInfo, 'question', 'Did the parking work out?')
    s.rig.engine.append([{ actor: system, payload: { type: 'case.resolved', caseId: arrivalInfo, confirmedBy: 'timeout' } }])
    expect(s.chosen()).toBe(access)
    s.rig.engine.append([{ actor: system, payload: { type: 'case.resolved', caseId: access, confirmedBy: 'staff' } }])
    expect(s.chosen()).toBeUndefined()
  })

  it('goes by the order of events, not by the time: the replayer clock stands still within one instant', async () => {
    const s = stage()
    const { access, arrivalInfo } = await twoCases(s)
    s.at('23:46')
    s.guest(arrivalInfo, 'Where do I park?')
    s.guest(access, 'The door does not open.')
    expect(s.chosen()).toBe(access)
    s.say(arrivalInfo, 'info', 'Check-out is at 11:00.')
    s.say(access, 'info', 'The backup key box is in the bike room.')
    expect(s.chosen()).toBe(access)
    // An ask made in the same instant as the message it answers is pending, and a status after it changes nothing.
    s.say(access, 'question', 'Are you at the box now?')
    s.say(arrivalInfo, 'status', 'Your parking request is with the team.')
    expect(s.chosen()).toBe(access)
  })

  it('is the same choice whatever order the cases are listed in', async () => {
    const s = stage()
    const { access, arrivalInfo } = await twoCases(s)
    const state = s.rig.deps.core.state
    const reversed: SimContext = {
      ...s.ctx,
      deps: { ...s.rig.deps, core: { ...s.rig.deps.core, state: { ...state, casesOfReservation: (world, id) => [...state.casesOfReservation(world, id)].reverse() } } },
    }
    expect([s.chosen(), openCaseOf(reversed, DANIEL)?.id]).toEqual([arrivalInfo, arrivalInfo])
    s.at('23:46')
    s.say(access, 'info', 'The backup key box is in the bike room.')
    expect([s.chosen(), openCaseOf(reversed, DANIEL)?.id]).toEqual([access, access])
  })

  it('counts the conversation from before the takeover as the place the guest wrote in', async () => {
    const s = stage()
    s.at('23:30')
    const imported = await s.open()
    s.rig.engine.append([
      {
        actor: system,
        payload: {
          type: 'case.history_imported',
          caseId: imported,
          source: 'channel_manager',
          messages: [{ at: asId<IsoTime>('2026-11-28T08:00:00.000Z'), from: 'guest', text: 'Flight delayed, I will be there around 23:40.', attachments: [] }],
        },
      },
    ])
    s.at('23:40')
    const proactive = await s.open()
    expect(proactive).not.toBe(imported)
    expect(s.chosen()).toBe(imported)
  })
})

describe('a guest calling the guest line', () => {
  it('S02: the call is noted on the case that is in conversation with the guest', async () => {
    const s = stage()
    const { access, arrivalInfo } = await twoCases(s)
    s.at('23:46')
    s.say(access, 'instruction', 'The backup key box is in the bike room on the ground floor.')
    const call = packEvents().find((event) => event.situationId === 'S02' && event.kind === 'phone_call' && event.by === 'guest')
    if (call === undefined) throw new Error('S02 has no guest call')
    s.rig.clock.set(new Date(Date.parse(call.at)))
    expect(await deliverEvent(s.ctx, call)).toEqual({ ok: true, caseIds: [access] })
    const world = s.rig.engine.world()
    expect(world.cases[access]?.notes.some((note) => note.kind === 'external')).toBe(true)
    expect(world.cases[arrivalInfo]?.notes).toHaveLength(0)
  })
})
