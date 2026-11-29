/**
 * Vonage Video adapter for the live inspection's media room (LiveMediaRoom / LiveRoomAudio in
 * src/core/contracts/live.ts).
 *
 * - create: a routed session (needed for the Audio Connector and archiving), manual archive mode.
 * - token: a client token with role 'publisher'. The role (guest or staff) is put into the connection
 *   data ({"role":"guest"}) and into the initial layout class list, which the server can read back from
 *   the stream listing. Lifetime at most 24 hours.
 * - connectAudio: waits for the guest's audio stream, then starts the Audio Connector
 *   (POST /v2/project/{application_id}/connect) with bidirectional 16-bit PCM. Vonage opens a WebSocket to
 *   `audioWsUrl`; the upgrade carries signed headers (HMAC-SHA256 over room id, expiry and a nonce, checked in
 *   constant time) and only one socket per bridge is accepted. include 'guest' lists only the guest's
 *   streams, so neither a colleague nor the assistant's own stream reaches onAudio.
 * - write queues PCM, cuts it into 20 ms frames and sends them in real time; whenPlayed resolves after the
 *   last frame was sent; clear drops the queue and sends {"action":"CLEAR"} so Vonage drops its buffer.
 * - onParticipants: the stream listing is polled; roles come from the server-set layout class list.
 *   A colleague counts once they publish (audio or video).
 * - Recording: archives (composed, audio and video). fetchRecording downloads the finished file server-side.
 *
 * Frame formats, events and endpoints: developer.vonage.com/en/video/guides/audio-connector and the Video
 * REST reference (read 2026-11-28), and the installed @vonage/video types.
 */
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { openArchiveJournal } from './archive-journal.ts'
import { Vonage } from '@vonage/server-sdk'
import type { LiveMediaRoom, LiveRoomAudio } from '../../core/contracts/live.ts'

type Role = 'guest' | 'staff' | 'assistant'
type Headers = Record<string, string | string[] | undefined>

const MAX_TOKEN_SECONDS = 24 * 60 * 60 - 60
const CONNECTOR_TOKEN_SECONDS = 60 * 60
/** Vonage must open the socket within 6 s of the connect call. */
const SOCKET_WAIT_MS = 10_000
/** Vonage retries a dropped socket a few times; keep the bridge alive meanwhile. */
const RECONNECT_GRACE_MS = 3_000
/** Frames sent ahead of real time, to ride out timer jitter (60 ms). */
const LEAD_FRAMES = 3
const MAX_QUEUED_AUDIO_SECONDS = 30
const MAX_QUEUED_AUDIO_CHUNKS = 4096
const MAX_TEXT_BYTES = 4096
const MAX_BAD_FRAMES = 20
const MAX_RECORDING_BYTES = 500 * 1024 * 1024
const STREAM_WAIT_MAX_MS = 15 * 60 * 1000
const H = { room: 'x-live-room', exp: 'x-live-exp', nonce: 'x-live-nonce', sig: 'x-live-sig' } as const

export interface RoomLogger {
  info(msg: string, meta?: Record<string, unknown>): void
  warn(msg: string, meta?: Record<string, unknown>): void
}

export interface VonageVideoRoomOptions {
  applicationId: string
  archiveState?: { directory: string; enabled: boolean }
  /** PEM contents of the application's private key. */
  privateKey: string
  /** Public wss:// URL of the audio endpoint (see live/src/room-socket.ts), e.g. wss://host/live/room-audio */
  audioWsUrl: string
  /** Default https://video.api.vonage.com; tests point it at a fake. */
  videoHost?: string
  /** HMAC key for the audio endpoint. Random per process by default. */
  secret?: Uint8Array
  /** Stream listing interval for participants (ms). */
  pollMs?: number
  logger?: RoomLogger
  now?: () => number
  fetchImpl?: typeof fetch
  /** How long Vonage may take to open the socket after the connect call (default 10 s). */
  socketWaitMs?: number
  /** How long a dropped socket may take to come back before the bridge closes (default 3 s). */
  reconnectGraceMs?: number
}

