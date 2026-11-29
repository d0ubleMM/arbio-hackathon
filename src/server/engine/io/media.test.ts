import { CLEAN_TINY_JPEG as JPEG, SAMPLE_JPEG } from '@adapters/gemini/media-samples'
import { execFileSync } from 'node:child_process'
import { describe, expect, it, vi } from 'vitest'
import { asId } from '@core/contracts'
import type { CaseId, EventPayload, GuestMediaReceived, MediaAnalysis, MediaKind, NewEvent, PerceptionModel } from '@core/contracts'
import { createMockPerception } from '@adapters/mock'
import { createEngineIoWith } from './index'
import { createFfmpegTools } from './media-tools'
import { createHarness, Log, opened, S01, type Harness } from './test-support'

const CASE = asId<CaseId>('case_media')

function ofType<T extends EventPayload['type']>(events: NewEvent[], type: T): Extract<EventPayload, { type: T }>[] {
  return events.map(event => event.payload).filter((payload): payload is Extract<EventPayload, { type: T }> => payload.type === type)
}

function setup(perception?: PerceptionModel): { harness: Harness; log: Log; io: ReturnType<typeof createEngineIoWith> } {
  const harness = createHarness()
  if (perception !== undefined) harness.deps.models.perception = perception
  const log = new Log(harness)
  log.add(opened(CASE, S01.reservationId, S01.unitId, S01.buildingId))
  log.add({ type: 'case.classified', caseId: CASE, playbookId: 'heating', category: 'heating', confidence: 0.9, model: { provider: 'mock', model: 'x' } })
  return { harness, log, io: createEngineIoWith(harness.deps, { mediaTools: harness.tools }) }
}

async function received(harness: Harness, kind: MediaKind, bytes: Uint8Array, mime: string, label?: string): Promise<GuestMediaReceived> {
  const stored = await harness.deps.media.put({ bytes, mime, kind, origin: 'guest', capturedLive: false, caseId: CASE })
  return {
    type: 'guest.media_received',
    caseId: CASE,
    mediaId: stored.id,
    kind,
    origin: 'guest',
    mime,
    bytes: stored.bytes,
    sha256: stored.sha256,
    capturedLive: false,
    ...(label === undefined ? {} : { label }),
  }
}

