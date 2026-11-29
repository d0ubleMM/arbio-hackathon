import { CLEAN_TINY_JPEG as JPEG } from '@adapters/gemini/media-samples'
import { describe, expect, it } from 'vitest'
import { decisionApi } from '@core/decision'
import { asId } from '@core/contracts'
import type { CaseId, LiveInspectionResult, LiveInspectionService, LiveSessionBrief, MediaId, ReservationId } from '@core/contracts'
import { createMockLiveInspection } from '@adapters/mock'
import { createEngineWithIo } from './engine'
import type { EngineHandle } from './engine'
import { createLiveSink } from './live-sink'
import { fakeCore, fakeIo, inHouseReservation, testDeps } from './test-support'

function liveSetup(acousticReactions = false) {
  const absorbed: { caseId: CaseId; stills: MediaId[]; sessionId: string }[] = []
  const core = fakeCore({
    absorbLiveResult: (_world, caseId, result, mediaIds) => {
      absorbed.push({ caseId, stills: mediaIds.stills, sessionId: result.sessionId })
      return [
        {
          actor: { kind: 'agent', component: 'live' },
          payload: {
            type: 'live.session_completed',
            caseId,
            sessionId: result.sessionId,
            endReason: result.endReason,
            summary: result.summary,
            stillIds: mediaIds.stills,
            clipIds: mediaIds.clips,
            missingEvidence: result.missingEvidence,
          },
        },
      ]
    },
  })
  if (acousticReactions) core.decision = { ...core.decision, react: decisionApi.react }
  let engine: EngineHandle | undefined
  const base = testDeps({ core })
  const sink = createLiveSink({ media: base.deps.media, uploadValidator: base.deps.security.uploadValidator, logger: base.logger, host: () => engine })
  const live = createMockLiveInspection(sink)
  const deps = { ...base.deps, extensions: { live }, config: { ...base.deps.config, features: { ...base.deps.config.features, liveInspection: true } } }
  engine = createEngineWithIo(deps, fakeIo())
  return { engine, live, sink, deps, absorbed, logger: base.logger }
}

