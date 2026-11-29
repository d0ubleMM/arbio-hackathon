import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { CaseId, GuestCaseView, MediaId, StaffId } from '@core/contracts'
import { visibilityApi } from './index'
import { S01_GUEST_LABEL, S01_WINDOW, s01Until } from './s01-story'
import type { S01Stage } from './s01-story'
import { S01, S02, Story, fixedClock, viewDeps } from './test-support'

function viewAt(stage: S01Stage, now: string): GuestCaseView {
  const { story, ids } = s01Until(stage)
  return visibilityApi.guestCase(story.world(), ids.caseId, viewDeps(fixedClock(now)))
}

const stepStates = (view: GuestCaseView): Record<string, string> => Object.fromEntries(view.steps.map((s) => [s.id, s.state]))

describe('S01 guest view, stage by stage (Lindenhof Loft 31, boiler F.28)', () => {
  it('S01 taken over at 10:00: the whole conversation is there, flagged as history, and nothing is asked yet', () => {
    const view = viewAt('opened', '2026-11-28T09:00:00.000Z')
    expect(view.language).toBe('en')
    expect(view.handledBy).toBe('assistant')
    expect(view.headline).toBe('We are looking into this and will reply by 10:10 at the latest.')
    expect(view.messages).toHaveLength(10)
    expect(view.messages.every((m) => m.historical === true)).toBe(true)
    expect(view.messages.map((m) => m.from)).toEqual(['team', 'team', 'guest', 'team', 'guest', 'team', 'guest', 'team', 'team', 'guest'])
    expect(view.pendingAsk).toBeUndefined()
    expect(stepStates(view)).toEqual({ reported: 'done', understood: 'current', solved: 'upcoming' })
    expect(view.canStartLiveSession).toBe(false)
    expect(view.canRequestHuman).toBe(true)
  })

  it.each(['web', 'whatsapp'] as const)('a fresh %s case can start a live inspection until checkout or closure', (channel) => {
    const { story, ids } = s01Until('opened')
    const world = story.world()
    const c = world.cases[ids.caseId]
    c.channel = channel
    const deps = viewDeps(fixedClock('2026-11-28T09:00:00.000Z'))
    expect(visibilityApi.guestCase(world, c.id, deps).canStartLiveSession).toBe(true)
    const checkout = deps.directory.getReservation(c.reservationId)!.checkOut
    expect(visibilityApi.guestCase(world, c.id, { ...deps, clock: fixedClock(checkout) }).canStartLiveSession).toBe(false)
    c.status = 'resolved'
    expect(visibilityApi.guestCase(world, c.id, deps).canStartLiveSession).toBe(false)
  })

  it('S01 plan proposed: the guest is asked to confirm the plan card', () => {
    const view = viewAt('plan', '2026-11-28T09:03:00.000Z')
    expect(view.pendingAsk).toEqual({ kind: 'plan', planId: view.plan?.planId, version: 1 })
    expect(view.headline).toBe('Please check the plan and confirm it.')
    expect(view.plan).toMatchObject({ status: 'awaiting_confirmation', steps: [{ label: S01_GUEST_LABEL }] })
    expect(view.plan?.asks[0]?.options).toHaveLength(2)
    expect(stepStates(view).understood).toBe('current')
    // The heating playbook allows a live look at the boiler when a photo leaves it unclear.
    expect(view.canStartLiveSession).toBe(true)
  })

  it('S01 dispatched: understood, a technician is being arranged, and the guest knows by when they hear back', () => {
    const view = viewAt('dispatched', '2026-11-28T09:15:00.000Z')
    expect(view.plan?.status).toBe('confirmed')
    expect(view.pendingAsk).toBeUndefined()
    // Dispatched at 10:12 Berlin; the contractor is chased after 45 minutes: 10:57, promised as 11:00.
    expect(view.headline).toBe('We are arranging a technician. You will hear from us by 11:00 at the latest.')
    const ticketStep = view.steps.find((s) => s.id.startsWith('ticket:'))
    expect(ticketStep).toMatchObject({ label: S01_GUEST_LABEL, state: 'current', detail: 'Requested' })
    expect(stepStates(view)).toMatchObject({ reported: 'done', understood: 'done', solved: 'upcoming' })
  })

  it('S01 scheduled: the window is the headline and the step shows that it changed since the guest last looked', () => {
    const view = viewAt('scheduled', '2026-11-28T10:45:00.000Z')
    expect(view.headline).toBe('The technician is coming between 16:00 and 18:00.')
    const ticketStep = view.steps.find((s) => s.id.startsWith('ticket:'))
    expect(ticketStep).toMatchObject({ state: 'changed', window: S01_WINDOW, detail: 'between 16:00 and 18:00' })
  })

  it('S01 work reported: the guest is asked whether it works, the repair step is done', () => {
    const view = viewAt('check', '2026-11-28T15:50:00.000Z')
    expect(view.pendingAsk).toEqual({ kind: 'resolution', checkId: 'event_15', question: 'Does everything work again?' })
    expect(view.headline).toBe('Does everything work again?')
    expect(stepStates(view)).toMatchObject({ understood: 'done', solved: 'current' })
    expect(view.steps.find((s) => s.id.startsWith('ticket:'))?.state).toBe('done')
    expect(view.messages.at(-1)).toMatchObject({ from: 'assistant', text: 'The technician says the boiler works again. Are the radiators warm?' })
  })

  it('only accepts a check for the current visit to the same job, even when timestamps match', () => {
    const { story, ids: { caseId, ticketId } } = s01Until('check')
    const ask = () => visibilityApi.guestCase(story.world(), caseId, viewDeps()).pendingAsk
    const previous = ask()
    const at = '2026-11-28T15:46:00.000Z'
    story.add(at, { type: 'ticket.reopened', ticketId, reason: 'Follow-up visit' })
    expect(ask()).toBeUndefined()
    story.add(at, { type: 'ticket.work_reported', ticketId, contractorId: asId('crew'), outcome: 'done',
      details: {}, sourceMessageId: asId('follow-up-report'), confidence: 1 })
    expect(ask()).toBeUndefined()
    story.add(at, { type: 'resolution.check_sent', caseId, ticketIds: [ticketId] })
    expect(ask()).toMatchObject({ kind: 'resolution' })
    expect(ask()).not.toEqual(previous)
    story.add(at, { type: 'guest.media_received', caseId, mediaId: asId('new-concern'), kind: 'photo', origin: 'guest',
      mime: 'image/jpeg', bytes: 1000, sha256: 'fixture', capturedLive: false })
    expect(ask()).toBeUndefined()
    const renewal = () => visibilityApi.guestCase(story.world(), caseId, viewDeps()).renewWorkCheckText
    expect(renewal()).toBe('Ask the completion question again')
    story.add(at, { type: 'human.offered', caseId, reason: 'agent_choice' })
    expect(ask()?.kind).toBe('human_offer')
    expect(renewal()).toBeUndefined()
    story.add(at, { type: 'human.offer_answered', caseId, accepted: false })
    expect(renewal()).toBeDefined()
    story.add(at, { type: 'ticket.reopened', ticketId, reason: 'Another visit required' })
    expect(renewal()).toBeUndefined()
  })

  it('S01 resolved: done only once the guest confirmed the fix', () => {
    const view = viewAt('resolved', '2026-11-28T16:15:00.000Z')
    expect(view.resolved).toBe(true)
    expect(view.headline).toBe('All done. We are glad everything works again.')
    expect(view.pendingAsk).toBeUndefined()
    expect(view.canRequestHuman).toBe(false)
    expect(view.canStartLiveSession).toBe(false)
    expect(Object.values(stepStates(view)).every((s) => s === 'done')).toBe(true)
    expect(view.updatedAt).toBe('2026-11-28T16:11:00.000Z')
  })
})

