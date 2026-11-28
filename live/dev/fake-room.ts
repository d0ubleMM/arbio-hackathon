/**
 * A fake LiveMediaRoom for tests and the dev server, until the Vonage adapter (src/adapters/vonage-video) is
 * ready. It echoes participants, delivers scripted PCM through onAudio, records what the assistant wrote,
 * and lets a test add and remove a staff participant or drop the audio bridge.
 */
import type { LiveMediaRoom, LiveRoomAudio } from '../src/types.ts'

export interface FakeRoomOptions {
  /** Delay before connectAudio resolves (the guest joining and publishing). */
  connectDelayMs?: number
  /** Real-time factor for whenPlayed: 0 resolves at once, 1 waits as long as the audio lasts. */
  playSpeed?: number
  failCreate?: boolean
  failConnect?: boolean
}

export class FakeRoomAudio implements LiveRoomAudio {
  written: Uint8Array[] = []
  clears = 0
  closed = false
  private audioHandler: ((pcm: Uint8Array) => void) | null = null
  private closeHandlers: (() => void)[] = []
  private queuedMs = 0
  private readonly sampleRate: number
  private readonly playSpeed: number

  constructor(sampleRate: number, playSpeed: number) {
    this.sampleRate = sampleRate
    this.playSpeed = playSpeed
  }

  onAudio(handler: (pcm16: Uint8Array) => void): void {
    this.audioHandler = handler
  }
  write(pcm16: Uint8Array): void {
    if (this.closed) return
    this.written.push(pcm16)
    this.queuedMs += (pcm16.byteLength / 2 / this.sampleRate) * 1000
  }
  async whenPlayed(): Promise<void> {
    const ms = this.queuedMs * this.playSpeed
    this.queuedMs = 0
    if (ms > 0) await new Promise((r) => setTimeout(r, ms))
  }
  clear(): void {
    this.clears++
    this.queuedMs = 0
  }
  onClose(handler: () => void): void {
    this.closeHandlers.push(handler)
  }
  close(): void {
    if (this.closed) return
    this.closed = true
    for (const h of this.closeHandlers) h()
  }
  /** Bytes the assistant wrote so far. */
  writtenBytes(): number {
    return this.written.reduce((n, c) => n + c.byteLength, 0)
  }
  /** The guest speaks: loud PCM for speechMs, then silence for silenceMs, in 20 ms chunks. */
  guestSpeaks(speechMs = 600, silenceMs = 900): void {
    const chunk = (loud: boolean) => {
      const n = (this.sampleRate * 20) / 1000
      const a = new Int16Array(n)
      if (loud) for (let i = 0; i < n; i++) a[i] = Math.round(8000 * Math.sin((2 * Math.PI * 220 * i) / this.sampleRate))
      return new Uint8Array(a.buffer)
    }
    for (let t = 0; t < speechMs; t += 20) this.audioHandler?.(chunk(true))
    for (let t = 0; t < silenceMs; t += 20) this.audioHandler?.(chunk(false))
  }
}

export class FakeRoom implements LiveMediaRoom {
  rooms = new Map<string, { caseRef: string; guests: number; staff: number; closed: boolean }>()
  audios: FakeRoomAudio[] = []
  tokens: { roomId: string; role: 'guest' | 'staff' }[] = []
  recordings = new Map<string, { roomId: string; stopped: boolean }>()
  calls: string[] = []
  private listeners = new Map<string, Set<(p: { guests: number; staff: number }) => void>>()
  private n = 0
  private readonly opts: FakeRoomOptions

  constructor(opts: FakeRoomOptions = {}) {
    this.opts = opts
  }

  get audio(): FakeRoomAudio | undefined {
    return this.audios[this.audios.length - 1]
  }

  async create({ caseRef }: { caseRef: string }): Promise<{ roomId: string }> {
    this.calls.push('create')
    if (this.opts.failCreate) throw new Error('fake room: create failed')
    const roomId = `room-${++this.n}`
    this.rooms.set(roomId, { caseRef, guests: 0, staff: 0, closed: false })
    return { roomId }
  }

  async token({ roomId, role, ttlSeconds }: { roomId: string; role: 'guest' | 'staff'; ttlSeconds: number }) {
    this.calls.push(`token:${role}`)
    this.tokens.push({ roomId, role })
    return { applicationId: 'fake-app', sessionId: `fake-session-${roomId}`, token: `fake-${role}-token-${this.tokens.length}`, expiresAt: new Date(Date.now() + ttlSeconds * 1000).toISOString() }
  }

  async connectAudio({ roomId, sampleRate }: { roomId: string; sampleRate: 16000 | 24000; include?: 'guest' | 'all' }): Promise<LiveRoomAudio> {
    this.calls.push('connectAudio')
    if (this.opts.failConnect) throw new Error('fake room: audio failed')
    if (this.opts.connectDelayMs) await new Promise((r) => setTimeout(r, this.opts.connectDelayMs))
    const r = this.rooms.get(roomId)
    if (r && r.guests === 0) this.setParticipants(roomId, { guests: 1 })
    const audio = new FakeRoomAudio(sampleRate, this.opts.playSpeed ?? 0)
    this.audios.push(audio)
    return audio
  }

  onParticipants(roomId: string, handler: (p: { guests: number; staff: number }) => void): () => void {
    let set = this.listeners.get(roomId)
    if (!set) this.listeners.set(roomId, (set = new Set()))
    set.add(handler)
    const r = this.rooms.get(roomId)
    handler({ guests: r?.guests ?? 0, staff: r?.staff ?? 0 })
    return () => set!.delete(handler)
  }

  async startRecording(roomId: string): Promise<{ recordingId: string }> {
    this.calls.push('startRecording')
    const recordingId = `rec-${roomId}`
    this.recordings.set(recordingId, { roomId, stopped: false })
    return { recordingId }
  }

  async stopRecording(recordingId: string): Promise<{ durationSeconds?: number }> {
    this.calls.push('stopRecording')
    const r = this.recordings.get(recordingId)
    if (r) r.stopped = true
    return { durationSeconds: 42 }
  }

  async fetchRecording(recordingId: string) {
    const r = this.recordings.get(recordingId)
    return r?.stopped ? { bytes: new Uint8Array([0, 1, 2]), mime: 'video/mp4' } : undefined
  }

  async close(roomId: string): Promise<void> {
    this.calls.push('close')
    const r = this.rooms.get(roomId)
    if (r) r.closed = true
  }

  /** Test helpers */
  addStaff(roomId = `room-${this.n}`): void {
    const r = this.rooms.get(roomId)
    this.setParticipants(roomId, { staff: (r?.staff ?? 0) + 1 })
  }
  removeStaff(roomId = `room-${this.n}`): void {
    const r = this.rooms.get(roomId)
    this.setParticipants(roomId, { staff: Math.max(0, (r?.staff ?? 0) - 1) })
  }
  dropAudio(): void {
    this.audio?.close()
  }

  private setParticipants(roomId: string, p: { guests?: number; staff?: number }): void {
    const r = this.rooms.get(roomId)
    if (!r) return
    if (p.guests !== undefined) r.guests = p.guests
    if (p.staff !== undefined) r.staff = p.staff
    for (const h of this.listeners.get(roomId) ?? []) h({ guests: r.guests, staff: r.staff })
  }
}
