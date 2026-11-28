import { describe, expect, it } from 'vitest'
import type { CaseId, LiveEndReason, LiveInspectionResult, LiveInspectionService, LiveSessionId } from '@core/contracts'
import { createEngineWithIo } from './engine'
import type { EngineHandle } from './engine'
import { fakeCore, fakeIo, inHouseReservation, testDeps } from './test-support'

/**
 * Regression tests for the security audit's findings on live sessions (live-voice-8: sessions per case,
 * live-voice-x1: the room recording id), engine side.
 */

function result(sessionId: string, caseId: CaseId, over: Partial<LiveInspectionResult> = {}): LiveInspectionResult {
  return {
    sessionId: sessionId as LiveSessionId,
    caseRef: caseId,
    startedAt: '2026-11-28T12:00:00.000Z',
    endedAt: '2026-11-28T12:03:00.000Z',
    endReason: 'guest_ended',
    facts: [],
    selfHelp: [],
    stills: [],
    clips: [],
    transcript: [],
    summary: ['Hahn tropft.'],
    missingEvidence: [],
    ...over,
  }
}

/**
 * A live service that behaves like the real one where it matters here: ending a session hands its result back
 * to the engine and only then returns.
 */
function liveSetup() {
  let engine: EngineHandle | undefined
  let count = 0
  const running = new Map<string, CaseId>()
  const ended: { sessionId: string; reason: LiveEndReason }[] = []
  const live: LiveInspectionService = {
    async create(brief) {
      count += 1
      const sessionId = `live_${count}` as LiveSessionId
      running.set(sessionId, brief.caseRef as CaseId)
      return { sessionId, sessionToken: `token_${count}`, expiresAt: '2026-11-28T12:10:00.000Z' }
    },
    attach: () => false,
    async end(sessionId, reason) {
      const caseId = running.get(sessionId)
      if (caseId === undefined) return
      running.delete(sessionId)
      ended.push({ sessionId, reason })
      await engine?.completeLiveSession(result(sessionId, caseId, { endReason: reason }))
    },
  }
  const core = fakeCore({
    absorbLiveResult: (_world, caseId, absorbed, mediaIds) => [
      {
        actor: { kind: 'agent', component: 'live' },
        payload: { type: 'live.session_completed', caseId, sessionId: absorbed.sessionId, endReason: absorbed.endReason, summary: absorbed.summary, stillIds: mediaIds.stills, clipIds: mediaIds.clips, missingEvidence: absorbed.missingEvidence },
      },
    ],
  })
  const test = testDeps({ core, live, liveFeature: true })
  engine = createEngineWithIo(test.deps, fakeIo())
  return { engine, running, ended, deps: test.deps, clock: test.clock, logger: test.logger }
}

