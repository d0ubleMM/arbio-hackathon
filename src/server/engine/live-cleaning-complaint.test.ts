import { expect, it } from 'vitest'
import { isoTime, type EventPayload, type LiveCleanlinessComparison, type LiveInspectionService } from '@core/contracts'
import { decisionApi } from '@core/decision'
import { createEngineWithIo } from './engine'
import { fakeCore, fakeIo, inHouseReservation, testDeps } from './test-support'

const scenarios = [
  { name: 'old independent bathroom observation', update: 'kitchen_dirty', verdict: 'unclear', area: 'bathroom', jobs: 0 },
  { name: 'old bathroom observation one minute before the correction', later: true, update: 'kitchen_dirty', verdict: 'unclear', area: 'bathroom', jobs: 0 },
  { name: 'unconfirmed change after a confirmed bathroom complaint', inferred: true, update: 'kitchen_dirty', verdict: 'unclear', area: 'bathroom', jobs: 0 },
  { name: 'historical call with no recorded complaint area', legacy: true, verdict: 'unclear', area: 'bathroom', jobs: 1 },
  { name: 'old clean bathroom reference', update: 'kitchen_dirty', verdict: 'clean', jobs: 0 },
  { name: 'old dirty bathroom reference', update: 'kitchen_dirty', verdict: 'dirty', jobs: 0 },
  { name: 'current independent kitchen observation', update: 'kitchen_dirty', verdict: 'unclear', area: 'kitchen', jobs: 1 },
  { name: 'same bathroom confirmed again', update: 'bathroom_dirty', verdict: 'dirty', jobs: 1 },
  { name: 'unchanged bathroom observation', verdict: 'unclear', area: 'bathroom', jobs: 1 },
] as const

it.each(scenarios)('commits the applicable guest complaint for $name', async scenario => {
  const core = fakeCore({
    liveBrief: decisionApi.liveBrief,
    absorbLiveResult: decisionApi.absorbLiveResult,
    decisionReact: decisionApi.react,
  })
  const live: LiveInspectionService = {
    create: async () => ({ sessionId: 'complaint-review', sessionToken: 'fixture', expiresAt: '2026-12-01T00:00:00Z' }),
    attach: () => false,
    end: async () => {},
  }
  const { deps, clock } = testDeps({ core, live, liveFeature: true })
  const stay = inHouseReservation(deps)
  const directory = deps.directory
  const unit = directory.getUnit(stay.unitId)!
  const ref = deps.ids.next('media')
  const at = isoTime(deps.clock.now())
  deps.directory = { ...directory, getUnit: id => id === unit.id ? { ...unit, referenceMedia: [
    { mediaId: ref, room: 'bathroom', source: 'cleaning', cleaningComparisonApproved: true, takenAt: at },
  ] } : directory.getUnit(id) }
  const engine = createEngineWithIo(deps, fakeIo())
  await engine.start()
  try {
    const caseId = await engine.openCase({ reservationId: stay.id, channel: 'web', language: 'de' })
    const actor = { kind: 'guest' as const, reservationId: stay.id }
    const complaint = (value: string, inferred = false): EventPayload => ({ type: 'facts.asserted', caseId, source: inferred ? 'perception' : 'guest_answer',
      assertions: [{ key: 'cleanliness.issue', value, provenance: inferred ? 'inferred' : 'guest_confirmed', at: isoTime(clock.now()) }] })
    await engine.submit([
      { actor: { kind: 'agent', component: 'perception' }, payload: { type: 'case.classified', caseId,
        playbookId: 'cleanliness', category: 'cleanliness', confidence: 1, model: { provider: 'fixture', model: 'fixture' } } },
      ...('legacy' in scenario ? [] : [{ actor, payload: complaint('bathroom_dirty') }]),
    ])
    const session = await engine.startLiveSession({ caseId })
    if (!session.ok) throw Error('guest inspection failed')
    const comparison: LiveCleanlinessComparison = {
      verdict: scenario.verdict, sameArea: scenario.verdict !== 'unclear', observation: 'Geprüfte Aufnahme.',
      ...('area' in scenario ? { currentDirt: { area: scenario.area, observation: 'Sichtbarer Fleck.' } } :
        { referenceMediaId: ref, referencePurpose: 'clean_reference' }),
    }
    // Most scenarios use the same timestamp on both sides of the correction.
    if ('later' in scenario) clock.set(new Date(clock.now().getTime() + 60_000))
    if ('update' in scenario) await engine.submit([
      { actor, payload: { type: 'guest.message_received', caseId, messageId: deps.ids.next('message'), via: 'chat',
        text: scenario.update === 'kitchen_dirty' ? 'Korrektur: Nur die Küche, das Bad braucht keine Reinigung.' : 'Ja, es ist das Bad.',
        mediaIds: [] } },
      { actor, payload: complaint(scenario.update, 'inferred' in scenario) },
    ])
    await engine.completeLiveSession({ caseRef: caseId, sessionId: session.sessionId, startedAt: at, endedAt: isoTime(clock.now()),
      endReason: 'complete', facts: [], transcript: [], selfHelp: [], stills: [], clips: [], missingEvidence: [], summary: [],
      cleanlinessComparison: comparison })
    const cs = engine.world().cases[caseId]
    const jobs = cs.ticketIds.map(id => engine.world().tickets[id])
    expect(jobs).toHaveLength(scenario.jobs)
    if (scenario.jobs) {
      expect(jobs[0].brief.problem[0]).toBe('area' in scenario ? scenario.area : 'bathroom')
      expect(jobs[0].brief.access.mode).toBe('unknown')
    } else {
      expect(cs.liveSession?.cleanlinessComparison).toMatchObject({ verdict: 'unclear', sameArea: false })
      expect(cs.liveSession?.cleanlinessComparison).not.toHaveProperty('currentDirt')
      expect(cs.liveSession?.cleanlinessComparison).not.toHaveProperty('referenceMediaId')
      expect(cs.resolution.reportedWorked).toBeUndefined()
    }
  } finally {
    await engine.stop()
  }
})
