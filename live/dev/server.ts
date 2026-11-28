/**
 * Standalone dev harness for the live engine.
 *   npm run dev           -> http://localhost:8796  (mock brain + mock voice unless keys are set in ../.env)
 *   npm run tunnel        -> https://<random>.trycloudflare.com for a phone (camera needs HTTPS);
 *                            start the server with LIVE_ALLOWED_ORIGINS=https://*.trycloudflare.com
 *   LIVE_ROOM=fake npm run dev -> the media-room flow with a fake room (the page joins through the stub, so
 *                            type your answers; ?speak=browser reads the assistant aloud). A colleague joins
 *                            and leaves with POST /dev/room/staff?present=1 or 0.
 *   /dev/staff               -> page for a colleague from the team: running calls, join as staff (listen-only for
 *                            the assistant). Only from localhost; through a tunnel it needs LIVE_DEV_PASSCODE.
 *   LIVE_ROOM=vonage npm run dev -> the real Vonage Video room (VONAGE_APPLICATION_ID, VONAGE_PRIVATE_KEY_PATH
 *                            and a public LIVE_ROOM_AUDIO_URL or PUBLIC_BASE_URL in ../.env; see README).
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createHash, timingSafeEqual } from 'node:crypto'
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { dirname, extname, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { attachLiveWebSocket, attachRoomAudioWebSocket, configFromEnv, consoleLogger, createLiveInspection } from '../src/index.ts'
import { createVonageVideoRoom, vonageVideoOptionsFromEnv, type VonageVideoRoom } from '../../src/adapters/vonage-video/index.ts'
import { createFileSink } from './file-sink.ts'
import type { LiveSessionSink } from '../src/types.ts'
import { FakeRoom } from './fake-room.ts'
import { briefFor } from './sample-brief.ts'

const here = fileURLToPath(new URL('.', import.meta.url))
const root = resolve(here, '..')
const clientDir = join(root, 'client')
const varDir = join(root, 'var')
const port = Number(process.env.LIVE_PORT || 8796)
const log = consoleLogger('live-dev')

const config = configFromEnv(process.env)
const fileSink = createFileSink(varDir, log)

/** Rooms of running sessions, for the staff page (from the progress events). */
interface RoomSeen {
  roomId: string
  sessionId: string
  caseRef: string
  since: string
  colleague: boolean
}
const roomsSeen = new Map<string, RoomSeen>()
const sink: LiveSessionSink = {
  storeMedia: (input) => fileSink.storeMedia(input),
  loadMedia: (ref) => fileSink.loadMedia(ref),
  completed: (result) => fileSink.completed(result),
  progress(e) {
    if (e.type === 'room_ready') roomsSeen.set(e.roomId, { roomId: e.roomId, sessionId: e.sessionId, caseRef: e.caseRef, since: e.at, colleague: false })
    if (e.type === 'colleague_changed') for (const r of roomsSeen.values()) if (r.sessionId === e.sessionId) r.colleague = e.present
    if (e.type === 'ended') for (const [id, r] of roomsSeen) if (r.sessionId === e.sessionId) roomsSeen.delete(id)
    fileSink.progress(e)
  },
}

// ---- access to the dev pages for the team --------------------------------------------------------
const PROXY_HEADERS = ['cf-connecting-ip', 'cf-ray', 'cdn-loop', 'x-forwarded-for', 'x-forwarded-host', 'x-real-ip', 'forwarded']
/** Straight from this machine: loopback address, localhost host name, and no proxy (the tunnel adds cf-* headers). */
function isLocal(req: IncomingMessage): boolean {
  const addr = req.socket.remoteAddress ?? ''
  const host = String(req.headers.host ?? '').replace(/:\d+$/, '')
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(addr) && (host === 'localhost' || host === '127.0.0.1') && !PROXY_HEADERS.some((h) => req.headers[h] !== undefined)
}
const sha = (v: string) => createHash('sha256').update(v).digest()
let passFailures = { windowStart: 0, count: 0 }
/** 0 = allowed, otherwise the HTTP status to answer. */
function devAccess(req: IncomingMessage): number {
  if (isLocal(req)) return 0
  const want = process.env.LIVE_DEV_PASSCODE ?? ''
  if (want.length < 8) return 403 // remote access is off unless a passcode is set
  const now = Date.now()
  if (now - passFailures.windowStart > 60_000) passFailures = { windowStart: now, count: 0 }
  if (passFailures.count >= 20) return 429
  if (timingSafeEqual(sha(String(req.headers['x-dev-passcode'] ?? '')), sha(want))) return 0
  passFailures.count++
  return 401
}
const staffDir = join(here, 'staff')
const STAFF_FILES: Record<string, string> = { '/dev/staff': 'index.html', '/dev/staff/': 'index.html', '/dev/staff/staff.js': 'staff.js', '/dev/staff/staff.css': 'staff.css' }
const fakeRoom = process.env.LIVE_ROOM === 'fake' ? new FakeRoom({ connectDelayMs: 300, playSpeed: 1 }) : null
let vonageRoom: VonageVideoRoom | null = null
if (process.env.LIVE_ROOM === 'vonage') {
  const opts = vonageVideoOptionsFromEnv(process.env)
  if (!opts) throw new Error('LIVE_ROOM=vonage needs VONAGE_APPLICATION_ID, VONAGE_PRIVATE_KEY_PATH and LIVE_ROOM_AUDIO_URL or PUBLIC_BASE_URL')
  vonageRoom = createVonageVideoRoom({ ...opts, logger: log })
}
const room = vonageRoom ?? fakeRoom
const live = createLiveInspection({ sink, config, logger: log, ...(room ? { room } : {}) })
const joinerFile = join(root, '..', 'src', 'adapters', 'vonage-video', 'browser', 'vonage-joiner.js')

