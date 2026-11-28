import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { MessageId } from '@core/contracts'
import { visibilityApi } from './index'
import { S01_TICKET_CHANGE_REASON, S01_TICKET_TITLE, s01Until } from './s01-story'
import { AGENT, LENA, S01, S02, TOMAS, Story, fixedClock, guestActor, viewDeps } from './test-support'

/**
 * S01 with everything internal piled on: a back-office question about the weekend surcharge, a compensation
 * that needs approval, a policy verdict, a handover, an owner's e-mail, a security flag, a signal, stored
 * knowledge, a colleague's live reply and a second guest's case in the next building. The guest view, and the
 * guest home, must carry none of the internal strings.
 */

const POLICY_REASON = 'Above the per-case limit of Guest Communication: Guest Experience approves'
const RATIONALE = 'Guest threatens a review; keep amount unchanged and escalate'
const HANDOVER_SUMMARY = 'Second F.28 in 17 days; owner wants a call above 300 EUR'
const QUESTION_TEXT = 'Kowalczyk offers today 16:00 with 180 EUR call-out or Monday 08:00. Approve the weekend visit?'
const OWNER_MAIL = 'Abwesenheitsnotiz: bis Montag, 30. November nicht im Büro'
const SIGNAL_EVIDENCE = 'three guest contacts within two hours'
const KNOWLEDGE_NOTE = 'Boiler offer 4,380 EUR from 26 Nov still open'

function richStory(): { story: Story; caseId: ReturnType<typeof s01Until>['ids']['caseId'] } {
  const { story, ids } = s01Until('scheduled')
  const caseId = ids.caseId
  story.add('2026-11-28T09:20:00.000Z', {
    type: 'question.asked',
    questionId: story.ids.next('question'),
    caseIds: [caseId],
    ticketId: ids.ticketId,
    kind: 'approval',
    subject: { kind: 'contractor_cost', ticketId: ids.ticketId },
    team: 'local_ops',
    urgency: 'now',
    text: QUESTION_TEXT,
    why: 'Weekend surcharge is above the contractor cost limit',
    bundleKey: 'contractor_cost|ticket',
    amount: { amountMinor: 18000, currency: 'EUR' },
    scopeHint: { level: 'unit', unitId: S01.unitId, buildingId: S01.buildingId },
  }, AGENT)
  story.add('2026-11-28T09:20:50.000Z', { type: 'guest.message_received', caseId, messageId: story.ids.next('message'), text: 'I want a refund for last night.', via: 'chat', mediaIds: [] }, guestActor(S01))
  story.add('2026-11-28T09:21:00.000Z', {
    type: 'compensation.proposed',
    caseId,
    ruleId: 'comp_heating_per_night',
    kind: 'refund',
    requested: { amountMinor: 15000, currency: 'EUR' },
    policy: { outcome: 'needs_staff_approval', approverTeam: 'guest_experience', ruleIds: ['money.auto_approve_max_per_case'], reasons: [POLICY_REASON] },
  }, AGENT)
  story.add('2026-11-28T09:22:00.000Z', {
    type: 'decision.recorded',
    caseId,
    decisionId: story.ids.next('decision'),
    allowed: [{ type: 'propose_compensation', ruleId: 'comp_heating_per_night' }],
    chosen: { type: 'propose_compensation', ruleId: 'comp_heating_per_night' },
    confidence: 0.7,
    rationale: RATIONALE,
    model: { provider: 'mock', model: 'rules' },
    policy: { outcome: 'needs_staff_approval', approverTeam: 'guest_experience', ruleIds: ['money.auto_approve_max_per_case'], reasons: [POLICY_REASON] },
    executed: false,
    fallback: 'policy',
  }, AGENT)
  story.add('2026-11-28T09:23:00.000Z', { type: 'signal.raised', caseId, signal: 'repeat_contact', level: 1, evidence: SIGNAL_EVIDENCE }, { kind: 'agent', component: 'signals' })
  story.add('2026-11-28T09:24:00.000Z', { type: 'security.flagged', caseId, kind: 'injection_suspected', detail: 'instruction_in_guest_text' })
  story.add('2026-11-28T09:25:00.000Z', {
    type: 'external.message_received',
    messageId: asId<MessageId>('external_owner_1'),
    party: { name: 'Lindenhof Grundbesitz GmbH', role: 'owner' },
    channel: 'email',
    subject: 'Re: Therme Loft 31',
    text: OWNER_MAIL,
    relatesTo: { caseId },
    mediaIds: [],
  }, { kind: 'external', partyRole: 'owner', partyName: 'Lindenhof Grundbesitz GmbH' })
  story.add('2026-11-28T09:26:00.000Z', {
    type: 'knowledge.stored',
    knowledgeId: story.ids.next('knowledge'),
    kind: 'fact',
    key: 'boiler.replacement_offer',
    value: 'open',
    scope: { level: 'unit', unitId: S01.unitId, buildingId: S01.buildingId },
    author: { kind: 'staff', staffId: LENA },
    trust: 'confirmed',
    note: KNOWLEDGE_NOTE,
  })
  story.add('2026-11-28T09:27:00.000Z', { type: 'case.handed_over', caseId, reason: 'guest_distress', summary: [HANDOVER_SUMMARY] }, AGENT)
  story.add('2026-11-28T09:28:00.000Z', { type: 'case.taken_over', caseId, staffId: TOMAS }, { kind: 'staff', staffId: TOMAS })
  story.add('2026-11-28T09:29:00.000Z', { type: 'staff.message_sent', caseId, staffId: TOMAS, messageId: story.ids.next('message'), text: 'Two more heaters are on their way to you.' }, { kind: 'staff', staffId: TOMAS })
  // Another guest's case: Daniel Okafor in Lindenhof Studio 11 (S02).
  const other = story.openCase(S02, '2026-11-28T09:30:00.000Z')
  story.add('2026-11-28T09:31:00.000Z', { type: 'guest.message_received', caseId: other, messageId: story.ids.next('message'), text: 'My door code does not work, I am standing outside.', via: 'chat', mediaIds: [] }, { kind: 'guest', reservationId: S02.reservationId })
  return { story, caseId }
}

