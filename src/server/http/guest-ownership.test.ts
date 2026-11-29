import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { asId, isoTime, type CaseId, type GuestHomeView, type NewEvent } from '@core/contracts'
import { CLEAN_TINY_JPEG } from '@adapters/gemini/media-samples'
import { visibilityApi } from '@core/visibility'
import { createEngine, createIdGenerator } from '../engine'
import { fakeCore, testDeps } from '../engine/test-support'
import { createFsMediaStore, createSqliteEventStore } from '../store'
import { createApp } from './app'
import { createHarness, json } from './test-support'

function instance(dir: string) {
  const ids = createIdGenerator()
  const store = createSqliteEventStore({path:join(dir,'events.sqlite'),ids})
  const {deps} = testDeps({store,core:{...fakeCore(),visibility:visibilityApi}})
  deps.ids = ids
  deps.media = createFsMediaStore({dir:join(dir,'media'),clock:deps.clock,ids})
  const engine = createEngine(deps)
  const http = createHarness({demo:false,env:{DATA_DIR:dir}}).deps
  const app = createApp({...http,engine,directory:deps.directory,ids,clock:deps.clock,media:deps.media,
    tokens:deps.security.tokens,core:{...http.core,visibility:visibilityApi},redactor:deps.security.redactor})
  const book = deps.directory.listReservations().find(r => r.status === 'in_house' && Date.parse(r.checkOut) > +deps.clock.now())!
  const get = (token:string,path = '') => app.fetch(json('GET','/api/g/'+token+path))
  const home = async (token:string) => {
    const response = await get(token)
    expect(response.status).toBe(200)
    return ((await response.json()) as GuestHomeView).cases.map(c => c.caseId)
  }
  const open = () => engine.openCase({reservationId:book.id,channel:'web',language:'de'})
  return {app,deps,engine,store,book,get,home,open}
}

