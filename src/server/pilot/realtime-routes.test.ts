import { randomUUID } from 'node:crypto'
import { afterEach, expect, test, vi } from 'vitest'
import { asId, type BuildingId, type ReservationId, type UnitId } from '../../core/contracts/ids'
import type { RedactedText, Redactor } from '../../core/contracts/security'
import { openPilotStore } from './store'
import { createRealtimeRoutes, type PilotRealtimeOptions } from './realtime-routes'
import type { RealtimeProviderEvent } from './realtime-provider'
import { SAMPLE_JPEG } from '../../adapters/gemini/media-samples'

const origin='https://pilot.example'
const cleanup: Array<()=>Promise<void>>=[]
afterEach(async()=>{ while(cleanup.length) await cleanup.pop()!() })

async function fixture(over: Partial<PilotRealtimeOptions> = {}, refreshOwnership=async()=>{}) {
  let time=Date.now()
  const store=openPilotStore(':memory:',{clock:{now:()=>new Date(time)}})
  const stay={reservationId:asId<ReservationId>('r1'),unitId:asId<UnitId>('u1'),buildingId:asId<BuildingId>('b1'),language:'en'}
  const id=await store.openCase(stay), token=store.tokens.issueGuestToken(stay.reservationId).token
  const second=store.tokens.issueGuestToken(stay.reservationId).token
  const reservationRedact=vi.fn((text:string)=>text.replaceAll('SecretGuest','[GUEST_NAME]') as RedactedText)
  const redactor: Redactor = {forReservation:()=>reservationRedact,generic:reservationRedact}
  let emit!: (event:RealtimeProviderEvent)=>void
  const connection={close:vi.fn(),frame:vi.fn(),selectedFrame:vi.fn(),resumeAfterSilence:vi.fn(),text:vi.fn()}
  const open=vi.fn<PilotRealtimeOptions['open']>(async cfg=>{emit=cfg.onEvent;return connection})
  const screenFrame=vi.fn(async()=>true), options={open,screenFrame,...over}
  const app=createRealtimeRoutes({store,origin,redactor,realtime:options,allowCameraStart:()=>true,getUnit:()=>undefined,refreshOwnership})
  const post=(op:string,body:unknown,t=token,source=origin)=>app.request(origin+'/api/g/'+t+'/cases/'+id+'/pilot/realtime/'+op,
    {method:'POST',headers:{origin:source,'content-type':'application/json'},body:JSON.stringify(body)})
  const key=randomUUID()
  let sessionId:string
  const start=async()=>{const res=await post('start',{key,consent:true}); expect(res.status).toBe(200);const reply=await res.json() as {sessionId:string;target:string};sessionId=reply.sessionId;return reply}
  const send=(data:Record<string,unknown>)=>post('send',{sessionId,...data})
  const still = (key:string, bytes = Buffer.from(SAMPLE_JPEG), options: {token?:string; call?:string; signal?:AbortSignal} = {}) =>
    app.request(origin+'/api/g/'+(options.token ?? token)+'/cases/'+id+'/pilot/realtime/still', {
      method:'POST', headers:{origin,'content-type':'image/jpeg','x-call-id':options.call ?? sessionId,'idempotency-key':key},
      body:Uint8Array.from(bytes), signal:options.signal,
    })
  const poll=async(after=0)=>{const res=await post('poll',{sessionId,after});expect(res.status).toBe(200);return (await res.json() as {events:Array<{type:string; seq:number; text?:string}>}).events}
  cleanup.push(async()=>{if(sessionId) await post('end',{sessionId});store.close()})
  return {store,id,token,second,post,start,send,still,poll,options,open,connection,screenFrame,emit:(e:RealtimeProviderEvent)=>emit(e),now:(delta:number)=>{time+=delta}, key,get sessionId(){return sessionId}}
}