/** What the audio endpoint needs from a socket (a `ws` WebSocket fits). */
export interface AudioSocketLike {
  readonly bufferedAmount: number
  send(data: Uint8Array | string): void
  close(code?: number, reason?: string): void
  on(event: 'message', listener: (data: unknown, isBinary: boolean) => void): unknown
  on(event: 'close', listener: () => void): unknown
}

export interface VonageVideoRoom extends LiveMediaRoom {
  /** Checks the signed headers of an Audio Connector upgrade request. Refuse the upgrade when false. */
  verifyAudioUpgrade(headers: Headers): boolean
  /** Takes over a socket whose upgrade passed verifyAudioUpgrade. */
  acceptAudioSocket(headers: Headers, socket: AudioSocketLike): void
  /** Drives a due recovery pass, without starting or downloading any recording. */
  recoverRecordings(): Promise<void>
  /** Ends every room (process shutdown). */
  closeAll(): Promise<void>
}

/** Reads VONAGE_APPLICATION_ID, VONAGE_PRIVATE_KEY_PATH and LIVE_ROOM_AUDIO_URL (or PUBLIC_BASE_URL). */
export function vonageVideoOptionsFromEnv(env: Record<string, string | undefined>): VonageVideoRoomOptions | undefined {
  const applicationId = env.VONAGE_APPLICATION_ID?.trim()
  const keyPath = env.VONAGE_PRIVATE_KEY_PATH?.trim()
  const base = env.LIVE_ROOM_AUDIO_URL?.trim() || (env.PUBLIC_BASE_URL?.trim() ? `${env.PUBLIC_BASE_URL.trim().replace(/\/$/, '')}/live/room-audio` : '')
  if (!applicationId || !keyPath || !base) return undefined
  const audioWsUrl = base.replace(/^http(s?):/, 'ws$1:')
  if (!/^wss:\/\//.test(audioWsUrl) && !/^ws:\/\/(localhost|127\.0\.0\.1)[:/]/.test(audioWsUrl)) throw new Error('LIVE_ROOM_AUDIO_URL must be wss:// (Vonage connects from the internet)')
  return { applicationId, privateKey: readFileSync(keyPath, 'utf8'), audioWsUrl, archiveState: {
    directory: resolve(env.LIVE_ARCHIVE_STATE_DIR?.trim() || resolve(env.DATA_DIR?.trim() || './var', 'live-archives')), enabled: env.LIVE_RECORD_ROOM?.trim() === '1',
  } }
}

interface StreamInfo {
  id: string
  name: string
  role: Role | null
}

interface RoomState {
  roomId: string
  sessionId: string
  caseRef: string
  closed: boolean
  streams: StreamInfo[]
  listeners: Set<(p: { guests: number; staff: number }) => void>
  counts: { guests: number; staff: number }
  poller: ReturnType<typeof setInterval> | null
  waiting: number
  bridge: Bridge | null
}

function providerArchives(video: Vonage['video']): Parameters<typeof openArchiveJournal>[0]['provider'] {
  return {
    start: (sessionId, name) => video.startArchive(sessionId, { name }),
    get: (id) => video.getArchive(id),
    stop: (id) => video.stopArchive(id),
    async find(sessionId, name) {
      const count = 100
      for (let offset = 0; ; offset += count) {
        const page = await video.searchArchives({ sessionId, offset, count })
        const match = page.items.find((a) => a.sessionId === sessionId && a.name === name)
        if (match) return match
        if (page.items.length < count || offset + count >= page.count) return undefined
      }
    },
  }
}

/** A single recovery pass when Live or its Vonage transport is switched off. No start or download. */
export async function recoverVonageArchives(input: { applicationId: string; privateKey: string; directory: string; warn: (msg: string) => void }) {
  const sdk = new Vonage({ applicationId: input.applicationId, privateKey: input.privateKey })
  const journal = openArchiveJournal({ directory: input.directory, project: input.applicationId, provider: providerArchives(sdk.video),
    enabled: false, background: false, warn: input.warn })
  if (!journal) throw new Error('no archive journal for this project and directory')
  try {
    await journal.recover(true)
    return journal.pendingCount()
  } finally { await journal.close() }
}

export function createVonageVideoRoom(opts: VonageVideoRoomOptions): VonageVideoRoom {
  const vonage = new Vonage({ applicationId: opts.applicationId, privateKey: opts.privateKey }, opts.videoHost ? { videoHost: opts.videoHost } : {})
  const video = vonage.video
  const secret = opts.secret ?? randomBytes(32)
  const pollMs = opts.pollMs ?? 1500
  const now = opts.now ?? Date.now
  const log: RoomLogger = opts.logger ?? { info() {}, warn() {} }
  const doFetch = opts.fetchImpl ?? fetch
  const rooms = new Map<string, RoomState>()
  const bridgesByNonce = new Map<string, Bridge>()
  const archives = opts.archiveState && openArchiveJournal({ ...opts.archiveState, project: opts.applicationId, now,
    warn: (msg) => log.warn(msg), provider: providerArchives(video) })
  const videoHost = opts.videoHost ?? 'https://video.api.vonage.com'

  const must = (roomId: string): RoomState => {
    const r = rooms.get(roomId)
    if (!r || r.closed) throw new Error('unknown or closed room')
    return r
  }

  const sign = (roomId: string, exp: number, nonce: string) => createHmac('sha256', secret).update(`v1\n${roomId}\n${exp}\n${nonce}`).digest()

  // ---- participants ---------------------------------------------------------------------------

  const roleOf = (classes: unknown): Role | null => {
    const list = Array.isArray(classes) ? classes : []
    for (const c of list) if (c === 'guest' || c === 'staff' || c === 'assistant') return c
    return null
  }

  /** The guest's audio streams: the join helper publishes the camera as a separate stream named 'camera'. */
  const guestAudio = (r: RoomState) => r.streams.filter((s) => s.role === 'guest' && s.name !== 'camera')

  async function poll(r: RoomState): Promise<void> {
    if (r.closed) return
    try {
      const res = (await video.getStreamInfo(r.sessionId)) as { items?: { id: string; name?: string; layoutClassList?: string[] }[] }
      if (r.closed) return
      r.streams = (res.items ?? []).map((s) => ({ id: String(s.id), name: String(s.name ?? ''), role: roleOf(s.layoutClassList) }))
    } catch (err) {
      log.warn('vonage stream listing failed', { roomId: r.roomId, error: errText(err) })
      return
    }
    const guests = Math.min(1, r.streams.filter((s) => s.role === 'guest').length)
    const staff = r.streams.filter((s) => s.role === 'staff' && s.name !== 'camera').length || Math.min(1, r.streams.filter((s) => s.role === 'staff').length)
    if (guests !== r.counts.guests || staff !== r.counts.staff) {
      r.counts = { guests, staff }
      for (const h of r.listeners) h({ guests, staff })
    }
    // The guest republished (network change, new microphone): the bridge's streams are gone.
    const b = r.bridge
    if (b && !b.closed && b.include === 'guest') {
      const current = new Set(guestAudio(r).map((s) => s.id))
      if (current.size > 0 && !b.streamIds.some((id) => current.has(id))) {
        log.info('guest stream changed, reconnecting audio', { roomId: r.roomId })
        b.close()
      }
    }
  }

  function updatePolling(r: RoomState): void {
    const want = !r.closed && (r.listeners.size > 0 || r.waiting > 0 || (r.bridge !== null && !r.bridge.closed))
    if (want && !r.poller) {
      r.poller = setInterval(() => void poll(r), pollMs)
      void poll(r)
    } else if (!want && r.poller) {
      clearInterval(r.poller)
      r.poller = null
    }
  }

  async function waitForStreams(r: RoomState, include: 'guest' | 'all'): Promise<string[]> {
    const pick = () => (include === 'guest' ? guestAudio(r) : r.streams.filter((s) => s.role !== 'assistant')).map((s) => s.id)
    r.waiting++
    updatePolling(r)
    try {
      const until = now() + STREAM_WAIT_MAX_MS
      for (;;) {
        await poll(r)
        if (r.closed) throw new Error('room closed')
        const ids = pick()
        if (ids.length) return ids
        if (now() > until) throw new Error('no stream to bridge')
        await sleep(Math.min(pollMs, 1000))
      }
    } finally {
      r.waiting--
      updatePolling(r)
    }
  }

  // ---- the room -------------------------------------------------------------------------------

  const room: VonageVideoRoom = {
    async create({ caseRef }) {
      const s = await video.createSession({}) // defaults: routed media, manual archiving
      const roomId = `vr_${randomUUID()}`
      rooms.set(roomId, { roomId, sessionId: s.sessionId, caseRef, closed: false, streams: [], listeners: new Set(), counts: { guests: 0, staff: 0 }, poller: null, waiting: 0, bridge: null })
      log.info('vonage room created', { roomId })
      return { roomId }
    },

    async token({ roomId, role, ttlSeconds }) {
      const r = must(roomId)
      if (role !== 'guest' && role !== 'staff') throw new Error('invalid role')
      const ttl = Math.max(60, Math.min(Math.floor(ttlSeconds), MAX_TOKEN_SECONDS))
      const exp = Math.floor(now() / 1000) + ttl
      const token = video.generateClientToken(r.sessionId, { role: 'publisher', data: JSON.stringify({ role }), initialLayoutClassList: [role], expireTime: exp })
      return { applicationId: opts.applicationId, sessionId: r.sessionId, token, expiresAt: new Date(exp * 1000).toISOString() }
    },

    async connectAudio({ roomId, sampleRate, include = 'guest' }) {
      const r = must(roomId)
      if (r.bridge && !r.bridge.closed) throw new Error('audio already connected for this room')
      const streamIds = await waitForStreams(r, include)
      if (r.closed) throw new Error('room closed')
      const nonce = randomBytes(16).toString('hex')
      const exp = Math.floor(now() / 1000) + 6 * 60 * 60 // the connector lives at most 6 hours
      const bridge = new Bridge({ roomId, sampleRate, include, streamIds, nonce, log, now, graceMs: opts.reconnectGraceMs ?? RECONNECT_GRACE_MS })
      r.bridge = bridge
      bridgesByNonce.set(nonce, bridge)
      bridge.onClose(() => {
        bridgesByNonce.delete(nonce)
        if (r.bridge === bridge) r.bridge = null
        updatePolling(r)
        if (bridge.connectionId)
          video.disconnectClient(r.sessionId, bridge.connectionId).catch((err: unknown) => {
            // 404 when Vonage already ended it
            log.info('audio connector disconnect', { roomId, error: errText(err) })
          })
      })
      updatePolling(r)
      try {
        const token = video.generateClientToken(r.sessionId, {
          role: 'publisher',
          data: JSON.stringify({ role: 'assistant' }),
          initialLayoutClassList: ['assistant'],
          expireTime: Math.floor(now() / 1000) + CONNECTOR_TOKEN_SECONDS,
        })
        type WsConfig = Parameters<typeof video.connectToWebsocket>[2]
        const res = await video.connectToWebsocket(r.sessionId, token, {
          uri: opts.audioWsUrl,
          streams: streamIds,
          headers: { 'X-Live-Room': roomId, 'X-Live-Exp': String(exp), 'X-Live-Nonce': nonce, 'X-Live-Sig': sign(roomId, exp, nonce).toString('hex') },
          audioRate: sampleRate as unknown as WsConfig['audioRate'],
          bidirectional: true,
        })
        bridge.connectionId = res.connectionId
        await bridge.connected(opts.socketWaitMs ?? SOCKET_WAIT_MS)
        log.info('audio connector up', { roomId, streams: streamIds.length })
        return bridge
      } catch (err) {
        bridge.close()
        throw err
      }
    },

    onParticipants(roomId, handler) {
      const r = must(roomId)
      r.listeners.add(handler)
      handler({ ...r.counts })
      updatePolling(r)
      return () => {
        r.listeners.delete(handler)
        updatePolling(r)
      }
    },

    async startRecording(roomId) {
      const r = must(roomId)
      if (!archives) throw new Error('room recording disabled')
      return archives.start(roomId, r.sessionId, r.caseRef)
    },

    async stopRecording(recordingId) {
      if (!archives) throw new Error('unknown recording')
      return archives.stop(recordingId)
    },

    async fetchRecording(recordingId) {
      const a = await video.getArchive(recordingId)
      if (a.status === 'started' || a.status === 'stopped' || a.status === 'paused') return undefined
      if (a.status !== 'available' || !a.url) throw new Error(`recording not downloadable (status ${a.status})`)
      if (!/^https:\/\//.test(a.url) && !(opts.videoHost && a.url.startsWith(opts.videoHost))) throw new Error('unexpected recording url')
      const res = await doFetch(a.url) // the link is valid for 10 minutes
      if (!res.ok || !res.body) throw new Error(`recording download failed: ${res.status}`)
      const declared = Number(res.headers.get('content-length') ?? 0)
      if (declared > MAX_RECORDING_BYTES) throw new Error('recording too large')
      const chunks: Uint8Array[] = []
      let size = 0
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        size += chunk.byteLength
        if (size > MAX_RECORDING_BYTES) throw new Error('recording too large')
        chunks.push(chunk)
      }
      return { bytes: concat(chunks, size), mime: 'video/mp4' }
    },

    async close(roomId) {
      const r = rooms.get(roomId)
      if (!r || r.closed) return
      r.closed = true
      r.bridge?.close()
      r.listeners.clear()
      updatePolling(r)
      rooms.delete(roomId)
      // Nothing may outlive the call at the provider: a still running archive, or participants (a guest token
      // stays valid until it expires, so the connections are cut).
      await archives?.stopRoom(roomId)
      try {
        const res = (await video.sendGetRequest<{ items?: { connectionId?: string }[] }>(`${videoHost}/v2/project/${opts.applicationId}/session/${r.sessionId}/connection`)) as { data?: { items?: { connectionId?: string }[] } }
        for (const c of res.data?.items ?? [])
          if (c.connectionId) await video.disconnectClient(r.sessionId, c.connectionId).catch(() => {})
      } catch (err) {
        log.warn('listing room connections failed', { roomId, error: errText(err) })
      }
      log.info('vonage room closed', { roomId })
    },

    verifyAudioUpgrade(headers) {
      const v = (k: string) => {
        const x = headers[k]
        return typeof x === 'string' ? x : ''
      }
      const roomId = v(H.room)
      const expText = v(H.exp)
      const nonce = v(H.nonce)
      const sig = v(H.sig)
      if (!/^vr_[0-9a-f-]{36}$/.test(roomId) || !/^\d{9,11}$/.test(expText) || !/^[0-9a-f]{32}$/.test(nonce) || !/^[0-9a-f]{64}$/.test(sig)) return false
      const exp = Number(expText)
      if (exp * 1000 < now()) return false
      if (!timingSafeEqual(Buffer.from(sig, 'hex'), sign(roomId, exp, nonce))) return false
      const b = bridgesByNonce.get(nonce)
      return !!b && b.roomId === roomId && !b.closed && !b.hasSocket() && rooms.get(roomId)?.closed === false
    },

    acceptAudioSocket(headers, socket) {
      const nonce = typeof headers[H.nonce] === 'string' ? (headers[H.nonce] as string) : ''
      const b = bridgesByNonce.get(nonce)
      if (!b || b.closed || b.hasSocket()) {
        socket.close(1008, 'refused')
        return
      }
      b.attach(socket)
    },

    async recoverRecordings() {
      await archives?.recover()
    },
    async closeAll() {
      try { await Promise.all([...rooms.keys()].map((id) => room.close(id))) } finally { await archives?.close() }
    },
  }
  return room
}

// -------------------------------------------------------------------------------------------------
// The audio bridge: one Audio Connector socket
// -------------------------------------------------------------------------------------------------

interface BridgeInit {
  roomId: string
  sampleRate: number
  include: 'guest' | 'all'
  streamIds: string[]
  nonce: string
  log: RoomLogger
  now: () => number
  graceMs: number
}

class Bridge implements LiveRoomAudio {
  readonly roomId: string
  readonly include: 'guest' | 'all'
  readonly streamIds: string[]
  readonly nonce: string
  connectionId = ''
  closed = false
  private readonly sampleRate: number
  private readonly frameBytes: number
  private readonly log: RoomLogger
  private readonly now: () => number
  private readonly graceMs: number
  private socket: AudioSocketLike | null = null
  private isConnected = false
  private connectWaiters: { resolve: () => void; reject: (e: Error) => void }[] = []
  private audioHandler: ((pcm: Uint8Array) => void) | null = null
  private closeHandlers: (() => void)[] = []
  private graceTimer: ReturnType<typeof setTimeout> | null = null
  private badFrames = 0
  // outgoing
  private queue: Uint8Array[] = []
  private queuedBytes = 0
  private padTail = false
  private ticker: ReturnType<typeof setInterval> | null = null
  private clockStart = 0
  private framesSent = 0
  private playedWaiters: (() => void)[] = []

  constructor(init: BridgeInit) {
    this.roomId = init.roomId
    this.include = init.include
    this.streamIds = init.streamIds
    this.nonce = init.nonce
    this.sampleRate = init.sampleRate
    this.frameBytes = (init.sampleRate / 50) * 2 // 20 ms of 16-bit mono
    this.log = init.log
    this.now = init.now
    this.graceMs = init.graceMs
  }

  hasSocket(): boolean {
    return this.socket !== null
  }

  connected(timeoutMs: number): Promise<void> {
    if (this.isConnected) return Promise.resolve()
    return new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('audio connector did not connect')), timeoutMs)
      this.connectWaiters.push({
        resolve: () => {
          clearTimeout(t)
          resolve()
        },
        reject: (e) => {
          clearTimeout(t)
          reject(e)
        },
      })
    })
  }

  attach(socket: AudioSocketLike): void {
    if (this.graceTimer) {
      clearTimeout(this.graceTimer)
      this.graceTimer = null
      this.log.info('audio connector reconnected', { roomId: this.roomId })
    }
    this.socket = socket
    socket.on('message', (data, isBinary) => this.onMessage(data, isBinary))
    socket.on('close', () => this.onSocketClose(socket))
  }

  private onMessage(data: unknown, isBinary: boolean): void {
    if (this.closed) return
    const bytes = toBytes(data)
    if (!bytes) return
    if (isBinary) {
      if (bytes.byteLength === 0 || bytes.byteLength % 2 !== 0 || bytes.byteLength > this.frameBytes * 4) {
        if (++this.badFrames > MAX_BAD_FRAMES) this.drop(1009, 'bad frames')
        return
      }
      if (this.isConnected) this.audioHandler?.(bytes)
      return
    }
    if (bytes.byteLength > MAX_TEXT_BYTES) return this.drop(1009, 'message too large')
    let msg: { event?: unknown; 'content-type'?: unknown }
    try {
      msg = JSON.parse(new TextDecoder().decode(bytes)) as typeof msg
    } catch {
      return
    }
    switch (msg.event) {
      case 'websocket:connected': {
        const ct = String(msg['content-type'] ?? '')
        if (ct && !ct.includes(`rate=${this.sampleRate}`)) {
          this.log.warn('audio connector rate mismatch', { roomId: this.roomId, contentType: ct.slice(0, 40) })
          return this.drop(1003, 'rate')
        }
        this.isConnected = true
        for (const w of this.connectWaiters.splice(0)) w.resolve()
        if (this.queuedBytes) this.startTicker()
        return
      }
      case 'websocket:disconnected':
        return this.close()
      default:
        return // websocket:cleared, websocket:notify, media and stream updates
    }
  }

  private onSocketClose(socket: AudioSocketLike): void {
    if (this.socket !== socket) return
    this.socket = null
    this.stopTicker()
    if (this.closed) return
    if (!this.isConnected) {
      for (const w of this.connectWaiters.splice(0)) w.reject(new Error('audio connector closed during setup'))
      return this.close()
    }
    // Vonage retries a dropped socket; give it a moment before the session sees a close.
    this.graceTimer = setTimeout(() => {
      this.graceTimer = null
      if (!this.socket) this.close()
    }, this.graceMs)
  }

  private drop(code: number, reason: string): void {
    this.log.warn('audio connector dropped', { roomId: this.roomId, reason })
    this.socket?.close(code, reason)
    this.close()
  }

  // ---- LiveRoomAudio ----------------------------------------------------------------------------

  onAudio(handler: (pcm16: Uint8Array) => void): void {
    this.audioHandler = handler
  }

  write(pcm16: Uint8Array): void {
    if (this.closed || pcm16.byteLength === 0) return
    if (pcm16.byteLength + this.queuedBytes > this.sampleRate * 2 * MAX_QUEUED_AUDIO_SECONDS ||
        this.queue.length >= MAX_QUEUED_AUDIO_CHUNKS) return this.drop(1013, 'room playback buffer full')
    this.queue.push(pcm16)
    this.queuedBytes += pcm16.byteLength
    // An existing drain also covers new audio that arrived before its last frame was sent.
    this.padTail = this.playedWaiters.length > 0
    this.startTicker()
  }

  whenPlayed(): Promise<void> {
    if (this.closed || this.queuedBytes === 0) return Promise.resolve()
    this.padTail = true // the sentence is complete: the last partial frame may go out padded
    this.startTicker()
    return new Promise<void>((resolve) => this.playedWaiters.push(resolve))
  }

  clear(): void {
    this.queue = []
    this.queuedBytes = 0
    this.padTail = false
    this.stopTicker()
    this.resolvePlayed()
    if (this.socket && this.isConnected) this.socket.send(JSON.stringify({ action: 'CLEAR' }))
  }

  onClose(handler: () => void): void {
    this.closeHandlers.push(handler)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    if (this.graceTimer) clearTimeout(this.graceTimer)
    this.stopTicker()
    this.queue = []
    this.queuedBytes = 0
    this.resolvePlayed()
    for (const w of this.connectWaiters.splice(0)) w.reject(new Error('audio bridge closed'))
    const s = this.socket
    this.socket = null
    s?.close(1000, 'done')
    for (const h of this.closeHandlers.splice(0)) {
      try {
        h()
      } catch {
        // a handler must not break the others
      }
    }
  }

  // ---- pacing -------------------------------------------------------------------------------------

  private startTicker(): void {
    if (this.ticker || this.closed || !this.isConnected || !this.socket) return
    this.clockStart = this.now()
    this.framesSent = 0
    this.ticker = setInterval(() => this.tick(), 10)
    this.tick()
  }

  private stopTicker(): void {
    if (this.ticker) clearInterval(this.ticker)
    this.ticker = null
  }

  private tick(): void {
    const s = this.socket
    if (!s || this.closed) return this.stopTicker()
    const due = Math.floor((this.now() - this.clockStart) / 20) + LEAD_FRAMES
    while (this.framesSent < due) {
      if (s.bufferedAmount > 64 * 1024) return // the network is behind: wait
      const frame = this.takeFrame()
      if (!frame) break
      s.send(frame)
      this.framesSent++
    }
    if (this.queuedBytes === 0) {
      this.stopTicker()
      this.resolvePlayed()
    }
  }

  private takeFrame(): Uint8Array | null {
    const n = this.frameBytes
    if (this.queuedBytes < n && !(this.padTail && this.queuedBytes > 0)) return null
    const out = new Uint8Array(n) // zero padding for a short tail
    let filled = 0
    while (filled < n && this.queue.length) {
      const head = this.queue[0]!
      const take = Math.min(n - filled, head.byteLength)
      out.set(head.subarray(0, take), filled)
      filled += take
      if (take === head.byteLength) this.queue.shift()
      else this.queue[0] = head.subarray(take)
    }
    this.queuedBytes -= filled
    return out
  }

  private resolvePlayed(): void {
    for (const r of this.playedWaiters.splice(0)) r()
  }
}

// -------------------------------------------------------------------------------------------------

function toBytes(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength))
  if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0))
  if (Array.isArray(data) && data.every((d) => d instanceof Uint8Array)) {
    const size = data.reduce((n: number, d: Uint8Array) => n + d.byteLength, 0)
    return concat(data as Uint8Array[], size)
  }
  if (typeof data === 'string') return new TextEncoder().encode(data)
  return null
}

function concat(chunks: Uint8Array[], size: number): Uint8Array {
  const out = new Uint8Array(size)
  let o = 0
  for (const c of chunks) {
    out.set(c, o)
    o += c.byteLength
  }
  return out
}

function errText(err: unknown): string {
  const e = err as { response?: { status?: number }; message?: string }
  return `${e?.response?.status ?? ''} ${String(e?.message ?? err)}`.trim().slice(0, 200)
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
