import { describe, expect, it } from 'vitest'
import {
  asId,
  type AllowedAction,
  type AnalyticsEvent,
  type CaseId,
  type IsoTime,
  type TimeWindow,
  type Clock,
  type DecisionContext,
  type LiveInspectionResult,
  type LiveProgressEvent,
  type LiveSessionBrief,
  type LiveSessionSink,
  type ModuleManifest,
  type RedactedText,
} from '@core/contracts'
import * as mock from './index'

/** Compile-time check: the module exports what the manifest promises, under these names. */
const manifest: ModuleManifest['@adapters/mock'] = mock
void manifest

function settableClock(start: string): Clock & { advance(ms: number): void } {
  let now = Date.parse(start)
  return { now: () => new Date(now), advance: ms => (now += ms) }
}

function context(allowed: AllowedAction[]): DecisionContext {
  return {
    caseId: asId<CaseId>('case-1'),
    language: 'de',
    status: 'open',
    playbook: null,
    facts: [],
    missingFacts: [],
    signals: [],
    recentTranscript: [{ from: 'guest', text: 'Heizung kalt' as RedactedText, at: asId<IsoTime>('2026-11-28T09:00:00.000Z') }],
    allowed,
  }
}

const MENU: AllowedAction[] = [
  { action: { type: 'ask_guest', factKey: 'heating.status' }, description: 'Ask what the heating does', acceptsFreeText: false },
  { action: { type: 'offer_human' }, description: 'Offer a person', acceptsFreeText: false },
]

describe('decision models', () => {
  it('the rule baseline always picks the first entry with confidence 1', async () => {
    const model = mock.createRuleBasedDecisionModel()
    expect(await model.decide(context(MENU))).toMatchObject({ choice: 0, confidence: 1 })
    expect((await model.decide(context([]))).choice).toBe(0)
  })

  it('the scripted model replays, then falls back to the baseline', async () => {
    const script = [{ choice: 1, confidence: 0.8, rationale: 'guest asked for a person' }]
    const model = mock.createScriptedDecisionModel(script)
    expect((await model.decide(context(MENU))).choice).toBe(1)
    expect(await model.decide(context(MENU))).toMatchObject({ choice: 0, confidence: 1 })
    expect(script).toEqual([{ choice: 1, confidence: 0.8, rationale: 'guest asked for a person' }])
  })
})

describe('speech', () => {
  it('transcribes text bytes as text and other audio as a fixed sentence', async () => {
    const stt = mock.createMockSpeechToText()
    const spoken = await stt.transcribe({ audio: new TextEncoder().encode('Erledigt, Kartusche getauscht.'), mime: 'audio/ogg' })
    expect(spoken.text).toBe('Erledigt, Kartusche getauscht.')
    expect(spoken.language).toBe('de')
    const wav = await mock.createMockTextToSpeech().synthesize({ text: 'Hallo', language: 'de' })
    const heard = await stt.transcribe({ audio: wav.audio, mime: wav.mime, languageHint: 'en' })
    expect(heard.text.length).toBeGreaterThan(10)
    expect(heard.language).toBe('en')
  })

  it('synthesises a valid WAV whose length grows with the text', async () => {
    const tts = mock.createMockTextToSpeech()
    const short = await tts.synthesize({ text: 'Ok', language: 'en' })
    const long = await tts.synthesize({ text: 'Der Techniker kommt heute um 16 Uhr, bitte seien Sie zu Hause.', language: 'de' })
    expect(short.mime).toBe('audio/wav')
    const header = new TextDecoder().decode(long.audio.slice(0, 4)) + new TextDecoder().decode(long.audio.slice(8, 12))
    expect(header).toBe('RIFFWAVE')
    const view = new DataView(long.audio.buffer, long.audio.byteOffset)
    expect(view.getUint32(40, true)).toBe(long.audio.length - 44)
    expect(long.audio.length).toBeGreaterThan(short.audio.length)
    const chunks: number[] = []
    await tts.stream?.({ text: 'Hallo Welt', language: 'de' }, pcm => chunks.push(pcm.length))
    expect(chunks.reduce((sum, length) => sum + length, 0)).toBeGreaterThan(0)
  })
})

