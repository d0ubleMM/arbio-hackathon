import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { CaseId } from '@core/contracts'
import { readLimited } from '../http/body'

export const AUDIO_TYPE = 'audio/l16;rate=24000;channels=1'
export const MAX_AUDIO_PACKET = 15_360 // 320 ms of mono 24 kHz signed, network-order PCM.

/** Stop the body reader too, so a stalled upload releases its transfer slot on either audio route. */
export async function readCallAudioPacket(request: Request) {
  const deadline = new AbortController()
  const timer = setTimeout(() => deadline.abort(), 3000)
  try {
    const body = await readLimited(request, MAX_AUDIO_PACKET, AbortSignal.any([request.signal, deadline.signal]))
    if (body.ok) return body
    const status = deadline.signal.aborted ? 408 : body.reason === 'too_large' ? 413 : 400
    return { ok: false, status } as const
  } finally {
    clearTimeout(timer)
  }
}

const packetTtl = 800
const peerTtl = 3_000
const maxRooms = 256
const counter = z
  .string()
  .regex(/^\d{1,10}$/)
  .transform(Number)
const headers = z.object({ connection: z.uuid(), sequence: counter, cursor: counter })
type Side = 'guest' | 'staff'
type Frame = { sequence: number; at: number; bytes: Uint8Array }
type Participant = { id: string; generation: string; lastSeen: number; joinedAt?: number; sequence: number; frames: Frame[]; authorized?: () => boolean }
type Room = { call: string; guest?: Participant; staff?: Participant }

/** Every live relay of this process, so the back office can see a guest waiting in a desk call (read-only). */
const relays = new Set<() => { caseId: CaseId; staff: boolean; since: number }[]>()
/** Desk calls carried over HTTPS audio in which the guest is connected right now. */
export function relayCallsPresent() {
  return [...relays].flatMap(list => list())
}