describe('perceive: guest media', () => {
  it('analyses a photo with the playbook purpose and asserts what it shows', async () => {
    const { harness, log, io } = setup()
    const event = log.add(await received(harness, 'photo', JPEG, 'image/jpeg', 'boiler display F.28'))
    const events = await io.perceive(event, log.world)
    const analyzed = ofType(events, 'media.analyzed')[0]
    expect(analyzed).toMatchObject({ caseId: CASE, mediaId: event.payload.mediaId, verdict: 'significant', sameRoom: null, comparedWith: [] })
    const facts = ofType(events, 'facts.asserted')[0]
    expect(facts?.source).toBe('media_analysis')
    expect(facts?.assertions.find(assertion => assertion.key === 'heating.error_code')).toMatchObject({ value: 'F.28', provenance: 'inferred' })
    expect(harness.tools.calls).toEqual([])
  })

  it('sends only regular references to ordinary upload analysis and keeps live comparison baselines private', async () => {
    const base = createMockPerception()
    const analyzeMedia = vi.fn(base.analyzeMedia.bind(base))
    const { harness, log, io } = setup({ ...base, ref: base.ref, analyzeMedia })
    const { media, directory } = harness.deps
    const privatePhoto = await media.put({ kind: 'photo', origin: 'reference', mime: 'image/jpeg', bytes: SAMPLE_JPEG, capturedLive: false })
    const standardPhoto = await media.put({ kind: 'photo', origin: 'reference', mime: 'image/jpeg', bytes: JPEG, capturedLive: false })
    const unit = directory.getUnit(S01.unitId)!
    vi.spyOn(directory, 'getUnit').mockReturnValue({ ...unit, referenceMedia: [
      { mediaId: privatePhoto.id, room: 'kitchen', source: 'cleaning', takenAt: privatePhoto.createdAt, cleaningComparisonApproved: true },
      { mediaId: standardPhoto.id, room: 'heating', source: 'inspection', takenAt: standardPhoto.createdAt },
    ] })
    const read = vi.spyOn(media, 'read')
    const event = log.add(await received(harness, 'photo', JPEG, 'image/jpeg', 'boiler F.28'))
    const result = await io.perceive(event, log.world)
    expect(analyzeMedia).toHaveBeenCalledTimes(1)
    const references = analyzeMedia.mock.calls[0]![0].reference
    expect(references.map(ref => ref.mediaId)).toEqual([standardPhoto.id])
    expect(references[0]?.bytes).toEqual(JPEG)
    expect(read).not.toHaveBeenCalledWith(privatePhoto.id)
    expect(ofType(result, 'media.analyzed')[0]?.comparedWith).toEqual([standardPhoto.id])
  })

  it('turns the narration of a video into a guest message and analyses the video without its sound', async () => {
    const seen: { mimes: string[]; narration?: string } = { mimes: [] }
    const base = createMockPerception()
    const { harness, log, io } = setup({
      ...base,
      ref: base.ref,
      analyzeMedia: async input => {
        seen.mimes = input.submitted.map(media => media.mime)
        if (input.narration !== undefined) seen.narration = input.narration
        return base.analyzeMedia(input)
      },
    })
    const narration = new TextEncoder().encode('Here you see the boiler, it shows F.28 again. My name is Anna Zielińska.')
    const event = log.add(await received(harness, 'video', narration, 'video/quicktime', 'boiler'))
    const events = await io.perceive(event, log.world)
    expect(harness.tools.calls).toEqual(['extractAudio', 'stripVideo'])
    const spoken = ofType(events, 'guest.message_received')[0]
    expect(spoken).toMatchObject({ caseId: CASE, via: 'video_narration', mediaIds: [event.payload.mediaId] })
    expect(spoken?.text).toContain('F.28')
    expect(seen.mimes).toEqual(['video/mp4'])
    expect(seen.narration).not.toContain('Zielińska')
    expect(ofType(events, 'media.analyzed')).toHaveLength(1)
  })

  it('skips the narration and does not send the video when ffmpeg is missing', async () => {
    const { harness, log, io } = setup()
    harness.tools.available = false
    const event = log.add(await received(harness, 'video', new TextEncoder().encode('It shows F.28'), 'video/mp4'))
    const events = await io.perceive(event, log.world)
    expect(ofType(events, 'guest.message_received')).toEqual([])
    expect(ofType(events, 'media.analyzed')[0]).toMatchObject({ verdict: 'unclear', model: { provider: 'engine', model: 'media-preparation' } })
  })

  it('reads a voice recording as a guest message and does not look at it', async () => {
    const { harness, log, io } = setup()
    const event = log.add(await received(harness, 'audio', new TextEncoder().encode('Still no heating, F.28.'), 'audio/mp4'))
    const events = await io.perceive(event, log.world)
    expect(ofType(events, 'guest.message_received')[0]).toMatchObject({ via: 'voice', text: 'Still no heating, F.28.' })
    expect(ofType(events, 'media.analyzed')).toEqual([])
  })

  it('marks manipulated media suspicious, asserts nothing from it and puts the authenticity verdict in the flag', async () => {
    const { harness, log, io } = setup()
    harness.deps.extensions.authenticity = { check: async () => ({ verdict: 'ai_watermark_found', detail: 'SynthID' }) }
    harness.deps.config = { ...harness.deps.config, features: { ...harness.deps.config.features, mediaAuthenticity: true } }
    const event = log.add(await received(harness, 'photo', JPEG, 'image/jpeg', 'fake screenshot F.28'))
    const events = await io.perceive(event, log.world)
    expect(ofType(events, 'media.analyzed')[0]?.verdict).toBe('suspicious')
    expect(ofType(events, 'facts.asserted')).toEqual([])
    expect(ofType(events, 'security.flagged')).toEqual([{ type: 'security.flagged', caseId: CASE, kind: 'media_suspicious', detail: 'model_manipulation;authenticity:ai_watermark_found' }])
  })

  it('pins findings to the analysed media and drops malformed ones', async () => {
    const base = createMockPerception()
    const analysis: MediaAnalysis = {
      verdict: 'significant',
      sameRoom: true,
      findings: [
        { label: 'error on display', severity: 'defect', mediaId: asId('media_of_someone_else'), box: { x: 0.1, y: 0.1, w: 2, h: 0.2 }, alsoInReference: false },
        { label: '', severity: 'defect', mediaId: asId('x'), alsoInReference: null },
      ],
      openPoints: [],
      facts: [],
      suspectedManipulation: false,
    }
    const { harness, log, io } = setup({ ...base, ref: base.ref, analyzeMedia: async () => analysis })
    const event = log.add(await received(harness, 'photo', JPEG, 'image/jpeg'))
    const events = await io.perceive(event, log.world)
    const analyzed = ofType(events, 'media.analyzed')[0]
    expect(analyzed?.findings).toEqual([{ label: 'error on display', severity: 'defect', mediaId: event.payload.mediaId, alsoInReference: false }])
    // Without reference pictures the model cannot know whether it is the same room.
    expect(analyzed?.sameRoom).toBeNull()
    expect(ofType(events, 'security.flagged')[0]?.detail).toBe('media_finding_invalid')
  })

  it('ignores media that did not come from the guest', async () => {
    const { harness, log, io } = setup()
    const event = log.add({ ...(await received(harness, 'photo', JPEG, 'image/jpeg')), origin: 'live_session' })
    expect(await io.perceive(event, log.world)).toEqual([])
  })
})

