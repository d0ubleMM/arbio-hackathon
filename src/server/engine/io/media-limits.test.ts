import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { CaseId, EventPayload, GuestMediaReceived, InboundChannelMessage, MediaKind, NewEvent, PerceptionModel, TicketId, EffectId, IsoTime } from '@core/contracts'
import { createMockPerception } from '@adapters/mock'
import { createEngineIoWith } from './index'
import { createFfmpegTools, type CommandRunner } from './media-tools'
import { createHarness, Log, opened, S01, ticketCreated, type Harness } from './test-support'

/**
 * Guest media must always end in an analysis (or a clear "could not"), the authenticity check must see what the
 * guest really sent, and no more video or sound than the policy allows is processed and passed on.
 */

const CASE = asId<CaseId>('case_limits')
const ORIGINAL = new TextEncoder().encode('original-video-with-provenance-manifest')
const SANITISED = new TextEncoder().encode('sanitised-pictures-only')
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, ...new Array(64).fill(9)])

function ofType<T extends EventPayload['type']>(events: NewEvent[], type: T): Extract<EventPayload, { type: T }>[] {
  return events.map(event => event.payload).filter((payload): payload is Extract<EventPayload, { type: T }> => payload.type === type)
}

/** Plays ffmpeg: records the arguments and writes the given bytes where ffmpeg would write its output. */
function recordingRunner(outputs: { video: Uint8Array; audio: Uint8Array }): CommandRunner & { runs: (readonly string[])[] } {
  const runs: (readonly string[])[] = []
  const runner: CommandRunner = async (_binary, args) => {
    runs.push(args)
    await writeFile(args[args.length - 1] ?? '', args.includes('-an') ? outputs.video : outputs.audio)
    return 'ok'
  }
  return Object.assign(runner, { runs })
}

function pairs(args: readonly string[]): string[] {
  return args.slice(0, -1).map((arg, index) => `${arg} ${args[index + 1] ?? ''}`)
}

function setup(perception?: Partial<PerceptionModel>, runner?: CommandRunner) {
  const harness = createHarness()
  const base = createMockPerception()
  harness.deps.models.perception = { ...base, ref: base.ref, ...perception }
  const log = new Log(harness)
  log.add(opened(CASE, S01.reservationId, S01.unitId, S01.buildingId))
  log.add({ type: 'case.classified', caseId: CASE, playbookId: 'heating', category: 'heating', confidence: 0.9, model: base.ref })
  const io = runner === undefined ? createEngineIoWith(harness.deps, { mediaTools: harness.tools }) : createEngineIoWith(harness.deps, { ffmpegRunner: runner })
  return { harness, log, io }
}

async function received(harness: Harness, kind: MediaKind, bytes: Uint8Array, mime: string, over: Partial<GuestMediaReceived> = {}): Promise<GuestMediaReceived> {
  const stored = await harness.deps.media.put({ bytes, mime, kind, origin: 'guest', capturedLive: false, caseId: CASE })
  return { type: 'guest.media_received', caseId: CASE, mediaId: stored.id, kind, origin: 'guest', mime, bytes: stored.bytes, sha256: stored.sha256, capturedLive: false, ...over }
}

const manipulated: PerceptionModel['analyzeMedia'] = async () => ({ verdict: 'significant', sameRoom: null, findings: [], openPoints: [], facts: [], suspectedManipulation: true })

describe('authenticity check on what the guest sent', () => {
  function withAuthenticity(harness: Harness): { bytes: Uint8Array; mime: string }[] {
    const seen: { bytes: Uint8Array; mime: string }[] = []
    harness.deps.config = { ...harness.deps.config, features: { ...harness.deps.config.features, mediaAuthenticity: true } }
    harness.deps.extensions.authenticity = { check: async input => (seen.push(input), { verdict: 'provenance_present' }) }
    return seen
  }

  it('reads the original video and its mime, not the sanitised copy the model saw', async () => {
    const { harness, log } = setup({ analyzeMedia: manipulated })
    const io = createEngineIoWith(harness.deps, { ffmpegRunner: recordingRunner({ video: SANITISED, audio: new Uint8Array() }) })
    const seen = withAuthenticity(harness)
    const event = log.add(await received(harness, 'video', ORIGINAL, 'video/quicktime'))
    const events = await io.perceive(event, log.world)
    expect(seen).toEqual([{ bytes: ORIGINAL, mime: 'video/quicktime' }])
    expect(ofType(events, 'security.flagged')).toEqual([{ type: 'security.flagged', caseId: CASE, kind: 'media_suspicious', detail: 'model_manipulation;authenticity:provenance_present' }])
  })

  it('reads a photo as it was stored', async () => {
    const { harness, log, io } = setup({ analyzeMedia: manipulated })
    const seen = withAuthenticity(harness)
    await io.perceive(log.add(await received(harness, 'photo', JPEG, 'image/jpeg')), log.world)
    expect(seen).toEqual([{ bytes: JPEG, mime: 'image/jpeg' }])
  })
})

