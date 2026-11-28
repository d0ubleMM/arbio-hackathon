import { describe, expect, it } from 'vitest'
import type { CaseId, EventPayload, GuestAsk } from '@core/contracts'
import { visibilityApi } from './index'
import { AGENT, S01, S05, Story, at, fixedClock, guestActor, viewDeps } from './test-support'

/**
 * S01 again, with everything the guest could be asked open at the same time. The pending ask is the one with
 * the highest priority; settling it reveals the next one.
 */

function base(): { story: Story; caseId: CaseId } {
  const story = new Story()
  const caseId = story.openCase(S01, '2026-11-28T09:00:00.000Z', { history: false })
  story.add('2026-11-28T09:01:00.000Z', { type: 'case.classified', caseId, playbookId: 'heating', category: 'heating', confidence: 0.9, model: { provider: 'mock', model: 'rules' } })
  return { story, caseId }
}

const kindOf = (story: Story, caseId: CaseId): GuestAsk['kind'] | undefined =>
  visibilityApi.guestCase(story.world(), caseId, viewDeps(fixedClock('2026-11-28T10:00:00.000Z'))).pendingAsk?.kind

describe('pending ask priority (S01)', () => {
  it('S01: verification > plan > compensation > human > live session > self-help > resolution > open question', () => {
    const { story, caseId } = base()
    story.add('2026-11-28T09:06:00.000Z', { type: 'guest.message_received', caseId, messageId: story.ids.next('message'), text: 'I want a refund for last night.', via: 'chat', mediaIds: [] }, guestActor(S01))
    const plan = story.ids.next('plan')
    const t = (minute: number) => `2026-11-28T09:${String(10 + minute).padStart(2, '0')}:00.000Z`
    const open: EventPayload[] = [
      { type: 'agent.message_sent', caseId, messageId: story.ids.next('message'), kind: 'question', text: 'What does the display on the boiler show at the moment?', relatesTo: { factKey: 'heating.boiler_display' } },
      { type: 'resolution.check_sent', caseId, ticketIds: [] },
      { type: 'self_help.attempted', caseId, stepId: 'reset_boiler_once', attempt: 1, via: 'chat' },
      { type: 'live.session_offered', caseId, reason: 'media_unclear', openPoints: ['Is the display readable?'] },
      { type: 'human.offered', caseId, reason: 'agent_choice' },
      { type: 'compensation.offered', caseId, ruleId: 'comp_heating_partial', amount: { amountMinor: 3000, currency: 'EUR' } },
      { type: 'plan.proposed', caseId, planId: plan, version: 1, understanding: [], steps: [], asks: [], basedOnFacts: [], findingMediaIds: [] },
      { type: 'verification.requested', caseId, purpose: 'entry_consent', channel: 'sms', effectId: story.ids.next('effect') },
    ]
    open.forEach((payload, i) => story.add(t(i), payload, AGENT))
    const settle: [GuestAsk['kind'], EventPayload][] = [
      ['verification', { type: 'verification.completed', caseId, purpose: 'entry_consent', ok: true, attempts: 1 }],
      ['plan', { type: 'plan.confirmed', caseId, planId: plan, version: 1, answers: {} }],
      ['compensation', { type: 'compensation.answered', caseId, ruleId: 'comp_heating_partial', accepted: true }],
      ['human_offer', { type: 'human.offer_answered', caseId, accepted: false }],
      ['live_session', { type: 'live.session_started', caseId, sessionId: 'live_1' }],
      ['self_help_result', { type: 'self_help.result', caseId, stepId: 'reset_boiler_once', worked: false, via: 'guest_report' }],
      ['resolution', { type: 'resolution.reported', caseId, worked: false }],
    ]
    let minute = 30
    for (const [expected, payload] of settle) {
      expect(kindOf(story, caseId)).toBe(expected)
      story.add(`2026-11-28T09:${minute}:00.000Z`, payload, guestActor(S01))
      minute += 1
    }
    // Last comes the plain question, until the guest writes an answer.
    expect(kindOf(story, caseId)).toBe('answer')
    story.add('2026-11-28T09:45:00.000Z', { type: 'guest.message_received', caseId, messageId: story.ids.next('message'), text: 'It shows F.28', via: 'chat', mediaIds: [] }, guestActor(S01))
    expect(kindOf(story, caseId)).toBeUndefined()
  })

  it('S01: a question about an enum fact offers the fact spec option labels', () => {
    const { story, caseId } = base()
    story.add('2026-11-28T09:05:00.000Z', { type: 'agent.message_sent', caseId, messageId: story.ids.next('message'), kind: 'question', text: 'What does the display on the boiler show at the moment?', relatesTo: { factKey: 'heating.boiler_display' } }, AGENT)
    const ask = visibilityApi.guestCase(story.world(), caseId, viewDeps()).pendingAsk
    expect(ask).toEqual({
      kind: 'answer',
      factKey: 'heating.boiler_display',
      question: 'What does the display on the boiler show at the moment?',
      options: [
        { id: 'error_code', label: 'shows an error' },
        { id: 'dark', label: 'completely dark' },
        { id: 'normal', label: 'no error' },
      ],
    })
  })

  it('S01: once the fact is known, the question is no longer pending', () => {
    const { story, caseId } = base()
    story.add('2026-11-28T09:05:00.000Z', { type: 'agent.message_sent', caseId, messageId: story.ids.next('message'), kind: 'question', text: 'Is the heating working?', relatesTo: { factKey: 'heating.restored' } }, AGENT)
    expect(visibilityApi.guestCase(story.world(), caseId, viewDeps()).pendingAsk).toMatchObject({ kind: 'answer', options: [{ id: 'true', label: 'Yes' }, { id: 'false', label: 'No' }] })
    story.add('2026-11-28T09:06:00.000Z', { type: 'facts.asserted', caseId, source: 'guest_answer', assertions: [{ key: 'heating.restored', value: false, provenance: 'guest_confirmed', at: at('2026-11-28T09:06:00.000Z') }] })
    expect(visibilityApi.guestCase(story.world(), caseId, viewDeps()).pendingAsk).toBeUndefined()
  })

  it('S01: a requested photo is pending until the guest sends one, with the policy video limit', () => {
    const { story, caseId } = base()
    story.add('2026-11-28T09:05:00.000Z', { type: 'agent.message_sent', caseId, messageId: story.ids.next('message'), kind: 'instruction', text: 'Please send a photo of the boiler display.', relatesTo: { mediaPurpose: 'device_error' } }, AGENT)
    expect(visibilityApi.guestCase(story.world(), caseId, viewDeps()).pendingAsk).toEqual({ kind: 'media', purpose: 'device_error', prompt: 'Please send a photo of the boiler display.', maxVideoSeconds: 45 })
    story.add('2026-11-28T09:06:00.000Z', { type: 'guest.media_received', caseId, mediaId: story.ids.next('media'), kind: 'photo', origin: 'guest', mime: 'image/jpeg', bytes: 1, sha256: 'x', capturedLive: false }, guestActor(S01))
    expect(visibilityApi.guestCase(story.world(), caseId, viewDeps()).pendingAsk).toBeUndefined()
  })

  it('S01: the self-help question names what success looks like, from the playbook', () => {
    const { story, caseId } = base()
    story.add('2026-11-28T09:05:00.000Z', { type: 'self_help.attempted', caseId, stepId: 'reset_boiler_once', attempt: 1, via: 'chat' }, AGENT)
    expect(visibilityApi.guestCase(story.world(), caseId, viewDeps()).pendingAsk).toEqual({
      kind: 'self_help_result',
      stepId: 'reset_boiler_once',
      question: 'Did it work? This is how you can tell: The error disappears from the display and after about 30 minutes the radiators are warm and stay warm.',
    })
  })

  it('S05: a German guest gets the verification prompt in German', () => {
    const story = new Story()
    const caseId = story.openCase(S05, '2026-11-28T08:00:00.000Z', { history: false })
    story.add('2026-11-28T08:05:00.000Z', { type: 'verification.requested', caseId, purpose: 'reveal_access_secret', channel: 'sms', effectId: story.ids.next('effect') }, AGENT)
    const view = visibilityApi.guestCase(story.world(), caseId, viewDeps())
    expect(view.pendingAsk).toMatchObject({ kind: 'verification', purpose: 'reveal_access_secret' })
    expect(view.pendingAsk?.kind === 'verification' ? view.pendingAsk.prompt : '').toMatch(/^Damit wir dir den Zugangscode/)
    expect(view.headline).toBe('Bitte bestätige kurz mit dem Code, den wir dir geschickt haben.')
  })

  it('a safety note comes from the playbook of an emergency (water leak)', () => {
    const story = new Story()
    const caseId = story.openCase(S05, '2026-11-28T08:00:00.000Z', { history: false })
    story.add('2026-11-28T08:01:00.000Z', { type: 'case.classified', caseId, playbookId: 'water_leak', category: 'water_leak', confidence: 0.9, model: { provider: 'mock', model: 'rules' } })
    const view = visibilityApi.guestCase(story.world(), caseId, viewDeps())
    expect(view.safetyNote).toBeTruthy()
    expect(view.canStartLiveSession).toBe(true)
  })
})
