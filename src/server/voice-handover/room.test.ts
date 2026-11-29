import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { createCallRooms, deskCallsPresent, type CallPeer, type CallSignal } from './room'

const guest: CallPeer = { caseId: 'case-1', callId: 'call-1', role: 'guest', participantId: 'res-1' }
const staff: CallPeer = { ...guest, role: 'staff', participantId: 'operator-1' }
const guestDevice = randomUUID()
const staffDevice = randomUUID()
const sdp = 'v=0\r\ns=-\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n'
const offer: CallSignal = { type: 'offer', sdp }
const answer: CallSignal = { type: 'answer', sdp }
const ice: CallSignal = { type: 'ice', candidate: { candidate: 'candidate:1 1 UDP 1 192.0.2.1 1 typ host', sdpMid: '0' } }
const join = (connection: string) => ({ op: 'join', connection })
const sync = (connection: string, cursor = 0, writes: { id: number; signal: CallSignal }[] = [], epoch = 1) => ({ op: 'sync', connection, epoch, cursor, writes })

describe('authenticated two-party signaling', () => {
  it('exchanges audio descriptions and ICE only with the other party and replays lost responses once', () => {
    const rooms = createCallRooms()
    expect(rooms.exchange(guest, join(guestDevice)).status).toBe(200)
    const publish = sync(guestDevice, 0, [{ id: 1, signal: offer }, { id: 2, signal: ice }])
    expect(rooms.exchange(guest, publish).body).toEqual({ cursor: 2, signals: [] })
    expect(rooms.exchange(guest, publish).body).toEqual({ cursor: 2, signals: [] })
    expect(rooms.exchange(staff, join(staffDevice)).status).toBe(200)
    expect(rooms.exchange(staff, sync(staffDevice)).body).toEqual({ cursor: 2, signals: [offer, ice] })
    expect(rooms.exchange(staff, sync(staffDevice, 2, [{ id: 1, signal: answer }, { id: 2, signal: ice }])).status).toBe(200)
    expect(rooms.exchange(guest, sync(guestDevice, 2)).body).toEqual({ cursor: 4, signals: [answer, ice] })
  })

  it('isolates call, case, authenticated actor and device and rejects role fields in the message', () => {
    const rooms = createCallRooms()
    rooms.exchange(guest, join(guestDevice))
    rooms.exchange(staff, join(staffDevice))
    rooms.exchange(guest, sync(guestDevice, 0, [{ id: 1, signal: offer }]))
    expect(rooms.exchange({ ...staff, caseId: 'another-case' }, sync(staffDevice)).status).toBe(404)
    expect(rooms.exchange({ ...staff, callId: 'another-call' }, sync(staffDevice)).status).toBe(410)
    expect(rooms.exchange({ ...staff, participantId: 'another-person' }, join(staffDevice)).status).toBe(403)
    expect(rooms.exchange(staff, join(randomUUID())).status).toBe(409)
    expect(rooms.exchange(staff, sync(guestDevice)).status).toBe(403)
    expect(rooms.exchange(guest, { ...sync(guestDevice), role: 'staff' }).status).toBe(400)
  })

  it('rejects invalid or out-of-order batches atomically and limits the negotiation to audio', () => {
    const rooms = createCallRooms()
    rooms.exchange(guest, join(guestDevice))
    rooms.exchange(staff, join(staffDevice))
    expect(rooms.exchange(guest, sync(guestDevice, 0, [{ id: 1, signal: offer }, { id: 3, signal: ice }])).status).toBe(409)
    expect(rooms.exchange(staff, sync(staffDevice)).body).toEqual({ cursor: 0, signals: [] })
    expect(rooms.exchange(guest, sync(guestDevice, 0, [{ id: 1, signal: answer }])).status).toBe(403)
    expect(rooms.exchange(staff, sync(staffDevice, 0, [{ id: 1, signal: answer }])).status).toBe(409)
    expect(rooms.exchange(guest, sync(guestDevice, 0, [{ id: 1, signal: ice }])).status).toBe(409)
    const withVideo = { type: 'offer', sdp: sdp + 'm=video 9 UDP/TLS/RTP/SAVPF 96\r\n' } as const
    expect(rooms.exchange(guest, sync(guestDevice, 0, [{ id: 1, signal: withVideo }])).status).toBe(400)
    expect(rooms.exchange(guest, sync(guestDevice, 0, [{ id: 1, signal: offer }])).status).toBe(200)
    expect(rooms.exchange(guest, sync(guestDevice, 1, [{ id: 2, signal: offer }])).status).toBe(409)
  })

  it('rejoins an active call with fresh SDP/ICE while retaining authenticated identity', () => {
    const rooms = createCallRooms()
    rooms.exchange(guest, join(guestDevice))
    rooms.exchange(staff, join(staffDevice))
    rooms.exchange(guest, sync(guestDevice, 0, [{ id: 1, signal: offer }, { id: 2, signal: ice }]))
    rooms.exchange(staff, sync(staffDevice, 2, [{ id: 1, signal: answer }]))
    expect(rooms.exchange(guest, { op: 'leave', connection: guestDevice }).status).toBe(200)
    expect(rooms.exchange(staff, sync(staffDevice, 3, [{ id: 2, signal: ice }])).body).toEqual({ restart: true, epoch: 2 })
    expect(rooms.exchange(staff, sync(staffDevice, 0, [], 2)).body).toEqual({ cursor: 0, signals: [] })
    const rejoined = randomUUID()
    expect(rooms.exchange({ ...guest, participantId: 'stranger' }, join(rejoined)).status).toBe(403)
    expect(rooms.exchange(guest, join(rejoined)).body).toEqual({ joined: true, epoch: 2 })
    expect(rooms.exchange(guest, { op: 'leave', connection: guestDevice }).status).toBe(403)
    expect(rooms.exchange(guest, sync(rejoined, 0, [{ id: 1, signal: offer }], 2)).status).toBe(200)
    expect(rooms.exchange(staff, sync(staffDevice, 0, [{ id: 1, signal: answer }], 2)).body).toEqual({ cursor: 2, signals: [offer] })
    expect(rooms.exchange(guest, sync(rejoined, 1, [], 2)).body).toEqual({ cursor: 2, signals: [answer] })
    rooms.close(guest.caseId, guest.callId)
    expect(rooms.exchange(staff, sync(staffDevice)).status).toBe(410)
    expect(rooms.exchange(guest, join(rejoined)).status).toBe(410)
  })

  it('recovers a dropped device after its lease expires', () => {
    let time = 0
    const rooms = createCallRooms({ now: () => time, leaseMs: 10 })
    rooms.exchange(guest, join(guestDevice))
    rooms.exchange(staff, join(staffDevice))
    const newDevice = randomUUID()
    expect(rooms.exchange(guest, join(newDevice)).status).toBe(409)
    time = 11
    expect(rooms.exchange(guest, join(newDevice)).body).toEqual({ joined: true, epoch: 2 })
    expect(rooms.exchange(guest, sync(guestDevice)).status).toBe(403)
    expect(rooms.exchange(staff, sync(staffDevice)).body).toEqual({ restart: true, epoch: 2 })
  })

  it('closes only on business handback and expires idle rooms, leaving other cases untouched', () => {
    let time = 0
    const rooms = createCallRooms({ now: () => time, ttlMs: 50, maxRooms: 1 })
    rooms.exchange(guest, join(guestDevice))
    rooms.exchange(staff, join(staffDevice))
    rooms.close('different-case', guest.callId)
    expect(rooms.exchange(staff, sync(staffDevice)).status).toBe(200)
    rooms.close(guest.caseId, guest.callId)
    expect(rooms.exchange(staff, sync(staffDevice)).status).toBe(410)
    expect(rooms.exchange({ ...guest, callId: 'new-call' }, join(guestDevice)).status).toBe(503)
    time = 51
    expect(rooms.exchange({ ...guest, callId: 'new-call' }, join(guestDevice)).status).toBe(200)
    rooms.close(guest.caseId, 'new-call')
    expect(rooms.exchange({ ...guest, callId: 'new-call' }, sync(guestDevice)).status).toBe(410)
  })
})