describe('the policy limit on video length', () => {
  it('cuts the video and its narration to media.maxVideoSeconds, whatever length the upload declared', async () => {
    const runner = recordingRunner({ video: SANITISED, audio: new TextEncoder().encode('It shows F.28 again.') })
    const { harness, log, io } = setup(undefined, runner)
    const max = harness.deps.policyRules.media.maxVideoSeconds
    const event = log.add(await received(harness, 'video', ORIGINAL, 'video/mp4', { durationSeconds: 5 }))
    await io.perceive(event, log.world)
    const video = runner.runs.find(args => args.includes('-an')) ?? []
    const audio = runner.runs.find(args => args.includes('-vn')) ?? []
    for (const args of [video, audio]) {
      expect(pairs(args)).toContain(`-t ${max}`)
      // An output option: after the input, before the output.
      expect(args.indexOf('-t')).toBeGreaterThan(args.indexOf('-i'))
      expect(args.indexOf('-t')).toBeLessThan(args.length - 1)
    }
  })

  it("hears a craftsman's voice note for longer than a guest's video, but not without a limit", async () => {
    const runner = recordingRunner({ video: SANITISED, audio: new TextEncoder().encode('Kartusche getauscht, erledigt.') })
    const harness = createHarness({ now: '2026-11-28T10:40:00.000Z' })
    const log = new Log(harness)
    const TICKET = asId<TicketId>('ticket_voice')
    log.add(opened(CASE, S01.reservationId, S01.unitId, S01.buildingId))
    log.add(ticketCreated(TICKET, CASE))
    log.add({ type: 'ticket.dispatch_requested', ticketId: TICKET, contractorId: S01.kowalczyk, effectId: asId<EffectId>('effect_voice') })
    log.add({ type: 'ticket.dispatched', ticketId: TICKET, contractorId: S01.kowalczyk, channelMessageId: 'wamid-voice' })
    harness.messaging.registerMedia('https://media.example/voice-long', new TextEncoder().encode('OggS long voice note'), 'audio/ogg')
    const io = createEngineIoWith(harness.deps, { ffmpegRunner: runner })
    const message: InboundChannelMessage = { providerMessageId: 'in-voice-long', fromE164: S01.kowalczykPhone, at: asId<IsoTime>('2026-11-28T10:40:00.000Z'), media: { kind: 'audio', url: 'https://media.example/voice-long', mime: 'audio/ogg' } }
    await io.intakeContractorMessages([message], log.world)
    expect(runner.runs).toHaveLength(1)
    expect(pairs(runner.runs[0] ?? [])).toContain('-t 180')
  })

  it('leaves out an unusable limit instead of passing it to ffmpeg', async () => {
    const runner = recordingRunner({ video: SANITISED, audio: SANITISED })
    await createFfmpegTools({ runner, maxVideoSeconds: Number.NaN }).stripVideo({ bytes: ORIGINAL, mime: 'video/mp4' })
    await createFfmpegTools({ runner, maxVideoSeconds: 0 }).stripVideo({ bytes: ORIGINAL, mime: 'video/mp4' })
    expect(runner.runs.every(args => !args.includes('-t'))).toBe(true)
  })
})

function hasFfmpeg(): boolean {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' })
    execFileSync('ffprobe', ['-version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

describe.runIf(hasFfmpeg())('the policy limit with real ffmpeg', () => {
  it('re-encodes at most the allowed seconds of a longer video', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'engine-io-limit-'))
    try {
      const clip = join(dir, 'clip.mp4')
      execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=10:duration=4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', clip], { stdio: 'ignore' })
      const stripped = await createFfmpegTools({ maxVideoSeconds: 1 }).stripVideo({ bytes: new Uint8Array(await readFile(clip)), mime: 'video/mp4' })
      expect(stripped.ok).toBe(true)
      if (!stripped.ok) return
      const out = join(dir, 'out.mp4')
      await writeFile(out, stripped.bytes)
      const seconds = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', out]).toString().trim())
      expect(seconds).toBeGreaterThan(0)
      expect(seconds).toBeLessThanOrEqual(1.2)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('guest media always ends in an analysis', () => {
  it('reports a failed model call as unclear, so the case does not wait for ever', async () => {
    const { harness, log, io } = setup({ analyzeMedia: async () => Promise.reject(new Error('quota exceeded for Anna Zielińska')) })
    const event = log.add(await received(harness, 'photo', JPEG, 'image/jpeg'))
    const events = await io.perceive(event, log.world)
    expect(ofType(events, 'media.analyzed')).toEqual([
      {
        type: 'media.analyzed',
        caseId: CASE,
        mediaId: event.payload.mediaId,
        purpose: 'device_error',
        verdict: 'unclear',
        sameRoom: null,
        findings: [],
        comparedWith: [],
        openPoints: ['The picture could not be analysed.'],
        model: { provider: 'engine', model: 'media-analysis-unavailable' },
      },
    ])
    expect(ofType(events, 'facts.asserted')).toEqual([])
    expect(harness.logger.lines.join('\n')).not.toContain('Zielińska')
  })

  it('reports a malformed answer of the model as unclear too, and keeps the narration of a video', async () => {
    const { harness, log, io } = setup({ analyzeMedia: async () => null as unknown as Awaited<ReturnType<PerceptionModel['analyzeMedia']>> })
    const event = log.add(await received(harness, 'video', new TextEncoder().encode('Here is the boiler, F.28.'), 'video/mp4'))
    const events = await io.perceive(event, log.world)
    expect(ofType(events, 'guest.message_received')).toHaveLength(1)
    expect(ofType(events, 'media.analyzed')[0]).toMatchObject({ verdict: 'unclear', openPoints: ['The video could not be analysed.'] })
  })

  it('reports a picture that cannot be read from the store as unclear', async () => {
    const { harness, log, io } = setup()
    const event = log.add(await received(harness, 'photo', JPEG, 'image/jpeg'))
    await harness.deps.media.delete(event.payload.mediaId)
    const events = await io.perceive(event, log.world)
    expect(ofType(events, 'media.analyzed')[0]).toMatchObject({ verdict: 'unclear', openPoints: ['The picture could not be opened.'], model: { provider: 'engine', model: 'media-preparation' } })
  })
})
