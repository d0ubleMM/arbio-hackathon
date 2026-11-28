/**
 * Standalone dev harness for the live engine.
 *   npm run dev           -> http://localhost:8796  (mock brain + mock voice unless keys are set in ../.env)
 *   npm run tunnel        -> https://<random>.trycloudflare.com for a phone (camera needs HTTPS);
 *                            start the server with LIVE_ALLOWED_ORIGINS=https://*.trycloudflare.com
 *   LIVE_ROOM=fake npm run dev -> the media-room flow with a fake room (the page joins through the stub, so
 *                            type your answers; ?speak=browser reads the assistant aloud). A colleague joins
 *                            and leaves with POST /dev/room/staff?present=1 or 0.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { dirname, extname, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { attachLiveWebSocket, configFromEnv, consoleLogger, createLiveInspection } from '../src/index.ts'
import { createFileSink } from './file-sink.ts'
import { FakeRoom } from './fake-room.ts'
import { briefFor } from './sample-brief.ts'

const here = fileURLToPath(new URL('.', import.meta.url))
const root = resolve(here, '..')
const clientDir = join(root, 'client')
const varDir = join(root, 'var')
const port = Number(process.env.LIVE_PORT || 8796)
const log = consoleLogger('live-dev')

const config = configFromEnv(process.env)
const sink = createFileSink(varDir, log)
// The Vonage adapter (src/adapters/vonage-video) plugs in here once it is ready.
const fakeRoom = process.env.LIVE_ROOM === 'fake' ? new FakeRoom({ connectDelayMs: 300, playSpeed: 1 }) : null
const live = createLiveInspection({ sink, config, logger: log, ...(fakeRoom ? { room: fakeRoom } : {}) })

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
const SECURITY_HEADERS = {
  'content-security-policy': "default-src 'self'; connect-src 'self' blob: ws: wss:; img-src 'self' blob: data:; media-src 'self' blob:; style-src 'self'; script-src 'self' 'wasm-unsafe-eval'; frame-ancestors 'none'",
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
server.listen(port, '127.0.0.1', () => {
  log.info(`dev harness on http://localhost:${port}`, { brain: config.brain, voice: config.voice, origins: allowedOrigins.join(' ') })
})

for (const sig of ['SIGINT', 'SIGTERM'] as const)
  process.on(sig, () => {
    void live.close().finally(() => process.exit(0))
  })
