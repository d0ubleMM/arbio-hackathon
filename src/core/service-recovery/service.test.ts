import { afterEach, describe, expect, it } from 'vitest'
import { asId, isoTime, type GuestMessageReceived, type NewEvent, type VoiceEmotionLabel } from '../contracts'
import { fakeIo, testDeps } from '../../server/engine/test-support'
import { createEngineWithIo } from '../../server/engine/engine'
import { createMainYield } from '../../server/pilot/main-ownership'
import { openPilotStore } from '../../server/pilot/store'
import { react } from '../decision/reactions/react'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SERVICE_VOUCHER } from '../contracts/service-recovery'
import { dueServiceWork } from './service'
import { interpretServiceReply, serviceReplyContext } from './state'
import { canVerifyCompensation, currentCompensationEntry } from '../compensation-request'
import { policyApi } from '../policy'
import { confirmedReplacement, guardIssueOffers } from './guest-offers'
import { offersPaidExtra } from './paid-offers'

const temp: string[] = []
afterEach(() => { for (const path of temp.splice(0)) rmSync(path, { recursive: true, force: true }) })

async function mainCase(fixFirst = true) {
  const { deps, clock } = testDeps()
  deps.policyRules = { ...deps.policyRules, money: { ...deps.policyRules.money, fixFirst } }
  deps.core = { ...deps.core, decision: { ...deps.core.decision, react } }
  const engine = createEngineWithIo(deps, fakeIo())
  await engine.start()
  const stay = deps.directory.listReservations().find(s => s.status === 'in_house')!
  clock.reset(new Date(Date.parse(stay.checkOut) - 12 * 3_600_000))
  const id = await engine.openCase({ reservationId: stay.id, source: 'guest', channel: 'voice', language: 'en' })
  const actor = { kind: 'guest', reservationId: stay.id } as const
  await engine.submit([{ actor: { kind: 'agent', component: 'perception' }, payload: {
    type: 'case.classified', caseId: id, category: 'wifi', playbookId: 'wifi', confidence: 1, model: { provider: 'test', model: 'fixture' },
  } }])
  const turn = (text: string, label?: VoiceEmotionLabel, confidence = 0.97): NewEvent<GuestMessageReceived> => ({ actor, payload: {
    type: 'guest.message_received', caseId: id, messageId: deps.ids.next('message'), via: label ? 'voice' : 'chat', mediaIds: [], text,
    ...(label && { voiceSource: 'call' as const, voiceEmotion: { model: 'local-test', confidence, label } }),
  } })
  const resolve = () => engine.submit([{ actor, payload: { type: 'case.resolved', caseId: id, confirmedBy: 'guest' } }])
  const state = () => engine.world().cases[id]
  return { deps, engine, clock, stay, id, actor, turn, resolve, state }
}