it('retains the original guest on replay and isolates old links, messages, media, streams and consent after a replacement on the same booking',async () => {
  const dir = mkdtempSync(join(tmpdir(),'arbio-ownership-'))
  let h = instance(dir)
  try {
    const book = h.book, unit = h.deps.directory.getUnit(book.unitId)!
    const system = {kind:'system',component:'channel_manager'} as const
    const legacy = (id:string): NewEvent => ({actor:system,payload:{type:'case.opened',caseId:asId<CaseId>(id),
      reservationId:book.id,unitId:unit.id,buildingId:unit.buildingId,language:'de',channel:'web'}})
    const unknown = asId<CaseId>('case_unknown'), historical = asId<CaseId>('case_historical')
    // No booking snapshot or prior reservation event proves who owned this early record.
    await h.store.append([legacy(unknown)],isoTime(new Date('2000-01-01')))
    await h.engine.start()
    await h.engine.submit([legacy(historical)])
    const original = await h.open()
    const opened = h.engine.eventsOfCase(original).find(e => e.payload.type === 'case.opened')!
    expect(opened.payload).toMatchObject({guestId:book.guestId})
    expect(h.engine.world().cases[unknown]?.guestId).toBeNull()
    expect(h.engine.world().cases[historical]?.guestId).toBe(book.guestId)
    const file = await h.deps.media.put({bytes:CLEAN_TINY_JPEG,kind:'photo',mime:'image/jpeg',capturedLive:false,origin:'guest',caseId:original})
    await h.engine.submit([{actor:{kind:'guest',reservationId:book.id},payload:{type:'guest.media_received',caseId:original,
      mediaId:file.id,kind:file.kind,origin:file.origin,mime:file.mime,sha256:file.sha256,bytes:file.bytes,capturedLive:false}}])
    const oldLink = h.deps.security.tokens.issueGuestToken(book.id).token
    expect((await h.home(oldLink)).sort()).toEqual([historical,original].sort())
    const read = await h.get(oldLink,'/media/'+file.id)
    expect(read.status).toBe(200)
    expect(read.headers.get('content-type')).toBe('image/jpeg')
    expect((await read.arrayBuffer()).byteLength).toBeGreaterThan(0)
    const replacement = h.deps.directory.listReservations().find(r => r.guestId !== book.guestId)!.guestId
    await h.engine.submit([{actor:system,payload:{type:'reservation.upserted',reservation:{...book,guestId:replacement},source:'channel_manager'}}])
    const effectId = h.deps.ids.next('effect')
    await h.engine.submit([{actor:system,payload:{type:'outbound.requested',channel:'sms',effectId,
      to:{kind:'guest',reservationId:book.id},relatesTo:{caseId:original},content:{kind:'text',text:'Private update for original guest'}}}])
    expect(h.engine.world().effects[effectId]).toMatchObject({status:'failed',failure:{reason:'guest_changed',retryable:false}})
    const newLink = h.deps.security.tokens.issueGuestToken(book.id).token
    expect(newLink).not.toBe(oldLink)
    expect((await h.get(oldLink)).status).toBe(401)
    expect(await h.home(newLink)).toEqual([])
    const newCase = await h.open()
    expect(h.engine.world().cases[newCase]?.guestId).toBe(replacement)
    const assertIsolated = async (token:string) => {
      expect(await h.home(token)).toEqual([newCase])
      for (const id of [unknown,historical,original]) {
        const base = '/cases/'+id
        expect((await h.get(token,base)).status).toBe(404)
        expect((await h.get(token,base+'/stream')).status).toBe(404)
        expect((await h.app.fetch(json('POST','/api/g/'+token+base+'/messages',{text:'hello'}))).status).toBe(404)
        expect((await h.app.fetch(json('POST','/api/g/'+token+base+'/live',{}))).status).toBe(404)
        expect((await h.app.fetch(json('POST','/api/g/'+token+base+'/verification',{purpose:'entry_consent'}))).status).toBe(404)
      }
      expect((await h.get(token,'/media/'+file.id)).status).toBe(404)
      expect((await h.get(token,'/cases/'+newCase)).status).toBe(200)
      expect(h.engine.world().cases[unknown]?.guestId).toBeNull()
      expect(h.engine.world().cases[original]?.guestId).toBe(book.guestId)
      expect(h.engine.world().cases[historical]?.guestId).toBe(book.guestId)
      expect(await h.deps.media.getMeta(file.id)).toMatchObject({caseId:original})
      const login = await h.app.fetch(json('POST','/api/staff/login',{passcode:'2468'},{'x-requested-with':'backoffice'}))
      const staff = {cookie:login.headers.get('set-cookie')!.split(';')[0]!}
      expect((await h.app.fetch(json('GET','/api/staff/cases/'+original,undefined,staff))).status).toBe(200)
      expect((await h.app.fetch(json('GET','/api/staff/cases/'+unknown,undefined,staff))).status).toBe(200)
    }
    await assertIsolated(newLink)
    await h.engine.stop()
    h = instance(dir)
    // An amended PMS export with the same as-of date cannot undo a legacy owner already proved and saved.
    h.deps.directory.snapshotGuestAt = () => replacement
    await h.engine.start()
    await assertIsolated(h.deps.security.tokens.issueGuestToken(book.id).token)
  } finally {
    await h.engine.stop()
    rmSync(dir,{recursive:true,force:true})
  }
})

it('uses the guest stored in an earlier PMS event when the live directory cannot apply that update', async () => {
  const dir = mkdtempSync(join(tmpdir(),'arbio-owner-evidence-'))
  const h = instance(dir)
  try {
    const apply = h.deps.directory.applyEvent
    h.deps.directory.applyEvent = event => {
      if (event.payload.type === 'reservation.upserted') throw new Error('Directory temporarily unavailable')
      apply(event)
    }
    await h.engine.start()
    const stay = h.book, replacement = h.deps.directory.listReservations().find(r => r.guestId !== stay.guestId)!.guestId
    const unit = h.deps.directory.getUnit(stay.unitId)!, id = h.deps.ids.next('case')
    const actor = {kind:'system',component:'channel-manager'} as const
    await h.engine.submit([
      {actor,payload:{type:'reservation.upserted',reservation:{...stay,guestId:replacement},source:'channel_manager'}},
      {actor,payload:{type:'case.opened',caseId:id,reservationId:stay.id,unitId:unit.id,buildingId:unit.buildingId,language:'de',channel:'web'}},
    ])
    expect(h.deps.directory.getReservation(stay.id)?.guestId).toBe(stay.guestId)
    expect(h.engine.world().cases[id]?.guestId).toBe(replacement)
    expect((await h.get(h.deps.security.tokens.issueGuestToken(stay.id).token,'/cases/'+id)).status).toBe(404)
  } finally {
    await h.engine.stop()
    rmSync(dir,{recursive:true,force:true})
  }
})
