import { SAMPLE_HEIC, SAMPLE_HEIC_MAKER } from '../../../adapters/gemini/media-samples'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { CaseId, EffectId, EventEnvelope, EventPayload, GuestMediaReceived, InboundChannelMessage, IsoTime, MessageId, NewEvent, PerceptionModel, TicketId } from '@core/contracts'
import { createEngineWithIo } from '../engine'
import { deferred, fakeCore, someReservation, testDeps } from '../test-support'
import { createEngineIoWith } from './index'
import {
  audioArgs,
  createFfmpegTools,
  createPreparingTools,
  INPUT_FORMATS,
  inputFormatsFor,
  MAX_AUDIO_OUTPUT_BYTES,
  MAX_AUDIO_SECONDS,
  MAX_SOURCE_PIXELS,
  oversized,
  parseProbe,
  SCALE_FILTER,
  videoArgs,
  type CommandRunner,
  type ProbeRunner,
} from './media-tools'
import { prepareStoredPhoto } from './photo-metadata'
import { withPhotoDecoder } from './photo-capacity'
import { createHarness, emptyBrief, Log, opened, S01, ticketCreated, type Harness } from './test-support'
import { cleanText } from './validate'

/**
 * Regression tests for the security audit's media findings (media-2, media-3, media-9, media-x1) and for the
 * two text findings that end in this module's output (inbound-8 on the job card, models-9 on placeholders).
 */

const CASE = asId<CaseId>('case_media_sec')
const TICKET = asId<TicketId>('ticket_media_sec')
const AT = asId<IsoTime>('2026-11-28T10:40:00.000Z')

