import { z } from 'zod'

/** The HTTP route verifies the active call, case ownership, guest link/staff session and CSRF first.
 * This principal is assembled by the route. None of these fields come from the signal body. */
export interface CallPeer {
  caseId: string
  callId: string
  role: 'guest' | 'staff'
  participantId: string
}

const description = z.string().min(1).max(32_768).refine(sdp =>
  /^v=0\r?\n/.test(sdp) && /^m=audio /m.test(sdp) && !/^m=(?!audio )/m.test(sdp))
const signal = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('offer'), sdp: description }),
  z.strictObject({ type: z.literal('answer'), sdp: description }),
  z.strictObject({
    type: z.literal('ice'),
    candidate: z.strictObject({
      candidate: z.string().min(1).max(2048),
      sdpMid: z.string().max(64).nullable().optional(),
      sdpMLineIndex: z.number().int().min(0).max(16).nullable().optional(),
      usernameFragment: z.string().max(256).nullable().optional(),
    }),
  }),
])
const connection = { connection: z.uuid() }
const request = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('join'), ...connection }),
  z.strictObject({ op: z.literal('leave'), ...connection }),
  z.strictObject({
    op: z.literal('sync'), ...connection,
    epoch: z.number().int().positive(),
    cursor: z.number().int().nonnegative(),
    writes: z.array(z.strictObject({ id: z.number().int().positive(), signal })).max(16),
  }),
])
export type CallSignal = z.infer<typeof signal>
interface SignalRecord { sender: CallPeer['role']; signal: CallSignal }
interface Slot { connection: string; written: number; lastSeen: number; joinedAt?: number }
interface Room {
  caseId: string
  owners: Partial<Record<CallPeer['role'], string>>
  slots: Partial<Record<CallPeer['role'], Slot>>
  signals: SignalRecord[]
  epoch: number
  lastActivity: number
  ended: boolean
}

/** Older browsers may also include candidates in the answer SDP. Only share TURN relay addresses. */
function relayCandidate(candidate: string) {
  const parts = candidate.trim().split(/\s+/)
  if (parts[6] !== 'typ' || parts[7] !== 'relay') return
  return candidate.replace(/\s+raddr\s+\S+|\s+rport\s+\d+/gi, '')
}

function staffRelaySignal(input: CallSignal): CallSignal | undefined {
  if (input.type === 'ice') {
    const candidate = relayCandidate(input.candidate.candidate)
    return candidate ? { ...input, candidate: { ...input.candidate, candidate } } : undefined
  }
  const lines = input.sdp.split(/\r?\n/).flatMap(line => {
    if (line.startsWith('a=candidate:')) {
      const candidate = relayCandidate(line.slice(2))
      return candidate ? ['a=' + candidate] : []
    }
    if (line.startsWith('a=remote-candidates:')) return []
    // ICE selects the actual relay address. The fallback SDP addresses need not identify the device.
    if (/^(?:c=|o=)/.test(line)) return [line.replace(/IN IP4 \S+$/, 'IN IP4 0.0.0.0').replace(/IN IP6 \S+$/, 'IN IP6 ::')]
    return [line]
  })
  return { ...input, sdp: lines.join('\r\n') }
}

/** Only ephemeral signaling data. Neither SDP/ICE nor raw audio enters case events or logs. */
/** Every live room registry of this process, so the back office can see who waits in a desk call (read-only). */
const registries = new Set<() => DeskCallPresence[]>()
export interface DeskCallPresence { caseId: string; guest: boolean; staff: boolean; since: number }
/** Desk calls in which a guest is connected right now: waiting while no staff member is in the room. */
export function deskCallsPresent(): DeskCallPresence[] {
  return [...registries].flatMap(list => list())
}

