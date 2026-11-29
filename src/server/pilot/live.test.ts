import { Hono } from 'hono'
import { afterEach, expect, test, vi } from 'vitest'
import { z } from 'zod'
import { asId, type BuildingId, type ReservationId, type UnitId } from '../../core/contracts/ids'
import type { NewEvent } from '../../core/contracts/events'
import { openPilotStore } from './store'
import { createPilotInspectionRoutes } from './live'
import { createPilotMediaRoutes } from './media'
import { createMemoryMediaStore } from '../store/memory-media-store'
import { createUploadValidator } from '../security/upload-validator'

const origin='https://pilot.example'
const closes: (()=>void)[]=[]
afterEach(()=>{ while(closes.length) closes.pop()!() })
const session=z.strictObject({sessionId:z.string(), mode:z.enum(['tap','visual'])})
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGM0SpnGwMDAxAAGAA3WATDPIOc+AAAAAElFTkSuQmCC','base64')
async function fixture() {
  let now=Date.parse('2026-11-28T12:00:00.000Z')
  const store=openPilotStore(':memory:',{clock:{now:()=>new Date(now)}})
  closes.push(store.close)
  const stay={reservationId:asId<ReservationId>('r1'),unitId:asId<UnitId>('u1'),buildingId:asId<BuildingId>('b1'),language:'en'}
  const c=await store.openCase(stay)
  const second=await store.openCase({...stay,reservationId:asId('r2')})
  const guest=store.tokens.issueGuestToken(stay.reservationId).token
  const other=store.tokens.issueGuestToken(asId('r2')).token
  const rateLimiter={take:vi.fn(()=>({ok:true}))}
  const media=createMemoryMediaStore({ids:store.ids,clock:store.clock})
  const app=new Hono().route('/',createPilotInspectionRoutes({store,origin,rateLimiter,allowCameraStart:()=>true})).route('/',createPilotMediaRoutes({
    store,origin,rateLimiter,media,validator:createUploadValidator({maxUploadBytes:16*1024*1024}),
  }))
  const path=(id:string=c,auth:string=guest)=> origin+'/api/g/'+auth+'/cases/'+id+'/pilot'
  const post=(op:string, data:unknown, base=path(), source=origin)=>app.request(base+'/inspection/'+op,{
    method:'POST',headers:{origin:source,'content-type':'application/json'},body:JSON.stringify(data),
  })
  async function start() { const r=await post('start',{});expect(r.status).toBe(200);return session.parse(await r.json()) }
  async function upload(base=path()) {
    const r=await app.request(base+'/media',{method:'POST',headers:{origin,'content-type':'image/png'},body:Uint8Array.from(png)})
    expect(r.status).toBe(201)
    return z.object({mediaId:z.string()}).parse(await r.json()).mediaId
  }
  const answer=(sessionId:string,over:Record<string,unknown>={})=>({sessionId,observation:'present',stillIds:[],askTeam:false,...over})
  return {c,second,guest,other,app,store,media,path,post,start,upload,answer,advance:(ms:number)=>{now+=ms},rateLimiter}
}

