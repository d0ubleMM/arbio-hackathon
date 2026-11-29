import { randomUUID } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { asId, type ReservationId } from '@core/contracts'
import { createApp } from '../http/app'
import { createHarness } from '../http/test-support'
import { AUDIO_TYPE, MAX_AUDIO_PACKET } from '../phone-handoff/audio-relay'
import { createGuestVoiceRoutes } from '../voice'
import { createVoiceHandoverDemo } from './demo-engine'

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs() })

async function fixture(useTurn = false) {
  vi.stubEnv('PILOT_TURN_URLS', useTurn ? 'turn:example.test' : '')
  vi.stubEnv('PILOT_TURN_SECRET', useTurn ? 'sample' : '')
  let time = Date.now()
  vi.spyOn(Date, 'now').mockImplementation(() => (time += 40))
  const h = createHarness({env:{PUBLIC_BASE_URL:'https://desk.test'}})
  const voice = createGuestVoiceRoutes(h.deps, createVoiceHandoverDemo().redactor)
  const app = createApp({...h.deps,mount:[
    {path:'/api/g/:token/cases/:caseId/call',app:voice},
    {path:'/api/staff/cases/:caseId/call',app:voice},
  ]})
  const staff = await h.staffCookie(), colleague = await h.staffCookie()
  async function ring(reservation: string) {
    const id = await h.engine.openCase({ reservationId: asId<ReservationId>(reservation), channel: 'web' })
    const [event] = await h.engine.submit([{ actor: { kind: 'agent', component: 'signals' },
      payload: { type: 'case.handed_over', caseId: id, reason: 'guest_requested', summary: [] } }])
    const token = h.guestToken(reservation)
    return { id, call: event!.id, token, guestUrl: '/api/g/'+token+'/cases/'+id+'/call', staffUrl: '/api/staff/cases/'+id+'/call' }
  }
  const call = await ring('r_now')
  function command(room: typeof call, action: 'join' | 'return', cookie = staff) {
    return app.request(room.staffUrl+'/'+action, {method:'POST',headers:{cookie,'content-type':'application/json','x-requested-with':'backoffice'},body:JSON.stringify({callId:room.call})})
  }
  const peer = (url: string, cookie = '') => ({
    url, cookie, owner: cookie && h.deps.tokens.verifyStaffSession(cookie.split('=')[1]!)?.sessionRef,
    connection:randomUUID(), seq:0, stream:'',
  })
  async function packet(p: ReturnType<typeof peer>, room: typeof call, bytes = new Uint8Array(), options: {
    leave?:boolean; headers?:Record<string,string>; body?:ReadableStream<Uint8Array>
  } = {}) {
    const headers = {origin:'https://desk.test','content-type':AUDIO_TYPE,'x-requested-with':'backoffice','x-audio-connection':p.connection,
      'x-audio-sequence':String(++p.seq),'x-audio-cursor':'0','x-audio-stream':p.stream,'x-call-id':room.call,
      ...(p.owner && {'x-call-owner':p.owner}), cookie:p.cookie,...options.headers}
    const url = new URL(p.url+'/audio'+(options.leave ? '?leave=1' : ''),'http://localhost')
    const req = new Request(url, {method:'POST',headers,body:options.body ?? bytes,duplex:'half'} as RequestInit)
    const response = await app.fetch(req)
    if (response.ok) p.stream = response.headers.get('x-audio-stream') ?? ''
    return response
  }
  return { h, app, call, ring, staff, colleague, command, peer, packet }
}

it('advertises the HTTPS fallback on the booking and desk paths and keeps TURN preferred', async () => {
  for (const useTurn of [false, true]) {
    const {app, call, staff, peer, packet} = await fixture(useTurn)
    for (const [url,cookie] of [[call.guestUrl,''],[call.staffUrl,staff]] as const) {
      const state = await app.request(url,{headers:{cookie}})
      expect(await state.json()).toMatchObject({audio:{transport:useTurn?'turn':'https'}})
      if (useTurn) expect((await packet(peer(url,cookie),call)).status).toBe(404)
    }
    vi.restoreAllMocks()
  }
})

it('exchanges PCM only after both sides join and acknowledge their counterpart, then stops on handback', async () => {
  const { h, call, staff, command, peer, packet } = await fixture()
  const g = peer(call.guestUrl), s = peer(call.staffUrl,staff)
  const early = Uint8Array.of(1,2), guestVoice = Uint8Array.of(3,4), staffVoice = Uint8Array.of(5,6)
  expect((await packet(g,call,early)).headers.get('x-audio-peer')).toBe('0')
  expect((await command(call,'join')).status).toBe(200)
  const seq = h.engine.world().seq
  expect((await packet(g,call,early)).status).toBe(204)
  expect((await packet(s,call,early)).status).toBe(204)
  expect((await packet(g,call,early)).status).toBe(204)
  expect(g.stream).toBeTruthy()
  expect(s.stream).toBeTruthy()
  expect((await packet(g,call,guestVoice)).status).toBe(204)
  const fromGuest = await packet(s,call,staffVoice)
  expect(fromGuest.headers.get('content-type')).toBe(AUDIO_TYPE)
  expect(new Uint8Array(await fromGuest.arrayBuffer())).toEqual(guestVoice)
  expect(new Uint8Array(await (await packet(g,call)).arrayBuffer())).toEqual(staffVoice)
  expect(h.engine.world().seq).toBe(seq)
  const leftStream = g.stream
  expect((await packet(g,call,undefined,{leave:true})).status).toBe(204)
  expect((await packet({...g,stream:leftStream},call,guestVoice)).headers.get('x-audio-peer')).toBe('0')
  expect((await packet(s,call)).headers.get('x-audio-peer')).toBe('0')
  expect((await command(call,'return')).status).toBe(200)
  expect((await packet(g,call)).status).toBe(409)
  expect((await packet(s,call)).status).toBe(409)
})

