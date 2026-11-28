import { guestPlanEvent } from './cases'
import { heatingPlan, pendingHeatingVideo } from './heating'
import { latestReview } from '../voice-handover/proposal'
import { mainCaseFor } from './main-ownership'
import type { NewEvent } from '../../core/contracts/events'
import { discardStagedMedia } from './media-retention'
import type { ReadRouterPhoto } from './router-photo'
import { callLifecycle } from '../voice-handover/coordinator'
import { createHash } from 'node:crypto'
import { crc32 } from 'node:zlib'
import { createFfmpegRunner, mp4IndexAtEnd } from '../../adapters/gradium/ffmpeg'
import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { pilotStaffToken } from './staff-cookie'
import { asId, isoTime, type CaseId, type MediaId } from '../../core/contracts/ids'
import type { MediaStore, StoredMedia } from '../../core/contracts/ports'
import type { RateLimiter, UploadValidator } from '../../core/contracts/security'
import type { PilotStore } from './store'
import { maxPilotVideoPixels, MediaPreparationError, sanitizePilotMedia } from './media-sanitize'

const probeVideo = createFfmpegRunner({ binary: 'ffprobe' })
const photoLimit = 8 * 1024 * 1024
const clipLimit = 16 * 1024 * 1024
const photos = new Set(['image/png', 'image/jpeg', 'image/webp'])
const clips = new Set(['video/mp4', 'video/webm'])
const pixels = (w: number, h: number, limit = 50_000_000) => w > 0 && h > 0 && w * h <= limit

export class InvalidMedia extends Error {
  constructor(readonly status: 400 | 408 | 409 | 413 | 415 | 429 | 503) { super('Media request rejected') }
}

export async function readBody(request: Request, cap: number, signal: AbortSignal) {
  const size = request.headers.get('content-length')
  if (size !== null && (!/^\d+$/.test(size) || Number(size) > cap)) throw new InvalidMedia(413)
  const reader = request.body?.getReader()
  if (!reader) throw new InvalidMedia(400)
  const buffer = Buffer.allocUnsafe(size === null ? cap : Number(size))
  let length = 0
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    while (!signal.aborted) {
      const chunk = await reader.read()
      if (chunk.done) break
      const end = length + chunk.value.length
      if (end > cap) { cancel(); throw new InvalidMedia(413) }
      if (end > buffer.length) { cancel(); throw new InvalidMedia(400) }
      buffer.set(chunk.value, length)
      length = end
    }
    if (signal.aborted) throw new InvalidMedia(408)
    if (!length || (size !== null && Number(size) !== length)) throw new InvalidMedia(400)
    return buffer.subarray(0, length)
  } finally { signal.removeEventListener('abort', cancel); reader.releaseLock() }
}

// The shared validator identifies magic bytes. Require an actual image structure before recording evidence.
function validPhoto(b: Buffer, mime: string) {
  if (mime === 'image/png') {
    if (b.length < 45 || b.readUInt32BE(8) !== 13 || b.toString('ascii',12,16) !== 'IHDR' ||
      !pixels(b.readUInt32BE(16),b.readUInt32BE(20))) return false
    let data = false
    for (let pos = 8; pos + 12 <= b.length;) {
      const length = b.readUInt32BE(pos), end = pos + 8 + length
      if (end + 4 > b.length || crc32(b.subarray(pos + 4, end)) !== b.readUInt32BE(end)) return false
      const type = b.toString('ascii',pos+4,pos+8)
      if (type === 'IDAT' && length) data = true
      if (type === 'IEND') return data && !length && end + 4 === b.length
      pos = end + 4
    }
  } else if (mime === 'image/jpeg') {
    if (b.length < 12 || b.readUInt16BE(b.length - 2) !== 0xffd9) return false
    let frame = false
    for (let pos = 2; pos + 4 <= b.length;) {
      if (b[pos++] !== 0xff) return false
      while (b[pos] === 0xff) pos++
      const marker = b[pos++]
      if (pos + 2 > b.length) return false
      const len = b.readUInt16BE(pos)
      if (len < 2 || pos + len > b.length) return false
      if (marker >= 0xc0 && marker <= 0xc3 && len >= 8) frame = pixels(b.readUInt16BE(pos+3), b.readUInt16BE(pos+5))
      if (marker === 0xda) return frame && pos + len < b.length - 2
      pos += len
    }
  } else if (mime === 'image/webp') {
    if (b.length < 24 || b.readUInt32LE(4) !== b.length - 8) return false
    for (let pos = 12; pos + 8 <= b.length;) {
      const tag = b.toString('ascii',pos,pos+4), n = b.readUInt32LE(pos + 4), start = pos + 8
      if (start + n > b.length || tag === 'ANIM' || tag === 'ANMF') return false
      if (tag === 'VP8 ' && n > 10 && b.toString('hex',start+3,start+6) === '9d012a')
        return pixels(b.readUInt16LE(start+6) & 0x3fff, b.readUInt16LE(start+8) & 0x3fff)
      if (tag === 'VP8L' && n > 5 && b[start] === 0x2f) {
        const dims = b.readUInt32LE(start+1)
        return pixels((dims & 0x3fff)+1, ((dims >>> 14) & 0x3fff)+1)
      }
      pos = start + n + (n % 2)
    }
  }
  return false
}