describe('live sessions through the sink', () => {
  it('starts a session, stores its stills as case media and takes the result over', async () => {
    const { engine, live, deps, absorbed } = liveSetup()
    await engine.start()
    const caseId = await engine.openCase({ reservationId: inHouseReservation(deps).id, channel: 'web' })
    const started = await engine.startLiveSession({ caseId })
    if (!started.ok) throw new Error(started.reason)
    expect(started.sessionToken).not.toBe('')
    expect(engine.world().cases[caseId]?.liveSession).toMatchObject({ status: 'started', sessionId: started.sessionId })

    await live.complete(started.sessionId)
    const media = engine.world().cases[caseId]?.media ?? []
    expect(media.length).toBe(1)
    expect(media[0]).toMatchObject({ origin: 'live_session', capturedLive: true })
    const stored = await deps.media.getMeta(media[0]?.mediaId ?? asId<MediaId>('none'))
    expect(stored).toMatchObject({ origin: 'live_session', caseId, capturedLive: true, mime: 'image/jpeg' })
    expect(absorbed).toEqual([{ caseId, stills: [media[0]?.mediaId], sessionId: started.sessionId }])
    expect(engine.world().cases[caseId]?.liveSession?.status).toBe('completed')
  })

  it('refuses media for a case without a running session and media that is not what it claims', async () => {
    const { engine, sink, deps } = liveSetup()
    await engine.start()
    const caseId = await engine.openCase({ reservationId: inHouseReservation(deps).id, channel: 'web' })
    await expect(sink.storeMedia({ caseRef: caseId, bytes: JPEG, mime: 'image/jpeg', kind: 'photo' })).rejects.toThrow('no live session')
    await engine.startLiveSession({ caseId })
    await expect(sink.storeMedia({ caseRef: caseId, bytes: new Uint8Array([1, 2, 3, 4]), mime: 'image/jpeg', kind: 'photo' })).rejects.toThrow('refused')
  })

  it('loads stored media and ignores a result for a session the case does not have', async () => {
    const { engine, sink, deps, absorbed, logger } = liveSetup()
    await engine.start()
    const caseId = await engine.openCase({ reservationId: inHouseReservation(deps).id, channel: 'web' })
    await engine.startLiveSession({ caseId })
    const { mediaRef } = await sink.storeMedia({ caseRef: caseId, bytes: JPEG, mime: 'image/jpeg', kind: 'photo' })
    expect(await sink.loadMedia(mediaRef)).toEqual({ bytes: JPEG, mime: 'image/jpeg' })
    expect(await sink.loadMedia('med_missing')).toBeUndefined()

    const forged: LiveInspectionResult = {
      sessionId: 'someone-else',
      caseRef: caseId,
      startedAt: '2026-11-28T09:00:00.000Z',
      endedAt: '2026-11-28T09:05:00.000Z',
      endReason: 'complete',
      facts: [],
      selfHelp: [],
      stills: [],
      clips: [],
      transcript: [],
      summary: [],
      missingEvidence: [],
    }
    await sink.completed(forged)
    expect(absorbed).toEqual([])
    expect(logger.lines.some((line) => line.message.includes('no matching session'))).toBe(true)
  })

  it('attaches only media stored for this case to the result', async () => {
    const { engine, sink, deps, absorbed } = liveSetup()
    await engine.start()
    const caseId = await engine.openCase({ reservationId: inHouseReservation(deps).id, channel: 'web' })
    const started = await engine.startLiveSession({ caseId })
    if (!started.ok) throw new Error(started.reason)
    const { mediaRef } = await sink.storeMedia({ caseRef: caseId, bytes: JPEG, mime: 'image/jpeg', kind: 'photo' })
    await sink.completed({
      sessionId: started.sessionId,
      caseRef: caseId,
      startedAt: '2026-11-28T09:00:00.000Z',
      endedAt: '2026-11-28T09:05:00.000Z',
      endReason: 'complete',
      facts: [],
      selfHelp: [],
      stills: [
        { mediaRef, label: 'display', atSeconds: 3 },
        { mediaRef: 'med_of_another_case', label: 'x', atSeconds: 4 },
      ],
      clips: [],
      transcript: [],
      summary: [],
      missingEvidence: [],
    })
    expect(absorbed[0]?.stills).toEqual([mediaRef])
  })

  it('takes a result over only once, even if the live engine delivers it twice', async () => {
    const { engine, live, deps, absorbed, sink } = liveSetup()
    await engine.start()
    const caseId = await engine.openCase({ reservationId: inHouseReservation(deps).id, channel: 'web' })
    const started = await engine.startLiveSession({ caseId })
    if (!started.ok) throw new Error(started.reason)
    const result = await live.complete(started.sessionId)
    await sink.completed(result)
    expect(absorbed.length).toBe(1)
    expect(engine.eventsOfCase(caseId).filter((event) => event.payload.type === 'live.session_completed').length).toBe(1)
  })

  it('redacts the initial brief and subsequent guest speech for the same reservation', async () => {
    const reservationId = asId<ReservationId>('rsv-3eeb36b503f1')
    const briefs: LiveSessionBrief[] = []
    let redactTurn: ((text: string) => string) | undefined
    const core = fakeCore({
      liveBrief: (_world, caseId) => ({
        caseRef: 'whatever-decision-put-here',
        language: 'en',
        category: null,
        trigger: 'guest_called',
        openPoints: ['Letter on the table addressed to Anna Zielińska'],
        wantedFacts: [],
        knownFacts: [
          { key: 'case.problem', value: 'Anna Zielińska here, call me on +49 151 2345678, the heating is off' },
          { key: 'heating.error_code', value: 'F.28' },
          { key: 'heating.room_temperature_c', value: 15 },
        ],
        selfHelp: [{ id: 'reset', instruction: 'Press the reset button for about 3 seconds.' }],
        wantedEvidence: [],
        reference: [],
        limits: { maxSeconds: 300, maxStills: 4, maxClipSeconds: 20 },
      }),
    })
    const base = testDeps({ core, liveFeature: true })
    const live: LiveInspectionService = {
      create: async (brief, options) => {
        redactTurn = options?.redact
        briefs.push(brief)
        return { sessionId: 'live-1', sessionToken: 'token-1', expiresAt: '2026-11-28T10:00:00.000Z' }
      },
      attach: () => false,
      end: async () => undefined,
    }
    const engine = createEngineWithIo({ ...base.deps, extensions: { live } }, fakeIo())
    await engine.start()
    const caseId = await engine.openCase({ reservationId, channel: 'web' })
    expect(await engine.startLiveSession({ caseId })).toEqual({ ok: true, sessionId: 'live-1', sessionToken: 'token-1' })
    expect(redactTurn).toBeTypeOf('function')
    const spoken = redactTurn!('Anna Zielińska here. The boiler says F.28.')
    expect(spoken).not.toContain('Zielińska')
    expect(spoken).toContain('F.28')
    const sent = JSON.stringify(briefs[0])
    expect(sent).not.toContain('Zieli')
    expect(sent).not.toContain('2345678')
    expect(briefs[0]?.caseRef).toBe(caseId)
    expect(briefs[0]?.knownFacts.slice(1)).toEqual([
      { key: 'heating.error_code', value: 'F.28' },
      { key: 'heating.room_temperature_c', value: 15 },
    ])
    expect(briefs[0]?.selfHelp[0]?.instruction).toBe('Press the reset button for about 3 seconds.')
  })

  it('fails clearly when used before the engine exists', async () => {
    const base = testDeps()
    const sink = createLiveSink({ media: base.deps.media, uploadValidator: base.deps.security.uploadValidator, logger: base.logger, host: () => undefined })
    await expect(sink.storeMedia({ caseRef: 'c', bytes: JPEG, mime: 'image/jpeg', kind: 'photo' })).rejects.toThrow('not ready')
    sink.progress({ type: 'started', sessionId: 's', caseRef: 'c', at: '2026-11-28T09:00:00.000Z' })
    expect(base.logger.lines.at(-1)?.message).toBe('live session progress')
  })
})