const FORBIDDEN = [
  S01_TICKET_TITLE,
  'Gastherme zeigt wieder F.28, Heizung und Warmwasser aus',
  'Reset-Taste einmal gedrückt',
  'Zündelektrode',
  S01_TICKET_CHANGE_REASON,
  'Haustechnik Kowalczyk',
  'b70fe5232d0d2703da973a5d',
  'Lena Hartmann',
  'Tomás Ribeiro',
  'ce9f5895823b3860b75d7bc8',
  'Property Management',
  'Guest Communication',
  'Guest Experience',
  'FinOps',
  'guest_experience',
  'local_ops',
  POLICY_REASON,
  'needs_staff_approval',
  'money.auto_approve_max_per_case',
  RATIONALE,
  HANDOVER_SUMMARY,
  'guest_distress',
  QUESTION_TEXT,
  'Weekend surcharge is above the contractor cost limit',
  OWNER_MAIL,
  'Lindenhof Grundbesitz GmbH',
  SIGNAL_EVIDENCE,
  'injection_suspected',
  KNOWLEDGE_NOTE,
  'My door code does not work',
  'Lagos',
  'Daniel',
  '150,00',
  '150.00',
  '180 EUR',
  '+480009877347',
  'azielinska.399114@guest.booking.example',
]

