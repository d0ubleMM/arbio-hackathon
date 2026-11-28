import { describe, expect, it } from 'vitest'
import type { AnalyticsEvent, EventEnvelope } from '@core/contracts'
import { stateApi } from '@core/state'
import { seedReference } from '@data/seed'
import { createPseudonymizer } from '@server/security'
import { visibilityApi } from './index'
import { s01Until } from './s01-story'
import { AGENT, KOWALCZYK, LENA, S01, S02, Story, TOMAS } from './test-support'

/** Analytics rows for the whole of S01, each built with the world right after its event. */

const pseudonymizer = createPseudonymizer('visibility-test-secret')

function rows(events: readonly EventEnvelope[]): AnalyticsEvent[] {
  let world = stateApi.empty()
  const out: AnalyticsEvent[] = []
  for (const event of events) {
    world = stateApi.apply(world, event)
    const row = visibilityApi.toAnalyticsEvent(event, world, pseudonymizer)
    if (row !== null) out.push(row)
  }
  return out
}

function freeTexts(events: readonly EventEnvelope[]): string[] {
  const texts: string[] = []
  for (const { payload: p } of events) {
    if (p.type === 'case.history_imported') texts.push(...p.messages.map((m) => m.text))
    if (p.type === 'guest.message_received' || p.type === 'agent.message_sent' || p.type === 'staff.message_sent') texts.push(p.text)
    if (p.type === 'decision.recorded') texts.push(p.rationale)
    if (p.type === 'ticket.created') texts.push(p.title, p.guestLabel, ...p.brief.problem)
    if (p.type === 'ticket.updated') texts.push(p.reason)
    if (p.type === 'ticket.work_reported') texts.push(p.details.workDone ?? '', p.details.cause ?? '')
    if (p.type === 'plan.proposed') texts.push(...p.understanding)
    if (p.type === 'facts.asserted') texts.push(...(p.guestSummary ?? []))
    if (p.type === 'case.handed_over') texts.push(...p.summary)
  }
  return texts.filter((t) => t.length > 8)
}

function fullS01(): Story {
  const { story, ids } = s01Until('resolved')
  story.add('2026-11-28T16:20:00.000Z', { type: 'issue.detected', issueKey: 'lock_battery_low|studio11', kind: 'lock_battery_low', category: 'access', unitId: S02.unitId, reservationIds: [S02.reservationId], priority: 'high', summary: 'Lock battery of Studio 11 will not last', evidence: ['lock:studio11'] })
  story.add('2026-11-28T16:21:00.000Z', { type: 'case.handed_over', caseId: ids.caseId, reason: 'guest_requested', summary: ['Guest wants to talk about compensation'] }, AGENT)
  story.add('2026-11-28T16:22:00.000Z', { type: 'case.taken_over', caseId: ids.caseId, staffId: TOMAS }, { kind: 'staff', staffId: TOMAS })
  return story
}