describe('issue service recovery in the main engine', () => {
  it.each(['calm','positive','unknown'] as const)('does not offer a gesture or make-right for %s', async label => {
    const { engine, turn, state } = await mainCase(false)
    await engine.submit([turn('The router light is on.', label)])
    expect(state().serviceRecovery).toBeUndefined()
    expect(state().compensation).toHaveLength(0)
    expect(state().transcript.filter(t => t.from === 'agent')).toHaveLength(0)
  })
  it.each(['positive', 'calm', 'stressed', 'upset', 'unknown'] as const)('prevents paid offers during an issue with %s voice emotion', async label => {
    const { deps, engine, id, turn, state } = await mainCase(false)
    await engine.submit([turn('The router light is on.', label)])
    await engine.submit([{ actor: { kind: 'agent', component: 'decision' }, payload: {
      type: 'agent.message_sent', caseId: id, messageId: deps.ids.next('message'), kind: 'offer', text: 'Would you like to add a late checkout for €20?',
    } }])
    expect(state().transcript.at(-1)?.text).toContain('focus on the issue')
    expect(state().transcript.some(t => /late checkout/i.test(t.text))).toBe(false)
  })
  it('uses confirmed booking remedies while keeping prices and extra acquisitions subject to the guard', async () => {
    const { deps, engine, id, state } = await mainCase()
    const at = isoTime(deps.clock.now())
    const hold = { key: 'double_booking.replacement_held', value: true, at, provenance: 'staff_stated' as const }
    const booked = { key: 'parking.booked', value: true, at, provenance: 'system' as const }
    const failure = { key: 'parking.could_not_use', value: true, at, provenance: 'guest_confirmed' as const }
    const accommodation = { ...state(), category: 'double_booking' as const, facts: { [hold.key]: hold } }
    const parking = { ...state(), category: 'parking' as const, facts: { [booked.key]: booked, [failure.key]: failure } }
    const accommodationRemedy = confirmedReplacement(accommodation)
    const parkingRemedy = confirmedReplacement(parking)
    expect(accommodationRemedy).toBe('accommodation')
    expect(parkingRemedy).toBe('parking')
    expect(confirmedReplacement({ ...accommodation, facts: { [hold.key]: { ...hold, provenance: 'inferred' } } })).toBeUndefined()
    expect(confirmedReplacement({ ...parking, facts: { [failure.key]: failure } })).toBeUndefined()
    const room = 'We can offer the guest a partner hotel room for tonight.'
    const spot = 'Wir können Ihnen gern einen alternativen Stellplatz anbieten.'
    expect(offersPaidExtra(room)).toBe(true)
    expect(offersPaidExtra(room, accommodationRemedy)).toBe(false)
    expect(offersPaidExtra(spot, parkingRemedy)).toBe(false)
    expect(offersPaidExtra('Mit der Rezeption können wir einen anderen Garagenplatz anbieten.', parkingRemedy)).toBe(false)
    expect(offersPaidExtra('We can offer another parking spot for €20.', parkingRemedy)).toBe(true)
    expect(offersPaidExtra('We can offer a hotel room and add a breakfast package.', accommodationRemedy)).toBe(true)
    expect(offersPaidExtra('We can offer a hotel room. It costs €50.', accommodationRemedy)).toBe(true)
    expect(offersPaidExtra('Would you like to book a hotel room?', accommodationRemedy)).toBe(true)
    expect(offersPaidExtra('We can offer another parking space and a luggage storage option.', parkingRemedy)).toBe(true)
    expect(offersPaidExtra('We can offer free extra cleaning tomorrow.')).toBe(false)
    expect(offersPaidExtra('We can offer a free mobile hotspot until the visit.')).toBe(false)
    expect(offersPaidExtra('We can offer free extra cleaning and a breakfast package.')).toBe(true)
    const cleaningOutcome = { key: 'cleanliness.outcome', value: 'quick_clean', at, provenance: 'contractor_reported' as const }
    const cleaning = { category: 'cleanliness' as const, facts: { [cleaningOutcome.key]: cleaningOutcome } }
    expect(confirmedReplacement(cleaning)).toBe('cleaning')
    expect(confirmedReplacement({ ...cleaning, facts: { [cleaningOutcome.key]: { ...cleaningOutcome, provenance: 'inferred' } } })).toBeUndefined()
    const cleaningRemedy = confirmedReplacement(cleaning)
    expect(offersPaidExtra('We can offer extra cleaning tomorrow.', cleaningRemedy)).toBe(false)
    expect(offersPaidExtra('We can offer extra cleaning tomorrow for €25.', cleaningRemedy)).toBe(true)
    expect(offersPaidExtra('We can offer extra cleaning tomorrow and a breakfast package.', cleaningRemedy)).toBe(true)

    const event = { actor: { kind: 'agent', component: 'decision' } as const, payload: {
      type: 'agent.message_sent' as const, caseId: id, messageId: deps.ids.next('message'), kind: 'offer' as const, text: room,
    } }
    const world = { ...engine.world(), cases: { [id]: accommodation } }
    expect(guardIssueOffers(world, [event])).toEqual([event])
    const mixed = { ...event, payload: { ...event.payload, text: room + ' We can offer breakfast as an add-on.' } }
    const [checked] = guardIssueOffers(world, [mixed])
    expect(checked.payload).toMatchObject({ kind: 'status', text: room })
    await engine.stop()
  })
  it('checks a new case, guest plans and reservation-addressed delivery in the same batch', async () => {
    const { deps, engine, stay, id } = await mainCase()
    const world = { ...engine.world(), cases: {} }
    const actor = { kind: 'agent', component: 'decision' } as const
    const events: NewEvent[] = [
      { actor, payload: { type: 'case.opened', caseId: id, reservationId: stay.id, unitId: stay.unitId,
        buildingId: deps.directory.getUnit(stay.unitId)!.buildingId, channel: 'web', language: 'en' } },
      { actor, payload: { type: 'case.classified', caseId: id, playbookId: 'wifi', category: 'wifi',
        confidence: 1, model: { provider: 'test', model: 'fixture' } } },
      { actor, payload: { type: 'plan.proposed', caseId: id, planId: asId('plan'), version: 1,
        understanding: ['Would you like to book an extra night?'], steps: [], asks: [], basedOnFacts: [], findingMediaIds: [] } },
      { actor, payload: { type: 'outbound.requested', to: { kind: 'guest', reservationId: stay.id }, channel: 'whatsapp',
        content: { kind: 'text', text: 'Would you like to book a parking space?' }, relatesTo: {}, effectId: deps.ids.next('effect') } },
    ]
    const guarded = guardIssueOffers(world, events)
    expect(guarded[2].payload.type).toBe('case.handed_over')
    expect(guarded[3].payload).toMatchObject({ content: { text: expect.stringContaining('focus on the issue') } })
    const classified = events[1]
    if (classified.payload.type !== 'case.classified') throw Error('fixture')
    const parking = { ...classified, payload: { ...classified.payload, category: 'parking' } }
    expect(guardIssueOffers(world, [events[0], parking, events[3]])[2]).toEqual(events[3])
    const report: NewEvent = { actor:{kind:'guest', reservationId:stay.id}, payload:{type:'guest.message_received',
      caseId:id, messageId:deps.ids.next('message'), via:'chat', text:'The garage gate is broken.', mediaIds:[]} }
    expect(guardIssueOffers(world, [events[0], parking, report, events[3]])[3]).not.toEqual(events[3])
  })
  it('rejects an acoustic label on a typed turn, from a different booking or without bound audio', async () => {
    const { engine, turn, state } = await mainCase(false)
    const alleged = turn('The display is on.', 'upset')
    await engine.submit([{...alleged, payload: {...alleged.payload, via:'chat'}}])
    await engine.submit([{...alleged, actor:{kind:'guest',reservationId:asId('different-booking')}}])
    await engine.submit([{...alleged, payload: {...alleged.payload, voiceSource:undefined}}])
    expect(state().serviceRecovery).toBeUndefined()
    expect(state().compensation).toHaveLength(0)
  })
  it('requires confident acoustic evidence and grants the configured amount once across retries', async () => {
    const { deps, engine, turn, state } = await mainCase(false)
    await engine.submit([turn('The router light is on.', 'stressed', 0.1)])
    expect(state().compensation).toHaveLength(0)
    await engine.submit([turn('The router light is on.', 'upset')])
    await engine.submit([turn('The router light is still on.', 'stressed')])
    expect(state().transcript.filter(t => t.text.includes('make this right'))).toHaveLength(1)
    expect(state().compensation).toMatchObject([{ ruleId: SERVICE_VOUCHER, amount: deps.policyRules.money.serviceRecoveryVoucher, status: 'offered' }])
  })
  it.each(["Please don't phone me.", 'Do not contact me again.'])(
    'honors an explicit contact refusal even when the voice sounds upset: %s',
    async text => {
      const { engine, turn, state } = await mainCase(false)
      await engine.submit([turn(text, 'upset')])
      expect(state().serviceRecovery).toBeUndefined()
      expect(state().compensation).toEqual([])
      expect(state().questionIds).toEqual([])
      await engine.stop()
    },
  )
  it.each(['offer', 'staff rejection', 'policy rejection'] as const)('records staff delivery and make-right after handover with %s', async outcome => {
    const { deps, engine, id, actor, turn, state } = await mainCase(false)
    const mediaId = deps.ids.next('media')
    const note = turn('The display reads 21.', 'upset')
    await engine.submit([
      { actor, payload: { type: 'guest.media_received', caseId: id, mediaId, origin: 'guest', kind: 'audio',
        mime: 'audio/wav', bytes: 1024, sha256: '0'.repeat(64), capturedLive: true } },
      { ...note, payload: { ...note.payload, voiceSource: undefined, mediaIds: [mediaId] } },
    ])
    expect(state().status).toBe('handed_over')
    expect(state().compensation).toMatchObject([{ status:'approved', ruleId: SERVICE_VOUCHER }])
    const tasks = Object.values(engine.world().questions)
    expect(tasks.filter(q => q.bundleKey === 'service/make-right/' + id)).toHaveLength(1)
    const delivery = tasks.find(q => q.bundleKey === 'service/deliver-voucher/' + id)!
    expect(delivery).toMatchObject({ kind: 'approval', status: 'open' })
    const staffId = asId<import('../contracts').StaffId>('service-staff')
    const answer: NewEvent<import('../contracts').QuestionAnswered> = { actor: { kind: 'staff', staffId }, payload: {
      type: 'question.answered', staffId, questionId: delivery.id, answerText: 'Send voucher offer', understoodAs: 'Send voucher offer',
      via: 'tap', store: { as: 'none', scope: { level: 'case' } },
    } }
    await engine.submit([answer])
    expect(engine.world().questions[delivery.id].status).toBe('open')
    if (outcome === 'policy rejection') deps.policyRules.money.serviceRecoveryVoucher = { currency: 'EUR', amountMinor: 100 }
    const decision = outcome === 'staff rejection' ? 'reject' : 'approve'
    await engine.submit([{ ...answer, payload: { ...answer.payload, decision } }])
    await engine.tick()
    const ledger = engine.eventsOfCase(id)
    if (outcome === 'offer') {
      expect(state().compensation).toMatchObject([{ status: 'offered', ruleId: SERVICE_VOUCHER }])
      expect(ledger.filter(e => e.payload.type === 'compensation.offered')).toHaveLength(1)
    } else {
      expect(state().compensation).toMatchObject([{ status: 'rejected', ruleId: SERVICE_VOUCHER }])
      expect(ledger.filter(e => e.payload.type === 'compensation.offered')).toHaveLength(0)
      expect(ledger.findLast(e => e.payload.type === 'compensation.decided')?.payload).toMatchObject({
        approved: false, by: outcome === 'staff rejection' ? staffId : 'policy',
      })
    }
    expect(Object.values(engine.world().questions)).toHaveLength(tasks.length)
  })
  it('keeps ordinary compensation gated on a claim and caps the acoustic voucher itself', async () => {
    const { deps, engine, stay, clock, turn, state } = await mainCase(false)
    const verdict = (ruleId: string, minor: number) => policyApi.evaluate({ case: state(), world: engine.world(),
      rules: deps.policyRules, now: isoTime(clock.now()), reservation: stay,
      subject: { kind: 'compensation', category: 'wifi', ruleId, amount: { amountMinor: minor, currency: 'EUR' } } }).outcome
    const limit = deps.policyRules.money.serviceRecoveryVoucher!.amountMinor
    expect(offersPaidExtra('Als Wiedergutmachung bieten wir dir einen Gutschein über 5,00 € an.')).toBe(false)
    expect(offersPaidExtra('We would like to offer you a €5.00 voucher to make up for the inconvenience.')).toBe(false)
    expect(verdict(SERVICE_VOUCHER, limit)).toBe('deny')
    expect(canVerifyCompensation(state())).toBe(false)
    await engine.submit([turn('The router light is on.', 'stressed')])
    const entry = state().compensation[0]
    expect(verdict('standard_cash_refund', limit)).toBe('deny')
    expect(verdict(SERVICE_VOUCHER, limit + 1)).toBe('deny')
    expect(currentCompensationEntry(state(), entry)).toBe(true)
    expect(currentCompensationEntry(state(), { ...entry, ruleId: 'standard_cash_refund' })).toBe(false)
    expect(canVerifyCompensation(state())).toBe(true)
  })
  it('asks immediately but waits for the fix-first policy before granting a voucher', async () => {
    const { engine, turn, state, resolve } = await mainCase()
    await engine.submit([turn('The router light is on.', 'stressed')])
    expect(state().serviceRecovery).toBe('asked')
    expect(state().compensation).toHaveLength(0)
    await resolve()
    expect(state().compensation).toMatchObject([{ status: 'offered' }])
    expect(state().status).toBe('resolved')
  })
  it('routes over-limit goodwill to its policy approver before any offer', async () => {
    const { deps, engine, turn, state } = await mainCase(false)
    deps.policyRules.money.autoApproveMaxPerCase = { amountMinor: 0, currency: 'EUR' }
    await engine.submit([turn('The router light is on.', 'upset')])
    expect(state().compensation).toMatchObject([{ status: 'proposed' }])
    expect(Object.values(engine.world().questions)).toMatchObject([{ kind: 'approval', team: deps.policyRules.money.approvalTeam }])
    expect(state().transcript.some(t => /voucher/i.test(t.text))).toBe(false)
  })
  it.each(['approve','reject'] as const)('handles explicit staff decision %s, capped at the configured goodwill amount', async decision => {
    const { deps, engine, turn, state } = await mainCase(false)
    deps.policyRules.money.autoApproveMaxPerCase = { amountMinor: 0, currency: 'EUR' }
    await engine.submit([turn('The router light is on.', 'stressed')])
    const question = Object.values(engine.world().questions).find(q => q.subject.kind === 'compensation')!
    const staffId = asId<import('../contracts').StaffId>('review-team-member')
    await engine.submit([{ actor:{kind:'staff',staffId}, payload:{type:'question.answered',questionId:question.id,staffId,
      via:'text',answerText:'Please clarify',understoodAs:'Please clarify',store:{as:'none',scope:{level:'case'}}} }])
    expect(engine.world().questions[question.id].status).toBe('open')
    await engine.submit([{ actor: { kind: 'staff', staffId }, payload: { type: 'question.answered', questionId: question.id, staffId,
      answerText: decision, understoodAs: decision, via: 'tap', decision, amount: { amountMinor: 50_000, currency: 'EUR' },
      store: { as: 'none', scope: { level: 'case' } },
    } }])
    expect(state().compensation[0]).toMatchObject({ ruleId: SERVICE_VOUCHER, status: decision === 'approve' ? 'offered' : 'rejected',
      amount: deps.policyRules.money.serviceRecoveryVoucher })
  })

})