it('keeps the guest signaling path and only delivers staff relay candidates when TURN is enabled', () => {
  const rooms = createCallRooms({ staffRelayOnly: true })
  rooms.exchange(guest, join(guestDevice))
  rooms.exchange(staff, join(staffDevice))
  rooms.exchange(guest, sync(guestDevice, 0, [{id:1,signal:offer},{id:2,signal:ice}]))
  expect(rooms.exchange(staff, sync(staffDevice)).body).toEqual({cursor:2,signals:[offer,ice]})
  const hostCandidate = 'candidate:1 1 UDP 1 192.0.2.1 1 typ host'
  const relayCandidate = 'candidate:2 1 UDP 2 198.51.100.9 35 typ relay raddr 192.0.2.1 rport 40'
  const audioAnswer = {type:'answer' as const,sdp:sdp+'c=IN IP4 192.0.2.1\r\na='+hostCandidate+'\r\na='+relayCandidate+'\r\n'}
  const relay: CallSignal = {type:'ice',candidate:{candidate:relayCandidate}}
  expect(rooms.exchange(staff, sync(staffDevice, 2, [{id:1,signal:audioAnswer},{id:2,signal:ice},{id:3,signal:relay}])).status).toBe(200)
  const received = rooms.exchange(guest, sync(guestDevice, 2)).body
  expect(received).toMatchObject({cursor:4,signals:[
    {type:'answer',sdp:expect.stringContaining('198.51.100.9 35 typ relay')},
    {type:'ice',candidate:{candidate:'candidate:2 1 UDP 2 198.51.100.9 35 typ relay'}},
  ]})
  expect(JSON.stringify(received)).not.toContain('192.0.2.1')
})

describe('desk calls for the "Anrufe" folder', () => {
  it('lists a call while the guest is connected, waiting until staff joins, and drops it when the call closes or the guest goes quiet', () => {
    let time = 1_000_000
    const rooms = createCallRooms({ now: () => time, leaseMs: 30_000 })
    const guest: CallPeer = { caseId: 'case-folder', callId: 'call-folder', role: 'guest', participantId: 'res-1' }
    const staff: CallPeer = { ...guest, role: 'staff', participantId: 'stf-1' }
    const mine = () => deskCallsPresent().filter(call => call.caseId === guest.caseId)
    expect(mine()).toEqual([])
    expect(rooms.exchange(guest, join(guestDevice)).status).toBe(200)
    expect(mine()).toEqual([{ caseId: guest.caseId, guest: true, staff: false, since: 1_000_000 }])
    time += 5_000
    expect(rooms.exchange(staff, join(staffDevice)).status).toBe(200)
    expect(mine()).toEqual([{ caseId: guest.caseId, guest: true, staff: true, since: 1_000_000 }])
    time += 31_000
    expect(mine()).toEqual([])
    rooms.close(guest.caseId, guest.callId)
    expect(mine()).toEqual([])
  })
})