describe('analytics rows (S01)', () => {
  it('S01: no free text written by a person and no raw person ids in any row', () => {
    const story = fullS01()
    const serialised = JSON.stringify(rows(story.events))
    const guest = seedReference.guests.find((g) => g.displayName === 'Anna Zielińska')
    const forbidden = [
      ...freeTexts(story.events),
      S01.reservationId,
      KOWALCZYK,
      TOMAS,
      LENA,
      'Anna',
      'Zielińska',
      'Haustechnik Kowalczyk',
      guest?.phoneE164 ?? 'no-phone',
      guest?.email ?? 'no-mail',
    ]
    expect(forbidden.filter((needle) => serialised.includes(needle))).toEqual([])
  })

  it('S01: labels are closed-vocabulary values and numbers are finite', () => {
    for (const row of rows(fullS01().events)) {
      for (const value of Object.values(row.labels)) expect(value).toMatch(/^[A-Za-z0-9][\w.:/-]{0,63}$/)
      for (const value of Object.values(row.numbers)) expect(Number.isFinite(value)).toBe(true)
    }
  })

  it('S01: people appear as stable pseudonyms', () => {
    const all = rows(fullS01().events)
    const reservationKey = pseudonymizer.pseudonym('reservation', S01.reservationId)
    expect(all.filter((r) => r.caseId !== undefined).every((r) => r.reservationKey === reservationKey)).toBe(true)
    expect(all.find((r) => r.type === 'ticket.accepted')?.contractorKey).toBe(pseudonymizer.pseudonym('contractor', KOWALCZYK))
    expect(all.find((r) => r.type === 'case.taken_over')).toMatchObject({ actorKind: 'staff', staffKey: pseudonymizer.pseudonym('staff', TOMAS) })
  })

  it('S01: the numbers that matter: time to accept, on time, time to resolve, autonomous', () => {
    const all = rows(fullS01().events)
    expect(all.find((r) => r.type === 'ticket.accepted')).toMatchObject({ team: 'maintenance', priority: 'emergency', scopeLevel: 'unit', numbers: { minutes_to_accept: 88 } })
    // Done at 15:45 UTC, inside the window that ends at 17:00.
    expect(all.find((r) => r.type === 'ticket.work_reported')).toMatchObject({ labels: { outcome: 'done' }, numbers: { on_time: 1, confidence: 0.9, amount_minor: 18000 } })
    expect(all.find((r) => r.type === 'case.resolved')).toMatchObject({
      category: 'heating',
      unitId: S01.unitId,
      buildingId: S01.buildingId,
      labels: { outcome: 'guest' },
      numbers: { minutes_to_resolve: 431, reopened: 0, autonomous: 1 },
    })
    expect(all.find((r) => r.type === 'decision.recorded')).toMatchObject({ labels: { outcome: 'allow', action: 'propose_plan', model: 'rules' }, numbers: { confidence: 0.88 } })
    expect(all.find((r) => r.type === 'case.handed_over')?.labels).toEqual({ reason: 'guest_requested' })
  })

  it('S02: an issue row carries its kind as label and its place', () => {
    const row = rows(fullS01().events).find((r) => r.type === 'issue.detected')
    expect(row).toMatchObject({ actorKind: 'system', labels: { kind: 'lock_battery_low' }, category: 'access', priority: 'high', unitId: S02.unitId })
  })

  it('S01 with a back-office question and a takeover is not autonomous', () => {
    const { story, ids } = s01Until('check')
    story.add('2026-11-28T15:50:00.000Z', {
      type: 'question.asked',
      questionId: story.ids.next('question'),
      caseIds: [ids.caseId],
      kind: 'knowledge',
      subject: { kind: 'free' },
      team: 'guest_comms',
      urgency: 'now',
      text: 'Was the heater brought?',
      why: 'Guest asks',
      bundleKey: 'q',
      scopeHint: { level: 'global' },
    }, AGENT)
    story.add('2026-11-28T16:10:00.000Z', { type: 'case.resolved', caseId: ids.caseId, confirmedBy: 'staff' })
    const resolved = rows(story.events).find((r) => r.type === 'case.resolved')
    expect(resolved?.numbers.autonomous).toBe(0)
  })

  it('actors from outside and devices keep their kind, without their names', () => {
    const story = new Story()
    story.add('2026-11-28T10:00:00.000Z', { type: 'device.event_received', deviceId: 'lock-studio11', kind: 'battery_low', batteryLevel: 9, unitId: S02.unitId, text: 'Battery low' }, { kind: 'device', deviceId: 'lock-studio11' })
    story.add('2026-11-28T10:01:00.000Z', { type: 'external.message_interpreted', messageId: story.ids.next('message'), intent: 'out_of_office', summary: 'Owner away until Monday', options: [], requiresDecision: false, confidence: 0.8 }, { kind: 'external', partyRole: 'owner', partyName: 'Lindenhof Grundbesitz GmbH' })
    const all = rows(story.events)
    expect(all.map((r) => r.actorKind)).toEqual(['device', 'external'])
    expect(all[0]).toMatchObject({ labels: { kind: 'battery_low' }, numbers: { battery: 9 }, unitId: S02.unitId })
    expect(JSON.stringify(all)).not.toContain('Lindenhof Grundbesitz')
    expect(JSON.stringify(all)).not.toContain('Owner away')
  })

  it('events without anything worth counting give no row', () => {
    const story = new Story()
    story.add('2026-11-28T10:00:00.000Z', { type: 'outbound.delivered', effectId: story.ids.next('effect') })
    expect(rows(story.events)).toEqual([])
  })
})
