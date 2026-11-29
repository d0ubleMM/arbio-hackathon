import { expect, it } from 'vitest'
import { asId, isoTime, RESERVED_FACTS } from '@core/contracts'
import type { EventId, LiveInspectionResult, LiveInspectionService } from '@core/contracts'
import { decisionApi } from '@core/decision'
import { viewOf } from '@core/decision/case-view'
import { proposePlan } from '@core/decision/plan'
import { dispatchEvents } from '@core/reconciler/dispatch-events'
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
    const oldPlan = { ...confirmed.cases[id], plan: { ...confirmed.cases[id].plan!, confirmationEventId: asId<EventId>('superseded-confirmation') } }
    expect(dispatchEvents({ ...confirmed, cases: { ...confirmed.cases, [id]: oldPlan } }, jobs()[0], cleaner, coreDeps)).toEqual([])
  } finally { await engine.stop() }
})