const dir = mkdtempSync(join(tmpdir(), 'engine-media-security-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const ascii = (text: string) => new Uint8Array(Buffer.from(text, 'latin1'))
const cat = (...parts: Uint8Array[]) => new Uint8Array(Buffer.concat(parts.map(part => Buffer.from(part))))
const has = (bytes: Uint8Array, text: string) => Buffer.from(bytes).includes(text)
const u32 = (value: number) => {
  const buffer = Buffer.alloc(4)
  buffer.writeUInt32BE(value)
  return new Uint8Array(buffer)
}
const u32le = (value: number) => {
  const buffer = Buffer.alloc(4)
  buffer.writeUInt32LE(value)
  return new Uint8Array(buffer)
}

function ofType<T extends EventPayload['type']>(events: NewEvent[], type: T): Extract<EventPayload, { type: T }>[] {
  return events.map(event => event.payload).filter((payload): payload is Extract<EventPayload, { type: T }> => payload.type === type)
}

function pairs(args: readonly string[]): string[] {
  return args.slice(0, -1).map((arg, index) => `${arg} ${args[index + 1] ?? ''}`)
}

function hasFfmpeg(): boolean {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' })
    execFileSync('ffprobe', ['-version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------------------------------
// A JPEG as a phone writes it
// ---------------------------------------------------------------------------------------------------

const GPS = 'GPS-52.5200N-013.4050E-HOME'
const MAKE = 'PROBEPHONEMAKER'
const MODEL = 'PROBE-MODEL-15P'
const TAKEN = '2026:11:27 21:14:03'
const THUMB = 'THUMB-OF-UNCROPPED-ORIGINAL-IMG'
const CREDENTIALS = 'C2PA-MANIFEST-OF-THE-CAMERA'
const PICTURE = 'ENTROPY-CODED-PICTURE-DATA'

function segment(marker: number, payload: Uint8Array): Uint8Array {
  const length = payload.length + 2
  return cat(new Uint8Array([0xff, marker, length >> 8, length & 0xff]), payload)
}

/** APP1 with IFD0 (Make, Model, Orientation 6, DateTime, GPS pointer), a GPS IFD and IFD1 with a "thumbnail". */
function exifApp1(): Uint8Array {
  const tiff = Buffer.alloc(240)
  const entry = (offset: number, tag: number, type: number, count: number, value: number, short = false) => {
    tiff.writeUInt16LE(tag, offset)
    tiff.writeUInt16LE(type, offset + 2)
    tiff.writeUInt32LE(count, offset + 4)
    if (short) tiff.writeUInt16LE(value, offset + 8)
    else tiff.writeUInt32LE(value, offset + 8)
  }
  tiff.write('II', 0, 'latin1')
  tiff.writeUInt16LE(42, 2)
  tiff.writeUInt32LE(8, 4)
  tiff.writeUInt16LE(5, 8)
  entry(10, 0x010f, 2, 16, 76)
  entry(22, 0x0110, 2, 16, 92)
  entry(34, 0x0112, 3, 1, 6, true)
  entry(46, 0x0132, 2, 20, 108)
  entry(58, 0x8825, 4, 1, 128)
  tiff.writeUInt32LE(178, 70)
  tiff.write(MAKE.padEnd(16, '\0'), 76, 'latin1')
  tiff.write(MODEL.padEnd(16, '\0'), 92, 'latin1')
  tiff.write(TAKEN.padEnd(20, '\0'), 108, 'latin1')
  tiff.writeUInt16LE(1, 128)
  entry(130, 0x0002, 2, 32, 146)
  tiff.write(GPS.padEnd(32, '\0'), 146, 'latin1')
  tiff.writeUInt16LE(2, 178)
  entry(180, 0x0201, 4, 1, 208)
  entry(192, 0x0202, 4, 1, 32)
  tiff.write(THUMB.padEnd(32, '\0'), 208, 'latin1')
  return segment(0xe1, cat(ascii('Exif\0\0'), new Uint8Array(tiff)))
}

const SOI = new Uint8Array([0xff, 0xd8])
const JFIF = segment(0xe0, new Uint8Array([0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]))
const TABLE = segment(0xdb, new Uint8Array(65).fill(1))
const FRAME = segment(0xc0, new Uint8Array([8, 0, 1, 0, 1, 1, 1, 0x11, 0]))
const SCAN = cat(segment(0xda, new Uint8Array([1, 1, 0, 0, 63, 0])), ascii(PICTURE), new Uint8Array([0xff, 0xd9]))

function cleanJpeg(): Uint8Array {
  return cat(SOI, JFIF, TABLE, FRAME, SCAN)
}

function phoneJpeg(): Uint8Array {
  return cat(SOI, JFIF, exifApp1(), segment(0xeb, ascii(CREDENTIALS)), segment(0xfe, ascii('COMMENT-BY-OWNER')), TABLE, FRAME, SCAN, ascii('TRAILING-SECOND-PICTURE'))
}

function ioSetup(): { harness: Harness; log: Log } {
  const harness = createHarness({ now: AT })
  const log = new Log(harness)
  log.add(opened(CASE, S01.reservationId, S01.unitId, S01.buildingId))
  log.add({ type: 'case.classified', caseId: CASE, playbookId: 'heating', category: 'heating', confidence: 0.9, model: { provider: 'mock', model: 'x' } })
  return { harness, log }
}

// ---------------------------------------------------------------------------------------------------
// media-2
// ---------------------------------------------------------------------------------------------------

/** Plays ffmpeg: records the arguments and writes the given bytes where ffmpeg would write its output. */
function recordingRunner(output: Uint8Array): CommandRunner & { runs: (readonly string[])[] } {
  const runs: (readonly string[])[] = []
  const runner: CommandRunner = async (_binary, args) => {
    runs.push(args)
    await writeFile(args[args.length - 1] ?? '', output)
    return 'ok'
  }
  return Object.assign(runner, { runs })
}

const probeSaying = (answer: object): ProbeRunner => async () => ({ status: 'ok', stdout: JSON.stringify(answer) })

describe('media-2: the video re-encode is bounded', () => {
  it('holds the decoder to a picture size and two threads, scales the pictures down and caps the output', () => {
    const args = videoArgs('/in.mp4', '/out.mp4', 45, 'video/mp4')
    expect(pairs(args)).toEqual(expect.arrayContaining([`-max_pixels ${MAX_SOURCE_PIXELS}`, '-threads 2', `-vf ${SCALE_FILTER}`, '-t 45', '-format_whitelist mov']))
    expect(args).toContain('-fs')
    expect(args.indexOf('-max_pixels')).toBeLessThan(args.indexOf('-i'))
    expect(SCALE_FILTER).toContain('min(1280')
  })

  it('reads what the container announces and knows what is too much', () => {
    expect(parseProbe('{"streams":[{"width":4096,"height":4096}],"format":{"duration":"2.000000"}}')).toEqual({ width: 4096, height: 4096, durationSeconds: 2 })
    expect(parseProbe('not json')).toEqual({})
    expect(oversized({ width: 4096, height: 4096 })).toBe(true)
    expect(oversized({ width: 3840, height: 2160, durationSeconds: 60 })).toBe(false)
    expect(oversized({ width: 2160, height: 3840 })).toBe(false)
    expect(oversized({ durationSeconds: 7200 })).toBe(true)
    expect(oversized({})).toBe(false)
  })

  it('refuses oversized pictures and absurd lengths before ffmpeg decodes anything', async () => {
    const runner = recordingRunner(ascii('re-encoded'))
    const huge = createFfmpegTools({ runner, probe: probeSaying({ streams: [{ width: 4096, height: 4096 }], format: { duration: '2.0' } }) })
    expect(await huge.stripVideo({ bytes: ascii('tiny file, huge frames'), mime: 'video/mp4' })).toEqual({ ok: false, reason: 'failed' })
    const endless = createFfmpegTools({ runner, probe: probeSaying({ streams: [], format: { duration: '7200.0' } }) })
    expect(await endless.extractAudio({ bytes: ascii('two hours'), mime: 'audio/ogg', maxSeconds: 45 })).toEqual({ ok: false, reason: 'failed' })
    expect(runner.runs).toHaveLength(0)
  })

  it('lets a normal clip through, and a probe that cannot run refuses nothing', async () => {
    const runner = recordingRunner(ascii('re-encoded'))
    const normal = createFfmpegTools({ runner, probe: probeSaying({ streams: [{ width: 1920, height: 1080 }], format: { duration: '12.5' } }) })
    expect((await normal.stripVideo({ bytes: ascii('clip'), mime: 'video/mp4' })).ok).toBe(true)
    const noProbe = createFfmpegTools({ runner, probe: async () => ({ status: 'unavailable', stdout: '' }) })
    expect((await noProbe.stripVideo({ bytes: ascii('clip'), mime: 'video/mp4' })).ok).toBe(true)
    expect(runner.runs).toHaveLength(2)
  })

  it('runs outside the engine queue: other cases are served while the re-encode of an upload is pending', async () => {
    const test = testDeps({ core: fakeCore() })
    const gate = deferred()
    const started = { strip: 0, audio: 0 }
    const io = createEngineIoWith(test.deps, {
      mediaTools: {
        extractAudio: async () => {
          started.audio += 1
          return { ok: false, reason: 'failed' }
        },
        stripVideo: async () => {
          started.strip += 1
          await gate.promise
          return { ok: false, reason: 'failed' }
        },
      },
    })
    const engine = createEngineWithIo(test.deps, io)
    await engine.start()
    const reservation = someReservation(test.deps)
    const caseId = await engine.openCase({ reservationId: reservation.id, channel: 'web' })
    const mp4 = cat(u32(24), ascii('ftypisom'), u32(0), ascii('isommp41'), new Uint8Array(64))
    let uploadDone = false
    const upload = engine.ingestGuestMedia({ caseId, bytes: mp4, declaredMime: 'video/mp4', kind: 'video', capturedLive: false }).then(result => {
      uploadDone = true
      return result
    })
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(started.strip).toBe(1)
    // Both go through the queue; before the fix they waited for the re-encode.
    const otherCase = await engine.openCase({ reservationId: reservation.id, channel: 'web' })
    await engine.tick()
    expect(otherCase).not.toBe(caseId)
    expect(uploadDone).toBe(false)
    gate.resolve()
    expect((await upload).ok).toBe(true)
    // The perception step inside the queue used the prepared results: ffmpeg ran once per job, not twice.
    expect(started).toEqual({ strip: 1, audio: 1 })
    await engine.stop()
  })

  it('prepares a phone photo outside the writer and checks the grant and final byte budget on return', async () => {
    const original = testDeps({core: fakeCore()}).deps
    const deps = {...original, policyRules:{...original.policyRules, media:{...original.policyRules.media, maxUploadBytes:SAMPLE_HEIC.length + 4}}}
    const gate = deferred()
    const entered = deferred()
    let size = 8
    const io = createEngineIoWith(deps, { preparePhoto: async () => {
      entered.resolve()
      await gate.promise
      return {bytes:new Uint8Array(size), mime:'image/jpeg'}
    }})
    const engine = createEngineWithIo(deps, io)
    await engine.start()
    try {
      const booking = someReservation(deps)
      const caseId = await engine.openCase({reservationId:booking.id, channel:'web'})
      const input = {caseId, bytes:SAMPLE_HEIC, declaredMime:'image/heic', kind:'photo' as const, capturedLive:false}
      let valid = true
      const waiting = engine.ingestGuestMedia(input, () => valid)
      await entered.promise
      expect(await engine.openCase({reservationId:booking.id, channel:'web'})).not.toBe(caseId)
      valid = false
      gate.resolve()
      expect((await waiting).ok).toBe(false)
      expect(engine.world().cases[caseId]?.media).toHaveLength(0)
      // Synthetic compact upload with a large normalized representation. Use a small case quota in this fixture.
      size = deps.policyRules.media.maxUploadBytes * 12 + 1
      expect(await engine.ingestGuestMedia(input)).toEqual({ok:false, reason:'too_many'})
    } finally { gate.resolve(); await engine.stop() }
  })

  it('runs one ffmpeg at a time and hands a prepared result out once', async () => {
    let running = 0
    let most = 0
    let runs = 0
    const tools = createPreparingTools({
      extractAudio: async () => ({ ok: false, reason: 'failed' }),
      stripVideo: async input => {
        running += 1
        runs += 1
        most = Math.max(most, running)
        await new Promise(resolve => setTimeout(resolve, 10))
        running -= 1
        return { ok: true, bytes: input.bytes, mime: 'video/mp4' }
      },
    })
    const a = { bytes: ascii('clip a'), mime: 'video/mp4' }
    const b = { bytes: ascii('clip b'), mime: 'video/mp4' }
    await Promise.all([tools.prepare('stripVideo', a), tools.prepare('stripVideo', b), tools.stripVideo({ bytes: ascii('clip c'), mime: 'video/mp4' })])
    expect(most).toBe(1)
    expect(runs).toBe(3)
    expect(await tools.stripVideo(a)).toEqual({ ok: true, bytes: a.bytes, mime: 'video/mp4' })
    expect(runs).toBe(3)
    await tools.stripVideo(a)
    expect(runs).toBe(4)
  })
})

describe.runIf(hasFfmpeg())('media-2 with real ffmpeg', () => {
  it('refuses a tiny 4096x4096 clip without decoding it and scales a full-HD clip down', async () => {
    const hugePath = join(dir, 'huge.mp4')
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=gray:s=4096x4096:r=10:d=1', '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '2', '-pix_fmt', 'yuv420p', hugePath])
    const huge = new Uint8Array(readFileSync(hugePath))
    expect(huge.length).toBeLessThan(200 * 1024)
    const tools = createFfmpegTools({ maxVideoSeconds: 45 })
    const startedAt = Date.now()
    expect(await tools.stripVideo({ bytes: huge, mime: 'video/mp4' })).toEqual({ ok: false, reason: 'failed' })
    expect(Date.now() - startedAt).toBeLessThan(5_000)

    const hdPath = join(dir, 'hd.mp4')
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=1080x1920:rate=10:duration=1', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', hdPath])
    const stripped = await tools.stripVideo({ bytes: new Uint8Array(readFileSync(hdPath)), mime: 'video/mp4' })
    expect(stripped.ok).toBe(true)
    if (!stripped.ok) return
    const outPath = join(dir, 'hd-out.mp4')
    writeFileSync(outPath, stripped.bytes)
    const size = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0:s=x', outPath]).toString().trim()
    expect(size).toBe('720x1280')
  }, 60_000)

  it('even when the probe is not available the decoder itself refuses the oversized pictures', async () => {
    const hugePath = join(dir, 'huge.mp4')
    const tools = createFfmpegTools({ maxVideoSeconds: 45, probe: async () => ({ status: 'unavailable', stdout: '' }) })
    expect((await tools.stripVideo({ bytes: new Uint8Array(readFileSync(hugePath)), mime: 'video/mp4' })).ok).toBe(false)
  }, 60_000)
})

// ---------------------------------------------------------------------------------------------------
// media-3
// ---------------------------------------------------------------------------------------------------

describe('media-3: photos are stored and handed out without camera metadata', () => {
  it('removes position, device, time, thumbnail, comments and trailing data from a JPEG and keeps it upright', async () => {
    const cleaned = (await prepareStoredPhoto(phoneJpeg(), 'image/jpeg'))!.bytes
    for (const secret of [GPS, MAKE, MODEL, TAKEN, THUMB, CREDENTIALS, 'COMMENT-BY-OWNER', 'TRAILING-SECOND-PICTURE']) expect(has(cleaned, secret)).toBe(false)
    expect(has(cleaned, PICTURE)).toBe(true)
    expect(has(cleaned, 'JFIF')).toBe(true)
    // What is left of EXIF: the orientation (6), in a block that holds nothing else.
    expect(Buffer.from(cleaned).includes(Buffer.from([0x12, 0x01, 0x03, 0x00, 0x01, 0x00, 0x00, 0x00, 0x06, 0x00]))).toBe(true)
    expect([cleaned[cleaned.length - 2], cleaned[cleaned.length - 1]]).toEqual([0xff, 0xd9])
  })

  it('leaves a JPEG without metadata byte for byte as it is', async () => {
    expect(Buffer.from((await prepareStoredPhoto(cleanJpeg(), 'image/jpeg'))!.bytes).equals(Buffer.from(cleanJpeg()))).toBe(true)
  })

  it('drops the text, EXIF and time chunks of a PNG and the EXIF and XMP chunks of a WebP', async () => {
    const chunk = (type: string, data: Uint8Array) => cat(u32(data.length), ascii(type), data, u32(0))
    const png = cat(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', new Uint8Array(13)), chunk('eXIf', ascii(GPS)), chunk('tEXt', ascii(`Author\0${MAKE}`)), chunk('IDAT', ascii(PICTURE)), chunk('IEND', new Uint8Array(0)))
    const cleanedPng = (await prepareStoredPhoto(png, 'image/png'))!.bytes
    expect([has(cleanedPng, GPS), has(cleanedPng, MAKE)]).toEqual([false, false])
    expect([has(cleanedPng, 'IHDR'), has(cleanedPng, PICTURE), has(cleanedPng, 'IEND')]).toEqual([true, true, true])

    const riff = (type: string, data: Uint8Array) => cat(ascii(type), u32le(data.length), data, new Uint8Array(data.length % 2))
    const body = cat(riff('VP8X', new Uint8Array([0x0c, 0, 0, 0, 0, 0, 0, 0, 0, 0])), riff('VP8 ', ascii(PICTURE)), riff('EXIF', ascii(GPS)), riff('XMP ', ascii(MODEL)))
    const webp = cat(ascii('RIFF'), u32le(body.length + 4), ascii('WEBP'), body)
    const cleanedWebp = (await prepareStoredPhoto(webp, 'image/webp'))!.bytes
    expect([has(cleanedWebp, GPS), has(cleanedWebp, MODEL)]).toEqual([false, false])
    expect(has(cleanedWebp, PICTURE)).toBe(true)
    expect(Buffer.from(cleanedWebp).readUInt32LE(4)).toBe(cleanedWebp.length - 8)
    // The extended header no longer announces EXIF and XMP.
    expect(cleanedWebp[20]).toBe(0)
  })

  it('stores a HEIC upload as a JPEG and records the derivative type and size', async () => {
    const { harness, log } = ioSetup()
    const io = createEngineIoWith(harness.deps, { mediaTools:harness.tools })
    const stored = await io.storeGuestMedia({ caseId:CASE, bytes:SAMPLE_HEIC, declaredMime:'image/heic', kind:'photo', capturedLive:false }, log.world)
    // Some ffmpeg builds do not support HEIF. They must decline it without recording or storing the original.
    if (!stored.ok) {
      expect(stored.reason).toBe('type_not_allowed')
      return
    }
    const image = await harness.deps.media.read(stored.mediaId)
    expect(image?.subarray(0,2)).toEqual(new Uint8Array([255,216]))
    expect(Buffer.from(image!).includes(SAMPLE_HEIC_MAKER)).toBe(false)
    expect((await harness.deps.media.getMeta(stored.mediaId))?.mime).toBe('image/jpeg')
    expect(ofType(stored.events,'guest.media_received')[0]).toMatchObject({mime:'image/jpeg', bytes:image!.length})
  })

  it('stores the cleaned upload, and the job card hands the craftsman a link to exactly that file', async () => {
    const { harness, log } = ioSetup()
    const io = createEngineIoWith(harness.deps, { mediaTools: harness.tools })
    const stored = await io.storeGuestMedia({ caseId: CASE, bytes: phoneJpeg(), declaredMime: 'image/jpeg', kind: 'photo', capturedLive: false }, log.world)
    if (!stored.ok) throw new Error(stored.reason)
    log.addAll(stored.events)
    const kept = await harness.deps.media.read(stored.mediaId)
    if (kept === undefined) throw new Error('nothing stored')
    expect([has(kept, GPS), has(kept, MODEL), has(kept, TAKEN), has(kept, THUMB)]).toEqual([false, false, false, false])
    expect(has(kept, PICTURE)).toBe(true)
    const received = ofType(stored.events, 'guest.media_received')[0]
    expect(received?.bytes).toBe(kept.length)
    expect(received?.sha256).toBe((await harness.deps.media.getMeta(stored.mediaId))?.sha256)

    const brief = { ...emptyBrief(['Boiler shows F.28']), evidence: [{ mediaId: stored.mediaId, label: 'Display' }] }
    log.add(ticketCreated(TICKET, CASE, { brief }))
    log.add({ type: 'ticket.dispatch_requested', ticketId: TICKET, contractorId: S01.kowalczyk, effectId: asId<EffectId>('effect_dispatch') })
    const request = log.add({
      type: 'outbound.requested',
      effectId: asId<EffectId>('effect_dispatch'),
      to: { kind: 'contractor', contractorId: S01.kowalczyk },
      channel: 'whatsapp',
      content: { kind: 'job_card', ticketId: TICKET, text: 'Neuer Auftrag', mediaIds: [], quickReplies: [] },
      relatesTo: { ticketId: TICKET, caseId: CASE },
    })
    await io.perform(request, log.world)
    const content = harness.messaging.sent()[0]?.content
    if (content?.kind !== 'interactive' || content.imageUrl === undefined) throw new Error('expected a job card with a picture link')
    // The link names the stored item, and the stored item is the cleaned one: there is no other copy to serve.
    expect(decodeURIComponent(new URL(content.imageUrl).pathname.split('/').pop() ?? '')).toBe(stored.mediaId)
  })

  it('does not hand out a photo that still carries metadata (stored before uploads were cleaned, or HEIC)', async () => {
    const { harness, log } = ioSetup()
    const io = createEngineIoWith(harness.deps, { mediaTools: harness.tools })
    const legacy = await harness.deps.media.put({ bytes: phoneJpeg(), mime: 'image/jpeg', kind: 'photo', origin: 'guest', capturedLive: false, caseId: CASE })
    const heic = await harness.deps.media.put({ bytes: cat(u32(24), ascii('ftypheic'), u32(0), ascii('mif1heic'), ascii(GPS)), mime: 'image/heic', kind: 'photo', origin: 'guest', capturedLive: false, caseId: CASE })
    const brief = { ...emptyBrief(['Boiler shows F.28']), evidence: [{ mediaId: legacy.id, label: 'Display' }, { mediaId: heic.id, label: 'Display 2' }] }
    log.add(ticketCreated(TICKET, CASE, { brief }))
    log.add({ type: 'ticket.dispatch_requested', ticketId: TICKET, contractorId: S01.kowalczyk, effectId: asId<EffectId>('effect_dispatch') })
    const request = log.add({
      type: 'outbound.requested',
      effectId: asId<EffectId>('effect_dispatch'),
      to: { kind: 'contractor', contractorId: S01.kowalczyk },
      channel: 'whatsapp',
      content: { kind: 'job_card', ticketId: TICKET, text: 'Neuer Auftrag', mediaIds: [], quickReplies: [] },
      relatesTo: { ticketId: TICKET, caseId: CASE },
    })
    const events = await io.perform(request, log.world)
    expect(ofType(events, 'ticket.dispatched')).toHaveLength(1)
    const content = harness.messaging.sent()[0]?.content
    expect(content?.kind).toBe('interactive')
    expect(JSON.stringify(content)).not.toContain('/media/')
  })

  it('gives an overloaded guest a retry and sends missing technician proof to a person before completion', async () => {
    const gate = deferred()
    const active = [withPhotoDecoder(() => gate.promise), withPhotoDecoder(() => gate.promise)]
    try {
      const { harness, log } = ioSetup()
      log.add(ticketCreated(TICKET, CASE))
      log.add({type:'ticket.dispatch_requested', ticketId:TICKET, contractorId:S01.kowalczyk, effectId:asId<EffectId>('effect_busy')})
      log.add({type:'ticket.dispatched', ticketId:TICKET, contractorId:S01.kowalczyk, channelMessageId:'wamid-busy'})
      const io = createEngineIoWith(harness.deps, {mediaTools:harness.tools})
      harness.messaging.registerMedia('https://media.example/busy', SAMPLE_HEIC, 'image/heic')
      const events = await io.intakeContractorMessages([{providerMessageId:'in-busy', fromE164:S01.kowalczykPhone, at:AT, text:'Erledigt.',
        media:{kind:'image', url:'https://media.example/busy', mime:'image/heic'}}], log.world)
      expect(events.map(event => event.payload.type)).toEqual(['contractor.message_received','question.asked'])
      const engine = createEngineWithIo(harness.deps, io)
      await engine.start()
      const caseId = await engine.openCase({reservationId:someReservation(harness.deps).id, channel:'web'})
      expect(await engine.ingestGuestMedia({caseId,bytes:SAMPLE_HEIC,declaredMime:'image/heic',kind:'photo',capturedLive:false})).toEqual({ok:false, reason:'processing_busy'})
      await engine.stop()
    } finally { gate.resolve(); await Promise.all(active) }
  })

  it("stores a craftsman's proof photo without its metadata as well", async () => {
    const { harness, log } = ioSetup()
    log.add(ticketCreated(TICKET, CASE))
    log.add({ type: 'ticket.dispatch_requested', ticketId: TICKET, contractorId: S01.kowalczyk, effectId: asId<EffectId>('effect_1') })
    log.add({ type: 'ticket.dispatched', ticketId: TICKET, contractorId: S01.kowalczyk, channelMessageId: 'wamid-1' })
    const io = createEngineIoWith(harness.deps, { mediaTools: harness.tools })
    harness.messaging.registerMedia('https://media.example/proof', phoneJpeg(), 'image/jpeg')
    const message: InboundChannelMessage = { providerMessageId: 'in-proof', fromE164: S01.kowalczykPhone, at: AT, text: 'Erledigt.', media: { kind: 'image', url: 'https://media.example/proof', mime: 'image/jpeg' } }
    const events = await io.intakeContractorMessages([message], log.world)
    const mediaId = ofType(events, 'contractor.message_received')[0]?.mediaIds[0]
    if (mediaId === undefined) throw new Error('no proof stored')
    const kept = await harness.deps.media.read(mediaId)
    expect(kept !== undefined && !has(kept, GPS) && !has(kept, MODEL) && has(kept, PICTURE)).toBe(true)
  })

  it('still judges authenticity on what the guest sent: the check reads the upload before it is cleaned', async () => {
    const { harness, log } = ioSetup()
    const checked: boolean[] = []
    harness.deps.config = { ...harness.deps.config, features: { ...harness.deps.config.features, mediaAuthenticity: true } }
    harness.deps.extensions = {
      ...harness.deps.extensions,
      authenticity: {
        check: async input => {
          const present = has(input.bytes, CREDENTIALS)
          checked.push(present)
          return { verdict: present ? 'provenance_present' : 'no_signal', details: [] }
        },
      },
    }
    const base = harness.deps.models.perception
    const manipulated: PerceptionModel['analyzeMedia'] = async () => ({ verdict: 'significant', sameRoom: null, findings: [], openPoints: [], facts: [], suspectedManipulation: true })
    harness.deps.models.perception = { ...base, ref: base.ref, analyzeMedia: manipulated }
    const io = createEngineIoWith(harness.deps, { mediaTools: harness.tools })
    const stored = await io.storeGuestMedia({ caseId: CASE, bytes: phoneJpeg(), declaredMime: 'image/jpeg', kind: 'photo', capturedLive: false }, log.world)
    if (!stored.ok) throw new Error(stored.reason)
    const [event] = log.addAll(stored.events)
    const events = await io.perceive(event as EventEnvelope<GuestMediaReceived>, log.world)
    expect(checked).toEqual([true])
    expect(ofType(events, 'security.flagged')[0]?.detail).toBe('model_manipulation;authenticity:provenance_present')
  })
})

// ---------------------------------------------------------------------------------------------------
// media-9, media-x1
// ---------------------------------------------------------------------------------------------------

describe('media-9 and media-x1: recordings and voice notes', () => {
  it('opens a file only with the demuxer of its validated type', () => {
    expect(INPUT_FORMATS).toBe('mov,matroska,ogg,wav,mp3')
    expect(inputFormatsFor('audio/mpeg')).toBe('mp3')
    expect(inputFormatsFor('audio/ogg')).toBe('ogg')
    expect(inputFormatsFor('video/webm')).toBe('matroska')
    expect(inputFormatsFor('application/x-unknown')).toBe(INPUT_FORMATS)
    expect(pairs(audioArgs('/in.mp3', '/out.wav', 45, 'audio/mpeg'))).toEqual(expect.arrayContaining(['-format_whitelist mp3', '-t 45', `-fs ${MAX_AUDIO_OUTPUT_BYTES}`]))
  })

  it('never extracts sound without a length limit', () => {
    expect(pairs(audioArgs('/in.ogg', '/out.wav'))).toContain(`-t ${MAX_AUDIO_SECONDS}`)
    expect(pairs(audioArgs('/in.ogg', '/out.wav', 100_000))).toContain(`-t ${MAX_AUDIO_SECONDS}`)
    expect(pairs(audioArgs('/in.ogg', '/out.wav', Number.NaN))).toContain(`-t ${MAX_AUDIO_SECONDS}`)
  })

  it('refuses an oversized result by its size on disk', async () => {
    const runner = recordingRunner(new Uint8Array(MAX_AUDIO_OUTPUT_BYTES + 1))
    expect(await createFfmpegTools({ runner }).extractAudio({ bytes: ascii('OggS note'), mime: 'audio/ogg' })).toEqual({ ok: false, reason: 'failed' })
  })

  async function voiceNote(reason: 'failed' | 'unavailable', bytes: Uint8Array) {
    const { harness, log } = ioSetup()
    const sent: { bytes: number; mime: string }[] = []
    harness.deps.models.localSpeechToText = {
      ...harness.deps.models.localSpeechToText!,
      transcribe: async input => {
        sent.push({ bytes: input.audio.byteLength, mime: input.mime })
        return { text: 'hello', language: 'en', confidence: 1 }
      },
    }
    let asked: number | undefined
    const io = createEngineIoWith(harness.deps, {
      mediaTools: {
        extractAudio: async input => {
          asked = input.maxSeconds
          return { ok: false, reason }
        },
        stripVideo: async () => ({ ok: false, reason }),
      },
    })
    const stored = await io.storeGuestMedia({ caseId: CASE, bytes, declaredMime: 'audio/mpeg', kind: 'audio', capturedLive: false }, log.world)
    if (!stored.ok) throw new Error(stored.reason)
    const [event] = log.addAll(stored.events)
    const events = await io.perceive(event as EventEnvelope<GuestMediaReceived>, log.world)
    return { sent, asked, events }
  }

  const id3 = (size: number) => cat(new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x40]), ascii('TPE1 OWNER-NAME-IN-TAG'.padEnd(64, '\0')), new Uint8Array(size))

  it('does not send the original to speech-to-text when ffmpeg refused the file', async () => {
    const { sent, asked, events } = await voiceNote('failed', id3(64 * 1024))
    expect(asked).toBe(45)
    expect(sent).toEqual([])
    expect(ofType(events, 'guest.message_received')).toEqual([])
  })

  it('keeps original voice notes local when audio preparation is unavailable', async () => {
    const small = await voiceNote('unavailable', id3(64 * 1024))
    expect(small.sent).toEqual([])
    expect(ofType(small.events, 'guest.message_received')).toEqual([])
  })
})

