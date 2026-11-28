/**
 * Day replayer: web screen + control API.
 *   npm start                 -> replay screen on http://localhost:8797 against the built-in mock server (:8798)
 *   npm run replay -- --target http://localhost:8787   -> against the real server (demo mode)
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { readFile } from 'node:fs/promises'
import { extname, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { httpSimApi } from './api.ts'
import { ReplayEngine } from './engine.ts'
import { createMockSimServer } from './mock-server.ts'
import { RULES } from './rules.ts'
import { loadTimeline } from './timeline.ts'
import type { ReplaySnapshot } from './types.ts'

const here = fileURLToPath(new URL('.', import.meta.url))
const clientDir = resolve(here, '..', 'client')
const args = process.argv.slice(2)
const useMock = args.includes('--mock')
const targetArg = args[args.indexOf('--target') + 1]
const port = Number(process.env.SIM_PORT || 8797)
const mockPort = Number(process.env.SIM_MOCK_PORT || 8798)

let target = process.env.SIM_TARGET || (args.includes('--target') ? targetArg : '') || 'http://localhost:8787'
if (useMock) {
  const { server } = createMockSimServer()
  await new Promise<void>((r) => server.listen(mockPort, '127.0.0.1', () => r()))
  target = `http://127.0.0.1:${mockPort}`
  console.log(`mock sim server on ${target}`)
}
if (!/^https?:\/\/[^\s]+$/.test(target)) throw new Error('invalid --target')

const timeline = await loadTimeline()
const engine = new ReplayEngine({ timeline, api: httpSimApi(target, process.env.SIM_TIMEOUT_MS ? { timeoutMs: Number(process.env.SIM_TIMEOUT_MS) } : {}), speed: Number(process.env.SIM_SPEED || 1) })
await engine.reset().catch((err) => console.error('reset failed:', String(err)))

// ---- SSE ----------------------------------------------------------------------------------------
const clients = new Set<ServerResponse>()
let pending: ReturnType<typeof setTimeout> | null = null
let latest: ReplaySnapshot = engine.snapshot()
engine.onChange((s) => {
  latest = s
  if (pending) return
  pending = setTimeout(() => {
    pending = null
    const data = `data: ${JSON.stringify(latest)}\n\n`
    for (const c of clients) c.write(data)
  }, 120)
})

const meta = {
  snapshot: timeline.snapshot,
  situations: timeline.situations.map((s) => ({ id: s.id, title: s.title, whatIsGoingOn: s.whatIsGoingOn })),
  clusters: timeline.clusters,
  rules: Object.fromEntries(RULES.map((r) => [r.eventId, { explains: r.explains, deadline: r.deadline ?? null }])),
}

// ---- HTTP ---------------------------------------------------------------------------------------
const HEADERS = {
  'content-security-policy': "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'",
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'cache-control': 'no-store',
}
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' }

function send(res: ServerResponse, status: number, body: unknown, type = 'application/json') {
  res.writeHead(status, { 'content-type': type, ...HEADERS })
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body))
}

async function body(req: IncomingMessage): Promise<unknown> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const c of req) {
    size += (c as Buffer).byteLength
    if (size > 16_000) throw new Error('body too large')
    chunks.push(c as Buffer)
  }
  const t = Buffer.concat(chunks).toString('utf8')
  return t ? JSON.parse(t) : {}
}

const eventId = z.string().regex(/^S\d{2}#\d{1,3}$/)
const commands: Record<string, (b: unknown) => Promise<void> | void> = {
  play: () => engine.play(),
  pause: () => engine.pause(),
  next: () => engine.next(),
  reset: () => engine.reset(),
  speed: (b) => engine.setSpeed(z.object({ minutesPerSecond: z.number() }).parse(b).minutesPerSecond),
  select: (b) => engine.select(z.object({ situationIds: z.array(z.string().regex(/^S\d{2}$/)).max(20) }).parse(b).situationIds),
  decide: (b) => {
    const p = z.object({ eventId, decision: z.enum(['fire', 'skip', 'auto']) }).parse(b)
    return engine.decide(p.eventId, p.decision)
  },
  deliver: (b) => engine.deliverNow(z.object({ eventId }).parse(b).eventId),
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (req.method === 'GET' && url.pathname === '/api/replay/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' })
      res.write(`data: ${JSON.stringify(latest)}\n\n`)
      clients.add(res)
      req.on('close', () => clients.delete(res))
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/replay/state') return send(res, 200, engine.snapshot())
    if (req.method === 'GET' && url.pathname === '/api/replay/meta') return send(res, 200, meta)
    const m = /^\/api\/replay\/([a-z]+)$/.exec(url.pathname)
    if (req.method === 'POST' && m && commands[m[1]!]) {
      // Same-origin check for state-changing requests.
      const origin = req.headers.origin
      if (origin && !originAllowed(origin)) return send(res, 403, { ok: false })
      await commands[m[1]!]!(await body(req))
      return send(res, 200, { ok: true })
    }
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname.startsWith('/client/'))) {
      const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice('/client/'.length)
      const file = normalize(join(clientDir, rel))
      if (!file.startsWith(clientDir) || !TYPES[extname(file)]) return send(res, 404, 'not found', 'text/plain')
      return send(res, 200, await readFile(file), TYPES[extname(file)])
    }
    send(res, 404, { ok: false })
  } catch (err) {
    send(res, 400, { ok: false, error: String(err instanceof Error ? err.message : err).slice(0, 200) })
  }
})
/** localhost, plus SIM_ALLOWED_ORIGINS (comma list; `https://*.example.com` allows its subdomains, e.g. a tunnel). */
function originAllowed(origin: string): boolean {
  if (origin === `http://localhost:${port}` || origin === `http://127.0.0.1:${port}`) return true
  return String(process.env.SIM_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
    .some((allowed) => {
      const m = /^https:\/\/\*\.(.+)$/.exec(allowed)
      if (!m) return origin === allowed
      const host = /^https:\/\/([^/:]+)$/.exec(origin)?.[1] ?? ''
      return host.endsWith(`.${m[1]}`) && /^[a-z0-9-]+$/.test(host.slice(0, -(m[1]!.length + 1)))
    })
}

server.listen(port, '127.0.0.1', () => console.log(`day replayer on http://localhost:${port} -> target ${target}`))
for (const sig of ['SIGINT', 'SIGTERM'] as const)
  process.on(sig, () => {
    engine.stop()
    process.exit(0)
  })
