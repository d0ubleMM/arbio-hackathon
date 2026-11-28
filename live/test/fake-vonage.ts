/**
 * A local stand-in for the Vonage Video REST API and the Audio Connector, as documented
 * (developer.vonage.com/en/video/guides/audio-connector, Video REST reference). It checks the RS256 JWT of
 * every REST call, keeps sessions, streams and archives, and on POST /connect opens a WebSocket to the given
 * uri with the given headers, like Vonage does, sends websocket:connected and records what comes back.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { generateKeyPairSync, verify, type KeyObject } from 'node:crypto'
import { WebSocket } from 'ws'

export interface FakeStream {
  id: string
  name: string
  layoutClassList: string[]
  videoType?: string
}

export interface ConnectorCall {
  sessionId: string
  token: string
  websocket: { uri: string; streams?: string[]; headers?: Record<string, string>; audioRate?: number; bidirectional?: boolean }
  connectionId: string
  ws: WebSocket | null
  frames: { at: number; bytes: number }[]
  texts: string[]
  /** Guest audio into the bridge (as Vonage would send it). */
  sendAudio(pcm: Uint8Array): void
  /** Drop the socket; with reconnect, open it again like Vonage's retry. */
  drop(reconnect: boolean): Promise<void>
}

export class FakeVonage {
  readonly applicationId = 'app-fake-0000'
  readonly privateKey: string
  private readonly publicKey: KeyObject
  private server: Server | null = null
  base = ''
  sessions = new Map<string, FakeStream[]>()
  /** Connections per session for GET .../connection (the guest and staff as Vonage would list them). */
  connections = new Map<string, string[]>()
  connectors: ConnectorCall[] = []
  disconnects: string[] = []
  loseArchiveStartAck = false
  archives = new Map<string, { status: string; duration: number; sessionId: string; name?: string }>()
  requests: string[] = []
  badAuth = 0

  constructor() {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    this.privateKey = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    this.publicKey = publicKey
  }

  async start(): Promise<void> {
    this.server = createServer((req, res) => void this.handle(req, res))
    await new Promise<void>((r) => this.server!.listen(0, '127.0.0.1', () => r()))
    const a = this.server.address()
    this.base = `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`
  }

  async stop(): Promise<void> {
    for (const c of this.connectors) c.ws?.terminate()
    await new Promise<void>((r) => this.server?.close(() => r()))
  }

  setStreams(sessionId: string, streams: FakeStream[]): void {
    this.sessions.set(sessionId, streams)
  }

  get lastSession(): string {
    return [...this.sessions.keys()].at(-1)!
  }

  get connector(): ConnectorCall {
    return this.connectors.at(-1)!
  }