test('a consented guest opens one provider session, bound to the exact case grant and an approved diagnostic target',async()=>{
  const f=await fixture()
  expect((await f.post('start',{consent:false,key:f.key})).status).toBe(400)
  expect((await f.post('start',{consent:true,key:f.key},f.token,'https://other.example')).status).toBe(403)
  const [s1,s2]=await Promise.all([f.start(),f.start()])
  expect(s1).toEqual(s2)
  expect(f.open).toHaveBeenCalledTimes(1)
  expect(s1.target).toBeTruthy()
  expect((await f.post('send',{sessionId:s1.sessionId,kind:'text',text:'hi'},f.second)).status).toBe(410)
  expect((await f.post('start',{key:randomUUID(),consent:true})).status).toBe(409)
})

test('audio-only guests can talk, type and request a person, and their call cannot accept either kind of picture',async()=>{
  const f = await fixture({transcribe: async () => 'The heating is cold.'})
  const request = {consent:true,key:f.key,mode:'audio'}
  const opened = await f.post('start',request)
  const {sessionId} = await opened.json() as {sessionId:string}
  expect(opened.status).toBe(200)
  expect(typeof sessionId).toBe('string')
  try {
    expect(await (await f.post('start',request)).json()).toEqual({sessionId})
    expect((await f.post('start',{...request,mode:'camera'})).status).toBe(409)
    expect(f.open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({context:expect.stringContaining('audio-only')}))
    expect((await f.post('send',{sessionId,kind:'frame',data:Buffer.from(SAMPLE_JPEG).toString('base64')})).status).toBe(403)
    expect((await f.still(randomUUID(),Buffer.from(SAMPLE_JPEG),{call:sessionId})).status).toBe(403)
    expect(f.screenFrame).not.toHaveBeenCalled()
    expect(f.connection.frame).not.toHaveBeenCalled()
    expect(f.connection.selectedFrame).not.toHaveBeenCalled()
    const wave=Buffer.alloc(48);wave.write('RIFF');wave.write('WAVE',8)
    expect((await f.post('send',{sessionId,kind:'audio',data:wave.toString('base64')})).status).toBe(204)
    expect((await f.post('send',{sessionId,kind:'text',text:'The thermostat says 18.'})).status).toBe(204)
    expect(f.connection.text.mock.calls.flat()).toEqual(['The heating is cold.', 'The thermostat says 18.'])
    expect((await f.post('send',{sessionId,kind:'handoff'})).status).toBe(204)
    expect(f.store.engine.world().cases[f.id].status).toBe('handed_over')
  } finally { await f.post('end',{sessionId}) }
})

test('locally transcribes before sending redacted text, streams audio, saves whole redacted assistant sentences',async()=>{
  const transcribe=vi.fn(async()=> 'SecretGuest sees a small dot.')
  const f=await fixture({transcribe})
  await f.start()
  const wave=Buffer.alloc(48);wave.write('RIFF');wave.write('WAVE',8)
  expect((await f.send({kind:'audio',data:wave.toString('base64')})).status).toBe(204)
  expect(transcribe).toHaveBeenCalledOnce()
  expect(f.connection.text).toHaveBeenCalledWith('[GUEST_NAME] sees a small dot.')
  f.emit({type:'audio',data:'AQACAA=='})
  f.emit({type:'caption',text:'Secret'})
  f.emit({type:'caption',text:'Guest, I see the control.'})
  f.emit({type:'turn_end'})
  const events=await f.poll()
  expect(events.map((x:{type:string})=>x.type)).toEqual(['audio','text','turn_end'])
  expect(events[0]).toMatchObject({data:'AQACAA==',rate:24000})
  expect(events[1].text).toBe('[GUEST_NAME], I see the control.')
  expect(f.store.engine.world().cases[f.id].transcript.map(x=>x.text)).toEqual(['[GUEST_NAME] sees a small dot.','[GUEST_NAME], I see the control.'])
  expect(f.store.engine.world().cases[f.id].media).toEqual([])
})