describe.runIf(hasFfmpeg())('media-9 with real ffmpeg', () => {
  it('refuses another container behind an ID3 tag and stops a long recording at the limit', async () => {
    const id3 = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00])
    const tools = createFfmpegTools({ maxVideoSeconds: 45 })
    for (const format of ['mpegts', 'flac']) {
      const inner = join(dir, `inner.${format}`)
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=d=1', '-f', format, inner])
      const disguised = cat(id3, new Uint8Array(readFileSync(inner)))
      expect((await tools.extractAudio({ bytes: disguised, mime: 'audio/mpeg', maxSeconds: 45 })).ok).toBe(false)
    }
    // Control: real Ogg and WAV recordings are still read.
    const wav = join(dir, 'note.wav')
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=d=1', '-f', 'wav', wav])
    expect((await tools.extractAudio({ bytes: new Uint8Array(readFileSync(wav)), mime: 'audio/wav', maxSeconds: 45 })).ok).toBe(true)

    // Eleven minutes: read, but only as far as the limit. Sixteen minutes: not opened for decoding at all.
    const note = (name: string, seconds: number): Uint8Array => {
      const path = join(dir, name)
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-t', String(seconds), '-c:a', 'libopus', '-b:a', '6k', path])
      return new Uint8Array(readFileSync(path))
    }
    const cut = await tools.extractAudio({ bytes: note('long.ogg', 660), mime: 'audio/ogg' })
    expect(cut.ok).toBe(true)
    if (cut.ok) expect(cut.bytes.length).toBeLessThanOrEqual(MAX_AUDIO_SECONDS * 32_000 + 4096)
    expect(await tools.extractAudio({ bytes: note('endless.ogg', 960), mime: 'audio/ogg', maxSeconds: 45 })).toEqual({ ok: false, reason: 'failed' })
  }, 120_000)
})

