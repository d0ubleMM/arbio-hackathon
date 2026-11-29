import { describe, expect, it } from 'vitest'
import { asId, isoTime } from '@core/contracts'
import type { ContractorId, EffectId, ExternalMessageInterpreted, QuestionAnswered, QuestionState, TimeWindow } from '@core/contracts'
import { reconcilerApi } from './index'
import { ARBIO, s01 } from './test-support'

const saturday: TimeWindow = { from: isoTime(new Date('2026-11-28T15:00:00Z')), to: isoTime(new Date('2026-11-28T15:00:00Z')) }
const monday: TimeWindow = { from: isoTime(new Date('2026-11-30T07:00:00Z')), to: isoTime(new Date('2026-11-30T07:00:00Z')) }

function setup(delivered = true) {
  const { log, deps, caseId } = s01({ at: '2026-11-28T10:40:00Z' })
  log.addAll(reconcilerApi.reconcile(log.world, deps))
  const ticket = Object.values(log.world.tickets).find((t) => t.derivedFrom.workRuleId === 'repair_boiler_urgent')!
  const initial = Object.values(log.world.questions).find((q) => q.ticketId === ticket.id && q.subject.kind === 'contractor_cost')!
  const contractorId = asId<ContractorId>(ARBIO.kowalczyk)
  const effectId = asId<EffectId>('test_prebooking')
  const enquiry = { ticketId: ticket.id, contractorId, effectId }
  log.add({ type: 'outbound.requested', effectId, purpose: 'availability_enquiry', channel: 'web',
    to: { kind: 'contractor', contractorId: enquiry.contractorId }, content: { kind: 'text', text: 'Which slots and terms can you offer?' }, relatesTo: { ticketId: ticket.id, caseId } })
  if (delivered) log.add({ type: 'outbound.delivered', effectId })
  const offer = (id = 'quote_one', fee = 18000, raw = `Today at 16:00 for ${fee / 100} EUR call-out plus hours, or Monday at 08:00 at the normal rate.`, replyTo = effectId) => {
    const attributed = { ...enquiry, effectId: replyTo }
    const messageId = asId<ExternalMessageInterpreted['messageId']>(id)
    log.add({ type: 'external.message_received', messageId, availabilityEnquiry: attributed, party: { name: 'Kowalczyk', role: 'technician' }, channel: 'phone', text: raw, relatesTo: { ticketId: ticket.id, caseId }, mediaIds: [] })
    const envelope = log.add({ type: 'external.message_interpreted', messageId, intent: 'availability_offer', availabilityEnquiry: attributed, confidence: 1, requiresDecision: true, summary: 'Two slots.',
      options: [{ window: saturday, cost: { amountMinor: fee, currency: 'EUR' }, note: 'call-out fee plus hours' }, { window: monday, note: 'normal rate' }] })
    const events = reconcilerApi.react(log.world, envelope, deps)
    log.addAll(events)
    return events
  }
  const current = () => Object.values(log.world.questions).filter((q) => q.status === 'open' && q.subject.kind === 'external_contractor').at(-1)!
  const answer = (q: QuestionState, choice: string, extra: Partial<QuestionAnswered> = {}) => {
    const event = log.add({ type: 'question.answered', questionId: q.id, staffId: asId('sophie'), via: 'tap', answerText: choice, understoodAs: choice,
      decision: 'approve', store: { as: 'none', scope: { level: 'case' } }, ...extra })
    const events = reconcilerApi.react(log.world, event, deps)
    log.addAll(events)
    return events.map((e) => e.payload)
  }
  return { log, deps, offer, current, answer, ticket, initial }
}