test('normalized consecutive video frames reach one connection without saving a recording; held frames request reframing',async()=>{
  let allow=false
  const f=await fixture({screenFrame:async()=>allow})
  await f.start()
  const frame={kind:'frame',data:Buffer.from(SAMPLE_JPEG).toString('base64')}
  expect((await f.send(frame)).status).toBe(204)
  expect(f.connection.frame).not.toHaveBeenCalled()
  const [hold]=await f.poll();expect(hold.type).toBe('reframe')
  allow=true;f.now(1_000)
  expect((await f.send(frame)).status).toBe(204)
  expect((await f.poll(hold.seq))[0].type).toBe('frame_clear')
  f.now(1_000)
  expect((await f.send(frame)).status).toBe(204)
  expect(f.connection.frame).toHaveBeenCalledTimes(2)
  expect(f.open).toHaveBeenCalledTimes(1)
  expect(f.store.engine.world().cases[f.id].media).toHaveLength(0)
})

test.each(['direct','spoken','provider'])('%s escalation rings staff in the same case and stops further audio capture',async branch=>{
  const f=await fixture();await f.start()
  if (branch==='direct') expect((await f.send({kind:'handoff'})).status).toBe(204)
  else if (branch==='spoken') expect((await f.send({kind:'text',text:'I want to speak to a human.'})).status).toBe(204)
  else f.emit({type:'handoff'})
  await vi.waitFor(()=>expect(f.connection.close).toHaveBeenCalledTimes(1))
  expect((await f.poll()).at(-1)?.type).toBe('handoff')
  expect((await f.send({kind:'text',text:'More'})).status).toBe(410)
  const cs=f.store.engine.world().cases[f.id]
  expect(cs.status).toBe('handed_over')
  expect(cs.transcript.at(-1)?.text).toContain('join this call')
  expect(f.store.engine.eventsOfCase(f.id).filter(e=>e.payload.type==='case.handed_over')).toHaveLength(1)
})

test('stopping during local transcription discards late results and frees the provider',async()=>{
  let finish!: (value:string)=>void
  const transcribe=vi.fn(()=>new Promise<string>(resolve=>{finish=resolve}))
  const f=await fixture({transcribe});await f.start()
  const wave=Buffer.alloc(48);wave.write('RIFF');wave.write('WAVE',8)
  const work=f.send({kind:'audio',data:wave.toString('base64')})
  await vi.waitFor(()=>expect(transcribe).toHaveBeenCalled())
  expect((await f.post('end',{sessionId:f.sessionId})).status).toBe(204)
  finish('Late remark')
  expect((await work).status).toBe(410)
  expect(f.connection.text).not.toHaveBeenCalled()
  expect(f.connection.close).toHaveBeenCalledOnce()
})

test('expired calls return to idle even when the browser never posts end',async()=>{
  const f=await fixture();await f.start(); f.now(9*60_000)
  expect((await f.send({kind:'text',text:'late'})).status).toBe(410)
  expect(f.connection.close).toHaveBeenCalledOnce()
})


test('hanging up during an accepted handoff stops local media without cancelling the request for staff',async()=>{
  let release!:()=>void
  const refresh=vi.fn(()=>new Promise<void>(r=>{release=r}))
  const f=await fixture({},refresh)
  await f.start()
  f.emit({type:'audio',data:'AQACAA=='})
  const transferring=f.send({kind:'handoff'})
  await vi.waitFor(()=>expect(refresh).toHaveBeenCalled())
  expect((await f.send({kind:'text',text:'late turn'})).status).toBe(429)
  expect((await f.post('end',{sessionId:f.sessionId})).status).toBe(204)
  expect((await f.poll()).map(x=>x.type)).toEqual(['interrupted'])
  release()
  expect((await transferring).status).toBe(204)
  expect(f.store.engine.world().cases[f.id].status).toBe('handed_over')
})