describe('live-voice-8: one live session per case', () => {
  it('refuses to mint a new token when the case closes or the stay reaches checkout', async () => {
    const { engine, deps, clock, running } = liveSetup()
    await engine.start()
    const stay = inHouseReservation(deps)
    const closed = await engine.openCase({ reservationId: stay.id, channel: 'whatsapp' })
    const open = await engine.openCase({ reservationId: stay.id, channel: 'web' })
    await engine.submit([{actor: {kind: 'guest', reservationId: stay.id}, payload: {type: 'case.resolved', caseId: closed, confirmedBy: 'guest'}}])
    expect(await engine.startLiveSession({ caseId: closed })).toEqual({ok: false, reason: 'not_available'})
    clock.set(new Date(stay.checkOut))
    expect(await engine.startLiveSession({ caseId: open })).toEqual({ok: false, reason: 'not_available'})
    expect(running.size).toBe(0)
    await engine.stop()
  })

  it('starting a second session ends the first, and the case knows the new one', async () => {
    const { engine, running, ended, deps } = liveSetup()
    await engine.start()
    const caseId = await engine.openCase({ reservationId: inHouseReservation(deps).id, channel: 'web' })
    const first = await engine.startLiveSession({ caseId })
    const second = await engine.startLiveSession({ caseId })
    if (!first.ok || !second.ok) throw new Error('start refused')
    expect(second.sessionId).not.toBe(first.sessionId)
    expect(ended).toEqual([{ sessionId: first.sessionId, reason: 'guest_ended' }])
    expect([...running.keys()]).toEqual([second.sessionId])
    expect(engine.world().cases[caseId]?.liveSession).toMatchObject({ status: 'started', sessionId: second.sessionId })
    // The first session's result was taken over when it was ended.
    const completed = engine.eventsOfCase(caseId).filter(event => event.payload.type === 'live.session_completed')
    expect(completed).toHaveLength(1)
    await engine.stop()
  })

  it('many starts at once leave exactly one session running', async () => {
    const { engine, running, deps } = liveSetup()
    await engine.start()
    const caseId = await engine.openCase({ reservationId: inHouseReservation(deps).id, channel: 'web' })
    const results = await Promise.all(Array.from({ length: 25 }, () => engine.startLiveSession({ caseId })))
    expect(results.every(started => started.ok)).toBe(true)
    // Ends that were not waited for (starts that raced) finish through the queue.
    await engine.tick()
    await new Promise(resolve => setTimeout(resolve, 20))
    await engine.tick()
    expect(running.size).toBe(1)
    expect(engine.world().cases[caseId]?.liveSession).toMatchObject({ status: 'started', sessionId: [...running.keys()][0] })
    await engine.stop()
  })

  it('a session of another case is left alone', async () => {
    const { engine, running, deps } = liveSetup()
    await engine.start()
    const reservation = inHouseReservation(deps)
    const a = await engine.openCase({ reservationId: reservation.id, channel: 'web' })
    const b = await engine.openCase({ reservationId: reservation.id, channel: 'web' })
    await engine.startLiveSession({ caseId: a })
    await engine.startLiveSession({ caseId: b })
    expect(running.size).toBe(2)
    await engine.stop()
  })
})

describe('live-voice-x1: the room recording id stays with the case', () => {
  it('keeps the recording id of a finished session for the case and out of application logs', async () => {
    const { engine, deps, logger } = liveSetup()
    await engine.start()
    const caseId = await engine.openCase({ reservationId: inHouseReservation(deps).id, channel: 'web' })
    const started = await engine.startLiveSession({ caseId })
    if (!started.ok) throw new Error('start refused')
    await engine.completeLiveSession(result(started.sessionId, caseId, { endReason: 'complete', roomRecording: { recordingId: 'ARCHIVE-PROBE-ID', durationSeconds: 120 } }))
    expect(engine.eventsOfCase(caseId).some(event => event.payload.type === 'live.session_completed')).toBe(true)
    expect(engine.liveRecordingsOf(caseId)).toEqual([{ caseId, sessionId: started.sessionId, recordingId: 'ARCHIVE-PROBE-ID', durationSeconds: 120, endedAt: '2026-11-28T12:03:00.000Z' }])
    expect(JSON.stringify(logger.lines)).not.toContain('ARCHIVE-PROBE-ID')
  })

  it('keeps the recording of a superseded session too, once, and nothing for a case it does not know', async () => {
    const { engine, deps } = liveSetup()
    await engine.start()
    const caseId = await engine.openCase({ reservationId: inHouseReservation(deps).id, channel: 'web' })
    const started = await engine.startLiveSession({ caseId })
    if (!started.ok) throw new Error('start refused')
    const late = result('live_superseded', caseId, { roomRecording: { recordingId: 'ARCHIVE-LATE' } })
    await engine.completeLiveSession(late)
    await engine.completeLiveSession(late)
    await engine.completeLiveSession(result('live_x', 'case_unknown' as CaseId, { roomRecording: { recordingId: 'ARCHIVE-NOWHERE' } }))
    await engine.completeLiveSession(result(started.sessionId, caseId, { roomRecording: { recordingId: 'not an id\nwith a line break' } }))
    expect(engine.liveRecordingsOf(caseId).map(note => note.recordingId)).toEqual(['ARCHIVE-LATE'])
    expect(engine.liveRecordingsOf('case_unknown' as CaseId)).toEqual([])
  })
})
