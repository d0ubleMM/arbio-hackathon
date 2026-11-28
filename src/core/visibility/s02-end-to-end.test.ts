import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { CaseId, ContractorId, TicketId } from '@core/contracts'
import { visibilityApi } from './index'
import { AGENT, RECONCILER, S02, Story, at, boilerBrief, fixedClock, guestActor, viewDeps } from './test-support'

/**
 * S02, "A late arrival at the studio", through every view: Daniel Okafor flies in from Lagos and arrives at
 * Lindenhof Studio 11 around 23:40; the lock battery is at 9 %. Property Management (Sophie Wendt, on call)
 * changes the batteries in the afternoon. At night the keypad blinks red and the night phone is asked.
 */

const SOPHIE = asId<ContractorId>('ee1603d1d91df0af67ac0065')
const ISSUE = 'lock_battery_low|unt-04d1cfc2733a'
const ISSUE_SUMMARY = 'Lock battery of Studio 11 at 9 %, will not last until the 23:40 arrival'
const TICKET_TITLE = 'Lock battery low before the next guest gets in – change the batteries in the lock (4x AA inside the lock)'
const GUEST_LABEL = 'Our local team checks the door lock before you arrive'

function s02(): { story: Story; caseId: CaseId; ticketId: TicketId } {
  const story = new Story()
  story.add('2026-11-28T09:00:00.000Z', {
    type: 'issue.detected',
    issueKey: ISSUE,
    kind: 'lock_battery_low',
    category: 'access',
    unitId: S02.unitId,
    reservationIds: [S02.reservationId],
    priority: 'high',
    summary: ISSUE_SUMMARY,
    evidence: ['device:lindenhof-11'],
    actBy: at('2026-11-28T17:00:00.000Z'),
  }, { kind: 'agent', component: 'proactive' })
  // His unanswered question of 27 Nov is taken over with the conversation.
  const caseId = story.openCase(S02, '2026-11-28T09:00:00.000Z', { source: 'import', issueKey: ISSUE })
  story.add('2026-11-28T09:01:00.000Z', { type: 'case.classified', caseId, playbookId: 'access', category: 'access', confidence: 0.9, model: { provider: 'mock', model: 'rules' } }, { kind: 'agent', component: 'perception' })
  story.add('2026-11-28T09:02:00.000Z', { type: 'agent.message_sent', caseId, messageId: story.ids.next('message'), kind: 'info', text: 'Hello Daniel, arriving around 23:30 is fine. After 22:00 the front building door also needs your code.' }, AGENT)
  const ticketId = story.ids.next('ticket')
  story.add('2026-11-28T09:03:00.000Z', {
    type: 'ticket.created',
    ticketId,
    caseIds: [caseId],
    scope: { level: 'unit', unitId: S02.unitId, buildingId: S02.buildingId },
    team: 'local_ops',
    skill: 'smart_lock',
    category: 'access',
    title: TICKET_TITLE,
    guestLabel: GUEST_LABEL,
    priority: 'high',
    dueBy: at('2026-11-28T17:00:00.000Z'),
    needsAccess: true,
    brief: { ...boilerBrief(), problem: ['Schloss Lindenhof 11: Batterie 9 %, Daniel Okafor kommt um 23:40, Tel. +2340007893990'], equipment: [], likelyParts: ['4x AA'] },
    derivedFrom: { playbookId: 'access', playbookVersion: 1, workRuleId: 'change_lock_battery' },
    dedupeKey: `unit:${S02.unitId}|access|change_lock_battery`,
  }, RECONCILER)
  story.add('2026-11-28T09:04:00.000Z', { type: 'ticket.dispatched', ticketId, contractorId: SOPHIE, channelMessageId: 'wamid-s02' })
  return { story, caseId, ticketId }
}

const view = (story: Story, caseId: CaseId, now: string) => visibilityApi.guestCase(story.world(), caseId, viewDeps(fixedClock(now)))

