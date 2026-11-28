import { describe, expect, it } from 'vitest'
import type { CaseId, TicketId } from '@core/contracts'
import { visibilityApi } from './index'
import { s01Until } from './s01-story'
import { AGENT, KOWALCZYK, RECONCILER, S02, S05, Story, boilerBrief, fixedClock, viewDeps } from './test-support'

/** Second-look probes from the review: the guest home, steps of closed tickets, long-wait notices. */

function lockIssueCase(story: Story): CaseId {
  story.add('2026-11-28T09:00:00.000Z', {
    type: 'issue.detected',
    issueKey: 'lock|s11',
    kind: 'lock_battery_low',
    category: 'access',
    unitId: S02.unitId,
    reservationIds: [S02.reservationId],
    priority: 'high',
    summary: 'Lock battery of Studio 11 at 9 %',
    evidence: ['lock:s11'],
  }, { kind: 'agent', component: 'proactive' })
  return story.openCase(S02, '2026-11-28T09:01:00.000Z', { source: 'proactive', issueKey: 'lock|s11', history: false })
}

function ticket(story: Story, caseId: CaseId, when: string): TicketId {
  const ticketId = story.ids.next('ticket')
  story.add(when, {
    type: 'ticket.created',
    ticketId,
    caseIds: [caseId],
    scope: { level: 'unit', unitId: S05.unitId, buildingId: S05.buildingId },
    team: 'maintenance',
    category: 'appliance',
    title: 'Waschmaschine defekt',
    guestLabel: 'Ein Techniker sieht sich die Waschmaschine an',
    priority: 'normal',
    needsAccess: true,
    brief: boilerBrief(),
    derivedFrom: { playbookId: 'appliance', playbookVersion: 1, workRuleId: 'repair_washer' },
    dedupeKey: `${ticketId}`,
  }, RECONCILER)
  return ticketId
}

describe('guest home and proactive cases (S02, Lindenhof Studio 11)', () => {
  it('S02: a case the system noticed is not shown to the guest before anyone wrote to them about it', () => {
    const story = new Story()
    const caseId = lockIssueCase(story)
    const deps = viewDeps(fixedClock('2026-11-28T09:05:00.000Z'))
    expect(visibilityApi.guestHome(story.world(), S02.reservationId, deps).cases.map((c) => c.caseId)).not.toContain(caseId)
    story.add('2026-11-28T09:06:00.000Z', { type: 'agent.message_sent', caseId, messageId: story.ids.next('message'), kind: 'info', text: 'We will change the batteries of your door lock before you arrive.' }, AGENT)
    const home = visibilityApi.guestHome(story.world(), S02.reservationId, deps)
    expect(home.cases.map((c) => c.caseId)).toContain(caseId)
    // The guest did not report it, so the first step does not say so.
    expect(home.cases.find((c) => c.caseId === caseId)?.steps[0]).toMatchObject({ id: 'reported', label: 'Noticed by us', state: 'done' })
  })
})

describe('plan card findings (S05, Kanalblick Loft)', () => {
  it('S05: a finding the guest rejected ("Ist es das?" no) leaves the plan card; the others keep their index', () => {
    const story = new Story()
    const caseId = story.openCase(S05, '2026-11-28T09:00:00.000Z', { history: false })
    const photo = story.ids.next('media')
    story.add('2026-11-28T09:01:00.000Z', { type: 'guest.media_received', caseId, mediaId: photo, kind: 'photo', origin: 'guest', mime: 'image/jpeg', bytes: 10, sha256: 'p', capturedLive: true })
    story.add('2026-11-28T09:02:00.000Z', {
      type: 'media.analyzed',
      caseId,
      mediaId: photo,
      purpose: 'device_error',
      verdict: 'significant',
      sameRoom: true,
      findings: [
        { label: 'Display shows E21', severity: 'defect', mediaId: photo, alsoInReference: null },
        { label: 'Water in the drum', severity: 'defect', mediaId: photo, alsoInReference: null },
      ],
      comparedWith: [],
      openPoints: [],
      model: { provider: 'mock', model: 'vision' },
    })
    story.add('2026-11-28T09:03:00.000Z', { type: 'plan.proposed', caseId, planId: story.ids.next('plan'), version: 1, understanding: [], steps: [], asks: [], basedOnFacts: [], findingMediaIds: [photo] }, AGENT)
    story.add('2026-11-28T09:04:00.000Z', { type: 'finding.confirmed', caseId, mediaId: photo, index: 0, confirmed: false }, { kind: 'guest', reservationId: S05.reservationId })
    const view = visibilityApi.guestCase(story.world(), caseId, viewDeps(fixedClock('2026-11-28T09:05:00.000Z')))
    expect(view.plan?.findings).toEqual([{ mediaId: photo, index: 1, label: 'Water in the drum' }])
  })
})

