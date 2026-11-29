import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { CaseId, MessageId, QuestionAsked, QuestionId, Team, TicketId } from '@core/contracts'
import { visibilityApi } from './index'
import { s01Until } from './s01-story'
import { AGENT, KOWALCZYK, RECONCILER, S02, S05, S06, S09, Story, at, boilerBrief, fixedClock, guestActor, viewDeps } from './test-support'

/**
 * The morning of 28 November in the back office: S01 (Loft 31 boiler), S02 (Studio 11, dying lock), S05
 * (Kanalblick Loft washing machine), S06 (Hofgarten Top 7 late check-out) and S09 (Kanalblick 1.2 router and
 * double booking) at once.
 */

function question(story: Story, when: string, caseId: CaseId, input: { urgency: 'now' | 'next_shift'; team: Team; text: string; ticketId?: TicketId }): QuestionId {
  const questionId = story.ids.next('question')
  const payload: QuestionAsked = {
    type: 'question.asked',
    questionId,
    caseIds: [caseId],
    ...(input.ticketId === undefined ? {} : { ticketId: input.ticketId }),
    kind: 'knowledge',
    subject: { kind: 'free' },
    team: input.team,
    urgency: input.urgency,
    text: input.text,
    why: 'The guest is waiting',
    bundleKey: `${questionId}`,
    scopeHint: { level: 'global' },
  }
  story.add(when, payload, AGENT)
  return questionId
}

function morning() {
  const { story, ids } = s01Until('scheduled')
  story.add('2026-11-28T09:05:00.000Z', { type: 'self_help.attempted', caseId: ids.caseId, stepId: 'reset_boiler_once', attempt: 1, via: 'chat' }, AGENT)
  story.add('2026-11-28T09:06:00.000Z', { type: 'self_help.result', caseId: ids.caseId, stepId: 'reset_boiler_once', worked: false, via: 'guest_report' })
  const markus = story.openCase(S06, '2026-11-28T07:40:00.000Z')
  const daniel = story.openCase(S02, '2026-11-28T09:00:00.000Z')
  const henrik = story.openCase(S09, '2026-11-28T09:02:00.000Z')
  const tobias = story.openCase(S05, '2026-11-28T08:30:00.000Z', { history: false })

  const questions = {
    boilerCost: question(story, '2026-11-28T09:20:00.000Z', ids.caseId, { urgency: 'now', team: 'local_ops', text: 'Approve the weekend call-out for Loft 31?', ticketId: ids.ticketId }),
    lateCheckout: question(story, '2026-11-28T09:00:00.000Z', markus, { urgency: 'next_shift', team: 'central_ops', text: 'Can Top 7 stay until 13:00?' }),
    lockBackup: question(story, '2026-11-28T09:25:00.000Z', daniel, { urgency: 'now', team: 'local_ops', text: 'Where is the backup key for the Lindenhof locks?' }),
    washer: question(story, '2026-11-28T09:10:00.000Z', tobias, { urgency: 'now', team: 'guest_comms', text: 'Is there a laundrette near Kanalblick?' }),
  }
  story.add('2026-11-28T09:26:00.000Z', { type: 'question.case_added', questionId: questions.lockBackup, caseId: henrik })

  // Two reports in one building become one incident ticket.
  const washerTicket = story.ids.next('ticket')
  const secondTicket = story.ids.next('ticket')
  for (const [ticketId, caseId] of [[washerTicket, tobias], [secondTicket, henrik]] as const) {
    story.add('2026-11-28T08:40:00.000Z', {
      type: 'ticket.created',
      ticketId,
      caseIds: [caseId],
      scope: { level: 'unit', unitId: S05.unitId, buildingId: S05.buildingId },
      team: 'maintenance',
      category: 'appliance',
      title: 'Waschmaschine Kanalblick defekt',
      guestLabel: 'A technician looks at the washing machine',
      priority: 'normal',
      needsAccess: true,
      brief: boilerBrief(),
      derivedFrom: { playbookId: 'appliance', playbookVersion: 1, workRuleId: 'repair_washer' },
      dedupeKey: `${ticketId}`,
    }, RECONCILER)
  }
  story.add('2026-11-28T08:50:00.000Z', { type: 'ticket.merged', survivorTicketId: washerTicket, mergedTicketIds: [secondTicket], scope: { level: 'building', buildingId: S05.buildingId }, reason: 'Same laundry room for both flats' }, RECONCILER)
  story.add('2026-11-28T09:00:00.000Z', { type: 'ticket.dispatched', ticketId: washerTicket, contractorId: KOWALCZYK, channelMessageId: 'wamid-7' })

  story.add('2026-11-28T09:00:00.000Z', {
    type: 'issue.detected',
    issueKey: 'lock_battery_low|studio11',
    kind: 'lock_battery_low',
    category: 'access',
    unitId: S02.unitId,
    reservationIds: [S02.reservationId],
    priority: 'high',
    summary: 'Lock battery of Studio 11 will not last until the 23:30 arrival',
    evidence: ['lock:studio11'],
    actBy: at('2026-11-28T21:00:00.000Z'),
  }, { kind: 'agent', component: 'proactive' })
  story.add('2026-11-28T09:00:00.000Z', {
    type: 'issue.detected',
    issueKey: 'double_booking|kanalblick12',
    kind: 'double_booking',
    category: 'double_booking',
    unitId: S09.unitId,
    reservationIds: [S09.reservationId],
    priority: 'emergency',
    summary: 'Two paid bookings for Kanalblick 1.2 on 3 December',
    evidence: ['reservation:rsv-e4c67947410e'],
    actBy: at('2026-12-03T14:00:00.000Z'),
  }, { kind: 'agent', component: 'proactive' })
  story.add('2026-11-28T09:30:00.000Z', { type: 'case.handed_over', caseId: markus, reason: 'guest_requested', summary: ['Wants to talk to a person'] }, AGENT)
  story.add('2026-11-28T09:31:00.000Z', { type: 'rule.proposed', ruleProposalId: story.ids.next('rule'), basedOn: [asId('knowledge_1'), asId('knowledge_2')], text: 'Shall I grant late check-out until 12:00 myself when the next arrival is after 16:00?', effect: { kind: 'auto_answer', key: 'late_checkout.until', value: '12:00', scope: { level: 'global' } } })
  const flag = story.add('2026-11-28T09:32:00.000Z', { type: 'security.flagged', caseId: daniel, kind: 'token_misuse', detail: 'expired_link' })
  story.add('2026-11-28T09:33:00.000Z', { type: 'guest.message_received', caseId: daniel, messageId: story.ids.next('message'), text: 'Hello?', via: 'chat', mediaIds: [] }, guestActor(S02))
  return { story, ids, questions, cases: { markus, daniel, henrik, tobias }, washerTicket, flag }
}