describe('contractor quote approval', () => {
  it('waits for an actual quote and only dispatches the office-selected visit to the offering contractor', () => {
    const h = setup()
    const first = h.offer()
    expect(first.map((e) => e.payload.type)).toContain('question.withdrawn')
    expect(h.log.world.questions[h.initial.id]?.status).toBe('withdrawn')
    expect(first.some((e) => e.payload.type === 'ticket.dispatch_requested')).toBe(false)
    const question = h.current()
    expect(question.team).toBe('local_ops')
    expect(question.why).toContain('180 EUR call-out plus hours')
    expect(question.options).toEqual(['Sa., 28. Nov., 16:00 · 180,00 EUR · Anfahrtspauschale, zzgl. Arbeitszeit', 'Mo., 30. Nov., 08:00 · Normaltarif'])
    expect(h.answer(h.initial, h.initial.options![0]!)).toEqual([])
    const events = h.answer(question, question.options![1]!)
    expect(events.filter((p) => p.type === 'ticket.dispatch_requested')).toMatchObject([{ contractorId: ARBIO.kowalczyk }])
    expect(h.log.world.tickets[h.ticket.id]?.window).toEqual(monday)
    expect(events.find((p) => p.type === 'outbound.requested')).toMatchObject({ content: { kind: 'job_card', text: expect.stringContaining('Bestätigte Angebotskonditionen: Normaltarif') } })
  })

  it('withdraws superseded prices and never books a different fee from the selected one', () => {
    const h = setup()
    h.offer()
    const old = h.current()
    h.offer('quote_corrected', 22000)
    const corrected = h.current()
    expect(h.answer(old, old.options![0]!)).toEqual([])
    expect(h.answer(corrected, corrected.options![0]!, { amount: { amountMinor: 18000, currency: 'EUR' } }).some((p) => p.type === 'ticket.dispatch_requested')).toBe(false)
    const latest = h.current()
    expect(latest.options?.[0]).toContain('220,00 EUR')
    expect(h.answer(latest, latest.options![0]!).find((p) => p.type === 'outbound.requested')).toMatchObject({ content: { text: expect.stringContaining('220,00 EUR · Anfahrtspauschale, zzgl. Arbeitszeit') } })
    expect(h.log.world.tickets[h.ticket.id]?.window).toEqual(saturday)
  })

  it('keeps the ticket open after a directory preference and a rejected real quote', () => {
    const h = setup()
    expect(h.initial.subject).toMatchObject({ kind: 'contractor_cost', awaitingOffer: true })
    expect(h.answer(h.initial, h.initial.options![0]!).some((p) => p.type === 'ticket.dispatch_requested')).toBe(false)
    expect(reconcilerApi.reconcile(h.log.world, h.deps).some((e) => e.payload.type === 'ticket.dispatch_requested')).toBe(false)
    h.offer()
    const q = h.current()
    h.answer(q, q.options![0]!, { decision: 'reject' })
    expect(reconcilerApi.reconcile(h.log.world, h.deps).some((e) => e.payload.type === 'ticket.dispatch_requested')).toBe(false)
  })

  it('retires the earlier enquiry on retry and leaves a declined quote closed after a late reply', () => {
    const h = setup()
    h.offer('missing', 1800, 'Today at 16:00 for 180 EUR.')
    const incomplete = h.current()
    const staffId = asId<QuestionAnswered['staffId']>('sophie')
    const event = { ...h.log.add({ type: 'question.quote_requested', questionId: incomplete.id, staffId }),
      actor: { kind: 'staff' as const, staffId } }
    const next = reconcilerApi.react(h.log.world, event, h.deps)
    h.log.addAll(next)
    const enquiry = next.find(e => e.payload.type === 'outbound.requested')?.payload
    if (enquiry?.type !== 'outbound.requested') throw Error('Missing replacement enquiry')
    h.log.add({ type: 'outbound.delivered', effectId: enquiry.effectId })
    expect(h.offer('late_prior_enquiry')).toEqual([])
    h.offer('current_enquiry', 18000, undefined, enquiry.effectId)
    const quote = h.current()
    expect(quote.id).not.toBe(incomplete.id)
    h.answer(quote, 'Decline', { decision: 'reject' })
    expect(h.offer('late_after_rejection', 18000, undefined, enquiry.effectId)).toEqual([])
    expect(Object.values(h.log.world.questions).filter(q => q.status === 'open' && q.subject.kind === 'external_contractor')).toEqual([])
  })

  it('records a declined retry and ignores the reply to its enquiry', () => {
    const h = setup()
    h.offer('missing', 1800, 'Today at 16:00 for 180 EUR.')
    const incomplete = h.current()
    const staffId = asId<QuestionAnswered['staffId']>('sophie')
    const event = { ...h.log.add({ type: 'question.quote_requested', questionId: incomplete.id, staffId }),
      actor: { kind: 'staff' as const, staffId } }
    const next = reconcilerApi.react(h.log.world, event, h.deps)
    h.log.addAll(next)
    const enquiry = next.find(e => e.payload.type === 'outbound.requested')?.payload
    if (enquiry?.type !== 'outbound.requested') throw Error('Missing replacement enquiry')
    h.log.add({ type: 'outbound.delivered', effectId: enquiry.effectId })
    expect(h.answer(incomplete, 'Decline', { decision: 'reject' })).toMatchObject([{ type: 'ticket.updated', ticketId: h.ticket.id }])
    expect(h.offer('late_declined_retry', 18000, undefined, enquiry.effectId)).toEqual([])
    expect(reconcilerApi.reconcile(h.log.world, h.deps).filter(e => e.payload.type === 'ticket.dispatch_requested')).toEqual([])
  })

  it('routes a quote above the owner-consent threshold to operations before dispatch', () => {
    const h = setup()
    h.offer('high_quote', 68000)
    const q = h.current()
    const events = h.answer(q, q.options![0]!)
    expect(events.some((e) => e.type === 'ticket.dispatch_requested')).toBe(false)
    expect(events.find((e) => e.type === 'question.asked')).toMatchObject({ team: 'local_ops', kind: 'exception', text: expect.stringContaining('schriftliche Zustimmung') })
  })

  it('shows the actual redacted receipt and cannot approve a price or time missing from the corresponding alternative', () => {
    const h = setup()
    h.offer('wrong_amount', 1800, 'Today at 16:00 for 180 EUR call-out plus hours, or Tuesday at 08:00.')
    const q = h.current()
    // Nothing bookable: no offer to choose from, but still an answer to tap (audit G: every question has options or a proposal).
    expect(q.subject.kind === 'external_contractor' && q.subject.quote?.options).toEqual([])
    expect(q.kind).toBe('exception')
    expect(q.text).toBe('Haustechnik Kowalczyk hat kein buchbares Angebot genannt. Wer holt ein aktuelles Angebot ein?')
    expect(q.options).toEqual(['Ich hole telefonisch ein aktuelles Angebot ein', 'Ich beauftrage einen anderen Betrieb'])
    expect(q.proposal?.answer).toBe('Ich hole telefonisch ein aktuelles Angebot ein')
    expect(q.why).toContain('180 EUR call-out plus hours')
    expect(h.answer(q, '18 EUR').some((p) => p.type === 'ticket.dispatch_requested')).toBe(false)
  })

  it('ignores undelivered enquiries and requires a current explicitly selected option', () => {
    expect(setup(false).offer()).toEqual([])
    const h = setup()
    h.offer()
    expect(h.answer(h.current(), 'Yes').some((p) => p.type === 'ticket.dispatch_requested')).toBe(false)
    const pending = h.current()
    h.deps.clock.set(new Date('2026-11-28T16:00:00Z'))
    expect(h.answer(pending, pending.options![0]!).some((p) => p.type === 'ticket.dispatch_requested')).toBe(false)
    expect(h.current().options).toEqual([pending.options![1]])
  })
})