describe('steps of tickets closed without the work', () => {
  it('S05: a cancelled ticket does not read "Erledigt" to the guest', () => {
    const story = new Story()
    const caseId = story.openCase(S05, '2026-11-28T09:00:00.000Z', { history: false })
    const ticketId = ticket(story, caseId, '2026-11-28T09:05:00.000Z')
    story.add('2026-11-28T09:30:00.000Z', { type: 'ticket.closed', ticketId, reason: 'no_longer_needed' }, RECONCILER)
    const view = visibilityApi.guestCase(story.world(), caseId, viewDeps(fixedClock('2026-11-28T09:31:00.000Z')))
    expect(view.steps.find((s) => s.id === `ticket:${ticketId}`)).toMatchObject({ state: 'done', detail: 'Nicht mehr nötig' })
  })

  it('S05: a ticket the guest confirmed reads "Erledigt"', () => {
    const story = new Story()
    const caseId = story.openCase(S05, '2026-11-28T09:00:00.000Z', { history: false })
    const ticketId = ticket(story, caseId, '2026-11-28T09:05:00.000Z')
    story.add('2026-11-28T09:30:00.000Z', { type: 'ticket.closed', ticketId, reason: 'guest_confirmed' }, RECONCILER)
    const view = visibilityApi.guestCase(story.world(), caseId, viewDeps(fixedClock('2026-11-28T09:31:00.000Z')))
    expect(view.steps.find((s) => s.id === `ticket:${ticketId}`)?.detail).toBe('Erledigt')
  })
})

describe('contractor job money scrub (S01, Haustechnik Kowalczyk)', () => {
  it('S01: German price notation and a currency written in front of the number are removed too', () => {
    const { story, ids } = s01Until('scheduled')
    const brief = { ...boilerBrief(), problem: ['Notdienst-Zuschlag 180,- € freigegeben', 'Budget des Eigentümers EUR300', 'Angebot 4.380,– Euro liegt vor'] }
    story.add('2026-11-28T10:42:00.000Z', { type: 'ticket.updated', ticketId: ids.ticketId, changes: { brief }, reason: 'test' }, RECONCILER)
    const view = visibilityApi.contractorJob(story.world(), ids.ticketId, viewDeps(fixedClock('2026-11-28T10:45:00.000Z')), 'de')
    const serialised = JSON.stringify(view)
    for (const amount of ['180', 'EUR300', '300', '4.380']) expect(serialised).not.toContain(amount)
    expect(view.brief.problem[0]).toBe('Notdienst-Zuschlag freigegeben')
  })
})

describe('long-wait notices', () => {
  it('S05: once the agent has answered and waits for the guest, no "has waited 0 min" notice stays behind', () => {
    const story = new Story()
    const caseId = story.openCase(S05, '2026-11-28T09:00:00.000Z', { history: false })
    story.add('2026-11-28T09:15:00.000Z', { type: 'signal.raised', caseId, signal: 'long_wait', level: 1, evidence: 'no answer for 15 minutes' }, { kind: 'agent', component: 'signals' })
    story.add('2026-11-28T09:16:00.000Z', { type: 'agent.message_sent', caseId, messageId: story.ids.next('message'), kind: 'question', text: 'Was zeigt das Display der Waschmaschine?' }, AGENT)
    const notices = visibilityApi.staffInbox(story.world(), viewDeps(fixedClock('2026-11-28T09:20:00.000Z'))).notices
    expect(notices.filter((n) => n.kind === 'long_wait' && n.caseId === caseId)).toEqual([])
  })

  it('S05: a guest who still waits for the back office shows up with the real waiting time', () => {
    const story = new Story()
    const caseId = story.openCase(S05, '2026-11-28T09:00:00.000Z', { history: false })
    story.add('2026-11-28T09:02:00.000Z', { type: 'case.handed_over', caseId, reason: 'guest_requested', summary: ['Wants a person'] }, AGENT)
    const notice = visibilityApi.staffInbox(story.world(), viewDeps(fixedClock('2026-11-28T09:20:00.000Z'))).notices.find((n) => n.kind === 'long_wait')
    expect(notice).toMatchObject({ caseId, text: 'Guest in Kanalblick Loft has waited 18 min for an answer' })
  })

  it('S05: a dispatched job nobody answers raises a silent-contractor notice only after the escalation time', () => {
    const story = new Story()
    const caseId = story.openCase(S05, '2026-11-28T09:00:00.000Z', { history: false })
    const ticketId = ticket(story, caseId, '2026-11-28T09:05:00.000Z')
    story.add('2026-11-28T09:06:00.000Z', { type: 'ticket.dispatched', ticketId, contractorId: KOWALCZYK, channelMessageId: 'wamid-1' })
    const silentAt = (now: string) => visibilityApi.staffInbox(story.world(), viewDeps(fixedClock(now))).notices.filter((n) => n.kind === 'contractor_silent')
    expect(silentAt('2026-11-28T09:50:00.000Z')).toEqual([])
    expect(silentAt('2026-11-28T09:51:00.000Z')).toHaveLength(1)
  })
})
