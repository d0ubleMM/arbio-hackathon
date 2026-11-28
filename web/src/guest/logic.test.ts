import { describe, expect, it } from 'vitest'
import type { GuestStep } from '@core/contracts'
import { de, en } from '../app/strings'
import { guestCleanliness, guestHandedOver, guestHandedOverWaiting, guestOnTheWay, guestPlan, guestResolved, guestScheduled, guestWaitingTeam } from '../fixtures/guest'
import { changedStepIds, currentStep, splitMessages, statusSubline, trackProgress, whoLine, withFindingAnswer } from './logic'

const now = new Date('2026-11-28T14:58:00.000Z')

describe('guest logic', () => {
  it('finds the current step, including a changed one', () => {
    expect(currentStep(guestOnTheWay.steps)?.id).toBe('work')
    expect(currentStep(guestScheduled.steps)?.state).toBe('changed')
    expect(currentStep(guestResolved.steps)).toBeUndefined()
  })

  it('says until when, never just "please wait"', () => {
    expect(statusSubline(guestOnTheWay, now, 'de')).toBe('Ankunft gegen 16:10')
    expect(statusSubline(guestWaitingTeam, now, 'de')).toBe('Antwort bis spätestens 10:40')
    expect(statusSubline(guestResolved, now, 'de')).toBeUndefined()
  })

  it('falls back to the window when the step has no detail', () => {
    const view = { ...guestOnTheWay, steps: [{ id: 'w', label: 'Techniker', state: 'current', window: { from: '2026-11-28T15:00:00.000Z', to: '2026-11-28T16:00:00.000Z' } } as GuestStep] }
    expect(statusSubline(view, now, 'de')).toBe('heute 16:00–17:00')
  })

  it('separates earlier messages', () => {
    const { earlier, recent } = splitMessages(guestOnTheWay.messages)
    expect(earlier.every((m) => m.historical)).toBe(true)
    expect(earlier.length).toBe(4)
    expect(recent.some((m) => m.historical)).toBe(false)
  })

  it('reports steps whose state changed, not the first render', () => {
    const before = new Map(guestPlan.steps.map((s) => [s.id, s.state] as const))
    expect(changedStepIds(new Map(), guestScheduled.steps)).toEqual([])
    expect(changedStepIds(before, guestScheduled.steps).sort()).toEqual(['heater', 'understood', 'work'])
    expect(changedStepIds(new Map(guestScheduled.steps.map((s) => [s.id, s.state] as const)), guestScheduled.steps)).toEqual([])
  })

  it('computes the filled share of the track', () => {
    expect(trackProgress(guestResolved.steps)).toBe(1)
    expect(trackProgress(guestOnTheWay.steps)).toBeCloseTo(2 / 4)
  })

  it('says a person took over only once a colleague really has the case', () => {
    expect(guestHandedOver.teamState).toBe('with_person')
    expect(whoLine(guestHandedOver)).toEqual({ team: true, name: 'guest.whoTeam', sub: 'guest.whoTeamSub' })
    expect(guestHandedOverWaiting.teamState).toBe('waiting')
    expect(whoLine(guestHandedOverWaiting)).toEqual({ team: true, name: 'guest.whoTeamWaiting', sub: 'guest.whoTeamWaitingSub' })
    // An older server without teamState: never claim that someone took over.
    const { teamState: _, ...unknown } = guestHandedOver
    expect(whoLine(unknown).sub).toBe('guest.whoTeamWaitingSub')
    expect(whoLine(guestOnTheWay)).toEqual({ team: false, name: 'guest.whoAssistant', sub: 'guest.whoAssistantSub' })
  })

  it('words the waiting state without a takeover, in both languages', () => {
    for (const strings of [de, en]) {
      expect(strings['guest.whoTeamWaitingSub']).toBeTruthy()
      expect(strings['guest.whoTeamWaitingSub']).not.toBe(strings['guest.whoTeamSub'])
    }
    expect(de['guest.whoTeamWaitingSub']).not.toMatch(/übernommen/)
    expect(en['guest.whoTeamWaitingSub']).not.toMatch(/taken over/)
  })

  it('records a finding answer in fixture mode, only for that finding', () => {
    const plan = guestCleanliness.plan
    const first = plan?.findings[0]
    expect(first).toBeDefined()
    const next = withFindingAnswer(guestCleanliness, first!.mediaId, first!.index, false)
    expect(next.plan?.findings[0]?.confirmed).toBe(false)
    expect(next.plan?.findings.slice(1).every((f) => f.confirmed === undefined)).toBe(true)
    expect(guestCleanliness.plan?.findings[0]?.confirmed).toBeUndefined()
    expect(withFindingAnswer(guestCleanliness, 'med-unknown', 0, true)).toEqual(guestCleanliness)
  })

  it('gives every fixture finding its index in the media analysis', () => {
    for (const view of [guestPlan, guestCleanliness]) for (const finding of view.plan?.findings ?? []) expect(Number.isInteger(finding.index)).toBe(true)
  })
})