describe('messaging', () => {
  it('records sends with timestamps and serves registered media', async () => {
    const clock = settableClock('2026-11-28T10:00:00.000Z')
    const channel = mock.createMockMessaging({ clock })
    const { providerMessageId } = await channel.send({ toE164: '+4915555501001', content: { kind: 'text', text: 'Neuer Auftrag' } })
    expect(channel.sent()).toEqual([{ at: '2026-11-28T10:00:00.000Z', toE164: '+4915555501001', content: { kind: 'text', text: 'Neuer Auftrag' }, providerMessageId }])
    channel.registerMedia('https://media.example/1', new Uint8Array([1, 2, 3]), 'audio/ogg')
    expect(await channel.downloadMedia({ kind: 'audio', url: 'https://media.example/1' })).toEqual({ bytes: new Uint8Array([1, 2, 3]), mime: 'audio/ogg' })
    await expect(channel.downloadMedia({ kind: 'audio', url: 'https://media.example/2' })).rejects.toThrow()
    channel.clear()
    expect(channel.sent()).toEqual([])
    const next = await channel.send({ toE164: '+4915555501001', content: { kind: 'text', text: 'x' } })
    expect(next.providerMessageId).not.toBe(providerMessageId)
  })

  it('never verifies a webhook: nothing can sign for a mock, whatever the request carries', () => {
    // Security audit access-1 / inbound-1 / storage-1: the mock used to answer true for every request.
    const channel = mock.createMockMessaging()
    const rawBody = new TextEncoder().encode('[]')
    for (const headers of [{}, { authorization: 'Bearer anything' }, { 'x-test-signature': 'good' }]) {
      expect(channel.verifyWebhook({ method: 'POST', url: 'https://demo.example.org/webhooks/vonage/inbound', headers, rawBody })).toBe(false)
    }
    expect(mock.createMockMessaging({ channel: 'sms' }).verifyWebhook({ method: 'POST', url: '/', headers: {}, rawBody })).toBe(false)
  })

  it('accepts normalised inbound messages and drops everything else', () => {
    const channel = mock.createMockMessaging()
    const valid = { providerMessageId: 'in-1', fromE164: '+4915555501001', at: '2026-11-28T10:05:00.000Z', text: 'Komme um 16 Uhr' }
    expect(channel.parseInbound([valid])).toEqual([valid])
    expect(channel.parseInbound({ messages: [valid] })).toHaveLength(1)
    expect(channel.parseInbound([{ ...valid, fromE164: '015555501001' }, { ...valid, extra: 'x' }, { ...valid, text: undefined }, 'junk', null])).toEqual([])
    expect(channel.parseInbound(undefined)).toEqual([])
    expect(channel.parseStatus([{ providerMessageId: 'mock-msg-000001', status: 'read', at: '2026-11-28T10:06:00.000Z' }, { status: 'bogus' }])).toHaveLength(1)
  })
})

