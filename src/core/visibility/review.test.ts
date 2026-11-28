import { describe, expect, it } from 'vitest'
import type { CaseId, TicketId } from '@core/contracts'
import { visibilityApi } from './index'
import { s01Until } from './s01-story'
import { AGENT, KOWALCZYK, RECONCILER, S02, S05, S06, S09, Story, boilerBrief, fixedClock, viewDeps } from './test-support'

/** Probes written during review. */

function washer(story: Story, caseId: CaseId, when: string, priority: 'normal' | 'emergency' = 'normal'): TicketId {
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
    priority,
    needsAccess: true,
    brief: boilerBrief(),
    derivedFrom: { playbookId: 'appliance', playbookVersion: 1, workRuleId: 'repair_washer' },
    dedupeKey: `${ticketId}`,
  }, RECONCILER)
  story.add(when, { type: 'ticket.dispatched', ticketId, contractorId: KOWALCZYK, channelMessageId: 'wamid-x' })
  return ticketId
}

describe('review probes', () => {
  it('S05 at night: a normal ticket does not promise an update in the middle of the night', () => {
    const story = new Story()
    const caseId = story.openCase(S05, '2026-11-28T22:20:00.000Z', { history: false })
    washer(story, caseId, '2026-11-28T22:30:00.000Z')
    const view = visibilityApi.guestCase(story.world(), caseId, viewDeps(fixedClock('2026-11-28T22:31:00.000Z')))
    expect(view.headline).toBe('Wir organisieren einen Techniker. Sie hören morgen bis spätestens 07:45 von uns.')
  })

  it('S06 by day just before closing: the team does not promise an answer after the office closed', () => {
    const story = new Story()
    const caseId = story.openCase(S06, '2026-11-28T21:50:00.000Z', { history: false })
    story.add('2026-11-28T21:55:00.000Z', { type: 'case.handed_over', caseId, reason: 'guest_requested', summary: ['x'] }, AGENT)
    const view = visibilityApi.guestCase(story.world(), caseId, viewDeps(fixedClock('2026-11-28T21:56:00.000Z')))
    expect(view.headline).toBe('Wir haben Ihr Anliegen an unser Team übergeben. Es meldet sich morgen ab 07:00.')
  })

  it('S06 by day just before closing, but urgent: the night phone keeps the short promise', () => {
    const story = new Story()
    const caseId = story.openCase(S06, '2026-11-28T21:50:00.000Z', { history: false })
    story.add('2026-11-28T21:55:00.000Z', { type: 'case.handed_over', caseId, reason: 'safety', summary: ['x'] }, AGENT)
    const view = visibilityApi.guestCase(story.world(), caseId, viewDeps(fixedClock('2026-11-28T21:56:00.000Z')))
    expect(view.headline).toBe('Wir haben Ihr Anliegen an unser Team übergeben. Antwort bis spätestens 23:05.')
  })

  it('S05 by day: a normal ticket promises the next update within the escalation time', () => {
    const story = new Story()
    const caseId = story.openCase(S05, '2026-11-28T09:00:00.000Z', { history: false })
    washer(story, caseId, '2026-11-28T09:10:00.000Z')
    const view = visibilityApi.guestCase(story.world(), caseId, viewDeps(fixedClock('2026-11-28T09:11:00.000Z')))
    expect(view.headline).toBe('Wir organisieren einen Techniker. Sie hören bis spätestens 10:55 von uns.')
  })

  it('S05 at night with an emergency ticket: the promise stays short, and a time after midnight is "tonight"', () => {
    const story = new Story()
    const caseId = story.openCase(S05, '2026-11-28T22:50:00.000Z', { history: false })
    washer(story, caseId, '2026-11-28T22:55:00.000Z', 'emergency')
    const view = visibilityApi.guestCase(story.world(), caseId, viewDeps(fixedClock('2026-11-28T22:56:00.000Z')))
    expect(view.headline).toBe('Wir organisieren einen Techniker. Sie hören heute Nacht bis spätestens 00:40 von uns.')
  })

  it('S01: the promise of a reply does not move forward while the guest refreshes', () => {
    const { story, ids } = s01Until('opened')
    const first = visibilityApi.guestCase(story.world(), ids.caseId, viewDeps(fixedClock('2026-11-28T09:01:00.000Z'))).headline
    const later = visibilityApi.guestCase(story.world(), ids.caseId, viewDeps(fixedClock('2026-11-28T09:06:00.000Z'))).headline
    expect(later).toBe(first)
  })

  it('S05/S09: the guest whose report was merged into another ticket still sees the surviving work step', () => {
    const story = new Story()
    const tobias = story.openCase(S05, '2026-11-28T08:30:00.000Z', { history: false })
    const henrik = story.openCase(S09, '2026-11-28T08:35:00.000Z', { history: false })
    const survivor = washer(story, tobias, '2026-11-28T08:40:00.000Z')
    const absorbed = washer(story, henrik, '2026-11-28T08:41:00.000Z')
    story.add('2026-11-28T08:50:00.000Z', { type: 'ticket.merged', survivorTicketId: survivor, mergedTicketIds: [absorbed], scope: { level: 'building', buildingId: S05.buildingId }, reason: 'Same laundry room' }, RECONCILER)
    const view = visibilityApi.guestCase(story.world(), henrik, viewDeps(fixedClock('2026-11-28T09:00:00.000Z')))
    const ticketSteps = view.steps.filter((s) => s.id.startsWith('ticket:'))
    expect(ticketSteps.map((s) => s.id)).toEqual([`ticket:${survivor}`])
    expect(JSON.stringify(view)).not.toContain('Same laundry room')
  })

  it('S02 proactive case: the issue summary and the lock reading stay internal, the staff inbox shows them', () => {
    const story = new Story()
    const summary = 'Lock battery of Studio 11 at 9 %, will not last until the 23:30 arrival'
    story.add('2026-11-28T09:00:00.000Z', { type: 'issue.detected', issueKey: 'lock|s11', kind: 'lock_battery_low', category: 'access', unitId: S02.unitId, reservationIds: [S02.reservationId], priority: 'high', summary, evidence: ['lock:s11'] }, { kind: 'agent', component: 'proactive' })
    const caseId = story.openCase(S02, '2026-11-28T09:01:00.000Z', { source: 'proactive', issueKey: 'lock|s11' })
    story.add('2026-11-28T09:02:00.000Z', { type: 'device.event_received', deviceId: 'lock-s11', kind: 'battery_low', batteryLevel: 9, unitId: S02.unitId, text: 'Battery 9 percent' }, { kind: 'device', deviceId: 'lock-s11' })
    const world = story.world()
    const deps = viewDeps(fixedClock('2026-11-28T09:05:00.000Z'))
    const guest = JSON.stringify(visibilityApi.guestCase(world, caseId, deps))
    expect(guest).not.toContain('Lock battery')
    expect(guest).not.toContain('Battery 9 percent')
    const inbox = visibilityApi.staffInbox(world, deps)
    expect(inbox.cases.find((c) => c.caseId === caseId)?.source).toBe('proactive')
    expect(inbox.notices.find((n) => n.kind === 'proactive_issue')?.caseId).toBe(caseId)
  })

  it('S01: a done job offers no accept or decline', () => {
    const { story, ids } = s01Until('check')
    const view = visibilityApi.contractorJob(story.world(), ids.ticketId, viewDeps(), 'de')
    expect(view.quickReplies.map((r) => r.id)).not.toContain(`accept:${ids.ticketId}`)
  })

  it('S01: while the window runs the guest sees that the technician is on the way, without a name', () => {
    const { story, ids } = s01Until('scheduled')
    const before = visibilityApi.guestCase(story.world(), ids.caseId, viewDeps(fixedClock('2026-11-28T14:00:00.000Z')))
    expect(before.onIt).toBeUndefined()
    const during = visibilityApi.guestCase(story.world(), ids.caseId, viewDeps(fixedClock('2026-11-28T15:30:00.000Z')))
    expect(during.onIt).toEqual({ kind: 'technician', line: 'The technician is on the way and will be there by 18:00.' })
  })

  it('S05 cleanliness question: the card shows the guest picture next to the reference picture', () => {
    const story = new Story()
    const caseId = story.openCase(S05, '2026-11-28T09:00:00.000Z', { history: false })
    const reference = story.ids.next('media')
    const photo = story.ids.next('media')
    const media = (mediaId: typeof photo, origin: 'guest' | 'reference') =>
      story.add('2026-11-28T09:01:00.000Z', { type: 'guest.media_received', caseId, mediaId, kind: 'photo', origin, mime: 'image/jpeg', bytes: 10, sha256: mediaId, capturedLive: origin === 'guest' })
    media(reference, 'reference')
    media(photo, 'guest')
    const box = { x: 0.2, y: 0.3, w: 0.2, h: 0.2 }
    story.add('2026-11-28T09:02:00.000Z', { type: 'media.analyzed', caseId, mediaId: photo, purpose: 'cleanliness', verdict: 'significant', sameRoom: true, findings: [{ label: 'Hair in the shower', severity: 'hygiene', mediaId: photo, box, alsoInReference: false }], comparedWith: [reference], openPoints: [], model: { provider: 'mock', model: 'vision' } })
    story.add('2026-11-28T09:03:00.000Z', { type: 'question.asked', questionId: story.ids.next('question'), caseIds: [caseId], kind: 'approval', subject: { kind: 'free' }, team: 'guest_comms', urgency: 'now', text: 'Send the cleaning again?', why: 'Hygiene finding', bundleKey: 'clean', scopeHint: { level: 'global' } }, AGENT)
    const card = visibilityApi.staffInbox(story.world(), viewDeps(fixedClock('2026-11-28T09:05:00.000Z'))).questions[0]
    expect(card?.media).toEqual({ guestMediaId: photo, referenceMediaId: reference, box, label: 'Hair in the shower' })
  })
})
