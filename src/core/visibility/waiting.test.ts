import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { CaseId, QuestionAsked, StaffId, Team } from '@core/contracts'
import { visibilityApi } from './index'
import { s01Until } from './s01-story'
import { AGENT, KOWALCZYK, RECONCILER, S06, Story, at, boilerBrief, fixedClock, viewDeps } from './test-support'

/**
 * Whenever the guest waits for people, the headline says until when. S06: Markus Hoffmann, Hofgarten Top 7
 * (Vienna, German): the smoke detector beeped all night, then he asked to stay until 13:00.
 */

function s06Case(story: Story): CaseId {
  const caseId = story.openCase(S06, '2026-11-28T02:15:00.000Z')
  story.add('2026-11-28T02:15:00.000Z', { type: 'case.classified', caseId, playbookId: 'late_checkout', category: 'late_checkout', confidence: 0.9, model: { provider: 'mock', model: 'rules' } })
  return caseId
}

function ask(story: Story, caseId: CaseId, when: string, urgency: 'now' | 'next_shift', team: Team = 'guest_comms'): void {
  const payload: QuestionAsked = {
    type: 'question.asked',
    questionId: story.ids.next('question'),
    caseIds: [caseId],
    kind: 'exception',
    subject: { kind: 'free' },
    team,
    urgency,
    text: 'May the guest stay until 13:00? The cleaning is planned for 10:30.',
    why: 'Late check-out beyond the playbook limit',
    bundleKey: `late_checkout|${caseId}`,
    scopeHint: { level: 'unit', unitId: S06.unitId, buildingId: S06.buildingId },
  }
  story.add(when, payload, AGENT)
}

function headlineAt(story: Story, caseId: CaseId, now: string): string {
  return visibilityApi.guestCase(story.world(), caseId, viewDeps(fixedClock(now))).headline
}

describe('waiting for the back office (S06, Hofgarten Top 7)', () => {
  it('S06 by day: an open question promises an answer within the long-wait time', () => {
    const story = new Story()
    const caseId = s06Case(story)
    ask(story, caseId, '2026-11-28T09:30:00.000Z', 'now')
    expect(headlineAt(story, caseId, '2026-11-28T09:32:00.000Z')).toBe('Unser Team kümmert sich persönlich darum. Antwort bis spätestens 10:40.')
  })

  it('S06 by day: a promise that has already passed is renewed from now, never shown in the past', () => {
    const story = new Story()
    const caseId = s06Case(story)
    ask(story, caseId, '2026-11-28T09:00:00.000Z', 'now')
    expect(headlineAt(story, caseId, '2026-11-28T09:28:00.000Z')).toContain('Antwort bis spätestens 10:40')
  })

  it('S06 at night: a question that can wait tells the guest when the team starts', () => {
    const story = new Story()
    const caseId = s06Case(story)
    ask(story, caseId, '2026-11-28T02:20:00.000Z', 'next_shift')
    expect(headlineAt(story, caseId, '2026-11-28T02:30:00.000Z')).toBe('Gerade ist niemand im Büro. Das Team meldet sich ab 07:00.')
  })

  it('S06 late in the evening: the next shift is tomorrow, and the guest is told so', () => {
    const story = new Story()
    const caseId = s06Case(story)
    ask(story, caseId, '2026-11-28T22:20:00.000Z', 'next_shift')
    expect(headlineAt(story, caseId, '2026-11-28T22:30:00.000Z')).toBe('Gerade ist niemand im Büro. Das Team meldet sich morgen ab 07:00.')
  })

  it('S06 at night: an urgent matter reaches the night phone, so the short promise holds', () => {
    const story = new Story()
    const caseId = s06Case(story)
    story.add('2026-11-28T02:30:00.000Z', { type: 'case.handed_over', caseId, reason: 'guest_distress', summary: ['Smoke detector beeps, children cannot sleep'] }, AGENT)
    const view = visibilityApi.guestCase(story.world(), caseId, viewDeps(fixedClock('2026-11-28T02:31:00.000Z')))
    expect(view.handledBy).toBe('team')
    expect(view.teamState).toBe('waiting')
    expect(view.headline).toBe('Wir haben dein Anliegen an unser Team übergeben. Antwort bis spätestens 03:40.')
  })

  it('S06 at night: a handover that is not urgent waits for the morning shift', () => {
    const story = new Story()
    const caseId = s06Case(story)
    story.add('2026-11-28T02:30:00.000Z', { type: 'case.handed_over', caseId, reason: 'guest_requested', summary: ['Wants to talk about the late check-out'] }, AGENT)
    expect(headlineAt(story, caseId, '2026-11-28T02:31:00.000Z')).toContain('Das Team meldet sich ab 07:00')
  })

  it('S06 owned by staff counts as the team, even before a formal handover', () => {
    const story = new Story()
    const caseId = s06Case(story)
    story.add('2026-11-28T09:30:00.000Z', { type: 'case.taken_over', caseId, staffId: asId<StaffId>('17f8847be6bf83c9f64c669a') })
    const view = visibilityApi.guestCase(story.world(), caseId, viewDeps(fixedClock('2026-11-28T09:30:00.000Z')))
    expect(view.handledBy).toBe('team')
    expect(view.canRequestHuman).toBe(false)
    expect(view.headline).toContain('bis spätestens 10:40')
  })
})