test('a selected frame is locally screened and shared once in the exact call; repeats return the original decision',async()=>{
  let allowed = false
  const screenFrame = vi.fn<NonNullable<PilotRealtimeOptions['screenFrame']>>(async () => allowed)
  const f = await fixture({screenFrame}), key=randomUUID()
  await f.start()
  expect((await f.still(key, undefined, {token:f.second})).status).toBe(410)
  expect((await f.still('invalid')).status).toBe(400)
  expect((await f.still(key, Buffer.alloc(1024 * 1024 + 1))).status).toBe(413)
  expect((await f.still(key, Buffer.from('unreadable'))).status).toBe(415)
  expect(await (await f.still(key)).json()).toEqual({shared:false})
  allowed = true
  expect(await (await f.still(key)).json()).toEqual({shared:false})
  const selected = randomUUID()
  expect(await (await f.still(selected)).json()).toEqual({shared:true})
  expect(await (await f.still(selected)).json()).toEqual({shared:true})
  expect((await f.still(selected, Buffer.concat([Buffer.from(SAMPLE_JPEG), Buffer.from([0])]))).status).toBe(409)
  expect(screenFrame).toHaveBeenCalledTimes(2)
  expect(f.connection.selectedFrame).toHaveBeenCalledTimes(1)
  expect(f.connection.selectedFrame).toHaveBeenCalledWith(screenFrame.mock.calls[1]?.[0])
  expect(f.connection.frame).not.toHaveBeenCalled()
  expect(f.store.engine.world().cases[f.id].media).toEqual([])
  expect(f.store.engine.eventsOfCase(f.id).some(({payload})=>payload.type==='guest.media_received')).toBe(false)
})

test.each(['end','withdraw','takeover','speech'] as const)('a delayed still cannot reach the model after %s', async reason=>{
  let release!: (allowed:boolean)=>void
  const screenFrame = vi.fn(()=>new Promise<boolean>(resolve=>{release=resolve}))
  const f = await fixture({screenFrame})
  await f.start()
  const controller = new AbortController(), key = randomUUID()
  const pending = f.still(key, undefined, {signal:controller.signal})
  await vi.waitFor(()=>expect(screenFrame).toHaveBeenCalledOnce())
  expect((await f.still(key)).status).toBe(429)
  if (reason==='end') await f.post('end',{sessionId:f.sessionId})
  if (reason==='withdraw') controller.abort()
  if (reason==='speech') await f.send({kind:'interrupt'})
  if (reason==='takeover') {
    const staffId=asId<import('../../core/contracts/ids').StaffId>('agent')
    await f.store.engine.submit([{actor:{kind:'staff',staffId},payload:{type:'case.taken_over',caseId:f.id,staffId}}])
  }
  release(true)
  const response = await pending
  expect(response.status).toBe(reason==='end' ? 410 : reason==='withdraw' ? 408 : 409)
  expect(f.connection.selectedFrame).not.toHaveBeenCalled()
  if (reason==='speech') {
    expect(await response.json()).toEqual({error:'speech_changed'})
    screenFrame.mockResolvedValueOnce(true)
    expect(await (await f.still(key)).json()).toEqual({shared:true})
    expect(f.connection.selectedFrame).toHaveBeenCalledOnce()
  }
})

test('a screener outage lets the guest retry the same picture without another capture',async()=>{
  const screenFrame=vi.fn<NonNullable<PilotRealtimeOptions['screenFrame']>>()
    .mockRejectedValueOnce(new Error('helper busy')).mockResolvedValueOnce(true)
  const f=await fixture({screenFrame}), key=randomUUID()
  await f.start()
  expect((await f.still(key)).status).toBe(503)
  expect(f.connection.selectedFrame).not.toHaveBeenCalled()
  expect(await (await f.still(key)).json()).toEqual({shared:true})
  expect(f.connection.selectedFrame).toHaveBeenCalledOnce()
})

test('an interruption that transcribes as silence returns control to the selected visual turn',async()=>{
  const f=await fixture({transcribe:async()=>''})
  await f.start()
  await f.send({kind:'interrupt'})
  const wave=Buffer.alloc(48);wave.write('RIFF');wave.write('WAVE',8)
  expect((await f.send({kind:'audio',data:wave.toString('base64')})).status).toBe(204)
  expect(f.connection.resumeAfterSilence).toHaveBeenCalledOnce()
})