test('persists guest-confirmed tap result with its private still, resumes across duplicate start and finish',async()=>{
  const f=await fixture()
  const guest={kind:'guest',reservationId:asId<ReservationId>('r1')} as const
  const inputs:NewEvent[]=[
    {actor:guest,payload:{type:'case.classified',caseId:f.c,playbookId:'tap',category:'tap',confidence:1,model:{provider:'local',model:'fixture'}}},
    {actor:guest,payload:{type:'self_help.attempted',caseId:f.c,stepId:'tap_close_once',attempt:1,via:'chat'}},
  ]
  await f.store.engine.submit(inputs)
  const started=await f.start()
  expect(started.mode).toBe('tap')
  expect(await f.start()).toEqual(started)
  const still=await f.upload()
  const action=f.answer(started.sessionId,{stillIds:[still]})
  expect((await f.post('finish',action)).status).toBe(204)
  expect((await f.post('finish',action)).status).toBe(204)
  expect((await f.post('finish',{...action,observation:'absent'})).status).toBe(409)
  const c=f.store.engine.world().cases[f.c]
  expect(c.facts['tap.drips_after_closing']).toMatchObject({value:true,provenance:'guest_confirmed'})
  expect(c.media).toHaveLength(1)
  expect(c.selfHelp.at(-1)).toMatchObject({stepId:'tap_close_once',worked:false})
  expect(c.transcript.at(-1)).toMatchObject({from:'guest',via:'live_session',mediaIds:[still]})
  const timeline=f.store.engine.eventsOfCase(f.c).filter(e=>e.payload.type==='live.session_completed')
  expect(timeline).toHaveLength(1)
  expect(timeline[0].payload).toMatchObject({endReason:'complete',stillIds:[still]})
  expect(c.ticketIds).toHaveLength(0)
})

test('a visual check records uncertainty and a requested human review without asserting a diagnosis',async()=>{
  const f=await fixture(), active=await f.start()
  expect(active.mode).toBe('visual')
  expect((await f.post('finish',f.answer(active.sessionId,{observation:'unsure',askTeam:true}))).status).toBe(204)
  const c=f.store.engine.world().cases[f.c]
  expect(c.facts).toEqual({})
  expect(c.selfHelp).toEqual([])
  expect(c.status).toBe('handed_over')
  expect(c.liveSession).toMatchObject({endReason:'needs_human',missingEvidence:['guest_observation']})
  expect(c.transcript.at(-1)?.text).toContain('review my case')
  expect((await f.post('start',{})).status).toBe(409)
})

test('only authenticated participants can attach a photo newly accepted for the same inspection case',async()=>{
  const f=await fixture()
  const old=await f.upload()
  const active=await f.start()
  const foreign=await f.upload(f.path(f.second,f.other))
  expect((await f.post('start',{},f.path(f.second,f.guest))).status).toBe(404)
  expect((await f.post('start',{},f.path(f.c,'invalid'))).status).toBe(401)
  expect((await f.post('start',{},f.path(),'https://elsewhere.example')).status).toBe(403)
  for (const id of [old,foreign,'unknown'])
    expect((await f.post('finish',f.answer(active.sessionId,{stillIds:[id]}))).status).toBe(409)
  expect((await f.post('finish',f.answer(active.sessionId,{observation:'not-an-observation'}))).status).toBe(400)
  expect((await f.post('finish',f.answer(active.sessionId,{inferredDamage:'anything'}))).status).toBe(400)
  expect((await f.post('finish',f.answer(active.sessionId,{observation:'cancel'}))).status).toBe(204)
  expect(f.store.engine.world().cases[f.c].liveSession?.endReason).toBe('guest_ended')
  expect(f.store.engine.world().cases[f.c].transcript).toHaveLength(0)
})

test('a stale check can restart, a concurrent staff handover fences pending observations, and cancellation stays possible',async()=>{
  const f=await fixture(), stale=await f.start()
  f.advance(601_000)
  expect((await f.post('finish',f.answer(stale.sessionId))).status).toBe(409)
  const active=await f.start()
  expect(active.sessionId).not.toBe(stale.sessionId)
  expect(f.store.engine.eventsOfCase(f.c).some(e=>e.payload.type==='live.session_completed' && e.payload.endReason==='timeout')).toBe(true)
  await f.store.engine.submit([{actor:{kind:'agent',component:'signals'},payload:{type:'case.handed_over',caseId:f.c,reason:'guest_requested',summary:[]}}])
  expect((await f.post('finish',f.answer(active.sessionId))).status).toBe(409)
  expect((await f.post('finish',f.answer(active.sessionId,{observation:'cancel'}))).status).toBe(204)
  f.rateLimiter.take.mockReturnValue({ok:false})
  expect((await f.post('start',{})).status).toBe(429)
})
