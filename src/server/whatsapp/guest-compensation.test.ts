import { asId, type CaseId, type EventEnvelope, type GuestAsk, type GuestMessageReceived, type MessageId, type Money } from '@core/contracts'
import { describe, expect, it } from 'vitest'
import { Harness, S01, openCase } from '../../core/decision/reactions/test-support'
import { visibilityApi } from '../../core/visibility'
import { viewDeps } from '../../core/visibility/test-support'
import { compensationAnswer, compensationOffer } from './guest-compensation'

const caseId = asId<CaseId>('case-whatsapp-compensation')
const ruleId = 'comp_heating_per_night'
const now = '2026-11-28T09:00:00.000Z'
const amount: Money = { amountMinor: 2345, currency: 'EUR' }

function message(id: string, text: string): GuestMessageReceived {
  return { type: 'guest.message_received', caseId, messageId: asId<MessageId>(id), via: 'chat', text, mediaIds: [] }
}

function setup(language = 'de') {
  return new Harness().at(now).given(...openCase({ caseId, ...S01, language, playbookId: 'heating' }),
    message('claim-1', 'I would like a refund.'))
}

function issue(h: Harness, kind: 'discount' | 'voucher' | 'refund' = 'refund') {
  h.given(
    { type: 'compensation.proposed', caseId, ruleId, kind, requested: { ...amount, amountMinor: 9900 }, policy: { outcome: 'allow', ruleIds: [], reasons: [] } },
    { type: 'compensation.decided', caseId, ruleId, approved: true, by: 'policy', amount },
    { type: 'compensation.offered', caseId, ruleId, amount },
  )
  return h
}

function current(h: Harness, events: readonly EventEnvelope[] = h.log) {
  const ask = visibilityApi.guestCase(h.world, caseId, viewDeps()).pendingAsk
  return compensationOffer(ask, h.world.cases[caseId]!, events)
}

describe('WhatsApp compensation', () => {
  it('renders the actual authorized amount and offer kind, in the language of the guest', () => {
    const german = current(issue(setup(), 'discount'))!
    expect(german.prompt).toMatch(/Nachlass von 23,45 €/)
    expect(german.prompt).toContain('ANNEHMEN')
    expect(german.prompt).not.toContain('99')
    expect(german.claim).toBe('claim-1')
    const english = current(issue(setup('en'), 'voucher'))!
    expect(english.prompt).toMatch(/voucher.*€23\.45/)
    expect(english.prompt).toContain('DECLINE')
    expect(german.key).not.toBe(english.key)
  })

  it('accepts only explicit unqualified choices and sends the native web answer through the real reactions once', () => {
    const h = issue(setup('en'))
    const offered = current(h)!
    for (const accepted of ['ja', 'YES!', ' ANNEHMEN ', 'Accept.']) {
      expect(compensationAnswer(offered, accepted, offered.key)).toEqual({ type: 'compensation.answered', caseId, ruleId, accepted: true })
    }
    for (const declined of ['Nein', 'no', 'ABLEHNEN', 'Decline!']) {
      expect(compensationAnswer(offered, declined, offered.key)).toEqual({ type: 'compensation.answered', caseId, ruleId, accepted: false })
    }
    for (const ambiguous of ['yes?', 'works', 'fixed', 'bestätigen', 'Nein, außer für 100 €', 'yes or no', 'accept €99', '']) {
      expect(compensationAnswer(offered, ambiguous, offered.key)).toBeUndefined()
    }
    const effects = h.submit(compensationAnswer(offered, 'ACCEPT', offered.key)!)
    expect(effects.filter(e => e.type === 'verification.requested')).toHaveLength(1)
    expect(effects.find(e => e.type === 'verification.requested')).toMatchObject({ purpose: 'accept_compensation' })
    expect(effects.some(e => e.type === 'system_action.requested' || e.type === 'compensation.decided')).toBe(false)
    expect(h.world.cases[caseId]!.compensation[0]?.status).toBe('accepted')
    expect(compensationAnswer(current(h), 'ACCEPT', offered.key)).toBeUndefined()
  })

  it('declines without requesting verification and never reopens the answered offer', () => {
    const h = issue(setup())
    const offered = current(h)!
    expect(h.submit(compensationAnswer(offered, 'ABLEHNEN', offered.key)!)).toEqual([])
    expect(h.world.cases[caseId]!.compensation[0]?.status).toBe('declined')
    expect(current(h)).toBeUndefined()
  })

  it('distinguishes two concrete offers of the same rule, amount and timestamp, while ordinary chat leaves the key stable', () => {
    const h = issue(setup())
    const first = current(h)!
    h.given(message('ordinary', 'Hello!'))
    expect(current(h)?.key).toBe(first.key)
    h.given({ type: 'compensation.offered', caseId, ruleId, amount })
    const replaced = current(h)!
    expect(replaced.key).not.toBe(first.key)
    expect(compensationAnswer(replaced, 'yes', first.key)).toBeUndefined()
    expect(compensationAnswer(replaced, 'yes', undefined)).toBeUndefined()
    expect(current(h, h.log.slice(0, -1))).toBeUndefined()
    expect(replaced.sourceId).toBe(h.log.at(-1)!.id)
    expect(current(h, h.log.filter(e => e.payload.type !== 'compensation.offered'))).toBeUndefined()
  })

  it('accepts an imported request documented before the offer', () => {
    const h = new Harness().at(now).given(...openCase({ caseId, ...S01, language: 'de', playbookId: 'heating' }))
    h.given({ type: 'case.history_imported', caseId, source: 'channel_manager',
      messages: [{ from: 'guest', at: asId('2026-11-27T18:00:00.000Z'), text: 'I would like a refund.', attachments: [] }] })
    issue(h)
    expect(current(h)?.claim).toBe('history:2026-11-27T18:00:00.000Z')
    expect(current(h, h.log.filter(e => e.payload.type !== 'case.history_imported'))).toBeUndefined()
  })

  it('requires the current request, the correct web-visible ask and matching amount evidence', () => {
    const h = issue(setup())
    const cs = h.world.cases[caseId]!
    const ask: GuestAsk = { kind: 'compensation', ruleId, amount, prompt: '' }
    expect(compensationOffer({ ...ask, amount: { ...amount, amountMinor: 6500 } }, cs, h.log)).toBeUndefined()
    expect(compensationOffer({ ...ask, ruleId: 'another-rule' }, cs, h.log)).toBeUndefined()
    expect(current(h, h.log.filter(e => e.payload.type !== 'guest.message_received'))).toBeUndefined()
    h.given({ type: 'verification.requested', caseId, purpose: 'accept_compensation', effectId: asId('verify'), channel: 'sms' })
    expect(current(h)).toBeUndefined()
    h.given(message('withdraw', 'I do not want a refund.'),
      message('claim-2', 'I would like a refund.'))
    expect(compensationOffer(ask, h.world.cases[caseId]!, h.log)).toBeUndefined()
  })
})