it('isolates active bookings, duplicate devices, staff sessions and operator replacements', async () => {
  const { h, app, call, ring, staff, colleague, command, peer, packet } = await fixture()
  const other = await ring('r_south')
  await command(call,'join')
  await command(other,'join',colleague)
  const g = peer(call.guestUrl), s = peer(call.staffUrl,staff), otherG = peer(other.guestUrl)
  expect((await packet(peer(call.guestUrl.replace(call.token,other.token)),call)).status).toBe(404)
  expect((await packet(g,other)).status).toBe(409)
  expect((await packet(peer(call.staffUrl,colleague),call)).status).toBe(409)
  await packet(g,call)
  expect((await packet(peer(call.guestUrl),call)).status).toBe(409)
  await packet(s,call)
  await packet(g,call)
  expect((await packet(s,call,Uint8Array.of(1,2))).status).toBe(204)
  expect((await packet(otherG,other)).headers.get('x-audio-peer')).toBe('0')
  h.deps.tokens.revokeStaffSession(staff.split('=')[1]!)
  expect((await packet(s,call)).status).toBe(401)
  expect((await command(call,'join',colleague)).status).toBe(200)
  // Updating the browser cookie must not enrol the already running microphone as the new owner.
  expect((await packet({...s,cookie:colleague},call,Uint8Array.of(1,2))).status).toBe(409)
  const lateTurn = await app.request(call.staffUrl+'/turn', {method:'POST',headers:{
    cookie:colleague, 'x-requested-with':'backoffice', 'x-call-id':call.call, 'x-call-owner':s.owner!,
    'content-type':'audio/wav', 'x-turn-id':randomUUID(),
  },body:new Uint8Array(2)})
  expect(lateTurn.status).toBe(409)
  const next = peer(call.staffUrl,colleague)
  expect((await packet(next,call)).headers.get('x-audio-peer')).toBe('0')
  // The previous occupant's speech and delayed guest packets cannot enter the new conversation.
  expect((await packet(g,call,Uint8Array.of(7,8))).status).toBe(204)
  expect((await packet(next,call)).status).toBe(204)
  expect((await packet(g,call)).headers.get('x-audio-peer')).toBe('1')
  expect((await packet(next,call)).headers.get('x-audio-peer')).toBe('1')
  expect((await packet(g,call,Uint8Array.of(9,10))).status).toBe(204)
  expect(new Uint8Array(await (await packet(next,call)).arrayBuffer())).toEqual(Uint8Array.of(9,10))
})

it('rejects oversized, cross-origin or unauthorized packets and drops audio after a grant expires during a read', async () => {
  const { h, call, staff, command, peer, packet } = await fixture()
  const g = peer(call.guestUrl), s = peer(call.staffUrl,staff)
  await command(call,'join')
  await packet(g,call)
  await packet(s,call)
  await packet(g,call)
  for (const p of [g,s]) expect((await packet(p,call,undefined,{headers:{origin:'https://other.test'}})).status).toBe(403)
  expect((await packet(g,call,undefined,{headers:{'x-requested-with':''}})).status).toBe(403)
  expect((await packet(s,call,undefined,{headers:{cookie:''}})).status).toBe(401)
  expect((await packet(s,call,undefined,{headers:{'content-type':'application/octet-stream'}})).status).toBe(415)
  expect((await packet(g,call,new Uint8Array(MAX_AUDIO_PACKET+2))).status).toBe(413)
  expect((await packet(g,call,Uint8Array.of(1))).status).toBe(400)
  await packet(g,call,Uint8Array.of(1,2))
  // Pause a freshly authorized request at the body stream. It must not exchange audio once revoked.
  let started!: () => void
  const ready = new Promise<void>(resolve => { started = resolve })
  let queued!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({pull(controller){ queued=controller; started() }},{highWaterMark:0})
  const pending=packet(g,call,undefined,{body})
  await ready
  vi.spyOn(h.deps.tokens,'verifyGuestToken').mockReturnValue(undefined)
  queued.enqueue(Uint8Array.of(3,4)); queued.close()
  expect((await pending).status).toBe(401)
  const retained=await packet(s,call)
  expect(retained.status).toBe(204)
  expect(retained.headers.get('x-audio-peer')).toBe('0')
})

it('cancels an incomplete audio upload at its server deadline and accepts the next packet', async () => {
  const {call, command, peer, packet} = await fixture()
  await command(call,'join')
  const guest = peer(call.guestUrl)
  let pendingRead!: () => void
  const reading = new Promise<void>(resolve => { pendingRead = resolve })
  const cancelled = vi.fn()
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(Uint8Array.of(1, 2)) },
    pull() { pendingRead() },
    cancel: cancelled,
  }, {highWaterMark: 0})
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout']})
  try {
    const response = packet(guest,call,undefined,{body})
    await reading
    await vi.advanceTimersByTimeAsync(3000)
    expect((await response).status).toBe(408)
    expect(cancelled).toHaveBeenCalledTimes(1)
    expect((await packet(guest,call)).status).toBe(204)
  } finally { vi.useRealTimers() }
})