describe('waiting for a craftsman', () => {
  function scheduledSmokeDetector(window: { from: string; to: string }): { story: Story; caseId: CaseId } {
    const story = new Story()
    const caseId = story.openCase(S06, '2026-11-28T02:15:00.000Z')
    const ticketId = story.ids.next('ticket')
    story.add('2026-11-28T02:16:00.000Z', {
      type: 'ticket.created',
      ticketId,
      caseIds: [caseId],
      scope: { level: 'unit', unitId: S06.unitId, buildingId: S06.buildingId },
      team: 'maintenance',
      category: 'smoke_detector',
      title: 'Rauchmelder Kinderzimmer piept: Batterie tauschen',
      guestLabel: 'Ein Techniker tauscht die Batterie des Rauchmelders',
      priority: 'high',
      needsAccess: true,
      brief: boilerBrief(),
      derivedFrom: { playbookId: 'smoke_detector', playbookVersion: 1, workRuleId: 'replace_battery' },
      dedupeKey: `unit:${S06.unitId}|smoke_detector|replace_battery`,
    }, RECONCILER)
    story.add('2026-11-28T02:17:00.000Z', { type: 'ticket.dispatched', ticketId, contractorId: KOWALCZYK, channelMessageId: 'wamid-9' })
    story.add('2026-11-28T08:00:00.000Z', { type: 'ticket.scheduled', ticketId, window: { from: at(window.from), to: at(window.to) }, source: 'contractor' })
    return { story, caseId }
  }

  it('S06 today: "Der Techniker kommt zwischen 14:00 und 16:00"', () => {
    const { story, caseId } = scheduledSmokeDetector({ from: '2026-11-28T13:00:00.000Z', to: '2026-11-28T15:00:00.000Z' })
    expect(headlineAt(story, caseId, '2026-11-28T09:00:00.000Z')).toBe('Der Techniker kommt zwischen 14:00 und 16:00.')
  })

  it('S06 tomorrow: the day is part of the promise', () => {
    const { story, caseId } = scheduledSmokeDetector({ from: '2026-11-29T07:00:00.000Z', to: '2026-11-29T09:00:00.000Z' })
    expect(headlineAt(story, caseId, '2026-11-28T09:00:00.000Z')).toBe('Der Techniker kommt morgen zwischen 08:00 und 10:00.')
  })

  it('S06 later: weekday and date are named', () => {
    const { story, caseId } = scheduledSmokeDetector({ from: '2026-11-30T07:00:00.000Z', to: '2026-11-30T09:00:00.000Z' })
    expect(headlineAt(story, caseId, '2026-11-28T09:00:00.000Z')).toBe('Der Techniker kommt am Montag, 30.11., zwischen 08:00 und 10:00.')
  })

  it('S01 in English, with the window of the weekend emergency service', () => {
    const { story, ids } = s01Until('scheduled')
    expect(headlineAt(story, ids.caseId, '2026-11-28T11:00:00.000Z')).toBe('The technician is coming between 16:00 and 18:00.')
  })

  it('S01 at night: the agent still answers, and says by when', () => {
    const { story, ids } = s01Until('opened')
    expect(headlineAt(story, ids.caseId, '2026-11-28T23:02:00.000Z')).toBe('We are looking into this and will reply by 00:15 at the latest.')
  })
})
