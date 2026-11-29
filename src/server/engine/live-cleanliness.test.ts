import { expect, it } from 'vitest'
import { asId, isoTime, RESERVED_FACTS } from '@core/contracts'
import type { EventId, LiveCleanlinessComparison, LiveInspectionResult, LiveInspectionService } from '@core/contracts'
import { decisionApi } from '@core/decision'
import { ticketCreated } from '@core/state/fixtures'
import { viewOf } from '@core/decision/case-view'
import { proposePlan } from '@core/decision/plan'
import { dispatchEvents } from '@core/reconciler/dispatch-events'
import { dispatchPhase } from '@core/reconciler/dispatch'
import { reconcilerApi } from '@core/reconciler'
import { createEngineWithIo } from './engine'
import { fakeCore, fakeIo, inHouseReservation, testDeps } from './test-support'

it('processes the live completion once across retransmission, then waits for access for this particular visit', async () => {
  const live: LiveInspectionService = {
    create: async () => ({ sessionId: 'comparison-session', sessionToken: 'local-only', expiresAt: '2026-12-01T00:00:00Z' }),
    attach: () => false, end: async () => {},
  }
  const core = fakeCore({ liveBrief: decisionApi.liveBrief, absorbLiveResult: decisionApi.absorbLiveResult,
    decisionReact: decisionApi.react, reconcile: reconcilerApi.reconcile, reconcilerReact: reconcilerApi.react })
  const { deps } = testDeps({ core, live, liveFeature: true })
  const engine = createEngineWithIo(deps, fakeIo())
  await engine.start()
  try {
    const stay = inHouseReservation(deps)
    const id = await engine.openCase({ reservationId: stay.id, channel: 'web' })
    const actor = { kind: 'system', component: 'synthetic-test' } as const
    await engine.submit([{ actor, payload: { type: 'case.classified', caseId: id, playbookId: 'cleanliness', category: 'cleanliness',
      confidence: 1, model: { provider: 'mock', model: 'fixture' } } },
      { actor, payload: { type: 'facts.asserted', caseId: id, source: 'guest_answer', assertions: [
        { key: 'cleanliness.issue', value: 'bathroom_dirty', provenance: 'guest_confirmed', at: isoTime(deps.clock.now()) },
        { key: RESERVED_FACTS.accessMode, value: 'entry_consented', provenance: 'guest_confirmed',
          at: isoTime(deps.clock.now()), sourceEventId: asId('another-plan') },
      ] } }])
    const session = await engine.startLiveSession({ caseId: id })
    expect(session.ok).toBe(true)
    if (!session.ok) throw new Error('test session failed to start')
    const result: LiveInspectionResult = {
      sessionId: session.sessionId, caseRef: id, startedAt: deps.clock.now().toISOString(), endedAt: deps.clock.now().toISOString(),
      endReason: 'complete', facts: [], transcript: [], selfHelp: [], stills: [], clips: [], missingEvidence: [], summary: [],
      cleanlinessComparison: { verdict: 'unclear', sameArea: false, observation: 'Kein Referenzbild.',
        currentDirt: { area: 'bathroom', observation: 'Im Waschbecken sind Haare sichtbar.' } },
    }
    await Promise.all([engine.completeLiveSession(result), engine.completeLiveSession(result)])
    const jobs = () => Object.values(engine.world().tickets).filter(t => t.caseIds.includes(id))
    expect(jobs()).toHaveLength(1)
    const job = jobs()[0]
    expect(job).toMatchObject({ team: 'cleaning', status: 'open', needsAccess: true, brief: { access: { mode: 'unknown' } } })
    const coreDeps = { ...deps, ...core, rules: deps.policyRules }
    const view = viewOf(engine.world(), id, coreDeps)!
    const cleaner = deps.directory.listContractors({ team: 'cleaning', buildingId: job.scope.buildingId })[0]
    expect(cleaner).toBeDefined()
    expect(dispatchEvents(engine.world(), job, cleaner, coreDeps)).toEqual([])
    expect(decisionApi.allowedActions(engine.world(), id, coreDeps).map(m => m.action.type)).toEqual(['propose_plan'])
    await engine.submit(proposePlan(view))
    const plan = engine.world().cases[id].plan!
    expect(plan.steps).toHaveLength(1)
    expect(plan.asks.map(ask => ask.kind)).toContain('entry_consent')
    expect(jobs()[0].status).toBe('open')
    await engine.submit([{ actor: { kind: 'guest', reservationId: stay.id }, payload: { type: 'plan.confirmed',
      caseId: id, planId: plan.planId, version: plan.version, answers: { access: 'guest_present', presence_window: plan.asks.find(ask => ask.kind === 'presence_window')!.options![0].id } } }])
    expect(jobs()).toHaveLength(1)
    expect(jobs()[0].brief.access.mode).toBe('guest_present')
    const confirmed = engine.world()
    const ticket = { ...jobs()[0], status: 'open' as const }
    const ready = { ...confirmed, tickets: { [ticket.id]: ticket }, questions: {} }
    const access = ticket.brief.access.window!
    const later = { from: isoTime(new Date(Date.parse(access.from) + 86_400_000)), to: isoTime(new Date(Date.parse(access.to) + 86_400_000)) }
    const partial = { from: access.from, to: later.from }
    for (const proposed of [partial, later, { from: access.to, to: access.to }]) {
      const answer = dispatchEvents(ready, ticket, cleaner, coreDeps, { window: proposed })
      expect(answer.map(e => e.payload.type)).toEqual(['question.asked'])
    }
    expect(dispatchEvents(ready, { ...ticket, window: later }, cleaner, coreDeps).map(e => e.payload.type)).toEqual(['question.asked'])
    expect(dispatchEvents(ready, ticket, cleaner, coreDeps, { window: access }).some(e => e.payload.type === 'ticket.dispatch_requested')).toBe(true)
    // Saturday's guest window is 10:00–12:00 local time in Berlin.
    expect(access.from).toBe('2026-11-28T09:00:00.000Z')
    expect(access.to).toBe('2026-11-28T11:00:00.000Z')
    const auto = (from: string, to: string, planned = ticket) => {
      const contractor = { ...cleaner, external: false, workingHours: { 6: [{ from, to }] } }
      return dispatchPhase({ ...ready, tickets: { [planned.id]: planned } },
        { ...coreDeps, directory: { ...coreDeps.directory, listContractors: () => [contractor] } }).map(e => e.payload)
    }
    expect(auto('15:00', '16:00').map(e => e.type)).toEqual(['question.asked'])
    const available = auto('09:00', '13:00')
    expect(available).toContainEqual(expect.objectContaining({ type: 'ticket.updated', changes: { window: access } }))
    expect(available).toContainEqual(expect.objectContaining({ type: 'ticket.dispatch_requested' }))
    const booked = { from: isoTime(new Date('2026-11-28T10:30Z')), to: isoTime(new Date('2026-11-28T10:45Z')) }
    expect(auto('10:00', '11:00', { ...ticket, window: booked }).map(e => e.type)).toEqual(['question.asked'])
    expect(auto('11:00', '12:00', { ...ticket, window: booked })).toContainEqual(expect.objectContaining({ type: 'ticket.updated', changes: { window: booked } }))
    const oldPlan = { ...confirmed.cases[id], plan: { ...confirmed.cases[id].plan!, confirmationEventId: asId<EventId>('superseded-confirmation') } }
    expect(dispatchEvents({ ...confirmed, cases: { ...confirmed.cases, [id]: oldPlan } }, jobs()[0], cleaner, coreDeps)).toEqual([])
  } finally { await engine.stop() }
})