// ---------------------------------------------------------------------------------------------------
// inbound-8 (engine side) and models-9
// ---------------------------------------------------------------------------------------------------

describe('inbound-8: a code the guest typed does not reach the craftsman', () => {
  function jobCard(text: string) {
    const harness = createHarness({ now: AT, view: { messageText: () => text } })
    const log = new Log(harness)
    log.add(opened(CASE, S01.reservationId, S01.unitId, S01.buildingId))
    log.add(ticketCreated(TICKET, CASE))
    log.add({ type: 'ticket.dispatch_requested', ticketId: TICKET, contractorId: S01.kowalczyk, effectId: asId<EffectId>('effect_dispatch') })
    return { harness, log, io: createEngineIoWith(harness.deps, { mediaTools: harness.tools }) }
  }

  it('takes the door code out of the job card, also written in groups, and keeps address and numbers', async () => {
    const grouped = `${S01.doorCode.slice(0, 3)} ${S01.doorCode.slice(3)}`
    const { harness, log, io } = jobCard(`Therme F.28\nMusterstraße 12, 10115 Berlin\nGast schreibt: mein Türcode ${S01.doorCode} geht nicht, auch ${grouped} nicht. Rückruf Büro 030 1234567`)
    const request = log.add({
      type: 'outbound.requested',
      effectId: asId<EffectId>('effect_dispatch'),
      to: { kind: 'contractor', contractorId: S01.kowalczyk },
      channel: 'whatsapp',
      content: { kind: 'job_card', ticketId: TICKET, text: 'Neuer Auftrag', mediaIds: [], quickReplies: [] },
      relatesTo: { ticketId: TICKET, caseId: CASE },
    })
    await io.perform(request, log.world)
    const content = harness.messaging.sent()[0]?.content
    const text = content?.kind === 'interactive' || content?.kind === 'text' ? content.text : ''
    expect(text).not.toContain(S01.doorCode)
    expect(text).not.toContain(grouped)
    expect(text).toContain('Musterstraße 12, 10115 Berlin')
    expect(text).toContain('030 1234567')
    expect(text).toContain('F.28')
  })

  it('takes it out of a reminder and a note as well', async () => {
    const { harness, log, io } = jobCard('unused')
    log.add({ type: 'ticket.dispatched', ticketId: TICKET, contractorId: S01.kowalczyk, channelMessageId: 'wamid-1' })
    const reminder = log.add({
      type: 'outbound.requested',
      effectId: asId<EffectId>('effect_reminder'),
      to: { kind: 'contractor', contractorId: S01.kowalczyk },
      channel: 'whatsapp',
      content: { kind: 'reminder', ticketId: TICKET, text: `Erinnerung: Gast sagt, Code ${S01.doorCode} klemmt` },
      relatesTo: { ticketId: TICKET },
    })
    await io.perform(reminder, log.world)
    const note = log.add({
      type: 'outbound.requested',
      effectId: asId<EffectId>('effect_note'),
      to: { kind: 'contractor', contractorId: S01.kowalczyk },
      channel: 'whatsapp',
      content: { kind: 'text', text: `Hinweis: ${S01.doorCode}` },
      relatesTo: { ticketId: TICKET },
    })
    await io.perform(note, log.world)
    const texts = harness.messaging.sent().map(entry => (entry.content.kind === 'text' ? entry.content.text : ''))
    expect(texts).toHaveLength(2)
    expect(texts.join('\n')).not.toContain(S01.doorCode)
    expect(texts[0]).toContain('Erinnerung')
  })
})