describe('S02 end to end (Lindenhof Studio 11)', () => {
  it('S02 morning: the guest learns his late arrival is fine and when he hears back; nothing internal shows', () => {
    const { story, caseId } = s02()
    const guest = view(story, caseId, '2026-11-28T09:10:00.000Z')
    // Dispatched at 10:04 Berlin; Property Management is chased after 45 minutes: 10:49, promised as 10:50.
    expect(guest.headline).toBe('We are arranging someone from our local team. You will hear from us by 10:50 at the latest.')
    expect(guest.steps.map((s) => s.label)).toEqual(['Reported', 'Problem understood', GUEST_LABEL, 'Solved'])
    const serialised = JSON.stringify(guest)
    for (const internal of ['Sophie Wendt', 'Property Management', ISSUE_SUMMARY, TICKET_TITLE, 'Batterie 9 %', SOPHIE, 'device:lindenhof-11']) {
      expect(serialised).not.toContain(internal)
    }
    // His question of 27 Nov and the automatic replies are part of what he sees, flagged as history.
    expect(guest.messages.filter((m) => m.historical === true).map((m) => m.from)).toEqual(['team', 'team', 'guest', 'team'])
    expect(guest.messages.at(-1)).toMatchObject({ from: 'assistant', text: expect.stringContaining('arriving around 23:30 is fine') })
  })

  it('S02 afternoon: the visit time is the headline; the back office sees who comes and the proactive issue', () => {
    const { story, caseId, ticketId } = s02()
    const sophie = { kind: 'contractor', contractorId: SOPHIE } as const
    story.add('2026-11-28T09:30:00.000Z', { type: 'ticket.accepted', ticketId, contractorId: SOPHIE }, sophie)
    story.add('2026-11-28T09:31:00.000Z', { type: 'ticket.scheduled', ticketId, window: { from: at('2026-11-28T15:00:00.000Z'), to: at('2026-11-28T16:00:00.000Z') }, source: 'contractor' }, sophie)
    expect(view(story, caseId, '2026-11-28T10:00:00.000Z').headline).toBe('Our local team is coming between 16:00 and 17:00.')
    const inbox = visibilityApi.staffInbox(story.world(), viewDeps(fixedClock('2026-11-28T10:00:00.000Z')))
    expect(inbox.tickets.find((t) => t.ticketId === ticketId)).toMatchObject({ owner: 'contractor', nextStep: 'Sophie Wendt comes 16:00–17:00', contractorName: 'Sophie Wendt', scopeLabel: 'Lindenhof Studio 11' })
    expect(inbox.issues).toEqual([expect.objectContaining({ kind: 'lock_battery_low', unitLabel: 'Lindenhof Studio 11', status: 'open', caseIds: [caseId] })])
    expect(inbox.notices.find((n) => n.kind === 'proactive_issue')).toMatchObject({ caseId, text: `Noticed before anyone reported it (Lindenhof Studio 11): ${ISSUE_SUMMARY}` })
    expect(inbox.cases.find((c) => c.caseId === caseId)).toMatchObject({ source: 'import', status: 'waiting_contractor', handledBy: 'assistant' })
  })

  it('S02: the job for Property Management carries the way in and the deadline, never the guest name or phone', () => {
    const { story, ticketId } = s02()
    const job = visibilityApi.contractorJob(story.world(), ticketId, viewDeps(fixedClock('2026-11-28T09:10:00.000Z')), 'de')
    expect(job.messageText).toContain('Wo: Lindenhofer Straße 38, 10437 Berlin · Lindenhof Studio 11, Etage 1')
    expect(job.messageText).toContain('Bis spätestens: 18:00')
    expect(job.messageText).toContain('Bitte mitbringen: 4x AA')
    for (const personal of ['Daniel', 'Okafor', '+2340007893990', '2340007893990', 'dokafor.775078@guest.booking.example']) expect(JSON.stringify(job)).not.toContain(personal)
    expect(job.messageText).toContain('der Gast kommt um 23:40')
  })

  it('S02 at 23:42: the keypad blinks red, the night phone is asked, and the guest is told until when', () => {
    const { story, caseId, ticketId } = s02()
    story.add('2026-11-28T15:40:00.000Z', { type: 'ticket.work_reported', ticketId, contractorId: SOPHIE, outcome: 'done', details: { workDone: 'Batterien getauscht' }, sourceMessageId: asId('contractor_message_s02'), confidence: 0.9 }, { kind: 'contractor', contractorId: SOPHIE })
    story.add('2026-11-28T22:41:00.000Z', { type: 'guest.message_received', caseId, messageId: story.ids.next('message'), text: 'The keypad blinks red three times, I cannot get in.', via: 'chat', mediaIds: [] }, guestActor(S02))
    story.add('2026-11-28T22:41:30.000Z', {
      type: 'question.asked',
      questionId: story.ids.next('question'),
      caseIds: [caseId],
      kind: 'other',
      subject: { kind: 'free' },
      team: 'local_ops',
      urgency: 'now',
      text: 'Guest outside Studio 11, keypad blinks red. Can the on-call person bring the spare key?',
      why: 'The guest cannot get in at night',
      bundleKey: 'no_way_in|s11',
      scopeHint: { level: 'unit', unitId: S02.unitId, buildingId: S02.buildingId },
    }, AGENT)
    const guest = view(story, caseId, '2026-11-28T22:42:00.000Z')
    // 23:42 in Berlin, the office closed at 23:00; a guest who cannot get in reaches the night phone.
    expect(guest.headline).toBe('Our team is taking care of this personally. You will hear from us by 23:55 at the latest.')
    expect(JSON.stringify(guest)).not.toContain('spare key')
    const card = visibilityApi.staffInbox(story.world(), viewDeps(fixedClock('2026-11-28T22:42:00.000Z'))).questions[0]
    expect(card).toMatchObject({ urgency: 'now', team: 'local_ops', waitingGuests: 1, context: expect.arrayContaining(['Lindenhof Studio 11 · Lindenhof (Front building)', 'Category: access']) })
  })
})