const allowedOrigins = [
  `http://localhost:${port}`,
  `http://127.0.0.1:${port}`,
  ...String(process.env.LIVE_ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
]

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.task': 'application/octet-stream',
}
// With the Vonage room the page loads the official SDK and talks to Vonage's servers. Vonage does not publish a
// domain list for a CSP, so connections are opened up to https/wss in that mode only. 'wasm-unsafe-eval' and
// blob: are for the hand tracking (MediaPipe) on the guest page.
const CSP = vonageRoom
  ? "default-src 'self'; connect-src 'self' blob: https: wss:; img-src 'self' blob: data: https:; media-src 'self' blob: mediastream:; style-src 'self' 'unsafe-inline'; script-src 'self' 'wasm-unsafe-eval' https://video.standard.vonage.com; worker-src 'self' blob:; frame-ancestors 'none'"
  : "default-src 'self'; connect-src 'self' blob: ws: wss:; img-src 'self' blob: data:; media-src 'self' blob:; style-src 'self'; script-src 'self' 'wasm-unsafe-eval'; frame-ancestors 'none'"
const SECURITY_HEADERS = {
  'content-security-policy': CSP,
  'permissions-policy': 'camera=(self), microphone=(self)',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'cache-control': 'no-store',
}

const MEDIAPIPE_DIR = join(root, 'node_modules', '@mediapipe', 'tasks-vision')
const HAND_MODEL_URL = 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task'
const HAND_MODEL_FILE = process.env.LIVE_HAND_MODEL_PATH || join(varDir, 'models', 'hand_landmarker.task')
let modelFetch: Promise<Buffer | null> | null = null

function send(res: ServerResponse, status: number, body: string | Buffer, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'content-type': type, ...SECURITY_HEADERS })
  res.end(body)
}

