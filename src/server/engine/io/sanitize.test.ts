import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { CaseId, EventPayload, GuestMediaReceived, MediaInput, NewEvent, PerceptionModel, RedactedText } from '@core/contracts'
import { createMockPerception } from '@adapters/mock'
import { createEngineIoWith } from './index'
import { createFfmpegTools, INPUT_FORMATS, MAX_SOURCE_PIXELS, MAX_VIDEO_OUTPUT_BYTES, runFfmpeg, SCALE_FILTER, type CommandRunner } from './media-tools'
import { createHarness, Log, opened, S01 } from './test-support'

/**
 * Videos reach the perception model only as a sanitised copy: re-encoded pictures without the sound track
 * (the guest's voice, names and codes said aloud) and without container metadata (such as the QuickTime
 * location atom). The narration travels separately as redacted text. No real ffmpeg runs here: the runner is
 * injected and plays ffmpeg's part on the files it is given.
 */

const CASE = asId<CaseId>('case_sanitise')
const ORIGINAL = new TextEncoder().encode('original-video-with-sound-and-location')
const SANITISED = new TextEncoder().encode('sanitised-pictures-only')
const NARRATION = 'This is Anna Zielińska. The boiler shows F.28 again and the radiators are cold.'

interface Run {
  binary: string
  args: readonly string[]
  input: Uint8Array
}

type Outcome = 'ok' | 'unavailable' | 'failed' | 'no_output'

/** Records every run; on 'ok' writes the given bytes where ffmpeg would write its output (the last argument). */
function recordingRunner(outcome: { video: Outcome; audio: Outcome }, outputs: { video: Uint8Array; audio: Uint8Array }): CommandRunner & { runs: Run[] } {
  const runs: Run[] = []
  const runner = async (binary: string, args: readonly string[]) => {
    const inPath = args[args.indexOf('-i') + 1] ?? ''
    runs.push({ binary, args, input: new Uint8Array(await readFile(inPath)) })
    const isVideo = args.includes('-an')
    const wanted = isVideo ? outcome.video : outcome.audio
    if (wanted === 'unavailable' || wanted === 'failed') return wanted
    if (wanted === 'ok') await writeFile(args[args.length - 1] ?? '', isVideo ? outputs.video : outputs.audio)
    return 'ok' as const
  }
  return Object.assign(runner, { runs })
}

function pairs(args: readonly string[]): string[] {
  return args.slice(0, -1).map((arg, index) => `${arg} ${args[index + 1] ?? ''}`)
}

function ofType<T extends EventPayload['type']>(events: NewEvent[], type: T): Extract<EventPayload, { type: T }>[] {
  return events.map(event => event.payload).filter((payload): payload is Extract<EventPayload, { type: T }> => payload.type === type)
}