it.each(['same job reopened', 'other job reopened', 'unchanged'] as const)(
  'rechecks the visit before committing a delayed live comparison: %s', async change => {
    const received: (LiveCleanlinessComparison | undefined)[] = []
    const core = fakeCore({
      absorbLiveResult(world, id, result, media, deps) {
        received.push(result.cleanlinessComparison)
        return decisionApi.absorbLiveResult(world, id, result, media, deps)
      },
    })
    const live: LiveInspectionService = {
      create: async () => ({ sessionId: 'guest-review', sessionToken: 'fixture', expiresAt: '2026-12-01T00:00:00Z' }),
      attach: () => false,
      end: async () => {},
    }
    const { deps } = testDeps({ core, live, liveFeature: true })
    const engine = createEngineWithIo(deps, fakeIo())
    await engine.start()
    try {
      const stay = inHouseReservation(deps)
      const caseId = await engine.openCase({ reservationId: stay.id, channel: 'web' })
      const scope = { level: 'reservation' as const, reservationId: stay.id, unitId: stay.unitId,
        buildingId: deps.directory.getUnit(stay.unitId)!.buildingId }
      const job = ticketCreated(undefined, [caseId], { team: 'cleaning', scope })
      const other = ticketCreated(asId('other-work'), [caseId], { scope })
      const actor = { kind: 'system', component: 'test' } as const
      await engine.submit([job, other].flatMap(ticket => [
        { actor, payload: ticket },
        { actor, payload: { type: 'ticket.work_reported' as const, ticketId: ticket.ticketId,
          contractorId: asId('fixture-crew'), outcome: 'done' as const, details: { workDone: 'cleaned' },
          sourceMessageId: asId('report-' + ticket.ticketId), confidence: 1 } },
      ]))
      const session = await engine.startLiveSession({ caseId })
      if (!session.ok) throw new Error('guest inspection could not start')
      if (change !== 'unchanged') {
        await engine.submit([{ actor, payload: { type: 'ticket.reopened',
          ticketId: change === 'same job reopened' ? job.ticketId : other.ticketId, reason: 'return visit' } }])
      }
      const comparison: LiveCleanlinessComparison = {
        verdict: 'dirty', sameArea: true, referencePurpose: 'before_work',
        referenceMediaId: 'before-first-visit', sourceTicketId: job.ticketId, observation: 'visible dirt',
      }
      const at = deps.clock.now().toISOString()
      await engine.completeLiveSession({
        caseRef: caseId, sessionId: session.sessionId, startedAt: at, endedAt: at, endReason: 'complete',
        cleanlinessComparison: comparison, facts: [], transcript: [], selfHelp: [], stills: [], clips: [],
        missingEvidence: [], summary: [],
      })
      expect(received).toHaveLength(1)
      if (change === 'same job reopened') {
        expect(received[0]).toMatchObject({ verdict: 'unclear', sameArea: false })
        expect(received[0]).not.toHaveProperty('sourceTicketId')
        expect(received[0]).not.toHaveProperty('referenceMediaId')
      } else {
        expect(received[0]).toEqual(comparison)
      }
    } finally {
      await engine.stop()
    }
  },
)
