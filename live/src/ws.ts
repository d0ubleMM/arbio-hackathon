/**
 * Mounts the live WebSocket endpoint on a Node HTTP(S) server.
 * - Origin allow-list (exact origins or wildcard hosts such as https://*.trycloudflare.com)
 * - Size limit per message (ws maxPayload), JSON parse guarded
 * - The first message must be "hello" with the session token; until then nothing reaches a session
 * - Keepalive pings to notice dead connections (the session then waits for a resume)
 */
import type { IncomingMessage, Server } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer, type WebSocket, type RawData } from 'ws'
import type { LiveClientMessage, LiveInspectionService, LiveSocket, Logger } from './types.ts'

export interface AttachOptions {
  path?: string
  allowedOrigins: string[]
  /** Largest single WebSocket message in bytes (clips are base64 JSON). */
  maxPayloadBytes?: number
  helloTimeoutMs?: number
  logger?: Logger
}

export function originAllowed(origin: string | undefined, allowed: string[]): boolean {
  if (!origin) return false
  let o: URL
  try {
    o = new URL(origin)
  } catch {
    return false
  }
  for (const pattern of allowed) {
    if (pattern === origin) return true
    const m = /^(https?):\/\/\*\.([^/:]+)(?::(\d+))?$/.exec(pattern)
    if (m && o.protocol === `${m[1]}:` && o.hostname.endsWith(`.${m[2]}`) && (m[3] ? o.port === m[3] : true)) return true
  }
  return false
}

export function attachLiveWebSocket(server: Server, service: LiveInspectionService, opts: AttachOptions): WebSocketServer {
  const path = opts.path ?? '/live/ws'
  const log = opts.logger
  const wss = new WebSocketServer({ noServer: true, maxPayload: opts.maxPayloadBytes ?? 18 * 1024 * 1024, perMessageDeflate: false })

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(req.url ?? '/', 'http://x')
    if (url.pathname !== path) return // someone else's upgrade
    if (!originAllowed(req.headers.origin, opts.allowedOrigins)) {
      log?.warn('websocket origin rejected', { origin: String(req.headers.origin ?? '') })
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws))
  })

  function onConnection(ws: WebSocket): void {
    let handler: ((m: LiveClientMessage | Uint8Array) => void) | null = null
    const closeHandlers: (() => void)[] = []
    const early: (LiveClientMessage | Uint8Array)[] = []
    let attached = false
    let alive = true

    const live: LiveSocket = {
      send(message) {
        if (ws.readyState !== ws.OPEN) return
        if (message instanceof Uint8Array) ws.send(message, { binary: true })
        else ws.send(JSON.stringify(message))
      },
      onMessage(h) {
        handler = h
        for (const m of early.splice(0)) h(m)
      },
      onClose(h) {
        closeHandlers.push(h)
      },
      close(code) {
        try {
          ws.close(code ?? 1000)
        } catch {
          ws.terminate()
        }
      },
    }

    const helloTimer = setTimeout(() => {
      if (!attached) ws.close(4408)
    }, opts.helloTimeoutMs ?? 10_000)

    const ping = setInterval(() => {
      if (!alive) return ws.terminate()
      alive = false
      ws.ping()
    }, 20_000)
    ws.on('pong', () => (alive = true))

    ws.on('message', (data: RawData, isBinary: boolean) => {
      alive = true
      let msg: LiveClientMessage | Uint8Array
      if (isBinary) {
        const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer)
        msg = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
      } else {
        try {
          msg = JSON.parse(data.toString()) as LiveClientMessage
        } catch {
          live.send({ type: 'error', code: 'bad_json', message: 'Invalid JSON' })
          return
        }
      }
      if (!attached) {
        // Nothing reaches a session before a hello with a token.
        if (msg instanceof Uint8Array || typeof msg !== 'object' || msg === null || msg.type !== 'hello' || typeof msg.sessionToken !== 'string') {
          live.send({ type: 'error', code: 'hello_required', message: 'First message must be hello' })
          ws.close(4400)
          return
        }
        attached = true
        clearTimeout(helloTimer)
        early.push(msg)
        service.attach(msg.sessionToken, live)
        return
      }
      if (handler) handler(msg)
      else early.push(msg)
    })

    ws.on('close', () => {
      clearTimeout(helloTimer)
      clearInterval(ping)
      for (const h of closeHandlers) h()
    })
    ws.on('error', (err) => log?.warn('websocket error', { error: err.message }))
  }

  return wss
}