describe('verification', () => {
  const START = { toE164: '+4915555501001', channel: 'sms', locale: 'de', brand: 'Arbio' } as const

  it('accepts the code of a request once', async () => {
    const service = mock.createMockVerification({ clock: settableClock('2026-11-28T10:00:00.000Z') })
    const { requestId } = await service.start(START)
    const code = service.codeFor(requestId)
    expect(code).toMatch(/^\d{6}$/)
    expect(await service.check({ requestId, code: code ?? '' })).toEqual({ ok: true })
    expect(service.codeFor(requestId)).toBeUndefined()
    expect(await service.check({ requestId, code: code ?? '' })).toEqual({ ok: false, reason: 'not_found' })
  })

  it('draws the code at random: it cannot be computed from the request id or the position in the sequence', async () => {
    // Security audit models-6 / access-4 / inbound-16 / storage-13: the code used to be a public function of a counter.
    const first = mock.createMockVerification()
    const second = mock.createMockVerification()
    const derived: boolean[] = []
    const same: boolean[] = []
    for (let i = 0; i < 8; i += 1) {
      const a = await first.start(START)
      const b = await second.start(START)
      expect(a.requestId).toBe(b.requestId)
      derived.push(first.codeFor(a.requestId) === mock.codeForRequestId(a.requestId))
      same.push(first.codeFor(a.requestId) === second.codeFor(b.requestId))
    }
    // Eight six-digit draws agree with a fixed list with probability 10^-48.
    expect(derived).toContain(false)
    expect(same).toContain(false)
    // What an outsider could compute beforehand does not pass.
    const target = await first.start(START)
    const guess = mock.codeForRequestId(target.requestId)
    if (guess !== first.codeFor(target.requestId)) expect(await first.check({ requestId: target.requestId, code: guess })).toEqual({ ok: false, reason: 'wrong_code' })
  })

  it('hands every new code to the local announcer, and to nobody else', async () => {
    const announced: { requestId: string; code: string }[] = []
    const service = mock.createMockVerification({ onCode: (requestId, code) => announced.push({ requestId, code }) })
    const started = await service.start(START)
    // The port's answer carries the request id only.
    expect(started).toEqual({ requestId: started.requestId })
    expect(announced).toEqual([{ requestId: started.requestId, code: service.codeFor(started.requestId) }])
    expect(await service.check({ requestId: started.requestId, code: announced[0]?.code ?? '' })).toEqual({ ok: true })
  })

  it('still starts a request when the announcer fails', async () => {
    const service = mock.createMockVerification({
      onCode: () => {
        throw new Error('terminal closed')
      },
    })
    const { requestId } = await service.start(START)
    expect(service.codeFor(requestId)).toMatch(/^\d{6}$/)
  })

  it('derives the code from the request id only when a test asks for it', async () => {
    const service = mock.createMockVerification({ deterministicCodes: true })
    const again = mock.createMockVerification({ deterministicCodes: true })
    for (let i = 0; i < 3; i += 1) {
      const { requestId } = await service.start(START)
      await again.start(START)
      expect(service.codeFor(requestId)).toBe(mock.codeForRequestId(requestId))
      expect(again.codeFor(requestId)).toBe(service.codeFor(requestId))
    }
  })

  it('allows three attempts', async () => {
    const service = mock.createMockVerification({ clock: settableClock('2026-11-28T10:00:00.000Z') })
    const { requestId } = await service.start({ toE164: '+4915555501001', channel: 'sms', locale: 'de', brand: 'Arbio' })
    const code = service.codeFor(requestId) ?? ''
    const wrong = code === '000000' ? '111111' : '000000'
    expect((await service.check({ requestId, code: wrong })).reason).toBe('wrong_code')
    expect((await service.check({ requestId, code: wrong })).reason).toBe('wrong_code')
    expect((await service.check({ requestId, code: wrong })).reason).toBe('wrong_code')
    expect(await service.check({ requestId, code })).toEqual({ ok: false, reason: 'too_many_attempts' })
  })

  it('expires after five minutes and can be cancelled', async () => {
    const clock = settableClock('2026-11-28T10:00:00.000Z')
    const service = mock.createMockVerification({ clock })
    const first = await service.start({ toE164: '+4915555501001', channel: 'sms', locale: 'de', brand: 'Arbio' })
    const second = await service.start({ toE164: '+4915555501001', channel: 'sms', locale: 'de', brand: 'Arbio' })
    expect(first.requestId).not.toBe(second.requestId)
    clock.advance(5 * 60_000)
    expect((await service.check({ requestId: first.requestId, code: '123456' })).reason).toBe('wrong_code')
    clock.advance(1)
    expect(await service.check({ requestId: first.requestId, code: service.codeFor(first.requestId) ?? '' })).toEqual({ ok: false, reason: 'expired' })
    await service.cancel(second.requestId)
    expect((await service.check({ requestId: second.requestId, code: '123456' })).reason).toBe('not_found')
  })
})