/** Authenticated routes supply the case, call generation and participant role. Raw audio only exists in transit. */
export function createCallAudioRelay(now = Date.now) {
  const rooms = new Map<CaseId, Room>()
  relays.add(() => {
    const time = now()
    const live = (seat?: Participant) => !!seat && time - seat.lastSeen < peerTtl
    return [...rooms].filter(([, room]) => live(room.guest))
      .map(([caseId, room]) => ({ caseId, staff: live(room.staff), since: room.guest!.joinedAt ?? room.guest!.lastSeen }))
  })
  let timer: ReturnType<typeof setInterval> | undefined
  function discard(seat?: Participant) {
    if (!seat) return
    for (const frame of seat.frames) frame.bytes.fill(0)
    seat.frames.length = 0
  }
  function clear(id: CaseId) {
    const room = rooms.get(id)
    discard(room?.guest)
    discard(room?.staff)
    rooms.delete(id)
  }
  function sweep() {
    const cutoff = now()
    for (const [id, room] of rooms) {
      for (const side of ['guest', 'staff'] as const) {
        const seat = room[side]
        if (!seat) continue
        if (cutoff - seat.lastSeen >= peerTtl) {
          // A replacement participant cannot hear speech from the previous connection.
          discard(room.guest)
          discard(room.staff)
          delete room[side]
        } else {
          while (seat.frames[0] && cutoff - seat.frames[0].at >= packetTtl) seat.frames.shift()!.bytes.fill(0)
        }
      }
      if (!room.guest && !room.staff) clear(id)
    }
    if (!rooms.size && timer) {
      clearInterval(timer)
      timer = undefined
    }
  }
  function exchange(
    caseId: CaseId,
    call: string,
    side: Side,
    req: Headers,
    bytes: Uint8Array,
    leave = false,
    authorized?: () => boolean,
  ): Response {
    const parsed = headers.safeParse({
      connection: req.get('x-audio-connection'),
      sequence: req.get('x-audio-sequence'),
      cursor: req.get('x-audio-cursor'),
    })
    if (!parsed.success || bytes.byteLength % 2 || bytes.byteLength > MAX_AUDIO_PACKET)
      return new Response(null, { status: 400 })
    const { connection, sequence, cursor } = parsed.data
    let room = rooms.get(caseId)
    if (room && room.call !== call) {
      clear(caseId)
      room = undefined
    }
    if (!room) {
      if (leave) return new Response(null, { status: 204 })
      if (rooms.size >= maxRooms) return new Response(null, { status: 503 })
      rooms.set(caseId, (room = { call }))
      if (!timer) {
        timer = setInterval(sweep, 200)
        timer.unref()
      }
    }
    // Authenticated booking calls revalidate both seats, including before returning a queued packet.
    for (const participant of ['guest', 'staff'] as const) {
      if (room[participant]?.authorized?.() === false) {
        discard(room.guest)
        discard(room.staff)
        delete room[participant]
      }
    }
    let seat = room[side]
    const opposite = side === 'guest' ? 'staff' : 'guest',
      time = now()
    if (seat && seat.id !== connection) {
      if (time - seat.lastSeen < peerTtl) return new Response(null, { status: 409 })
      discard(room.guest)
      discard(room.staff)
      delete room[side]
      seat = undefined
    }
    if (leave) {
      if (seat) {
        discard(room.guest)
        discard(room.staff)
        delete room[side]
      }
      return new Response(null, { status: 204 })
    }
    // A delayed packet sent before leave or replacement must not reclaim a released seat.
    // Live clients clear their stream cursor and register again after a missed heartbeat.
    if (!seat && authorized && req.get('x-audio-stream')) {
      return new Response(null, { status: 204, headers: { 'x-audio-peer': '0', 'cache-control': 'private, no-store' } })
    }
    if (!seat)
      room[side] = seat = {
        id: connection,
        generation: randomUUID(),
        authorized,
        sequence: 0,
        lastSeen: time - 100,
        joinedAt: time,
        frames: [],
      }
    if (time - seat.lastSeen < 30) return new Response(null, { status: 429 })
    seat.lastSeen = time
    const other = room[opposite]
    if (other && time - other.lastSeen >= peerTtl) {
      discard(room.guest)
      discard(room.staff)
      delete room[opposite]
    }
    const peer = room[opposite]
    const response = new Headers({
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
      'x-audio-peer': peer ? '1' : '0',
    })
    if (!peer) return new Response(null, { status: 204, headers: response })
    if (sequence > seat.sequence) {
      seat.sequence = sequence
      // A booking call can change operator under the same call ID. Publish only after
      // this client has observed the current peer, so a late packet cannot reach a replacement.
      if (bytes.byteLength && (!authorized || req.get('x-audio-stream') === peer.generation)) {
        if (seat.frames.length >= 8) seat.frames.shift()!.bytes.fill(0)
        seat.frames.push({ sequence, at: time, bytes })
      }
    }
    response.set('x-audio-stream', peer.generation)
    const acknowledged = req.get('x-audio-stream') === peer.generation ? cursor : 0
    // The cursor acknowledges receipt. Discard immediately and omit speech older than the jitter buffer.
    while (
      peer.frames[0] &&
      (peer.frames[0].sequence <= acknowledged || time - peer.frames[0].at >= packetTtl)
    )
      peer.frames.shift()!.bytes.fill(0)
    if (!peer.frames.length) return new Response(null, { status: 204, headers: response })
    response.set('content-type', AUDIO_TYPE)
    response.set('x-audio-cursor', String(peer.frames.at(-1)!.sequence))
    return new Response(Buffer.concat(peer.frames.map((frame) => frame.bytes)), { headers: response })
  }
  function connection(id: CaseId, call: string, side: Side) {
    const room = rooms.get(id),
      seat = room?.[side]
    return room?.call === call && seat && now() - seat.lastSeen < peerTtl ? seat.id : undefined
  }
  return {
    exchange,
    clear,
    connection,
    close() {
      if (timer) clearInterval(timer)
      timer = undefined
      for (const id of rooms.keys()) clear(id)
    },
  }
}