describe('storeGuestMedia', () => {
  it('stores a valid photo and announces it', async () => {
    const { harness, log, io } = setup()
    const result = await io.storeGuestMedia({ caseId: CASE, bytes: JPEG, declaredMime: 'image/jpeg', kind: 'photo', capturedLive: true }, log.world)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.events[0]?.payload).toMatchObject({ type: 'guest.media_received', caseId: CASE, mediaId: result.mediaId, origin: 'guest', mime: 'image/jpeg', capturedLive: true })
    expect(result.events[0]?.actor).toEqual({ kind: 'guest', reservationId: S01.reservationId })
    expect(await harness.deps.media.getMeta(result.mediaId)).toMatchObject({ origin: 'guest', caseId: CASE })
  })

  it('rejects uploads by content, size, length and case', async () => {
    const { log, io } = setup()
    const text = new TextEncoder().encode('<script>alert(1)</script>')
    expect(await io.storeGuestMedia({ caseId: CASE, bytes: text, declaredMime: 'image/jpeg', kind: 'photo', capturedLive: false }, log.world)).toEqual({ ok: false, reason: 'type_not_allowed' })
    expect(await io.storeGuestMedia({ caseId: CASE, bytes: JPEG, declaredMime: 'video/mp4', kind: 'photo', capturedLive: false }, log.world)).toEqual({ ok: false, reason: 'type_mismatch' })
    expect(await io.storeGuestMedia({ caseId: CASE, bytes: new Uint8Array(), declaredMime: 'image/jpeg', kind: 'photo', capturedLive: false }, log.world)).toEqual({ ok: false, reason: 'empty' })
    expect(await io.storeGuestMedia({ caseId: CASE, bytes: JPEG, declaredMime: 'video/mp4', kind: 'video', capturedLive: false, durationSeconds: 600 }, log.world)).toEqual({ ok: false, reason: 'too_long' })
    expect(await io.storeGuestMedia({ caseId: asId('case_unknown'), bytes: JPEG, declaredMime: 'image/jpeg', kind: 'photo', capturedLive: false }, log.world)).toEqual({ ok: false, reason: 'unknown_case' })
  })

  it('rejects an upload above the policy limit', async () => {
    const harness = createHarness({ maxUploadBytes: 10 })
    const log = new Log(harness)
    log.add(opened(CASE, S01.reservationId, S01.unitId, S01.buildingId))
    const io = createEngineIoWith(harness.deps, { mediaTools: harness.tools })
    harness.deps.policyRules = { ...harness.deps.policyRules, media: { ...harness.deps.policyRules.media, maxUploadBytes: 10 } }
    expect(await io.storeGuestMedia({ caseId: CASE, bytes: JPEG, declaredMime: 'image/jpeg', kind: 'photo', capturedLive: false }, log.world)).toEqual({ ok: false, reason: 'too_large' })
  })
})

function hasFfmpeg(): boolean {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

describe.runIf(hasFfmpeg())('ffmpeg tools', () => {
  it('extracts the sound track and strips it from a real video', async () => {
    const tools = createFfmpegTools()
    const dir = await import('node:fs/promises').then(fs => fs.mkdtemp(`${(process.env.TMPDIR ?? '/tmp').replace(/\/$/, '')}/engine-io-test-`))
    const path = `${dir}/clip.mp4`
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=5:duration=1', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-metadata', 'title=secret-title', '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-y', path], { stdio: 'ignore' })
    const fs = await import('node:fs/promises')
    const bytes = new Uint8Array(await fs.readFile(path))
    const audio = await tools.extractAudio({ bytes, mime: 'video/mp4' })
    expect(audio.ok && audio.mime).toBe('audio/wav')
    const stripped = await tools.stripVideo({ bytes, mime: 'video/mp4' })
    expect(stripped.ok).toBe(true)
    if (stripped.ok) {
      const out = `${dir}/out.mp4`
      await fs.writeFile(out, stripped.bytes)
      const probe = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type:format_tags', '-of', 'json', out]).toString()
      expect(probe).not.toContain('"audio"')
      expect(probe).not.toContain('secret-title')
    }
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('reports a missing binary as unavailable', async () => {
    const result = await createFfmpegTools('ffmpeg-that-does-not-exist').extractAudio({ bytes: new Uint8Array([1, 2, 3]), mime: 'video/mp4' })
    expect(result).toEqual({ ok: false, reason: 'unavailable' })
  })
})