describe('memory analytics', () => {
  let seq = 0
  function row(partial: Omit<Partial<AnalyticsEvent>, 'at'> & { type: string; at: string }): AnalyticsEvent {
    seq += 1
    return { eventId: `evt-${seq}`, seq, actorKind: 'agent', labels: {}, numbers: {}, ...partial, at: asId<IsoTime>(partial.at) }
  }
  const range = (from: string, to: string): TimeWindow => ({ from: asId<IsoTime>(from), to: asId<IsoTime>(to) })
  const week = range('2026-11-23T00:00:00.000Z', '2026-11-30T00:00:00.000Z')

  const rows: AnalyticsEvent[] = [
    // Case 1: heating in unit A, resolved after 90 minutes without the back office, one question.
    row({ type: 'case.opened', at: '2026-11-28T09:00:00.000Z', caseId: 'c1', unitId: 'uA', buildingId: 'bL' }),
    row({ type: 'case.classified', at: '2026-11-28T09:01:00.000Z', caseId: 'c1', unitId: 'uA', buildingId: 'bL', category: 'heating' }),
    row({ type: 'question.asked', at: '2026-11-28T09:05:00.000Z', caseId: 'c1', questionId: 'q1' }),
    row({ type: 'ticket.dispatched', at: '2026-11-28T09:10:00.000Z', caseId: 'c1', ticketId: 't1', team: 'maintenance', contractorKey: 'k-kow' }),
    row({ type: 'ticket.accepted', at: '2026-11-28T09:40:00.000Z', ticketId: 't1', team: 'maintenance', contractorKey: 'k-kow', numbers: { minutes_to_accept: 30 } }),
    row({ type: 'ticket.work_reported', at: '2026-11-28T10:20:00.000Z', ticketId: 't1', team: 'maintenance', contractorKey: 'k-kow', labels: { outcome: 'done' }, numbers: { on_time: 1 } }),
    row({ type: 'case.resolved', at: '2026-11-28T10:30:00.000Z', caseId: 'c1', category: 'heating', numbers: { minutes_to_resolve: 90, autonomous: 1 } }),
    // Case 2: heating in unit A again, reopened, resolved after 30 minutes with the back office.
    row({ type: 'case.opened', at: '2026-11-28T12:00:00.000Z', caseId: 'c2', unitId: 'uA', buildingId: 'bL', category: 'heating' }),
    row({ type: 'case.reopened', at: '2026-11-28T12:10:00.000Z', caseId: 'c2' }),
    row({ type: 'case.resolved', at: '2026-11-28T12:30:00.000Z', caseId: 'c2', numbers: { minutes_to_resolve: 30, autonomous: 0 } }),
    // A dispatch nobody accepted, on Saturday night.
    row({ type: 'ticket.dispatch_requested', at: '2026-11-28T22:15:00.000Z', ticketId: 't2', team: 'maintenance' }),
    // Outside the range.
    row({ type: 'case.opened', at: '2026-11-30T08:00:00.000Z', caseId: 'c3', unitId: 'uB', category: 'wifi' }),
  ]

  it('resets reports and accepts event IDs reused by a new simulation', async () => {
    const sink = mock.createMemorySink()
    const reports = mock.createMemoryAnalytics(sink)
    await sink.write(rows)
    expect(await reports.questionRate(week)).not.toEqual([])
    await sink.clear()
    expect(await reports.questionRate(week)).toEqual([])
    await sink.write(rows)
    expect(sink.rows()).toEqual(rows)
  })

  it('computes the five reports from the rows', async () => {
    const sink = mock.createMemorySink()
    await sink.write(rows)
    await sink.write(rows.slice(0, 3))
    expect(sink.rows()).toHaveLength(rows.length)
    const analytics = mock.createMemoryAnalytics(sink)

    expect(await analytics.contractorPunctuality(week)).toEqual([{ contractorKey: 'k-kow', jobs: 1, medianMinutesToAccept: 30, onTimeShare: 1, reopenedShare: 0 }])
    expect(await analytics.coverageGaps(week)).toEqual([
      { team: 'maintenance', weekday: 6, hour: 9, jobs: 1, medianMinutesToAccept: 30, unacceptedShare: 0 },
      { team: 'maintenance', weekday: 6, hour: 22, jobs: 1, medianMinutesToAccept: 0, unacceptedShare: 1 },
    ])
    expect(await analytics.repeatReports(week)).toEqual([{ buildingId: 'bL', unitId: 'uA', category: 'heating', cases: 2, reopened: 1 }])
    expect(await analytics.questionRate(week)).toEqual([{ weekStart: '2026-11-23', cases: 2, questions: 1, questionsPer100Cases: 50 }])
    expect(await analytics.resolutionTimes(week)).toEqual([{ category: 'heating', cases: 2, medianMinutesToResolve: 60, autonomousShare: 0.5 }])
    expect(await analytics.questionRate(range('2026-11-30T00:00:00.000Z', '2026-12-07T00:00:00.000Z'))).toEqual([
      { weekStart: '2026-11-30', cases: 1, questions: 0, questionsPer100Cases: 0 },
    ])
  })
})

describe('ticket system, lookup, authenticity', () => {
  it('keeps tickets with comments and close reasons', async () => {
    const system = mock.createSimulatedTicketSystem()
    const { externalId } = await system.create({ title: 'Therme F.28', description: 'Gastherme zeigt F.28', team: 'maintenance', priority: 'high', status: 'open', scopeLabel: 'Lindenhof Loft 31', buildingId: 'bL' })
    await system.update(externalId, { status: 'accepted', dueBy: undefined })
    await system.comment(externalId, 'Kommt heute 16:00')
    await system.close(externalId, 'fixed')
    expect(system.list()).toEqual([expect.objectContaining({ externalId, status: 'closed', closed: 'fixed', comments: ['Kommt heute 16:00'], title: 'Therme F.28' })])
    await expect(system.update('SIM-99999', { status: 'open' })).rejects.toThrow()
  })

  it('answers lookups deterministically and without people', async () => {
    const lookup = mock.createMockLookup()
    const first = await lookup.findTradespeople({ trade: 'Heizung', city: 'Berlin', urgent: true })
    expect(first).toEqual(await lookup.findTradespeople({ trade: 'Heizung', city: 'Berlin', urgent: true }))
    expect(first.every(provider => provider.url.includes('.example.'))).toBe(true)
    const help = await lookup.findApplianceHelp({ brand: 'Vaillant', model: 'ecoTEC plus', symptom: 'F.28', language: 'de' })
    expect(help[0].extract).toContain('F.28')
    expect(await lookup.checkAreaOutage({ kind: 'internet', city: 'Berlin', postalCode: '12047' })).toHaveLength(1)
    expect(await lookup.checkAreaOutage({ kind: 'power', city: 'Berlin', postalCode: '12047' })).toEqual([])
    expect((await mock.createNoopAuthenticity().check({ bytes: new Uint8Array([1]), mime: 'image/jpeg' })).verdict).toBe('unavailable')
  })
})