describe('nothing internal reaches a guest', () => {
  it('S01 rich case: the serialised guest view holds none of the internal strings', () => {
    const { story, caseId } = richStory()
    const deps = viewDeps(fixedClock('2026-11-28T09:35:00.000Z'))
    const serialised = JSON.stringify(visibilityApi.guestCase(story.world(), caseId, deps))
    const leaked = FORBIDDEN.filter((needle) => serialised.includes(needle))
    expect(leaked).toEqual([])
    // What the guest does see: the team took over, the colleague's reply as "team", no offer, no amount.
    const view = visibilityApi.guestCase(story.world(), caseId, deps)
    expect(view.handledBy).toBe('team')
    expect(view.teamState).toBe('with_person')
    expect(view.messages.at(-1)).toMatchObject({ from: 'team', text: 'Two more heaters are on their way to you.' })
    expect(view.messages.some((m) => 'sentBy' in m)).toBe(false)
    expect(view.pendingAsk).toBeUndefined()
  })

  it('S01 rich case: the guest home of the same stay is just as clean', () => {
    const { story } = richStory()
    const serialised = JSON.stringify(visibilityApi.guestHome(story.world(), S01.reservationId, viewDeps(fixedClock('2026-11-28T09:35:00.000Z'))))
    expect(FORBIDDEN.filter((needle) => serialised.includes(needle))).toEqual([])
  })

  it('S01 rich case: the guest view has exactly the fields of the contract', () => {
    const { story, caseId } = richStory()
    const view = visibilityApi.guestCase(story.world(), caseId, viewDeps())
    const allowed = ['caseId', 'language', 'headline', 'handledBy', 'teamState', 'onIt', 'steps', 'plan', 'messages', 'pendingAsk', 'safetyNote', 'canRequestHuman', 'canStartLiveSession', 'resolved', 'updatedAt']
    expect(Object.keys(view).filter((key) => !allowed.includes(key))).toEqual([])
    for (const message of view.messages) expect(Object.keys(message).sort()).toEqual(expect.arrayContaining(['at', 'from', 'id', 'mediaIds', 'text']))
  })

  it('S01 rich case during the technician window: onIt and the plan findings carry nothing internal', () => {
    const { story, caseId } = richStory()
    const media = (origin: 'guest' | 'reference' | 'contractor') => {
      const mediaId = story.ids.next('media')
      story.add('2026-11-28T09:32:00.000Z', { type: 'guest.media_received', caseId, mediaId, kind: 'photo', origin, mime: 'image/jpeg', bytes: 10, sha256: mediaId, capturedLive: origin === 'guest' })
      return mediaId
    }
    const photo = media('guest')
    const reference = media('reference')
    const proof = media('contractor')
    const analysed = (mediaId: typeof photo, labels: string[]) =>
      story.add('2026-11-28T09:33:00.000Z', {
        type: 'media.analyzed',
        caseId,
        mediaId,
        purpose: 'device_error',
        verdict: 'significant',
        sameRoom: true,
        findings: labels.map((label) => ({ label, severity: 'defect' as const, mediaId, alsoInReference: null })),
        comparedWith: [reference],
        openPoints: [],
        model: { provider: 'mock', model: 'vision' },
      })
    const REJECTED = 'Water stain under the boiler'
    const CONTRACTOR_FINDING = 'Ignition electrode sooted, replaced'
    analysed(photo, [REJECTED, 'Display shows F.28'])
    analysed(proof, [CONTRACTOR_FINDING])
    const guest = { kind: 'guest', reservationId: S01.reservationId } as const
    story.add('2026-11-28T09:34:00.000Z', { type: 'finding.confirmed', caseId, mediaId: photo, index: 0, confirmed: false }, guest)
    story.add('2026-11-28T09:34:10.000Z', { type: 'finding.confirmed', caseId, mediaId: photo, index: 1, confirmed: true }, guest)
    const deps = viewDeps(fixedClock('2026-11-28T15:30:00.000Z'))
    const view = visibilityApi.guestCase(story.world(), caseId, deps)
    expect(view.onIt).toEqual({ kind: 'technician', line: 'The technician is on the way and will be there by 18:00.' })
    expect(view.plan?.findings).toEqual([{ mediaId: photo, index: 1, label: 'Display shows F.28', confirmed: true }])
    for (const serialised of [JSON.stringify(view), JSON.stringify(visibilityApi.guestHome(story.world(), S01.reservationId, deps))]) {
      expect([...FORBIDDEN, REJECTED, CONTRACTOR_FINDING, reference, proof].filter((needle) => serialised.includes(needle))).toEqual([])
    }
    expect(Object.keys(view.onIt ?? {}).sort()).toEqual(['kind', 'line'])
    const findingFields = ['mediaId', 'index', 'label', 'room', 'atSeconds', 'box', 'confirmed']
    for (const finding of view.plan?.findings ?? []) expect(Object.keys(finding).filter((key) => !findingFields.includes(key))).toEqual([])
  })

  it('S01 rich case: an offered compensation shows its own amount, and only that', () => {
    const { story, caseId } = richStory()
    story.add('2026-11-28T09:40:00.000Z', { type: 'compensation.decided', caseId, ruleId: 'comp_heating_per_night', approved: true, amount: { amountMinor: 7000, currency: 'EUR' }, by: TOMAS })
    story.add('2026-11-28T09:41:00.000Z', { type: 'compensation.offered', caseId, ruleId: 'comp_heating_per_night', amount: { amountMinor: 7000, currency: 'EUR' } }, AGENT)
    const view = visibilityApi.guestCase(story.world(), caseId, viewDeps(fixedClock('2026-11-28T09:42:00.000Z')))
    expect(view.pendingAsk).toMatchObject({ kind: 'compensation', amount: { amountMinor: 7000 }, prompt: 'As an apology we offer you €70.00. Would you like to accept?' })
    const serialised = JSON.stringify(view)
    expect(serialised).not.toContain('15000')
    expect(serialised).not.toContain('150')
  })
})