export function createCallRooms(options: { staffRelayOnly?: boolean; now?: () => number; ttlMs?: number; maxRooms?: number; leaseMs?: number } = {}) {
  const now = options.now ?? Date.now
  const ttlMs = options.ttlMs ?? 120_000
  const maxRooms = options.maxRooms ?? 512
  const leaseMs = options.leaseMs ?? 30_000
  const rooms = new Map<string, Room>()
  const error = (status: number, code: string) => ({ status, body: { error: code } })

  function end(room: Room) {
    room.ended = true
    room.signals.length = 0
  }
  function disconnect(room: Room, role: CallPeer['role']) {
    delete room.slots[role]
    room.signals.length = 0
    room.epoch++
    const remaining = room.slots[role === 'guest' ? 'staff' : 'guest']
    if (remaining) remaining.written = 0
  }

  registries.add(() => {
    const time = now()
    const live = (slot: Slot | undefined) => !!slot && time - slot.lastSeen < leaseMs
    const list: DeskCallPresence[] = []
    for (const room of rooms.values()) {
      if (room.ended || time - room.lastActivity >= ttlMs || !live(room.slots.guest)) continue
      const guest = room.slots.guest!
      list.push({ caseId: room.caseId, guest: true, staff: live(room.slots.staff), since: guest.joinedAt ?? guest.lastSeen })
    }
    return list
  })

  return {
    releaseStaff(caseId: string, callId: string, formerOwner: string) {
      const room = rooms.get(callId)
      if (!room || room.caseId !== caseId || room.owners.staff !== formerOwner) return
      disconnect(room, 'staff')
      delete room.owners.staff
    },
    exchange(peer: CallPeer, raw: unknown) {
      const parsed = request.safeParse(raw)
      if (!parsed.success) return error(400, 'invalid_signal')
      const msg = parsed.data
      const time = now()
      for (const [id, value] of rooms) {
        if (time - value.lastActivity >= ttlMs) rooms.delete(id)
      }
      let room = rooms.get(peer.callId)
      if (room && room.caseId !== peer.caseId) return error(404, 'call_unavailable')
      if (!room) {
        if (msg.op !== 'join') return error(410, 'call_unavailable')
        if (rooms.size >= maxRooms) return error(503, 'rooms_busy')
        room = { caseId: peer.caseId, owners: {}, slots: {}, signals: [], epoch: 1, lastActivity: time, ended: false }
        rooms.set(peer.callId, room)
      }
      const slot = room.slots[peer.role]
      const owner = room.owners[peer.role]
      if (owner && owner !== peer.participantId) return error(403, 'wrong_participant')
      if (room.ended) return error(410, 'call_ended')
      if (msg.op === 'join') {
        if (slot && slot.connection !== msg.connection) {
          if (time - slot.lastSeen < leaseMs) return error(409, 'already_joined')
          disconnect(room, peer.role)
        }
        room.owners[peer.role] ??= peer.participantId
        room.slots[peer.role] ??= { connection: msg.connection, written: 0, lastSeen: time, joinedAt: time }
        room.lastActivity = time
        return { status: 200, body: { joined: true, epoch: room.epoch } }
      }
      if (!slot || slot.connection !== msg.connection) return error(403, 'wrong_connection')
      if (msg.op === 'leave') {
        disconnect(room, peer.role)
        return { status: 200, body: { left: true } }
      }
      room.lastActivity = slot.lastSeen = time
      if (msg.epoch !== room.epoch) return { status: 200, body: { restart: true, epoch: room.epoch } }
      if (msg.cursor > room.signals.length) return error(409, 'invalid_cursor')

      // Re-sending a batch after a lost HTTP response acknowledges the same sequence numbers.
      const fresh = msg.writes.filter(write => write.id > slot.written)
      let hasOffer = room.signals.some(entry => entry.signal.type === 'offer')
      let hasAnswer = room.signals.some(entry => entry.signal.type === 'answer')
      for (const [index, write] of fresh.entries()) {
        if (write.id !== slot.written + index + 1) return error(409, 'signal_gap')
        if ((write.signal.type === 'offer' && peer.role !== 'guest') ||
            (write.signal.type === 'answer' && peer.role !== 'staff')) return error(403, 'wrong_signal_role')
        if (write.signal.type === 'offer') {
          if (hasOffer) return error(409, 'unexpected_description')
          hasOffer = true
        } else if (write.signal.type === 'answer') {
          if (!hasOffer || hasAnswer) return error(409, 'unexpected_description')
          hasAnswer = true
        } else if (!(peer.role === 'guest' ? hasOffer : hasAnswer)) {
          return error(409, 'description_required')
        }
      }
      if (room.signals.length + fresh.length > 96) return error(429, 'signal_limit')
      for (const write of fresh) {
        const signal = peer.role === 'staff' && options.staffRelayOnly ? staffRelaySignal(write.signal) : write.signal
        if (signal) room.signals.push({ sender: peer.role, signal })
        slot.written = write.id
      }
      const inbound = room.signals.slice(msg.cursor).filter(entry => entry.sender !== peer.role)
      return { status: 200, body: { cursor: room.signals.length, signals: inbound.map(entry => entry.signal) } }
    },
    /** Called by the authenticated host's call-close lifecycle. Late polls receive 410. */
    close(caseId: string, callId: string) {
      const room = rooms.get(callId)
      if (room?.caseId === caseId) end(room)
    },
  }
}