describe('end-of-stay service follow-up', () => {
  it.each(['rating', 'voice', 'text'] as const)('checks in once and creates an actionable accepted callback after a negative %s response', async mode => {
    const { engine, clock, stay, id, turn, resolve, state } = await mainCase()
    await resolve()
    await engine.tick()
    expect(state().serviceFollowUp?.phase).toBe('scheduled')
    clock.set(new Date(Date.parse(stay.checkOut) - 60 * 60_000))
    await Promise.all([engine.tick(), engine.tick()])
    expect(state().serviceFollowUp?.phase).toBe('awaiting_response')
    expect(state().transcript.filter(t => t.text.startsWith('Checking in'))).toHaveLength(1)
    if (mode === 'rating') {
      await engine.submit([turn('I am satisfied.')])
      expect(state().transcript.at(-1)?.text).toContain('rate our customer service')
      await engine.submit([turn('2/5')])
    } else {
      await engine.submit([mode === 'voice' ? turn('The router light is on.', 'upset') : turn('I am not satisfied.')])
    }
    expect(state().serviceFollowUp?.phase).toBe('callback_offered')
    expect(state().transcript.at(-1)?.text).toContain('as soon as possible')
    await engine.submit([turn('Yes, please!')])
    await engine.tick()
    expect(state().serviceFollowUp?.phase).toBe('callback_requested')
    expect(state().status).toBe('resolved')
    expect(Object.values(engine.world().questions)).toMatchObject([{ caseIds: [id], team: 'guest_comms', urgency: 'now', status: 'open' }])
  })
  it.each(['It is still broken.', "It's not fixed.", 'Nicht behoben.'])(
    'reopens an unsuccessful repair and keeps the callback actionable after %s', async text => {
    const { engine, clock, stay, turn, state, resolve } = await mainCase()
    await resolve()
    clock.set(new Date(stay.checkOut))
    await engine.tick()
    await engine.submit([turn(text)])
    expect(state().status).toBe('waiting_staff')
    expect(state().serviceFollowUp?.phase).toBe('callback_offered')
    await engine.submit([turn('Yes')])
    expect(state().serviceFollowUp?.phase).toBe('callback_offered')
    const chip = turn('Please call me back')
    await engine.submit([{...chip, payload:{...chip.payload, structured:{factKey:'diagnostic.confirmed', value:true}}}])
    expect(state().serviceFollowUp?.phase).toBe('callback_offered')
    await engine.submit([turn('ASAP')])
    expect(state().serviceFollowUp?.phase).toBe('callback_offered')
    await engine.submit([turn('Please call me back')])
    expect(state().serviceFollowUp?.phase).toBe('callback_requested')
    expect(Object.values(engine.world().questions)).toMatchObject([
      { team: 'local_ops', urgency: 'now' }, { team: 'guest_comms', urgency: 'now' },
    ])
  })
  it('reopens a resolved case and alerts operations when an upset voice reply reports a new leak', async () => {
    const {engine, clock, stay, turn, resolve, state} = await mainCase()
    await resolve()
    clock.set(new Date(stay.checkOut))
    await engine.tick()
    await engine.submit([turn('Water is coming through the ceiling.', 'upset')])
    expect(state().status).not.toBe('resolved')
    expect(state().serviceFollowUp?.phase).toBe('callback_offered')
    expect(Object.values(engine.world().questions)).toContainEqual(expect.objectContaining({team:'local_ops', urgency:'now'}))
  })
  it.each(['Nein, danke!', "Please don't phone me."])('preserves a low rating when the guest declines with %s', async reply => {
    const { engine, clock, stay, turn, state, resolve } = await mainCase()
    await resolve()
    clock.set(new Date(stay.checkOut))
    await engine.tick()
    await engine.submit([turn('2 stars')])
    await engine.submit([turn(reply)])
    expect(state().serviceFollowUp).toMatchObject({ phase: 'complete', rating: 2 })
    expect(state().questionIds).toEqual([])
  })
  it('keeps an inconclusive scoped voice reply on the resolved case without reopening a repair', async () => {
    const { engine, clock, stay, turn, state, resolve } = await mainCase()
    await resolve()
    clock.set(new Date(stay.checkOut))
    await engine.tick()
    const initial = state().serviceFollowUp
    const reply = turn('Hmm, let me think.')
    await engine.submit([{ ...reply, payload: { ...reply.payload, via: 'voice', serviceReply: serviceReplyContext(state()) } }])
    expect(state().status).toBe('resolved')
    expect(state().serviceFollowUp).toMatchObject({ ...initial, reply: 'needs_review' })
    expect(state().transcript.at(-1)).toMatchObject({ from: 'guest', text: 'Hmm, let me think.' })
    expect(Object.values(engine.world().questions)).toMatchObject([{ team: 'guest_comms', status: 'open' }])
  })

  it('preserves explicit positive feedback and ratings when the speaker also sounds upset', async () => {
    const { engine, clock, stay, turn, state, resolve } = await mainCase()
    await resolve()
    clock.set(new Date(stay.checkOut))
    await engine.tick()
    await engine.submit([turn('Yes, all good.', 'upset')])
    expect(state().serviceFollowUp?.phase).toBe('awaiting_rating')
    await engine.submit([turn('five stars', 'upset')])
    expect(state().serviceFollowUp).toMatchObject({ phase: 'complete', rating: 5 })
    expect(Object.values(engine.world().questions)).toEqual([])
  })

  it('records a good service rating without opening a callback', async () => {
    const { engine, clock, stay, turn, resolve, state } = await mainCase()
    await resolve()
    clock.set(new Date(stay.checkOut))
    await engine.tick()
    await engine.submit([turn('Nothing is broken, all good!')])
    expect(state().serviceFollowUp?.phase).toBe('awaiting_rating')
    await engine.submit([turn('5 stars')])
    expect(state().serviceFollowUp).toMatchObject({ phase: 'complete', rating: 5 })
    expect(state().questionIds).toEqual([])
  })
  it('persists an explicit opt-out across replay and a later repair for the same stay', async () => {
    const { engine, clock, stay, turn, state, resolve, actor, id } = await mainCase()
    await resolve()
    clock.set(new Date(stay.checkOut))
    await engine.tick()
    await engine.submit([turn('Please do not contact me again.')])
    expect(state()).toMatchObject({ serviceContactWithdrawn: true, serviceFollowUp: { phase: 'complete' } })
    await engine.submit([{ actor, payload: { type: 'case.reopened', caseId: id, reason: 'guest_reported_again' } }])
    await resolve()
    await engine.tick()
    expect(state().serviceFollowUp).toBeUndefined()
    const other = await engine.openCase({ reservationId: stay.id, channel: 'web', language: 'en' })
    await engine.submit([
      { actor: { kind: 'agent', component: 'perception' }, payload: { type: 'case.classified', caseId: other,
        category: 'tap', playbookId: 'tap', confidence: 1, model: { provider: 'test', model: 'fixture' } } },
      { actor, payload: { type: 'case.resolved', caseId: other, confirmedBy: 'guest' } },
    ])
    await engine.tick()
    expect(engine.world().cases[other].serviceFollowUp?.phase).toBe('scheduled')
    expect(engine.eventsOfCase(other).filter(e => e.payload.type === 'agent.message_sent' && e.payload.serviceFollowUp)).toEqual([])
    expect(engine.eventsOfCase(id).filter(e => e.payload.type === 'agent.message_sent' && e.payload.serviceFollowUp?.phase === 'awaiting_response')).toHaveLength(1)
    const replayed = (await import('../state/apply')).replay(engine.eventsOfCase(id))
    expect(replayed.cases[id].serviceContactWithdrawn).toBe(true)
  })

  it.each([
    ['The heating is still broken. Do not contact me again.', true],
    ["The heating is still broken and don't contact me again.", true],
    ["It's still not working, but please don't phone me.", false],
    ["The window still doesn't close. No more messages, please.", true],
  ] as const)('keeps a repair actionable while respecting the contact preference in %s', async (text, withdrawn) => {
    const { engine, clock, stay, turn, state, resolve, id } = await mainCase()
    await resolve()
    clock.set(new Date(stay.checkOut))
    await engine.tick()
    await engine.submit([turn(text)])
    await engine.tick()
    expect(state().status).not.toBe('resolved')
    expect(Boolean(state().serviceContactWithdrawn)).toBe(withdrawn)
    expect(Object.values(engine.world().questions)).toMatchObject([{ team: 'local_ops', urgency: 'now', status: 'open' }])
    expect(engine.eventsOfCase(id).some(e => e.payload.type === 'agent.message_sent' &&
      e.payload.serviceFollowUp?.phase === 'callback_offered')).toBe(false)
    expect(state().transcript.some(t => t.from === 'guest' && t.text === text)).toBe(true)
  })

  it.each([
    'Why did you never contact me?',
    'You never text me back.',
    'You ignore me and never contact me.',
    'You promise updates but never contact me.',
    "You ignore my calls and don't text me.",
    "You ignore my calls and don't contact me anymore.",
    'Sie versprechen Neuigkeiten und kontaktieren mich nicht mehr.',
  ])('retains a factual complaint without treating it as withdrawal: %s', async text => {
    expect(interpretServiceReply('awaiting_response', { text })).toBeUndefined()
    const { engine, clock, stay, turn, state, resolve } = await mainCase()
    await resolve()
    clock.set(new Date(stay.checkOut))
    await engine.tick()
    const reply = turn(text)
    await engine.submit([{ ...reply, payload: { ...reply.payload, via: 'voice', serviceReply: serviceReplyContext(state()) } }])
    expect(state().serviceContactWithdrawn).toBeUndefined()
    expect(state().serviceFollowUp?.reply).toBe('needs_review')
    expect(Object.values(engine.world().questions)).toMatchObject([{ team: 'guest_comms', status: 'open' }])
  })

  it.each(['Do not contact me.', 'Please stop.', 'Stop messaging me.', 'No more messages.', 'Bitte kontaktieren Sie mich nicht mehr.'])(
    'retains %s as an opt-out before a checkout prompt is sent', async text => {
      const { engine, clock, stay, turn, state, resolve, id } = await mainCase()
      await resolve()
      expect(state().serviceFollowUp?.phase).toBe('scheduled')
      await engine.submit([turn(text)])
      clock.set(new Date(stay.checkOut))
      await engine.tick()
      expect(state()).toMatchObject({ serviceContactWithdrawn: true, status: 'resolved' })
      expect(engine.eventsOfCase(id).some(e => e.payload.type === 'agent.message_sent' && e.payload.serviceFollowUp)).toBe(false)
    },
  )

  it('keeps a spoken low rating even when the guest opts out in the same reply', async () => {
    const { engine, clock, stay, turn, state, resolve } = await mainCase()
    await resolve()
    clock.set(new Date(stay.checkOut))
    await engine.tick()
    await engine.submit([turn('I’m satisfied.')])
    const words = turn('Two stars. Please stop messaging me.')
    await engine.submit([{ ...words, payload: { ...words.payload, via: 'voice', serviceReply: serviceReplyContext(state()) } }])
    expect(state()).toMatchObject({ serviceContactWithdrawn: true, serviceFollowUp: { phase: 'complete', rating: 2 } })
    expect(Object.values(engine.world().questions)).toEqual([])
  })

  it('rechecks checkout changes and suppresses outreach after reopening', async () => {
    const { engine, clock, stay, resolve, state, id, actor } = await mainCase()
    await resolve()
    await engine.submit([{ actor, payload: { type: 'stay.changed', reservationId: stay.id, change: 'check_out_moved',
      checkOut: isoTime(new Date(Date.parse(stay.checkOut) + 24 * 3_600_000)) } }])
    clock.set(new Date(stay.checkOut))
    await engine.tick()
    expect(state().serviceFollowUp?.phase).toBe('scheduled')
    await engine.submit([{ actor, payload: { type: 'case.reopened', caseId: id, reason: 'guest_reported_again' } }])
    clock.set(new Date(Date.parse(stay.checkOut) + 24 * 3_600_000))
    await engine.tick()
    expect(state().serviceFollowUp).toBeUndefined()
  })
  it('holds a checkout outreach on opt-out and after a booking is reassigned', async () => {
    const { deps, engine, stay, clock, resolve } = await mainCase()
    await resolve()
    clock.set(new Date(stay.checkOut))
    const due = (record: typeof stay) => dueServiceWork(engine.world(), { ...deps, directory: { getReservation: () => record } })
    expect(due(stay)).toHaveLength(1)
    expect(due({ ...stay, serviceContactAllowed: false })).toEqual([])
    expect(due({ ...stay, guestId: asId('replacement-guest') })).toEqual([])
  })
  it('creates a new urgent task when a previous accepted callback has been closed', async () => {
    const { engine, clock, stay, id, actor, turn, resolve } = await mainCase()
    await resolve()
    clock.set(new Date(stay.checkOut))
    await engine.tick()
    await engine.submit([turn('not satisfied')])
    await engine.submit([turn('yes')])
    const previous = Object.values(engine.world().questions).find(q => q.team === 'guest_comms')!
    const staffId = asId<import('../contracts').StaffId>('reviewer')
    const beforeAnswer = engine.world().cases[id].transcript
    await engine.submit([{ actor: {kind: 'staff', staffId}, payload: { type: 'question.answered', questionId: previous.id,
      staffId, answerText: 'Called guest', understoodAs: 'Called guest', via: 'text', store: { as: 'none', scope: {level: 'case'} } } }])
    expect(engine.world().cases[id].transcript).toEqual(beforeAnswer)
    await engine.submit([{actor, payload: {type:'case.reopened', caseId:id, reason:'guest_reported_again'}}])
    await resolve()
    await engine.submit([turn('not satisfied')])
    await engine.submit([turn('yes')])
    const open = Object.values(engine.world().questions).filter(q => q.status === 'open' && q.bundleKey === previous.bundleKey)
    expect(open).toHaveLength(1)
    expect(open[0].id).not.toBe(previous.id)
  })
  it('transfers an open callback offer to the office and rejects writes from the retired Pilot conversation', async () => {
    const { deps, engine, clock, stay, id, turn, resolve } = await mainCase(false)
    const pilot = openPilotStore(':memory:', { clock })
    try {
      pilot.configureServiceRecovery({ directory: deps.directory, policyRules: deps.policyRules })
      const pilotId = await pilot.openCase({reservationId:stay.id, unitId:stay.unitId,
        buildingId:deps.directory.getUnit(stay.unitId)!.buildingId, language:'en'})
      const actor = {kind:'guest', reservationId:stay.id} as const
      await pilot.engine.submit([{actor, payload:{type:'case.classified', caseId:pilotId, playbookId:'wifi', category:'wifi',
        confidence:1, model:{provider:'test',model:'demo'}}}, {actor,payload:{type:'case.resolved',caseId:pilotId,confirmedBy:'guest'}}])
      clock.set(new Date(stay.checkOut))
      await pilot.tickServiceRecovery()
      const send = (words: string) => pilot.engine.submit([{actor,payload:{type:'guest.message_received',
        caseId:pilotId, messageId:deps.ids.next('message'), text:words, via:'chat', mediaIds:[]}}])
      await send('not satisfied')
      expect(pilot.engine.world().cases[pilotId].serviceFollowUp?.phase).toBe('callback_offered')
      const ownership = createMainYield(pilot, () => id)
      await ownership.refresh()
      await ownership.refresh()
      await expect(send('yes')).rejects.toThrow()
      const pilotQuestions = Object.values(pilot.engine.world().questions)
      expect(pilotQuestions.filter(q => q.bundleKey.startsWith('service/transfer/'))).toHaveLength(1)
      expect(pilotQuestions.filter(q => q.bundleKey.startsWith('service/callback/'))).toHaveLength(0)
      await engine.submit([turn('The display reads 21.', 'stressed')])
      await resolve()
      await engine.submit([turn('not satisfied')])
      await engine.submit([turn('please call me back')])
      expect(Object.values(engine.world().questions).filter(q => q.bundleKey.startsWith('service/callback/'))).toHaveLength(1)
      expect(engine.world().cases[id].compensation).toHaveLength(1)
      expect(pilot.engine.world().cases[pilotId].compensation).toHaveLength(0)
    } finally { pilot.close() }
  })
  it('holds a pending Pilot voucher after main ownership changes, including a late staff approval', async () => {
    const { deps, stay, clock, id } = await mainCase(false)
    const pilot = openPilotStore(':memory:', {clock})
    try {
      const rules = {...deps.policyRules, money:{...deps.policyRules.money, autoApproveMaxPerCase:{amountMinor:0,currency:'EUR' as const}}}
      pilot.configureServiceRecovery({ directory:deps.directory, policyRules:rules })
      const caseId = await pilot.openCase({reservationId:stay.id, unitId:stay.unitId, buildingId:deps.directory.getUnit(stay.unitId)!.buildingId, language:'en'})
      const guest = {kind:'guest', reservationId:stay.id} as const
      await pilot.engine.submit([
        {actor:guest, payload:{type:'case.classified',caseId,category:'wifi',playbookId:'wifi',confidence:1,model:{provider:'test',model:'fixture'}}},
        {actor:guest, payload:{type:'guest.message_received',caseId,messageId:deps.ids.next('message'),text:'The display is on.',via:'voice',
          mediaIds:[],voiceSource:'call',voiceEmotion:{model:'local-test',label:'upset',confidence:0.95}}},
      ])
      const question = Object.values(pilot.engine.world().questions).find(q => q.subject.kind === 'compensation')!
      expect(question.bundleKey).toBe('service/voucher/' + caseId)
      await createMainYield(pilot, () => id).refresh()
      const staffId = asId<import('../contracts').StaffId>('operator')
      await expect(pilot.engine.submit([{actor:{kind:'staff',staffId},payload:{type:'question.answered',staffId,
        questionId:question.id, decision:'approve', via:'tap', answerText:'Approve', understoodAs:'Approve',store:{as:'none',scope:{level:'case'}}}}])).rejects.toMatchObject({ status:409 })
      await pilot.tickServiceRecovery()
      expect(pilot.engine.eventsOfCase(caseId).filter(e => ['compensation.decided','compensation.offered'].includes(e.payload.type))).toEqual([])
    } finally { pilot.close() }
  })
  it('restores a pending check-in on pilot restart, and processes replies transactionally', async () => {
    const { deps, clock, stay } = await mainCase()
    const dir = mkdtempSync(join(tmpdir(), 'arbio-service-'))
    temp.push(dir)
    const file = join(dir, 'events.sqlite')
    let store = openPilotStore(file, { clock })
    const configuration = { directory: deps.directory, policyRules: deps.policyRules }
    try {
      store.configureServiceRecovery(configuration)
      const id = await store.openCase({ reservationId: stay.id, unitId: stay.unitId, buildingId: deps.directory.getUnit(stay.unitId)!.buildingId, language: 'en' })
      const actor = { kind: 'guest', reservationId: stay.id } as const
      await store.engine.submit([
        { actor, payload: { type: 'case.classified', caseId: id, playbookId: 'wifi', category: 'wifi', confidence: 1, model: { provider: 'local', model: 'fixture' } } },
        { actor, payload: { type: 'case.resolved', caseId: id, confirmedBy: 'guest' } },
      ])
      store.close()
      store = openPilotStore(file, { clock })
      store.configureServiceRecovery(configuration)
      clock.set(new Date(stay.checkOut))
      await Promise.all([store.tickServiceRecovery(), store.tickServiceRecovery()])
      expect(store.engine.world().cases[id].serviceFollowUp?.phase).toBe('awaiting_response')
      const turn = (text: string): NewEvent => ({ actor, payload: { type: 'guest.message_received', caseId: id, messageId: asId('turn-' + text), text, via: 'chat', mediaIds: [] } })
      await store.transact(() => [turn('not satisfied')], 'service/feedback')
      await store.transact(() => [turn('yes')], 'service/accept')
      await store.transact(() => [turn('yes')], 'service/accept')
      expect(Object.values(store.engine.world().questions)).toMatchObject([{ status: 'open', caseIds: [id] }])
    } finally { store.close() }
  })
})