describe('ffmpeg tools with an injected runner', () => {
  it('strips the sound track and all container metadata and re-encodes the pictures as MP4', async () => {
    const runner = recordingRunner({ video: 'ok', audio: 'ok' }, { video: SANITISED, audio: new Uint8Array() })
    const result = await createFfmpegTools({ runner }).stripVideo({ bytes: ORIGINAL, mime: 'video/quicktime' })

    expect(result).toEqual({ ok: true, bytes: SANITISED, mime: 'video/mp4' })
    const run = runner.runs[0]
    expect(run?.binary).toBe('ffmpeg')
    expect(run?.input).toEqual(ORIGINAL)
    const args = run?.args ?? []
    expect(args).toContain('-an')
    expect(pairs(args)).toEqual(
      expect.arrayContaining([
        '-map 0:v:0',
        '-map_metadata -1',
        '-map_chapters -1',
        '-c:v libx264',
        '-preset veryfast',
        '-crf 23',
        '-pix_fmt yuv420p',
        `-vf ${SCALE_FILTER}`,
        '-movflags +faststart',
        '-f mp4',
        '-protocol_whitelist file',
        // Only the demuxer of the validated type, and bounds on picture size, threads and output.
        '-format_whitelist mov',
        `-max_pixels ${MAX_SOURCE_PIXELS}`,
        '-threads 2',
        `-fs ${MAX_VIDEO_OUTPUT_BYTES}`,
      ]),
    )
    expect(INPUT_FORMATS.split(',')).toContain('mov')
    // Input options come before the input, and nothing in the list is a shell construct.
    expect(args.indexOf('-protocol_whitelist')).toBeLessThan(args.indexOf('-i'))
    expect(args.some(arg => /[|;&`$]/.test(arg))).toBe(false)
  })

  it('also turns a WebM recording into MP4', async () => {
    const runner = recordingRunner({ video: 'ok', audio: 'ok' }, { video: SANITISED, audio: new Uint8Array() })
    const result = await createFfmpegTools({ runner }).stripVideo({ bytes: ORIGINAL, mime: 'video/webm' })
    expect(result.ok && result.mime).toBe('video/mp4')
    expect(runner.runs[0]?.args.at(-2)).toBe('mp4')
  })

  it('extracts only the first sound track as 16 kHz mono WAV, without metadata', async () => {
    const audio = new TextEncoder().encode(NARRATION)
    const runner = recordingRunner({ video: 'ok', audio: 'ok' }, { video: SANITISED, audio })
    const result = await createFfmpegTools({ runner }).extractAudio({ bytes: ORIGINAL, mime: 'video/mp4' })
    expect(result).toEqual({ ok: true, bytes: audio, mime: 'audio/wav' })
    const args = runner.runs[0]?.args ?? []
    expect(args).toContain('-vn')
    expect(pairs(args)).toEqual(expect.arrayContaining(['-map 0:a:0', '-map_metadata -1', '-ac 1', '-ar 16000', '-f wav']))
  })

  it.each([
    ['failed', { ok: false, reason: 'failed' }],
    ['unavailable', { ok: false, reason: 'unavailable' }],
    ['no_output', { ok: false, reason: 'failed' }],
  ] as const)('reports a run that ends as %s and removes its private directory', async (outcome, expected) => {
    const runner = recordingRunner({ video: outcome, audio: outcome }, { video: SANITISED, audio: SANITISED })
    const result = await createFfmpegTools({ runner }).stripVideo({ bytes: ORIGINAL, mime: 'video/mp4' })
    expect(result).toEqual(expected)
    const inPath = runner.runs[0]?.args[(runner.runs[0]?.args.indexOf('-i') ?? 0) + 1] ?? ''
    expect(inPath).not.toBe('')
    expect(existsSync(dirname(inPath))).toBe(false)
  })

  it('removes the private directory after a successful run as well', async () => {
    const runner = recordingRunner({ video: 'ok', audio: 'ok' }, { video: SANITISED, audio: SANITISED })
    await createFfmpegTools({ runner }).stripVideo({ bytes: ORIGINAL, mime: 'video/mp4' })
    const args = runner.runs[0]?.args ?? []
    expect(existsSync(dirname(args[args.indexOf('-i') + 1] ?? ''))).toBe(false)
  })

  it('reports a binary that cannot be started as unavailable', async () => {
    expect(await runFfmpeg('engine-io-test-binary-that-does-not-exist', ['-version'], { timeoutMs: 5_000 })).toBe('unavailable')
  })
})

describe('perceive: guest video through the sanitiser', () => {
  function setup(outcome: { video: Outcome; audio: Outcome }) {
    const harness = createHarness()
    const seen: { submitted: MediaInput[]; narration: RedactedText[] } = { submitted: [], narration: [] }
    const base = createMockPerception()
    const perception: PerceptionModel = {
      ...base,
      ref: base.ref,
      analyzeMedia: async input => {
        seen.submitted.push(...input.submitted)
        if (input.narration !== undefined) seen.narration.push(input.narration)
        return base.analyzeMedia(input)
      },
    }
    harness.deps.models.perception = perception
    const runner = recordingRunner(outcome, { video: SANITISED, audio: new TextEncoder().encode(NARRATION) })
    const io = createEngineIoWith(harness.deps, { mediaTools: createFfmpegTools({ runner }) })
    const log = new Log(harness)
    log.add(opened(CASE, S01.reservationId, S01.unitId, S01.buildingId))
    log.add({ type: 'case.classified', caseId: CASE, playbookId: 'heating', category: 'heating', confidence: 0.9, model: base.ref })
    return { harness, io, log, seen, runner }
  }

  async function videoReceived(harness: ReturnType<typeof createHarness>): Promise<GuestMediaReceived> {
    const stored = await harness.deps.media.put({ bytes: ORIGINAL, mime: 'video/quicktime', kind: 'video', origin: 'guest', capturedLive: false, caseId: CASE })
    return {
      type: 'guest.media_received',
      caseId: CASE,
      mediaId: stored.id,
      kind: 'video',
      origin: 'guest',
      mime: 'video/quicktime',
      bytes: stored.bytes,
      sha256: stored.sha256,
      capturedLive: false,
      label: 'boiler display F.28',
    }
  }

  it('sends only the sanitised MP4 to the model and the narration only as redacted text', async () => {
    const { harness, io, log, seen } = setup({ video: 'ok', audio: 'ok' })
    const event = log.add(await videoReceived(harness))
    const events = await io.perceive(event, log.world)

    expect(seen.submitted).toHaveLength(1)
    expect(seen.submitted[0]).toMatchObject({ mediaId: event.payload.mediaId, mime: 'video/mp4' })
    expect(seen.submitted[0]?.bytes).toEqual(SANITISED)
    expect(seen.narration).toHaveLength(1)
    expect(seen.narration[0]).not.toContain('Zielińska')
    expect(seen.narration[0]).toContain('F.28')
    // The guest's own words are kept as said, as the guest's message; the model never got them unredacted.
    expect(ofType(events, 'guest.message_received')[0]).toMatchObject({ via: 'video_narration', text: NARRATION, mediaIds: [event.payload.mediaId] })
    expect(ofType(events, 'media.analyzed')[0]?.verdict).not.toBe('unclear')
    expect(await harness.deps.media.read(event.payload.mediaId)).toEqual(ORIGINAL)
  })

  it('sends no video at all when the sanitiser fails, says why, and keeps the original in the store', async () => {
    const { harness, io, log, seen } = setup({ video: 'failed', audio: 'failed' })
    const event = log.add(await videoReceived(harness))
    const events = await io.perceive(event, log.world)

    expect(seen.submitted).toEqual([])
    const analyzed = ofType(events, 'media.analyzed')
    expect(analyzed).toHaveLength(1)
    expect(analyzed[0]).toMatchObject({ mediaId: event.payload.mediaId, verdict: 'unclear', findings: [], openPoints: ['The video could not be prepared for analysis.'] })
    expect(ofType(events, 'guest.message_received')).toEqual([])
    expect(await harness.deps.media.read(event.payload.mediaId)).toEqual(ORIGINAL)
  })

  it('sends no video when ffmpeg is missing either', async () => {
    const { harness, io, log, seen, runner } = setup({ video: 'unavailable', audio: 'unavailable' })
    const event = log.add(await videoReceived(harness))
    const events = await io.perceive(event, log.world)

    expect(runner.runs.length).toBeGreaterThan(0)
    expect(seen.submitted).toEqual([])
    expect(ofType(events, 'media.analyzed')[0]?.verdict).toBe('unclear')
  })
})