describe('staff inbox', () => {
  it('S01/S02/S05/S06/S09: questions sorted by urgency, then waiting guests, then waiting time', () => {
    const m = morning()
    const inbox = visibilityApi.staffInbox(m.story.world(), viewDeps(fixedClock('2026-11-28T10:00:00.000Z')))
    expect(inbox.questions.map((q) => q.questionId)).toEqual([m.questions.lockBackup, m.questions.washer, m.questions.boilerCost, m.questions.lateCheckout])
    expect(inbox.questions[0]).toMatchObject({ waitingGuests: 2, urgency: 'now', team: 'local_ops', scopeLabel: 'All apartments' })
    const boiler = inbox.questions.find((q) => q.questionId === m.questions.boilerCost)
    expect(boiler?.context).toEqual([
      'Lindenhof Loft 31 · Lindenhof (Back building)',
      'Category: heating',
      'Tried: reset boiler once (did not work)',
      'Guest: No heating and no hot water since the night; the boiler shows F.28 again after one reset.',
    ])
  })

  it('S01/S05: tickets carry a one-line next step and who owns it', () => {
    const m = morning()
    const inbox = visibilityApi.staffInbox(m.story.world(), viewDeps(fixedClock('2026-11-28T10:00:00.000Z')))
    expect(inbox.tickets.map((t) => t.ticketId)).toEqual([m.ids.ticketId, m.washerTicket])
    expect(inbox.tickets[0]).toMatchObject({ owner: 'staff', actionTeam: 'local_ops', nextStep: 'Property Management: Approve the weekend call-out for Loft 31?', contractorName: 'Haustechnik Kowalczyk', priority: 'emergency' })
    expect(inbox.tickets[1]).toMatchObject({ owner: 'contractor', scopeLabel: 'Kanalblick', status: 'dispatched' })
    expect(inbox.tickets[1]?.nextStep).toBe('Haustechnik Kowalczyk has to accept the job (reminders sent: 0, escalation at 10:45)')
  })

  it('lists resident conversations without tickets and distinguishes an internal case with no messages', () => {
    const story = new Story()
    const when = '2026-11-28T09:30:00.000Z'
    const chat = story.openCase(S02, when)
    const internal = story.openCase(S05, when, { source: 'proactive', history: false })
    const live = story.openCase(S09, when, { source: 'guest', history: false })
    story.add(when, { type: 'guest.message_received', caseId: live, messageId: story.ids.next('message'),
      text: '', via: 'chat', mediaIds: [story.ids.next('media')] }, guestActor(S09))
    const deps = viewDeps()
    const world = story.world()
    const detail = visibilityApi.staffCase(world, chat, story.events, deps)
    const last = detail.messages.at(-1)!
    const inbox = visibilityApi.staffInbox(world, deps)
    expect(inbox.tickets).toHaveLength(0)
    expect(detail.guestName).toBe('Daniel Okafor')
    expect(inbox.cases.find(row => row.caseId === chat)?.chat).toMatchObject({
      guestName: 'Daniel Okafor', at: last.at, from: last.from, hasAttachment: last.mediaIds.length > 0,
    })
    expect(inbox.cases.find(row => row.caseId === live)?.chat).toEqual({
      guestName: 'Henrik Lund', at: when, from: 'guest', preview: '', hasAttachment: true,
    })
    expect(inbox.cases.find(row => row.caseId === internal)?.chat).toBeUndefined()
    const priorResident = deps.directory.getReservation(S05.reservationId)!.guestId
    for (const [guestId, expected] of [[priorResident, 'Tobias Keller'], [null, '']] as const) {
      const rebound = { ...world, cases: { ...world.cases, [chat]: { ...world.cases[chat]!, guestId } } }
      expect(visibilityApi.staffInbox(rebound, deps).cases.find(row => row.caseId === chat)?.chat?.guestName).toBe(expected)
      expect(visibilityApi.staffCase(rebound, chat, story.events, deps).guestName).toBe(expected)
    }
  })

  it('retains the resolved case label on a ticket after the case leaves the open list', () => {
    const m = morning()
    const world = m.story.world()
    const ticket = world.tickets[m.ids.ticketId]!
    const id = ticket.caseIds[0]!
    const cases = { ...world.cases, [id]: { ...world.cases[id]!, status: 'resolved' as const } }
    const inbox = visibilityApi.staffInbox({ ...world, cases }, viewDeps())
    expect(inbox.cases.some(row => row.caseId === id)).toBe(false)
    expect(inbox.tickets.find(row => row.ticketId === ticket.id)?.resolvedCases).toContainEqual({ caseId: id, unitLabel: 'Lindenhof Loft 31' })
  })

  it('S01 once its question is answered: the contractor owns the next step again', () => {
    const m = morning()
    m.story.add('2026-11-28T09:40:00.000Z', { type: 'question.answered', questionId: m.questions.boilerCost, staffId: asId('ee1603d1d91df0af67ac0065'), via: 'tap', answerText: 'Yes', understoodAs: 'Approved', decision: 'approve', store: { as: 'none', scope: { level: 'case' } } })
    const inbox = visibilityApi.staffInbox(m.story.world(), viewDeps(fixedClock('2026-11-28T10:00:00.000Z')))
    expect(inbox.tickets[0]).toMatchObject({ owner: 'contractor', nextStep: 'Haustechnik Kowalczyk comes 16:00–18:00' })
    const detail = visibilityApi.staffCase(m.story.world(), m.ids.caseId, m.story.events, viewDeps())
    expect(detail.questions.map(question => question.questionId)).not.toContain(m.questions.boilerCost)
    expect(detail.timeline.some(entry => entry.type === 'question.answered')).toBe(true)
  })

  it('S02/S06/S09: case rows put the cases waiting for people first and show where they came from', () => {
    const m = morning()
    const inbox = visibilityApi.staffInbox(m.story.world(), viewDeps(fixedClock('2026-11-28T10:00:00.000Z')))
    // Henrik's report was merged into the dispatched washer ticket; Daniel wrote again, so it is the agent's turn.
    expect(inbox.cases.map((c) => c.status)).toEqual(['waiting_staff', 'waiting_staff', 'handed_over', 'waiting_contractor', 'open'])
    expect(inbox.cases.slice(0, 3).map((c) => c.caseId)).toEqual([m.cases.tobias, m.ids.caseId, m.cases.markus])
    expect(inbox.cases.every((c) => c.source === 'import')).toBe(true)
    const markus = inbox.cases.find((c) => c.caseId === m.cases.markus)
    // Handed over, but nobody has taken it yet: the row keeps the take-over action (handledBy stays 'assistant').
    expect(markus).toMatchObject({ unitLabel: 'Hofgarten Family 7', handledBy: 'assistant', handoverReason: 'guest_requested', waitingSince: '2026-11-28T09:30:00.000Z' })
    expect(inbox.counts).toEqual({ openCases: 5, waitingGuests: 5, openTickets: 2, questionsOpen: 4 })
  })

  it('S02/S09: issues by priority, notices from world and log', () => {
    const m = morning()
    const world = m.story.world()
    const inbox = visibilityApi.staffInbox(world, viewDeps(fixedClock('2026-11-28T10:00:00.000Z')), m.story.events)
    expect(inbox.issues.map((i) => i.kind)).toEqual(['double_booking', 'lock_battery_low'])
    expect(inbox.issues[1]).toMatchObject({ unitLabel: 'Lindenhof Studio 11', buildingName: 'Lindenhof (Front building)', status: 'open' })
    const kinds = new Set(inbox.notices.map((n) => n.kind))
    for (const kind of ['incident', 'handover', 'security', 'contractor_silent', 'long_wait', 'proactive_issue'] as const) expect(kinds.has(kind)).toBe(true)
    expect(inbox.notices.find((n) => n.kind === 'incident')?.text).toContain('2 reports merged into one ticket for Kanalblick')
    expect(inbox.notices.find((n) => n.kind === 'security')).toMatchObject({ caseId: m.cases.daniel, text: 'Security: token misuse (expired_link)' })
    expect(inbox.ruleProposals).toHaveLength(1)
    expect(inbox.ruleProposals[0]?.basedOnCount).toBe(2)
    // Newest first.
    const times = inbox.notices.map((n) => Date.parse(n.at))
    expect([...times].sort((a, b) => b - a)).toEqual(times)
  })

  it('S01: an outside message that needs a decision shows up even without the log', () => {
    const { story, ids } = s01Until('dispatched')
    const messageId = asId<MessageId>('external_1')
    story.add('2026-11-28T10:40:00.000Z', { type: 'external.message_received', messageId, party: { name: 'Haustechnik Kowalczyk', role: 'technician' }, channel: 'phone', text: 'Today 16:00 with surcharge or Monday 08:00', relatesTo: { caseId: ids.caseId }, mediaIds: [] })
    story.add('2026-11-28T10:41:00.000Z', { type: 'external.message_interpreted', messageId, intent: 'availability_offer', summary: 'Two slots offered: today 16:00 with surcharge, Monday 08:00', options: [], requiresDecision: true, confidence: 0.9 })
    const withoutLog = visibilityApi.staffInbox(story.world(), viewDeps(fixedClock('2026-11-28T10:45:00.000Z')))
    const withLog = visibilityApi.staffInbox(story.world(), viewDeps(fixedClock('2026-11-28T10:45:00.000Z')), story.events)
    expect(withoutLog.notices.filter((n) => n.kind === 'outside_message')).toHaveLength(1)
    expect(withLog.notices.filter((n) => n.kind === 'outside_message')).toHaveLength(1)
  })
})