describe('guest home and media', () => {
  it('S01 home: unit, building, dates and the cases of the stay, newest first', () => {
    const { story, ids } = s01Until('dispatched')
    const second = story.openCase(S01, '2026-11-28T11:00:00.000Z', { source: 'guest', history: false })
    const other = story.openCase(S02, '2026-11-28T11:05:00.000Z')
    const home = visibilityApi.guestHome(story.world(), S01.reservationId, viewDeps())
    expect(home).toMatchObject({ unitLabel: 'Lindenhof Loft 31', buildingName: 'Lindenhof (Back building)', language: 'en' })
    expect(home.checkIn).toBe('2026-11-26T14:00:00.000Z')
    expect(home.checkOut).toBe('2026-12-01T10:00:00.000Z')
    expect(home.cases.map((c) => c.caseId)).toEqual([second, ids.caseId])
    expect(home.cases.map((c) => c.caseId)).not.toContain(other)
  })

  it('S01 media: a guest reads only media of their own cases that came from a guest or a live session', () => {
    const story = new Story()
    const caseId = story.openCase(S01, '2026-11-28T09:00:00.000Z', { history: false })
    const other = story.openCase(S02, '2026-11-28T09:00:00.000Z', { history: false })
    const media = (id: string, origin: 'guest' | 'contractor' | 'live_session' | 'reference', onCase = caseId) =>
      story.add('2026-11-28T09:05:00.000Z', { type: 'guest.media_received', caseId: onCase, mediaId: story.ids.next('media'), kind: 'photo', origin, mime: 'image/jpeg', bytes: 10, sha256: id, capturedLive: false })
    media('a', 'guest')
    media('b', 'contractor')
    media('c', 'live_session')
    media('d', 'guest', other)
    const world = story.world()
    const read = (n: number) => visibilityApi.guestMayReadMedia(world, S01.reservationId, asId<MediaId>(`media_${n}`))
    expect([read(1), read(2), read(3), read(4)]).toEqual([true, false, true, false])
    const uploads = visibilityApi.guestCase(world, caseId, viewDeps()).messages.filter(message => message.mediaIds.length)
    expect(uploads).toHaveLength(1)
    expect(uploads[0]?.mediaKinds).toEqual({ media_1: 'photo' })
  })

  it('S01 plan card shows the findings of the analysed guest photo', () => {
    const { story, ids } = s01Until('opened')
    const mediaId = story.ids.next('media')
    story.add('2026-11-28T09:01:00.000Z', { type: 'guest.media_received', caseId: ids.caseId, mediaId, kind: 'photo', origin: 'guest', mime: 'image/jpeg', bytes: 10, sha256: 'x', capturedLive: true })
    story.add('2026-11-28T09:01:30.000Z', {
      type: 'media.analyzed',
      caseId: ids.caseId,
      mediaId,
      purpose: 'device_error',
      verdict: 'significant',
      sameRoom: true,
      findings: [{ label: 'Display shows F.28', room: 'bathroom', severity: 'defect', mediaId, box: { x: 0.1, y: 0.2, w: 0.3, h: 0.1 }, alsoInReference: null }],
      comparedWith: [],
      openPoints: [],
      model: { provider: 'mock', model: 'vision' },
    })
    story.add('2026-11-28T09:02:00.000Z', {
      type: 'plan.proposed',
      caseId: ids.caseId,
      planId: ids.planId,
      version: 1,
      understanding: ['The boiler shows F.28.'],
      steps: [],
      asks: [],
      basedOnFacts: [],
      findingMediaIds: [mediaId],
    })
    const view = visibilityApi.guestCase(story.world(), ids.caseId, viewDeps())
    expect(view.plan?.findings).toEqual([{ mediaId, index: 0, label: 'Display shows F.28', room: 'bathroom', box: { x: 0.1, y: 0.2, w: 0.3, h: 0.1 } }])
    story.add('2026-11-28T09:03:00.000Z', { type: 'finding.confirmed', caseId: ids.caseId, mediaId, index: 0, confirmed: true }, { kind: 'guest', reservationId: S01.reservationId })
    const answered = visibilityApi.guestCase(story.world(), ids.caseId, viewDeps())
    expect(answered.plan?.findings[0]).toMatchObject({ index: 0, confirmed: true })
  })

  it('throws for a case that does not exist', () => {
    expect(() => visibilityApi.guestCase(new Story().world(), asId<CaseId>('case_404'), viewDeps())).toThrow(/case not found/)
  })
})

it('uses the newer staff repair check instead of an earlier unanswered self-help instruction', () => {
  const story = new Story()
  const caseId = story.openCase(S01, '2026-11-28T09:00:00.000Z', { history: false })
  const ask = () => visibilityApi.guestCase(story.world(), caseId, viewDeps()).pendingAsk?.kind
  const attempt = (at: string, n: number) =>
    story.add(at, { type: 'self_help.attempted', caseId, stepId: 'open_radiator_valve', attempt: n, via: 'chat' })
  attempt('2026-11-28T09:01:00.000Z', 1)
  story.add('2026-11-28T09:02:00.000Z', { type: 'case.taken_over', caseId, staffId: asId<StaffId>('crew-coordinator') })
  expect(ask()).toBe('self_help_result')
  story.add('2026-11-28T09:30:00.000Z', { type: 'resolution.check_sent', caseId, ticketIds: [] })
  expect(ask()).toBe('resolution')
  attempt('2026-11-28T09:40:00.000Z', 2)
  expect(ask()).toBe('self_help_result')
})