it('attributes solo acoustic turns to the running case and drops a revoked or replaced connection', async () => {
  const { engine, sink, deps } = liveSetup()
  await engine.start()
  const reservation = inHouseReservation(deps)
  const caseId = await engine.openCase({ reservationId: reservation.id, channel: 'web' })
  const started = await engine.startLiveSession({ caseId })
  if (!started.ok) throw new Error(started.reason)
  const emotion = { label: 'upset', confidence: 0.9, model: 'local' } as const
  const turn = { caseRef: caseId, sessionId: started.sessionId, messageId: 'fixture-turn', text: 'The tap drips.', emotion }
  sink.guestVoiceTurn!(turn, () => true)
  let active = true
  sink.guestVoiceTurn!({ ...turn, messageId: 'revoked-turn' }, () => active)
  active = false
  sink.guestVoiceTurn!({ ...turn, sessionId: 'past-session' }, () => true)
  await engine.submit([])
  const messages = engine.eventsOfCase(caseId).filter(e => e.payload.type === 'guest.message_received')
  expect(messages).toHaveLength(1)
  expect(messages[0]).toMatchObject({ actor: { kind: 'guest', reservationId: reservation.id }, payload: {
    via: 'live_session', voiceSource: 'call', mediaIds: [], voiceEmotion: emotion, text: turn.text,
  } })
})

it('hands a solo inspection to a colleague on the first distressed turn and deduplicates a transcript-free retry', async () => {
  const { engine, sink, deps } = liveSetup(true)
  await engine.start()
  const reservation = inHouseReservation(deps)
  const caseId = await engine.openCase({ reservationId: reservation.id, channel: 'web' })
  const started = await engine.startLiveSession({ caseId })
  if (!started.ok) throw new Error(started.reason)
  const turn = { caseRef: caseId, sessionId: started.sessionId, messageId: 'live-no-stt', text: '',
    emotion: { label: 'upset', confidence: 0.92, model: 'local' } as const }
  expect(await sink.guestVoiceTurn!(turn, () => true)).toBe('handover')
  expect(await sink.guestVoiceTurn!(turn, () => true)).toBe('discarded')
  const ledger = engine.eventsOfCase(caseId).map(e => e.payload)
  expect(ledger.filter(p => p.type === 'guest.message_received')).toHaveLength(1)
  expect(ledger.filter(p => p.type === 'case.handed_over' && p.reason === 'guest_distress')).toHaveLength(1)
})