  private checkJwt(req: IncomingMessage): boolean {
    const m = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ''))
    const parts = m?.[1]?.split('.')
    if (!parts || parts.length !== 3) return false
    const ok = verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), this.publicKey, Buffer.from(parts[2]!, 'base64url'))
    const claims = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString()) as { application_id?: string; exp?: number }
    return ok && claims.application_id === this.applicationId && (claims.exp ?? 0) * 1000 > Date.now()
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', this.base)
    const body = await readBody(req)
    this.requests.push(`${req.method} ${url.pathname}`)
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(data))
    }
    if (url.pathname.startsWith('/download/')) {
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': '6' })
      return void res.end(Buffer.from([0, 0, 0, 24, 102, 116]))
    }
    if (!this.checkJwt(req)) {
      this.badAuth++
      return json(401, { message: 'invalid jwt' })
    }
    const p = url.pathname
    const proj = `/v2/project/${this.applicationId}`
    if (req.method === 'POST' && p === '/session/create') {
      const form = new URLSearchParams(body)
      if (form.get('p2p.preference') !== 'disabled') return json(400, { message: 'expected a routed session' })
      const id = `1_MX_fake_${this.sessions.size + 1}`
      this.sessions.set(id, [])
      return json(200, [{ session_id: id, project_id: this.applicationId, create_dt: new Date().toISOString(), media_server_url: '' }])
    }
    let m = new RegExp(`^${proj}/session/([^/]+)/stream$`).exec(p)
    if (req.method === 'GET' && m) {
      const items = this.sessions.get(decodeURIComponent(m[1]!)) ?? []
      return json(200, { count: items.length, items: items.map((s) => ({ videoType: 'camera', ...s })) })
    }
    if (req.method === 'POST' && p === `${proj}/connect`) {
      const b = JSON.parse(body) as Omit<ConnectorCall, 'connectionId' | 'ws' | 'frames' | 'texts' | 'sendAudio' | 'drop'>
      const call = this.openConnector(b)
      json(200, { id: `ac-${this.connectors.length}`, connectionId: call.connectionId })
      return
    }
    m = new RegExp(`^${proj}/session/([^/]+)/connection$`).exec(p)
    if (req.method === 'GET' && m) {
      const ids = this.connections.get(decodeURIComponent(m[1]!)) ?? []
      return json(200, { count: ids.length, items: ids.map((connectionId) => ({ connectionId, connectionState: 'Connected', createdAt: Date.now() })) })
    }
    m = new RegExp(`^${proj}/session/([^/]+)/connection/([^/]+)$`).exec(p)
    if (req.method === 'DELETE' && m) {
      this.disconnects.push(m[2]!)
      const c = this.connectors.find((x) => x.connectionId === m![2])
      c?.ws?.close(1000)
      res.writeHead(204)
      return void res.end()
    }
    if (req.method === 'GET' && p === `${proj}/archive`) {
      const items = [...this.archives].map(([id, a]) => ({ id, ...a })).filter((a) => a.sessionId === url.searchParams.get('sessionId'))
      const offset = Number(url.searchParams.get('offset') ?? 0)
      return json(200, { count: items.length, items: items.slice(offset, offset + Number(url.searchParams.get('count') ?? 50)) })
    }
    if (req.method === 'POST' && p === `${proj}/archive`) {
      const b = JSON.parse(body) as { sessionId: string; name?: string }
      const id = `arch-${this.archives.size + 1}`
      this.archives.set(id, { status: 'started', duration: 0, sessionId: b.sessionId, name: b.name })
      if (this.loseArchiveStartAck) { this.loseArchiveStartAck = false; return json(503, { message: 'simulated lost start response' }) }
      return json(200, { id, status: 'started', sessionId: b.sessionId, duration: 0, size: 0, createdAt: Date.now() })
    }
    m = new RegExp(`^${proj}/archive/([^/]+)/stop$`).exec(p)
    if (req.method === 'POST' && m) {
      const a = this.archives.get(m[1]!)
      if (!a) return json(404, { message: 'no archive' })
      if (a.status !== 'started') return json(409, { message: 'archive is not started' })
      a.status = 'stopped'
      a.duration = 12
      return json(200, { id: m[1], status: 'stopped', duration: 12, sessionId: a.sessionId })
    }
    m = new RegExp(`^${proj}/archive/([^/]+)$`).exec(p)
    if (req.method === 'GET' && m) {
      const a = this.archives.get(m[1]!)
      if (!a) return json(404, { message: 'no archive' })
      return json(200, { id: m[1], status: a.status, duration: a.duration, sessionId: a.sessionId, url: a.status === 'available' ? `${this.base}/download/${m[1]}` : null })
    }
    json(404, { message: `fake: no route ${req.method} ${p}` })
  }

  private openConnector(b: { sessionId: string; token: string; websocket: ConnectorCall['websocket'] }): ConnectorCall {
    const call: ConnectorCall = {
      ...b,
      connectionId: `conn-${this.connectors.length + 1}`,
      ws: null,
      frames: [],
      texts: [],
      sendAudio: (pcm) => call.ws?.send(pcm, { binary: true }),
      drop: async (reconnect) => {
        call.ws?.terminate()
        call.ws = null
        if (reconnect) await open()
      },
    }
    const open = () =>
      new Promise<void>((resolve) => {
        const ws = new WebSocket(b.websocket.uri, { headers: b.websocket.headers ?? {} })
        ws.on('open', () => {
          call.ws = ws
          ws.send(JSON.stringify({ event: 'websocket:connected', 'content-type': `audio/l16;rate=${b.websocket.audioRate ?? 16000}` }))
          resolve()
        })
        ws.on('message', (data, isBinary) => {
          if (isBinary) call.frames.push({ at: Date.now(), bytes: (data as Buffer).byteLength })
          else call.texts.push(String(data))
        })
        ws.on('unexpected-response', () => resolve())
        ws.on('error', () => resolve())
      })
    this.connectors.push(call)
    setTimeout(() => void open(), 20)
    return call
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks).toString()))
  })
}

/** 20 ms of 16 kHz PCM: a 220 Hz tone (speech for the mock VAD) or silence. */
export function frame16k(loud: boolean): Uint8Array {
  const a = new Int16Array(320)
  if (loud) for (let i = 0; i < 320; i++) a[i] = Math.round(8000 * Math.sin((2 * Math.PI * 220 * i) / 16000))
  return new Uint8Array(a.buffer)
}

export function decodeJwt(token: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as Record<string, unknown>
}