type ProbeResult = {
  streams?: { index: number; codec_type: string; codec_name: string; width?: number; height?: number; start_time?: string; duration?: string; disposition?: { attached_pic?: number; timed_thumbnails?: number; still_image?: number } }[]
  packets?: { stream_index: number; pts_time?: string; duration_time?: string }[]
  format?: { duration?: string }
}
export async function inspectClip(
  bytes: Buffer, mime: string, signal: AbortSignal,
  repairImport?: { maxSeconds: number },
) {
  try {
    const mp4 = mime === 'video/mp4' || mime === 'video/quicktime'
    const seek = mp4 && mp4IndexAtEnd(bytes)
    const result = await probeVideo(['-v','error','-protocol_whitelist',seek ? 'cache,pipe' : 'pipe','-max_streams','8',
      '-max_pixels',String(maxPilotVideoPixels),'-threads','1',
      '-f',mp4 ? 'mov' : 'matroska', ...(mp4 ? ['-enable_drefs','0','-use_absolute_path','0'] : []),
      ...(seek ? ['-read_ahead_limit',String(bytes.length)] : []), '-show_entries',
      'stream=index,codec_type,codec_name,width,height,start_time,duration:stream_disposition=attached_pic,timed_thumbnails,still_image:packet=stream_index,pts_time,duration_time:format=duration',
      '-of','json', '-i',seek ? 'cache:pipe:0' : 'pipe:0'], bytes,
    { timeoutMs: repairImport ? 10_000 : 5_000, maxOutputBytes: (repairImport ? 8 : 2) * 1024 * 1024, signal })
      .catch(() => { throw new InvalidMedia(signal.aborted ? 408 : 503) })
    if (result.timedOut) throw new InvalidMedia(408)
    if (result.overflow) throw new InvalidMedia(repairImport ? 413 : 415)
    if (result.exitCode !== 0) throw new InvalidMedia(415)
    const { streams = [], packets = [], format } = JSON.parse(Buffer.from(result.stdout).toString('utf8')) as ProbeResult
    const kinds = repairImport ? ['video', 'audio', 'data'] : ['video', 'audio']
    const video = streams.filter(stream => stream.codec_type === 'video' && !(repairImport &&
      (stream.disposition?.attached_pic || stream.disposition?.timed_thumbnails || stream.disposition?.still_image)))
    const codecs = repairImport ? ['h264','hevc','vp8','vp9','av1','prores','mjpeg','mpeg4'] : ['h264','hevc','vp8','vp9','av1']
    if (video.length !== 1 || video[0].disposition?.attached_pic || !codecs.includes(video[0].codec_name) ||
        !pixels(video[0].width ?? 0, video[0].height ?? 0, maxPilotVideoPixels) || streams.some(s => !kinds.includes(s.codec_type)) ||
        streams.length > (repairImport ? 8 : 2) || !packets.some(p => p.stream_index === video[0].index)) throw new InvalidMedia(415)
    const audio = streams.find(s => s.codec_type === 'audio')
    const selected = repairImport ? [...video, ...(audio ? [audio] : [])] : streams
    if (selected.some(s => !Number.isInteger(s.index) || s.index < 0 || s.index >= streams.length)) throw new InvalidMedia(415)
    const included = new Set(selected.map(s => s.index))
    let first = Infinity, last = -Infinity
    for (const p of packets) {
      if (!included.has(p.stream_index)) continue
      const pts = Number(p.pts_time), duration = Number(p.duration_time ?? 0)
      if (!Number.isFinite(pts) || !Number.isFinite(duration) || duration < 0) throw new InvalidMedia(415)
      first = Math.min(first, pts)
      last = Math.max(last, pts + duration)
    }
    // MediaRecorder WebM often omits its declared duration. Packet timestamps cover both narration and images.
    if (repairImport) {
      for (const stream of selected) {
        const duration = Number(stream.duration), start = Number(stream.start_time ?? first)
        if (Number.isFinite(duration) && Number.isFinite(start) && duration > 0) last = Math.max(last, start + duration)
      }
    }
    // A discarded soundtrack or timecode may extend the source container far beyond the retained camera clip.
    const declared = selected.length === streams.length ? Number(format?.duration ?? 0) : 0
    const duration = Math.max(declared, last - first)
    if (!Number.isFinite(duration) || duration <= 0) throw new InvalidMedia(415)
    if (duration > (repairImport?.maxSeconds ?? 30)) throw new InvalidMedia(repairImport ? 413 : 415)
    return { durationSeconds: duration, videoStreamIndex: video[0].index, audioStreamIndex: audio?.index }
  } catch (error) {
    if (signal.aborted) throw new InvalidMedia(408)
    if (error instanceof InvalidMedia) throw error
    throw new InvalidMedia(415)
  }
}