describe('models-9: placeholders do not tell a guest which numbers are codes', () => {
  it('gives every number mark of the redactor the same neutral form in what is taken over from a model', () => {
    expect(cleanText('Ist es [CODE]. Oder [SECRET]. Oder [NUMBER].')).toBe('Ist es […]. Oder […]. Oder […].')
    expect(cleanText('[GUEST_NAME] wartet')).toBe('[GUEST_NAME] wartet')
  })

  it('a guest who lists candidate numbers reads the same mark for a real code and for any other number', async () => {
    const { harness, log } = ioSetup()
    const io = createEngineIoWith(harness.deps, { mediaTools: harness.tools })
    const redact = harness.deps.security.redactor.forReservation(S01.reservationId)
    // The redactor itself tells them apart; that distinction must not reach the guest's "understood" lines.
    expect(redact('Ist es 1000.')).not.toBe(redact(`Ist es ${S01.doorCode}.`).replace(S01.doorCode, '1000'))
    const event = log.add(
      { type: 'guest.message_received', caseId: CASE, messageId: asId<MessageId>('msg_candidates'), text: `Ist es 1000. Oder ${S01.doorCode}.`, via: 'chat', mediaIds: [] },
      { kind: 'guest', reservationId: S01.reservationId },
    )
    const events = await io.perceive(event, log.world)
    const shown = JSON.stringify(ofType(events, 'facts.asserted'))
    expect(shown).not.toContain('[SECRET]')
    expect(shown).not.toContain('[CODE]')
    expect(shown).not.toContain(S01.doorCode)
  })
})