async function serveMediapipe(res: ServerResponse, urlPath: string) {
  const rel = urlPath.replace(/^\/client\/vendor\/mediapipe\//, '')
  const file = normalize(join(MEDIAPIPE_DIR, rel))
  const ext = extname(file)
  if (!file.startsWith(MEDIAPIPE_DIR + sep) || !['.mjs', '.js', '.wasm'].includes(ext)) return send(res, 404, 'not found')
  try {
    send(res, 200, await readFile(file), TYPES[ext])
  } catch {
    send(res, 404, 'not found')
  }
}

async function loadHandModel(): Promise<Buffer | null> {
  try {
    return await readFile(HAND_MODEL_FILE)
  } catch {
    /* cache miss */
  }
  if (process.env.LIVE_HAND_MODEL_PATH) return null
  if (!modelFetch) {
    modelFetch = (async () => {
      try {
        const r = await fetch(HAND_MODEL_URL, { signal: AbortSignal.timeout(20_000) })
        if (!r.ok) return null
        const buf = Buffer.from(await r.arrayBuffer())
        await mkdir(dirname(HAND_MODEL_FILE), { recursive: true })
        const tmp = `${HAND_MODEL_FILE}.${process.pid}.tmp`
        await writeFile(tmp, buf)
        await rename(tmp, HAND_MODEL_FILE)
        log.info('cached MediaPipe hand model', { bytes: buf.byteLength })
        return buf
      } catch (err) {
        log.warn('hand model unavailable', { error: String(err).slice(0, 160) })
        return null
      } finally {
        modelFetch = null
      }
    })()
  }
  return modelFetch
}

async function serveStatic(res: ServerResponse, urlPath: string) {
  if (urlPath.startsWith('/client/vendor/mediapipe/')) return serveMediapipe(res, urlPath)
  if (urlPath === '/client/models/hand_landmarker.task') {
    const buf = await loadHandModel()
    return buf ? send(res, 200, buf, TYPES['.task']) : send(res, 404, 'not found')
  }
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/client\//, '')
  const file = normalize(join(clientDir, rel))
  if (!file.startsWith(clientDir) || !TYPES[extname(file)]) return send(res, 404, 'not found')
  try {
    send(res, 200, await readFile(file), TYPES[extname(file)])
  } catch {
    send(res, 404, 'not found')
  }
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://localhost')
  if (req.method === 'POST' && url.pathname === '/dev/session') {
    const lang = url.searchParams.get('lang') === 'en' ? 'en' : 'de'
    const scenario = url.searchParams.get('scenario') // s01 boiler F.28, s03 mould, s05 not clean, default dripping tap
    const s = await live.create(briefFor(scenario, lang))
    return send(res, 200, JSON.stringify({ ...s, language: lang, scenario: scenario ?? 'tap', brain: config.brain, voice: config.voice }), 'application/json')
  }
  if (req.method === 'GET' && url.pathname === '/vendor/vonage-joiner.js' && vonageRoom) return send(res, 200, await readFile(joinerFile), TYPES['.js'])
  const staffFile = STAFF_FILES[url.pathname]
  if (req.method === 'GET' && staffFile) return send(res, 200, await readFile(join(staffDir, staffFile)), TYPES[extname(staffFile)])
  const gated = url.pathname.startsWith('/dev/staff/') || url.pathname === '/dev/results' || url.pathname === '/dev/room/staff'
  if (gated) {
    const status = devAccess(req)
    if (status) return send(res, status, status === 401 ? 'passcode' : 'forbidden')
  }
  if (req.method === 'GET' && url.pathname === '/dev/staff/rooms') {
    const mode = vonageRoom ? 'vonage' : fakeRoom ? 'fake' : 'none'
    return send(res, 200, JSON.stringify({ mode, rooms: [...roomsSeen.values()] }), 'application/json')
  }
  if (req.method === 'POST' && (url.pathname === '/dev/staff/token' || url.pathname === '/dev/staff/leave')) {
    const roomId = url.searchParams.get('roomId') ?? ''
    if (!roomsSeen.has(roomId)) return send(res, 404, 'no such room')
    const joining = url.pathname.endsWith('/token')
    if (fakeRoom) {
      if (joining) fakeRoom.addStaff(roomId)
      else fakeRoom.removeStaff(roomId)
      return send(res, 200, JSON.stringify({ fake: true }), 'application/json')
    }
    if (vonageRoom && joining) return send(res, 200, JSON.stringify(await vonageRoom.token({ roomId, role: 'staff', ttlSeconds: 3600 })), 'application/json')
    return send(res, 200, '{}', 'application/json')
  }
  if (req.method === 'POST' && url.pathname === '/dev/room/staff' && fakeRoom) {
    if (url.searchParams.get('present') === '1') fakeRoom.addStaff()
    else fakeRoom.removeStaff()
    return send(res, 200, 'ok')
  }
  if (req.method === 'GET' && url.pathname === '/dev/results') {
    const dir = join(varDir, 'results')
    const files = await readdir(dir).catch(() => [] as string[])
    const latest = files.filter((f) => f.endsWith('.json')).sort().slice(-20)
    const items = await Promise.all(latest.map(async (f) => JSON.parse(await readFile(join(dir, f), 'utf8'))))
    return send(res, 200, JSON.stringify(items, null, 2), 'application/json')
  }
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname.startsWith('/client/'))) return serveStatic(res, url.pathname)
  send(res, 404, 'not found')
}

const server = createServer((req, res) => {
  handle(req, res).catch((err) => {
    log.error('request failed', { error: String(err) })
    send(res, 500, 'error')
  })
})
attachLiveWebSocket(server, live, { allowedOrigins, logger: log })
if (vonageRoom) attachRoomAudioWebSocket(server, vonageRoom, { path: '/live/room-audio' })
server.listen(port, '127.0.0.1', () => {
  log.info(`dev harness on http://localhost:${port}`, { brain: config.brain, voice: config.voice, origins: allowedOrigins.join(' ') })
})

for (const sig of ['SIGINT', 'SIGTERM'] as const)
  process.on(sig, () => {
    void live.close().then(() => vonageRoom?.closeAll()).finally(() => process.exit(0))
  })
