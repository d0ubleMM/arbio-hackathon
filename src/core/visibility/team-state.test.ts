import { describe, expect, it } from 'vitest'
import { asId, type CaseId, type StaffId } from '@core/contracts'
import { visibilityApi } from './index'
import { AGENT, S06, Story, TOMAS, fixedClock, viewDeps } from './test-support'

/**
 * A handover is a request to the team, not a person on the case. S06 (Hofgarten Top 7, German): the agent hands
 * the late check-out over at 09:30, Tomás takes it at 09:35 and gives it back to the assistant at 09:40.
 * The guest is told that a person took over only once someone did; the back office keeps the take-over action
 * until then.
 */

const NOW = {
  waiting: '2026-11-28T09:31:00.000Z',
  taken: '2026-11-28T09:36:00.000Z',
  returned: '2026-11-28T09:41:00.000Z',
}

function s06Case(story: Story): CaseId {
  const caseId = story.openCase(S06, '2026-11-28T09:20:00.000Z')
  story.add('2026-11-28T09:20:00.000Z', { type: 'case.classified', caseId, playbookId: 'late_checkout', category: 'late_checkout', confidence: 0.9, model: { provider: 'mock', model: 'rules' } })
  return caseId
}

function handedOver(): { story: Story; caseId: CaseId } {
  const story = new Story()
  const caseId = s06Case(story)
  story.add('2026-11-28T09:30:00.000Z', { type: 'case.handed_over', caseId, reason: 'guest_requested', summary: ['Wants to talk about the late check-out'] }, AGENT)
  return { story, caseId }
}

function takenOver(): { story: Story; caseId: CaseId } {
  const { story, caseId } = handedOver()
  story.add('2026-11-28T09:35:00.000Z', { type: 'case.taken_over', caseId, staffId: TOMAS }, { kind: 'staff', staffId: TOMAS })
  return { story, caseId }
}

function views(story: Story, caseId: CaseId, now: string) {
  const deps = viewDeps(fixedClock(now))
  const world = story.world()
  const guest = visibilityApi.guestCase(world, caseId, deps)
  const home = visibilityApi.guestHome(world, S06.reservationId, deps).cases.find((c) => c.caseId === caseId)
  const row = visibilityApi.staffInbox(world, deps, story.events).cases.find((c) => c.caseId === caseId)
  const staff = visibilityApi.staffCase(world, caseId, story.events, deps)
  return { guest, home, row, staff }
}

describe('handed over, waiting for a person, versus taken over by staff (S06)', () => {
  it('handed over but not taken: the guest sees the team waiting, the back office still sees the take-over action', () => {
    const { story, caseId } = handedOver()
    const { guest, home, row, staff } = views(story, caseId, NOW.waiting)
    expect(story.world().cases[caseId]?.status).toBe('handed_over')
    expect(guest).toMatchObject({ handledBy: 'team', teamState: 'waiting', canRequestHuman: false })
    expect(guest.headline).toBe('Wir haben dein Anliegen an unser Team übergeben. Antwort bis spätestens 10:40.')
    expect(guest.headline).not.toContain('persönlich')
    expect(home).toMatchObject({ handledBy: 'team', teamState: 'waiting', headline: guest.headline })
    expect(row).toMatchObject({ status: 'handed_over', handledBy: 'assistant' })
    expect(row?.staffHandler).toBeUndefined()
    expect(staff).toMatchObject({ status: 'handed_over', handledBy: 'assistant' })
  })

  it('taken over by staff: the guest is told a person is on it, both staff views show the team', () => {
    const { story, caseId } = takenOver()
    const { guest, home, row, staff } = views(story, caseId, NOW.taken)
    expect(guest).toMatchObject({ handledBy: 'team', teamState: 'with_person', canRequestHuman: false })
    expect(guest.headline).toBe('Unser Team kümmert sich persönlich darum. Antwort bis spätestens 10:40.')
    expect(home).toMatchObject({ handledBy: 'team', teamState: 'with_person', headline: guest.headline })
    expect(row).toMatchObject({ status: 'handed_over', handledBy: 'team', staffHandler: { kind: 'named', name: 'Tomás Ribeiro' } })
    expect(guest).not.toHaveProperty('staffHandler')
    expect(staff).toMatchObject({ status: 'handed_over', handledBy: 'team' })
  })

  it('shows a shared-login takeover only to its own session and marks an abandoned case available', () => {
    const { story, caseId } = handedOver()
    const sessionOwner = asId<StaffId>('test-session-owner')
    story.add(NOW.taken, { type: 'case.taken_over', caseId, staffId: sessionOwner }, { kind: 'staff', staffId: sessionOwner })
    const world = story.world()
    const forViewer = (ownerId: StaffId, reclaimable: boolean) => {
      const deps = {
        ...viewDeps(fixedClock(NOW.taken)),
        staffViewer: { ownerId, members: [], canReclaim: (id: StaffId) => reclaimable && id === sessionOwner },
      }
      return visibilityApi.staffInbox(world, deps, story.events).cases.find(row => row.caseId === caseId)
    }
    expect(forViewer(sessionOwner, false)?.staffHandler).toEqual({ kind: 'self' })
    const otherSession = forViewer(TOMAS, false)
    expect(otherSession?.handledBy).toBe('team')
    expect(otherSession?.staffHandler).toBeUndefined()
    expect(JSON.stringify(otherSession)).not.toContain(sessionOwner)
    expect(forViewer(TOMAS, true)?.staffHandler).toEqual({ kind: 'available' })
  })

  it('returned to the agent: the assistant handles it again everywhere, and the guest has no team state', () => {
    const { story, caseId } = takenOver()
    story.add('2026-11-28T09:40:00.000Z', { type: 'case.returned_to_agent', caseId, staffId: TOMAS, note: 'late check-out agreed' }, { kind: 'staff', staffId: TOMAS })
    const { guest, home, row, staff } = views(story, caseId, NOW.returned)
    expect(guest.handledBy).toBe('assistant')
    expect(guest.teamState).toBeUndefined()
    expect(guest.canRequestHuman).toBe(true)
    expect(home?.handledBy).toBe('assistant')
    expect(home?.teamState).toBeUndefined()
    expect(row).toMatchObject({ status: 'open', handledBy: 'assistant' })
    expect(row?.staffHandler).toBeUndefined()
    expect(staff).toMatchObject({ status: 'open', handledBy: 'assistant' })
  })

  it('handed over at night, not urgent: the guest is told when the team gets back, without claiming a person took over', () => {
    const story = new Story()
    const caseId = s06Case(story)
    story.add('2026-11-28T21:55:00.000Z', { type: 'case.handed_over', caseId, reason: 'guest_requested', summary: ['x'] }, AGENT)
    const view = visibilityApi.guestCase(story.world(), caseId, viewDeps(fixedClock('2026-11-28T21:56:00.000Z')))
    expect(view.teamState).toBe('waiting')
    expect(view.headline).toBe('Wir haben dein Anliegen an unser Team übergeben. Es meldet sich morgen ab 07:00.')
  })
})