export async function clipDuration(bytes: Buffer, mime: string, signal: AbortSignal, repairImport?: { maxSeconds: number }) {
  return (await inspectClip(bytes, mime, signal, repairImport)).durationSeconds
}

export function rangeFor(header: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header)
  if (!match || (!match[1] && !match[2])) return
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]))
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1
  if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && start < size && start <= end) return { start, end }
}

let legacyPreparations = 0
export async function servePrivateMedia(ctx: Context, media: MediaStore, meta: StoredMedia, prepared: boolean, rememberCleanDigest?: (id: MediaId, sha: string) => void) {
  async function verifiedBytes() {
    const bytes = await media.read(meta.id)
    return bytes && createHash('sha256').update(bytes).digest('hex') === meta.sha256 ? Buffer.from(bytes) : undefined
  }
  let legacy: Buffer | undefined
  if (!prepared) {
    // Historic receipts bind the original digest. Serve a cleaned representation without rewriting the receipt.
    if (legacyPreparations >= 2) return ctx.body(null,429)
    legacyPreparations++
    try {
      const bytes = await verifiedBytes()
      if (!bytes) return ctx.body(null,404)
      legacy = await sanitizePilotMedia(bytes, meta.mime, ctx.req.raw.signal)
      rememberCleanDigest?.(meta.id, createHash('sha256').update(legacy).digest('hex'))
    } catch (error) { return ctx.body(null, error instanceof MediaPreparationError ? error.status : 503) }
    finally { legacyPreparations-- }
  }
  const size = legacy?.length ?? meta.bytes, range = ctx.req.header('range')
  const part = range ? rangeFor(range, size) : undefined
  ctx.header('Accept-Ranges','bytes')
  if (range && !part) { ctx.header('Content-Range','bytes */' + size); return ctx.body(null,416) }
  if (part) ctx.header('Content-Range','bytes ' + part.start + '-' + part.end + '/' + size)
  ctx.header('Content-Type',meta.mime)
  ctx.header('Content-Length',String(part ? part.end - part.start + 1 : size))
  const status = part ? 206 : 200
  if (ctx.req.raw.method === 'HEAD') return ctx.body(null,status)
  if (prepared && part && media.readRange) {
    const slice = await media.readRange(meta.id, part.start, part.end+1, meta.sha256)
    return slice ? ctx.body(Uint8Array.from(slice), status) : new Response(null,{status:404,headers:{'cache-control':'no-store'}})
  }
  const content = legacy ?? await verifiedBytes()
  if (!content) return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } })
  return ctx.body(Uint8Array.from(part ? content.subarray(part.start,part.end+1) : content),status)
}

class RouterAnalysisUnavailable extends Error {}