describe('live inspection', () => {
  function recordingSink() {
    const progress: LiveProgressEvent[] = []
    const completed: LiveInspectionResult[] = []
    const stored: { caseRef: string; mime: string }[] = []
    const sink: LiveSessionSink = {
      async storeMedia(input) {
        stored.push({ caseRef: input.caseRef, mime: input.mime })
        return { mediaRef: `ref-${stored.length}` }
      },
      async loadMedia() {
        return undefined
      },
      progress: event => progress.push(event),
      async completed(result) {
        completed.push(result)
      },
    }
    return { sink, progress, completed, stored }
  }

  const brief: LiveSessionBrief = {
    caseRef: 'case-1',
    language: 'de',
    category: 'heating',
    trigger: 'guest_called',
    openPoints: [],
    wantedFacts: [
      { key: 'heating.boiler_error_code', type: 'text', description: 'Error code on the boiler display' },
      { key: 'heating.status', type: 'enum', options: ['all_cold', 'lukewarm'], description: 'What the heating does' },
    ],
    knownFacts: [],
    selfHelp: [{ id: 'reset_boiler_once', instruction: 'Reset the boiler once' }],
    wantedEvidence: [
      { id: 'boiler_display', description: 'Display of the boiler', kind: 'still', required: true },
      { id: 'type_plate', description: 'Type plate', kind: 'still', required: false },
    ],
    reference: [],
    limits: { maxSeconds: 300, maxStills: 6, maxClipSeconds: 20 },
  }

  it('reports the canned F.28 inspection through the sink', async () => {
    const { sink, progress, completed, stored } = recordingSink()
    const live = mock.createMockLiveInspection(sink, { clock: settableClock('2026-11-28T10:00:00.000Z') })
    const { sessionId, sessionToken } = await live.create(brief)
    expect(sessionToken.length).toBeGreaterThan(20)
    const result = await live.complete(sessionId)
    expect(result.endReason).toBe('complete')
    expect(result.facts).toEqual([{ key: 'heating.boiler_error_code', value: 'F.28', confidence: 0.9 }])
    expect(result.selfHelp).toEqual([expect.objectContaining({ stepId: 'reset_boiler_once', worked: false })])
    expect(result.stills[0]).toMatchObject({ evidenceId: 'boiler_display', mediaRef: 'ref-1' })
    expect(result.missingEvidence).toEqual(['type_plate'])
    expect(result.summary[0]).toContain('F.28')
    expect(stored).toEqual([{ caseRef: 'case-1', mime: 'image/jpeg' }])
    expect(completed).toEqual([result])
    expect(progress.map(event => event.type)).toEqual(['started', 'evidence_captured', 'fact_reported', 'step_result', 'ended'])
    await expect(live.complete(sessionId)).rejects.toThrow()
    await live.end(sessionId, 'guest_ended')
    expect(completed).toHaveLength(1)
  })

  it('refuses unknown tokens and ends without facts', async () => {
    const { sink, completed } = recordingSink()
    const live = mock.createMockLiveInspection(sink)
    const sent: unknown[] = []
    let closedWith: number | undefined
    live.attach('wrong', { send: message => sent.push(message), onMessage: () => {}, onClose: () => {}, close: code => (closedWith = code) })
    expect(sent).toEqual([expect.objectContaining({ type: 'error' })])
    expect(closedWith).toBe(4401)
    const { sessionId } = await live.create(brief)
    await live.end(sessionId, 'guest_ended')
    expect(completed[0]).toMatchObject({ endReason: 'guest_ended', facts: [], stills: [] })
  })
})
