import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { CaseId, MediaId, StaffId } from '@core/contracts'
import { Harness, S01, S02, fact, messagesOf, ofType, openCase } from './test-support'

const ANNA = asId<CaseId>('case_s01')
const DANIEL = asId<CaseId>('case_s02')

/** S01 at 10:00: Loft 31, Vaillant ecoTEC shows F.28 again after one reset, a two-year-old, 15 degrees. */
function s01(): Harness {
  return new Harness().given(
    ...openCase({ caseId: ANNA, ...S01, language: 'en', playbookId: 'heating' }, [
      fact('heating.status', 'all_cold'),
      fact('heating.scope', 'unit', 'system'),
      fact('heating.boiler_display', 'error_code'),
      fact('heating.error_code', 'F.28'),
      fact('heating.reset_tried_today', true),
      fact('heating.restored', false),
      fact('household.small_child', true),
    ]),
    { type: 'guest.message_received', caseId: ANNA, messageId: asId('m1'), text: 'Still F.28 and very cold.', via: 'chat', mediaIds: [] },
  )
}

describe('handover', () => {
  it('keeps emergency guidance first when perceived distress accompanies a gas-or-fire classification', () => {
    const h = new Harness().given(...openCase({ caseId: ANNA, ...S01, language: 'de', playbookId: 'gas_or_fire' }))
    const produced = h.submit({ type: 'facts.asserted', caseId: ANNA, assertions: [], source: 'perception', tone: 'distressed' })
    expect(messagesOf(produced)).toMatchObject([{ kind: 'safety', text: expect.stringContaining('112') }])
    expect(ofType(produced, 'case.handed_over')[0]?.reason).toBe('safety')
  })

  it('reopens a closed case for a new emergency and places safety guidance first', () => {
    const h = s01().given({ type: 'case.resolved', caseId: ANNA, confirmedBy: 'guest' })
    const produced = h.submit({ type: 'guest.message_received', caseId: ANNA, messageId: asId('new-emergency'), text: 'es brennt in der wohnung', via: 'chat', mediaIds: [] })
    expect(messagesOf(produced)).toMatchObject([{ kind: 'safety', text: expect.stringContaining('112') }])
    expect(h.world.cases[ANNA]).toMatchObject({ status: 'handed_over', handover: { reason: 'safety' } })
  })

  it('S01: human.requested hands the case over once, with an internal summary and a holding message that says until when', () => {
    const h = s01()
    const produced = h.submit({ type: 'human.requested', caseId: ANNA })

    const [handover] = ofType(produced, 'case.handed_over')
    expect(handover?.reason).toBe('guest_requested')
    expect(handover?.summary.join('\n')).toContain('Topic: Heating')
    expect(handover?.summary.join('\n')).toContain('heating.error_code="F.28"')
    expect(handover?.summary.join('\n')).not.toMatch(/Anna|Zieli/)

    const [holding] = messagesOf(produced)
    expect(holding?.kind).toBe('holding')
    // 10:00 in Berlin, office hours: a colleague within 15 minutes.
    expect(holding?.text).toContain('by 10:15')
    expect(h.world.cases[ANNA]?.status).toBe('handed_over')

    expect(h.submit({ type: 'human.requested', caseId: ANNA })).toEqual([])
  })

  it('S01: a perceived wish for a person hands over as guest_requested, distress as guest_distress, each only once', () => {
    const wish = s01()
    const first = wish.submit({ type: 'facts.asserted', caseId: ANNA, assertions: [], source: 'perception', wantsHuman: true })
    expect(ofType(first, 'case.handed_over')[0]?.reason).toBe('guest_requested')
    expect(wish.submit({ type: 'facts.asserted', caseId: ANNA, assertions: [], source: 'perception', tone: 'distressed' })).toEqual([])

    const distress = s01()
    const produced = distress.submit({ type: 'facts.asserted', caseId: ANNA, assertions: [], source: 'perception', tone: 'distressed' })
    expect(ofType(produced, 'case.handed_over')[0]?.reason).toBe('guest_distress')
    expect(messagesOf(produced)[0]?.text).toMatch(/^I am sorry this is so stressful/)
  })

  it('S01: an ordinary fact update is silent', () => {
    const h = s01()
    expect(h.submit({ type: 'facts.asserted', caseId: ANNA, assertions: [fact('heating.room_temperature_c', 15)], source: 'perception', tone: 'frustrated' })).toEqual([])
  })

  it('S02: at 23:58 in Berlin the night phone answers, and the guest is told the time', () => {
    const h = new Harness()
      .at('2026-11-28T22:58:00.000Z')
      .given(...openCase({ caseId: DANIEL, ...S02, language: 'en', playbookId: 'access' }))
    const produced = h.submit({ type: 'human.requested', caseId: DANIEL })
    expect(messagesOf(produced)[0]?.text).toContain('by 00:30 tomorrow')
  })

  it('S01: a level 2 signal hands over (repeat_contact); a level 1 signal is left to the agent', () => {
    const h = s01()
    expect(h.submit({ type: 'signal.raised', caseId: ANNA, signal: 'repeat_contact', level: 1, evidence: '3 contacts' })).toEqual([])
    const produced = h.submit({ type: 'signal.raised', caseId: ANNA, signal: 'repeat_contact', level: 2, evidence: '5 contacts' })
    expect(ofType(produced, 'case.handed_over')[0]?.reason).toBe('repeat_contact')
    expect(messagesOf(produced)[0]?.text).toMatch(/taking so long.*by 10:15/)
  })

  it('S01: a negative-tone signal at level 2 hands over as guest_distress', () => {
    const produced = s01().submit({ type: 'signal.raised', caseId: ANNA, signal: 'negative_tone', level: 2, evidence: 'tone' })
    expect(ofType(produced, 'case.handed_over')[0]?.reason).toBe('guest_distress')
  })

  it('S01: an accepted offer of a person hands over; a declined one does not', () => {
    const declined = s01().given({ type: 'human.offered', caseId: ANNA, reason: 'agent_choice' })
    expect(declined.submit({ type: 'human.offer_answered', caseId: ANNA, accepted: false })).toEqual([])

    const accepted = s01().given({ type: 'human.offered', caseId: ANNA, reason: 'agent_choice' })
    const produced = accepted.submit({ type: 'human.offer_answered', caseId: ANNA, accepted: true })
    expect(ofType(produced, 'case.handed_over')[0]?.reason).toBe('guest_requested')
  })

  it('S01: suspicious media goes to a person, worded neutrally for the guest', () => {
    const media = asId<MediaId>('media_boiler')
    const h = s01().given({
      type: 'guest.media_received',
      caseId: ANNA,
      mediaId: media,
      kind: 'photo',
      origin: 'guest',
      mime: 'image/jpeg',
      bytes: 1000,
      sha256: 'a'.repeat(64),
      capturedLive: false,
    })
    const produced = h.submit({
      type: 'media.analyzed',
      caseId: ANNA,
      mediaId: media,
      purpose: 'device_error',
      verdict: 'suspicious',
      sameRoom: false,
      findings: [],
      comparedWith: [],
      openPoints: [],
      model: { provider: 'mock', model: 'rules' },
    })
    expect(ofType(produced, 'case.handed_over')[0]?.reason).toBe('media_suspicious')
    const text = messagesOf(produced)[0]?.text ?? ''
    expect(text).toMatch(/look at your request personally/)
    expect(text).not.toMatch(/suspicious|fake|fraud|picture/i)
  })

  it('S01: an unclear or normal analysis is not a handover', () => {
    const produced = s01().submit({
      type: 'media.analyzed',
      caseId: ANNA,
      mediaId: asId<MediaId>('media_x'),
      purpose: 'device_error',
      verdict: 'unclear',
      sameRoom: null,
      findings: [],
      comparedWith: [],
      openPoints: ['display not readable'],
      model: { provider: 'mock', model: 'rules' },
    })
    expect(produced).toEqual([])
  })

  it('S01: a case a colleague has taken over, or a resolved one, is not handed over again', () => {
    const taken = s01().given({ type: 'case.taken_over', caseId: ANNA, staffId: asId<StaffId>('80204b2637f39f058f9823c3') })
    expect(taken.submit({ type: 'human.requested', caseId: ANNA })).toEqual([])
    const resolved = s01().given({ type: 'case.resolved', caseId: ANNA, confirmedBy: 'guest' })
    expect(resolved.submit({ type: 'signal.raised', caseId: ANNA, signal: 'repeat_contact', level: 2, evidence: 'x' })).toEqual([])
  })
})

describe('the case itself', () => {
  it('S01: a guest message on a resolved case reopens it (guest_reported_again), once', () => {
    const h = s01().given({ type: 'case.resolved', caseId: ANNA, confirmedBy: 'guest' })
    const produced = h.submit({ type: 'guest.message_received', caseId: ANNA, messageId: asId('m2'), text: 'F.28 is back again.', via: 'chat', mediaIds: [] })
    expect(produced).toEqual([{ type: 'case.reopened', caseId: ANNA, reason: 'guest_reported_again' }])
    expect(h.world.cases[ANNA]?.status).toBe('open')
    expect(h.submit({ type: 'guest.message_received', caseId: ANNA, messageId: asId('m3'), text: 'Hello?', via: 'chat', mediaIds: [] })).toEqual([])
  })

  it('S01: "it still does not work" gets an apology; "it works" is silent', () => {
    const h = s01()
    expect(h.submit({ type: 'resolution.reported', caseId: ANNA, worked: true })).toEqual([])
    const [apology] = messagesOf(h.submit({ type: 'resolution.reported', caseId: ANNA, worked: false }))
    expect(apology?.kind).toBe('status')
    expect(apology?.text).toMatch(/^I am sorry that it still does not work/)
  })
})