export function createPilotMediaRoutes(deps: { readRouterPhoto?: ReadRouterPhoto; store: PilotStore; media: MediaStore; rateLimiter: RateLimiter; validator: UploadValidator; origin: string }) {
  const router = new Hono()
  const origin = new URL(deps.origin)
  if (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(origin.hostname)))
    throw new Error('Case evidence requires HTTPS or loopback HTTP')
  const writePath = '/api/g/:token/cases/:caseId/pilot/media'
  const readPath = '/api/pilot/cases/:caseId/media/:id'
  const guestReadPath = `${writePath}/:id` as const
  let active = 0
  const routerAnalyses = new Map<MediaId, Promise<void>>()
  for (const path of [writePath, readPath, guestReadPath]) router.use(path, async (ctx, next) => {
    ctx.header('Cache-Control','private, no-store')
    ctx.header('X-Content-Type-Options','nosniff')
    ctx.header('Referrer-Policy','no-referrer')
    ctx.header('Cross-Origin-Resource-Policy','same-origin')
    ctx.header('Content-Security-Policy',"default-src 'none'; sandbox")
    const incoming = ctx.req.header('origin')
    if (ctx.req.header('sec-fetch-site') === 'cross-site' || (incoming !== undefined && incoming !== origin.origin) ||
      (ctx.req.method === 'POST' && incoming !== origin.origin)) return ctx.body(null,403)
    await next()
  })
  router.post(writePath, async ctx => {
    const access = deps.store.tokens.verifyGuestToken(ctx.req.param('token'))
    if (!access) return ctx.body(null,401)
    const caseId = asId<CaseId>(ctx.req.param('caseId'))
    const initial = deps.store.engine.world().cases[caseId]
    if (!deps.store.guestCanAccessCase(initial, access.reservationId)) return ctx.body(null,404)
    if (initial.status === 'resolved' || mainCaseFor(initial)) return ctx.body(null,409)
    if (!deps.rateLimiter.take('pilot-upload:' + access.reservationId).ok || active >= 4) return ctx.body(null,429)
    const mime = ctx.req.header('content-type')?.split(';')[0].trim().toLowerCase() ?? ''
    if (!photos.has(mime) && !clips.has(mime)) return ctx.body(null,415)
    const kind = photos.has(mime) ? 'photo' : 'video'
    const selection = ctx.req.header('idempotency-key')
    if (selection !== undefined && !z.uuidv4().safeParse(selection).success) return ctx.body(null,400)
    const command = selection && JSON.stringify(['guest-media-selection', caseId, selection.toLowerCase()])
    const analyzeRouter = ctx.req.header('x-arbio-read-router') === '1'
    const requireCurrentGuest = (world = deps.store.engine.world()) => {
      const current = world.cases[caseId]
      if (deps.store.tokens.verifyGuestToken(ctx.req.param('token'))?.reservationId !== access.reservationId ||
        !deps.store.guestCanAccessCase(current, access.reservationId) || mainCaseFor(current) || current.status === 'resolved' ||
        current.resolution.reopenCount !== initial.resolution.reopenCount) throw new InvalidMedia(409)
      return current
    }
    let preparing = true
    const releasePreparation = () => {
      if (preparing) { active--; preparing = false }
    }
    const finishUpload = async (mediaId: MediaId, prepared?: Uint8Array) => {
      releasePreparation()
      requireCurrentGuest()
      const receipt = deps.store.engine.eventsOfCase(caseId).find(({payload}) =>
        payload.type === 'guest.media_received' && payload.mediaId === mediaId)?.payload
      if (receipt?.type !== 'guest.media_received' || receipt.origin !== 'guest' || receipt.kind !== kind ||
        receipt.mime !== mime || deps.store.repairs.isRetired(mediaId)) throw new InvalidMedia(409)
      let analysisPending = false
      const reader = deps.readRouterPhoto
      if (analyzeRouter && reader && kind === 'photo' && initial.playbookId === 'wifi') {
        const key = 'pilot.router_photo.' + mediaId
        const needsAnalysis = () => {
          const current = requireCurrentGuest()
          const history = deps.store.engine.eventsOfCase(caseId)
          return current.playbookId === 'wifi' && current.owner.kind === 'agent' && current.status !== 'handed_over' &&
            !current.facts[key] && !deps.store.repairs.isRetired(mediaId) &&
            callLifecycle(history).phase === 'assistant' && latestReview(history)?.status !== 'review'
        }
        if (needsAnalysis()) {
          let analysis = routerAnalyses.get(mediaId)
          if (!analysis && routerAnalyses.size >= 4) {
            if (!command) throw new InvalidMedia(429)
            analysisPending = true
          } else if (!analysis) {
            analysis = (async () => {
              const bytes = prepared ?? await deps.media.read(mediaId)
              if (!bytes) throw new InvalidMedia(409)
              if (!prepared && receipt.sha256 !== createHash('sha256').update(bytes).digest('hex')) throw new InvalidMedia(409)
              if (!needsAnalysis()) return
              let text: string
              try { text = await reader({mediaId, bytes, mime}, initial.language, { retryOnUnavailable: !!command }) }
              catch (error) { if (command) throw new RouterAnalysisUnavailable(); throw error }
              await deps.store.transact(() => needsAnalysis() ? [
                {actor:{kind:'system',component:'wifi-diagnostics'},payload:{type:'facts.asserted',caseId,source:'lookup',
                  assertions:[{key,value:true,at:isoTime(deps.store.clock.now()),provenance:'system'}]}},
                {actor:{kind:'agent',component:'perception'},payload:{type:'agent.message_sent',caseId,messageId:deps.store.ids.next('message'),kind:'info',text}},
              ] : [])
            })().finally(() => { routerAnalyses.delete(mediaId) })
            routerAnalyses.set(mediaId, analysis)
          }
          try { await analysis }
          catch (error) {
            if (!(error instanceof RouterAnalysisUnavailable)) throw error
            analysisPending = needsAnalysis()
          }
        }
      }
      requireCurrentGuest()
      if (deps.store.repairs.isRetired(mediaId)) throw new InvalidMedia(409)
      return analysisPending ? ctx.json({mediaId, kind, mime, analysis:'pending'},202) : ctx.json({mediaId, kind, mime},201)
    }
    const signal = AbortSignal.any([ctx.req.raw.signal, AbortSignal.timeout(45_000)])
    let staged: MediaId | undefined
    active++
    try {
      const bytes = await readBody(ctx.req.raw, kind === 'photo' ? photoLimit : clipLimit, signal)
      const fingerprint = command && createHash('sha256')
        .update(JSON.stringify([command, mime, analyzeRouter, initial.resolution.reopenCount])).update(bytes).digest('hex')
      const prior = command ? deps.store.repairs.guestSelection(command) : undefined
      if (prior) {
        requireCurrentGuest()
        if (prior.fingerprint !== fingerprint) throw new InvalidMedia(409)
        return await finishUpload(prior.mediaId)
      }
      const checked = deps.validator.validate({ bytes, declaredMime: mime, kind })
      if (!checked.ok || checked.mime !== mime) throw new InvalidMedia(!checked.ok && checked.reason === 'too_large' ? 413 : 415)
      if (kind === 'photo' && !validPhoto(bytes, mime)) throw new InvalidMedia(415)
      const durationSeconds = kind === 'video' ? await clipDuration(bytes, mime, signal) : undefined
      if (signal.aborted) throw new InvalidMedia(408)
      const clean = await sanitizePilotMedia(bytes, mime, signal)
      const meta = await deps.media.put({ bytes: clean, caseId, mime, kind, origin: 'guest', capturedLive: false, durationSeconds })
      staged = meta.id
      const records = await deps.store.transact(world => {
        if (signal.aborted) throw new InvalidMedia(408)
        const c = requireCurrentGuest(world)
        if (c.media.length >= 64) throw new InvalidMedia(429)
        deps.store.repairs.markGuestPrepared(meta.id)
        if (command && fingerprint) deps.store.repairs.rememberGuestSelection(command, fingerprint, meta.id)
        const events: NewEvent[] = [{ actor: { kind: 'guest', reservationId: access.reservationId }, payload: { type: 'guest.media_received',
          caseId, mediaId: meta.id, kind, origin: 'guest', mime, bytes: meta.bytes, sha256: meta.sha256, capturedLive: false, durationSeconds } }]
        if (kind === 'video' && pendingHeatingVideo(c)) {
          const history = deps.store.engine.eventsOfCase(caseId)
          if (callLifecycle(history).phase === 'assistant' && latestReview(history)?.status !== 'review') {
            const {reply, plan} = heatingPlan(c, true)
            events.push({actor: {kind: 'agent', component: 'decision'}, payload: {
              type: 'agent.message_sent', caseId, messageId: deps.store.ids.next('message'), kind: 'question', text: reply,
            }}, guestPlanEvent(deps.store, c, plan, reply, meta.id))
          }
        }
        return events
      }, command ?? ('pilot-media/' + caseId + '/' + meta.sha256 + (initial.resolution.reopenCount ? '/' + initial.resolution.reopenCount : '')))
      const receipt = records[0]?.payload
      if (receipt?.type !== 'guest.media_received' || receipt.caseId !== caseId) throw new InvalidMedia(409)
      if (command ? deps.store.repairs.guestSelection(command)?.fingerprint !== fingerprint : receipt.sha256 !== meta.sha256)
        throw new InvalidMedia(409)
      const created = receipt.mediaId === staged
      if (!created) await discardStagedMedia(deps.store, deps.media, caseId, staged)
      staged = undefined
      return await finishUpload(receipt.mediaId, created ? clean : undefined)
    } catch (error) { return ctx.body(null,error instanceof InvalidMedia || error instanceof MediaPreparationError ? error.status : 503) }
    finally { try { if (staged) await discardStagedMedia(deps.store, deps.media, caseId, staged) } finally { releasePreparation() } }
  })
  async function readEvidence(ctx: Context, caseId: CaseId, id: MediaId) {
    if (deps.store.repairs.isRetired(id)) return ctx.body(null,404)
    const receipt = deps.store.engine.eventsOfCase(caseId).find(e => e.payload.type === 'guest.media_received' && e.payload.mediaId === id)?.payload
    if (!receipt || receipt.type !== 'guest.media_received' || receipt.caseId !== caseId || receipt.origin !== 'guest') return ctx.body(null,404)
    const meta = await deps.media.getMeta(id)
    if (!meta || meta.id !== id || meta.caseId !== caseId || meta.kind !== receipt.kind || meta.origin !== 'guest' || meta.sha256 !== receipt.sha256 || meta.mime !== receipt.mime ||
      (!photos.has(meta.mime) && !clips.has(meta.mime))) return ctx.body(null,404)
    return servePrivateMedia(ctx, deps.media, meta, deps.store.repairs.isPrepared(id))
  }
  router.get(readPath, async ctx => {
    const staff = deps.store.tokens.verifyStaffSession(pilotStaffToken(ctx) ?? '')
    if (!staff) return ctx.body(null,401)
    if (!deps.rateLimiter.take('pilot-media-read:' + staff.staffId).ok) return ctx.body(null,429)
    return readEvidence(ctx, asId<CaseId>(ctx.req.param('caseId')), asId<MediaId>(ctx.req.param('id')))
  })
  router.get(guestReadPath, async ctx => {
    const token = ctx.req.param('token')
    const guest = deps.store.tokens.verifyGuestToken(token)
    if (!guest) return ctx.body(null,401)
    const caseId = asId<CaseId>(ctx.req.param('caseId')), mediaId = asId<MediaId>(ctx.req.param('id'))
    const ownsCase = () => {
      const current = deps.store.engine.world().cases[caseId]
      return current?.reservationId === guest.reservationId && !mainCaseFor(current)
    }
    if (!ownsCase()) return ctx.body(null,404)
    if (!deps.rateLimiter.take('pilot-guest-media-read:' + guest.reservationId).ok) return ctx.body(null,429)
    const response = await readEvidence(ctx, caseId, mediaId)
    const denial = deps.store.tokens.verifyGuestToken(token)?.reservationId !== guest.reservationId ? 401
      : !ownsCase() || deps.store.repairs.isRetired(mediaId) ? 404 : undefined
    if (denial) {
      return new Response(null, { status: denial, headers: {
        'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer',
        'Cross-Origin-Resource-Policy': 'same-origin', 'X-Content-Type-Options': 'nosniff',
      } })
    }
    return response
  })
  router.onError((_error, ctx) => ctx.body(null,503))
  return router
}
