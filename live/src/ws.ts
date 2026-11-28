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
import { errorInfo } from './types.ts'

export interface AttachOptions {
  path?: string
  allowedOrigins: string[]
  /** Largest single WebSocket message in bytes (clips are base64 JSON). */
  maxPayloadBytes?: number
  helloTimeoutMs?: number
  /** Sockets that have not sent a valid hello yet: at most this many in total and per client address. */
  maxUnattached?: number
  maxUnattachedPerAddress?: number
  logger?: Logger
}

/** Before the hello: one small JSON text message, nothing else (no parsing of big frames from strangers). */
const MAX_PRE_HELLO_BYTES = 2048

/**
 * The path of a request target without parsing it as a URL: `new URL` throws on targets like `//a:b/x` or
 * `http://[/x`, and an exception in an upgrade listener ends the process.
 */
export function requestPath(target: string | undefined): string {
  if (typeof target !== 'string') return ''
  const cut = target.search(/[?#]/)
  return cut === -1 ? target : target.slice(0, cut)
}

/** Ends a raw upgrade socket with a status line. Never throws. */
export function refuseUpgrade(socket: Duplex, status: string): void {
  try {
    if (socket.writable) socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  } catch {
    // the peer is gone
  }
  socket.destroy()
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

  const maxUnattached = opts.maxUnattached ?? 200
  const maxPerAddress = opts.maxUnattachedPerAddress ?? 20
  const unattached = new Map<string, number>()
  let unattachedTotal = 0

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    try {
      if (requestPath(req.url) !== path) return // someone else's upgrade
      if (!originAllowed(req.headers.origin, opts.allowedOrigins)) {
        log?.warn('websocket origin rejected', { origin: String(req.headers.origin ?? '').slice(0, 100) })
        return refuseUpgrade(socket, '403 Forbidden')
      }
      const addr = req.socket.remoteAddress ?? 'unknown'
      if (unattachedTotal >= maxUnattached || (unattached.get(addr) ?? 0) >= maxPerAddress) {
        log?.warn('websocket refused: too many sockets without hello')
        return refuseUpgrade(socket, '429 Too Many Requests')
      }
      wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, addr))
    } catch (err) {
      log?.warn('websocket upgrade failed', { error: err instanceof Error ? err.name : 'error' })
      refuseUpgrade(socket, '400 Bad Request')
    }
  })

  function onConnection(ws: WebSocket, addr: string): void {
    unattachedTotal++
    unattached.set(addr, (unattached.get(addr) ?? 0) + 1)
    let counted = true
    const uncount = () => {
      if (!counted) return
      counted = false
      unattachedTotal--
      const n = (unattached.get(addr) ?? 1) - 1
      if (n > 0) unattached.set(addr, n)
      else unattached.delete(addr)
    }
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
      if (ws.readyState !== ws.OPEN) return
      alive = true
      if (!attached) {
        // Before a valid hello: no binary data and no big frames are read at all.
        const size = Array.isArray(data) ? data.reduce((n, b) => n + b.byteLength, 0) : (data as Buffer | ArrayBuffer).byteLength
        if (isBinary || size > MAX_PRE_HELLO_BYTES) {
          ws.close(isBinary ? 4400 : 1009)
          return
        }
      }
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
        uncount()
        clearTimeout(helloTimer)
        early.push(msg)
        // The service closes the socket and returns false for an unknown or expired token; then drop it at once.
        const ok = (service.attach as (token: string, socket: LiveSocket) => unknown)(msg.sessionToken, live)
        if (ok === false) setTimeout(() => ws.terminate(), 50)
        return
      }
      if (handler) handler(msg)
      else early.push(msg)
    })

    ws.on('close', () => {
      uncount()
      clearTimeout(helloTimer)
      clearInterval(ping)
      for (const h of closeHandlers) h()
    })
    ws.on('error', (err) => log?.warn('websocket error', { error: errorInfo(err) }))
  }

  return wss
}
