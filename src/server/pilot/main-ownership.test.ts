import type { EventPayload, NewEvent } from '../../core/contracts/events'
import { opened, ticketCreated } from '../../core/state/fixtures'
import { createSqliteEventStore } from '../store/sqlite-event-store'
import { createPilotTicketBridge } from './ticket-bridge'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { asId, isoTime, type UnitId, type BuildingId, type CaseId, type ReservationId } from '../../core/contracts/ids'
import { createPilotApp } from './app'
import { createMainYield, mainCaseFact, mainCaseFor, mainSqliteOwnership, pilotTicketActor } from './main-ownership'
import { openPilotStore, type PilotStore } from './store'

test.each(['guest','desk','tick'] as const)('the first %s read yields to main, retains read-only guest history and permits only original-open retries', async firstRead => {
  const dir = mkdtempSync(join(tmpdir(), 'pilot-ownership-'))
  const store = openPilotStore(join(dir,'pilot.sqlite'))
  const mainFile = join(dir,'events.sqlite')
  const main = createSqliteEventStore({path:mainFile,ids:{next:()=>asId(randomUUID())}})
  const mainEvents = (events:NewEvent[])=>main.append(events,isoTime(new Date()))
  const lookup = mainSqliteOwnership(mainFile)
  let online = true
  const origin = 'http://127.0.0.1:8801'
  const { app, bridge, workload } = createPilotApp({ origin, store, mediaDir:join(dir,'media'), passcode:'pilot-ownership-test',
    mainOwnsReservation: id => (online ? lookup : mainSqliteOwnership(join(dir,'absent.sqlite')))(id) })
  const post = (path:string, data:unknown, headers:Record<string,string>={}) =>
    app.request(origin + path, {method:'POST',headers:{origin,'content-type':'application/json',...headers},body:JSON.stringify(data)})
  try {
    const login = await post('/api/pilot/login',{passcode:'pilot-ownership-test'},{'x-requested-with':'backoffice'})
    const staff = {cookie:login.headers.get('set-cookie')!.split(';')[0], 'x-requested-with':'backoffice'}
    const desk = await (await app.request(origin+'/api/pilot/desk',{headers:staff})).json() as {reservations:{id:string}[]}
    const reservationId=asId<ReservationId>(desk.reservations[0].id)
    expect(() => mainSqliteOwnership(mainFile, true)(reservationId)).toThrow('main_ownership_unavailable')
    const data={reservationId,language:'en'}, open=(id=randomUUID())=>post('/api/pilot/cases',data,{...staff,'idempotency-key':id})
    const first=asId<CaseId>(randomUUID())
    const actor={kind:'guest',reservationId} as const
    await mainEvents([{actor,payload:opened(first,{reservationId,language:'en',buildingId:asId('b'),unitId:asId('u')})}])
    expect((await open()).status).toBe(409)
    expect(Object.keys(store.engine.world().cases)).toHaveLength(0)
    await mainEvents([{actor,payload:{type:'case.resolved',caseId:first,confirmedBy:'guest'}}])
    online=false
    expect((await open()).status).toBe(503)
    online=true
    const key=randomUUID(), created=await open(key)
    expect(created.status).toBe(201)
    const {caseId,guestUrl}=await created.json() as {caseId:string;guestUrl:string}
    const token=new URL(guestUrl).pathname.split('/').at(-2)!
    const guest='/api/pilot/g/'+token+'/cases/'+caseId
    expect((await post(guest+'/call/turn',{key:randomUUID(),text:'The sheets and bed linen are dirty.'})).status).toBe(200)
    const {plan}=await (await app.request(origin+guest+'/pilot')).json() as {plan:{id:string;version:number}}
    expect((await post(guest+'/plan-confirm',{id:plan.id,version:plan.version})).status).toBe(200)
    expect(store.engine.eventsOfCase(asId<CaseId>(caseId)).find(e=>e.payload.type==='ticket.created')?.actor).toEqual(pilotTicketActor)
    const guestData = async () => {
      const response = await app.request(origin+guest+'/pilot')
      expect(response.status).toBe(200)
      return response.json() as Promise<{handedToMain:boolean; messages: {id:string;text:string}[]; mainCaseId?:string}>
    }
    const deskCases = async () => {
      const response = await app.request(origin+'/api/pilot/desk',{headers:staff})
      expect(response.status).toBe(200)
      return (await response.json() as {cases:{id:string;mainCaseId?:string}[]}).cases
    }
    const initial = await guestData()
    await mainEvents([{actor,payload:{type:'case.reopened',caseId:first,reason:'guest_reported_again'}}])
    if (firstRead==='guest') expect((await guestData()).handedToMain).toBe(true)
    if (firstRead==='desk') expect(await deskCases()).toContainEqual(expect.objectContaining({id:caseId,mainCaseId:first}))
    if (firstRead==='tick') await bridge.sync()
    expect(mainCaseFor(store.engine.world().cases[asId<CaseId>(caseId)])).toBe(first)
    expect((await open()).status).toBe(409)
    expect(((await (await open(key)).json()) as {caseId:string}).caseId).toBe(caseId)
    expect((await post(guest+'/call/turn',{key:randomUUID(),text:'I still need assistance.'})).status).toBe(409)
    await bridge.sync()
    await workload.refresh()
    await bridge.sync()
    const after = await guestData()
    expect(after).toMatchObject({handedToMain:true,messages:initial.messages})
    expect(after.mainCaseId).toBeUndefined()
    expect(JSON.stringify(after)).not.toContain(first)
    expect(await deskCases()).toContainEqual(expect.objectContaining({id:caseId,mainCaseId:first}))
    await mainEvents([{actor,payload:{type:'case.resolved',caseId:first,confirmedBy:'guest'}}])
    const detail=await app.request(origin+'/api/pilot/cases/'+caseId,{headers:staff})
    expect(detail.status).toBe(200)
    expect(await detail.json()).toMatchObject({id:caseId,mainCaseId:first})
    expect((await guestData()).handedToMain).toBe(true)
    const history=store.engine.eventsOfCase(asId<CaseId>(caseId))
    expect(history.some(e=>e.payload.type==='ticket.external_synced')).toBe(false)
    expect(history.filter(e=>e.payload.type==='question.asked')).toHaveLength(1)
    expect(history.filter(e=>e.payload.type==='ticket.closed')).toHaveLength(1)
    const q=history.find(e=>e.payload.type==='question.asked')?.payload
    if(q?.type!=='question.asked') throw Error('missing routing question')
    expect((await post('/api/pilot/workload/decisions',{kind:'decide',itemId:q.questionId,decision:'approve',
      expectedRevision:0,requestId:randomUUID()},staff)).status).toBe(200)
    expect(store.engine.world().questions[q.questionId].status).toBe('answered')
    expect((await guestData()).messages).toEqual(initial.messages)
  } finally {main.close(); store.close(); rmSync(dir,{recursive:true,force:true})}
})

test('live main SQLite ownership follows the reducer across resolution, return and a second open case', async () => {
  const dir = mkdtempSync(join(tmpdir(),'main-real-ledger-')), file = join(dir,'events.sqlite')
  const main = createSqliteEventStore({path:file,ids:{next:()=>asId(randomUUID())}})
  try {
    const lookup = mainSqliteOwnership(file), reservationId=asId<ReservationId>('main-stay'), first=asId<CaseId>('first'), second=asId<CaseId>('second')
    const append = (payload:EventPayload) => main.append([{actor:{kind:'system',component:'fixture'},payload}],isoTime(new Date()))
    await append(opened(first,{reservationId}))
    await append({type:'case.resolved',caseId:first,confirmedBy:'staff'})
    expect(lookup(reservationId)).toBe(false)
    await append({type:'case.returned_to_agent',caseId:first,staffId:asId('operator')})
    expect(lookup(reservationId)).toBe(first)
    await append(opened(second,{reservationId}))
    expect(lookup(reservationId)).toBe(second)
    await append({type:'case.resolved',caseId:second,confirmedBy:'staff'})
    expect(lookup(reservationId)).toBe(first)
  } finally {main.close();rmSync(dir,{recursive:true,force:true})}
})

async function approvedJob(s:PilotStore, stay:string) {
    const reservationId=asId<ReservationId>(stay), unitId=asId<UnitId>('unit'), buildingId=asId<BuildingId>('building')
    const caseId=await s.openCase({reservationId,unitId,buildingId,language:'en'}), ticketId=s.ids.next('ticket'), planId=s.ids.next('plan')
    const guest={kind:'guest',reservationId} as const
    await s.engine.submit([
      {actor:pilotTicketActor,payload:{type:'plan.proposed',caseId,planId,version:1,understanding:[],
        steps:[{id:'work',label:'Visit',kind:'dispatch',workRuleId:'maintenance'}],basedOnFacts:[],asks:[],findingMediaIds:[]}},
      {actor:guest,payload:{type:'plan.confirmed',caseId,planId,version:1,answers:{}}},
      {actor:pilotTicketActor,payload:ticketCreated(ticketId,[caseId],{scope:{level:'unit',unitId,buildingId},
        derivedFrom:{playbookId:'pilot_guest_plan',playbookVersion:1,workRuleId:planId}})},
    ])
  return {reservationId,caseId,ticketId}
}

test.each(['acknowledged','in-flight','lost-response','lost-before-local-close','lost-close'] as const)('yields an external %s job without dispatching again or notifying the guest', async mode => {
  const s = openPilotStore(':memory:')
  try {
    const {caseId,ticketId}=await approvedJob(s,'stay')
    const main=asId<CaseId>('main-case-42')
    let active=false
    const lost = mode==='lost-response' || mode==='lost-before-local-close'
    const connector = {name:'test',create:vi.fn(async()=>{
      if(mode==='in-flight') active=true
      if(lost) throw Error('delivery unknown')
      return {externalId:'ack-42'}
    }),update:vi.fn(async()=>{}),close:vi.fn(async()=>{})}
    const build = () => createPilotTicketBridge({store:s,directory:{listContractors:()=>[]},mode:'external',connector,mainOwnsReservation:()=>active ? main : false})
    const bridge=build()
    if(lost) await expect(bridge.sync()).rejects.toThrow()
    else await bridge.sync()
    if(mode==='lost-before-local-close') await s.engine.submit([
      {actor:{kind:'staff',staffId:asId('operator')},payload:{type:'ticket.closed',ticketId,reason:'staff_closed'}},
      {actor:{kind:'staff',staffId:asId('operator')},payload:{type:'case.resolved',caseId,confirmedBy:'staff'}},
    ])
    const guestMessageCount = () => s.engine.eventsOfCase(caseId).filter(e=>e.payload.type==='agent.message_sent').length
    const before = guestMessageCount()
    if(mode==='in-flight') expect(before).toBe(0)
    active=true
    if (mode==='lost-close') {
      connector.close.mockRejectedValueOnce(Error('partner acknowledged close but reply was lost'))
      await expect(bridge.sync()).rejects.toThrow()
    }
    await bridge.sync()
    expect(mainCaseFor(s.engine.world().cases[caseId])).toBe(main)
    active=false
    await build().sync()
    expect(connector.create).toHaveBeenCalledTimes(1)
    expect(connector.close).toHaveBeenCalledTimes(lost?0:mode==='lost-close'?2:1)
    if (mode==='lost-close') expect(connector.close.mock.calls[0]).toEqual(connector.close.mock.calls[1])
    if (!lost) expect(connector.close).toHaveBeenCalledWith('ack-42','superseded',expect.objectContaining({idempotencyKey:expect.any(String)}))
    expect(guestMessageCount()).toBe(before)
    expect(s.engine.world().tickets[ticketId].closedReason).toBe(mode==='lost-before-local-close'?'staff_closed':'superseded')
    expect(s.engine.eventsOfCase(caseId).filter(e=>e.payload.type==='question.asked')).toHaveLength(1)
    expect(await bridge.report({externalId:'ack-42',receiptId:'late',status:'done'})).toBe('unavailable')
  } finally {s.close()}
})

test('an unavailable ownership read holds that booking while an independent reservation can dispatch',async()=>{
  const store=openPilotStore(':memory:')
  try {
    const a=await approvedJob(store,'unavailable'), b=await approvedJob(store,'healthy')
    let online=false, sends=0
    const connector={name:'test',create:async()=>({externalId:'ext-'+ ++sends}),update:async()=>{},close:async()=>{}}
    const bridge=createPilotTicketBridge({store,directory:{listContractors:()=>[]},mode:'external',connector,
      mainOwnsReservation:id=>{if(id===a.reservationId && !online) throw Error('main lookup unavailable');return false}})
    await expect(bridge.sync()).rejects.toThrow()
    expect(store.engine.world().tickets[b.ticketId].externalId).toBeTruthy()
    expect(store.engine.world().tickets[a.ticketId].externalId).toBeUndefined()
    online=true
    await bridge.sync()
    expect(sends).toBe(2)
  }finally{store.close()}
})

test('only the routing system can establish a sticky main-case marker; ordinary facts cannot replace it',async()=>{
  const store=openPilotStore(':memory:')
  try {
    const {caseId,reservationId}=await approvedJob(store,'marker-stay')
    const mainId=asId<CaseId>('authentic-main-case')
    const write = (actor:NewEvent['actor'], value:string|null) => store.engine.submit([{actor,payload:{type:'facts.asserted',caseId,
      source:'lookup',assertions:[{key:mainCaseFact,value,provenance:'system',at:isoTime(store.clock.now())}]}}])
    for (const actor of [{kind:'guest',reservationId},{kind:'agent',component:'proactive'},{kind:'system',component:'another-worker'}] as const) {
      await write(actor,'spoofed-case').catch(()=>{})
      expect(mainCaseFor(store.engine.world().cases[caseId])).toBeUndefined()
    }
    await createMainYield(store,()=>mainId).refresh(caseId)
    expect(mainCaseFor(store.engine.world().cases[caseId])).toBe(mainId)
    await write({kind:'guest',reservationId},null).catch(()=>{})
    expect(mainCaseFor(store.engine.world().cases[caseId])).toBe(mainId)
    const links=store.engine.eventsOfCase(caseId).filter(e=>e.payload.type==='facts.asserted' && e.payload.assertions.some(a=>a.key===mainCaseFact))
    expect(links.map(e=>e.actor)).toEqual([pilotTicketActor])
    const count = store.engine.world().cases[caseId].transcript.length
    await store.engine.submit([{actor:{kind:'agent',component:'proactive'},payload:{type:'agent.message_sent',caseId,
      kind:'status',messageId:store.ids.next('message'),text:'Stale guest notification'}}]).catch(()=>{})
    expect(store.engine.world().cases[caseId].transcript).toHaveLength(count)
  }finally{store.close()}
})

test('a collective transfer gives just the other pilot guest one private update about their own job',async()=>{
  const store=openPilotStore(':memory:')
  try {
    const a=await approvedJob(store,'transferred'), b=await approvedJob(store,'other-guest')
    await store.engine.submit([{actor:pilotTicketActor,payload:{type:'ticket.merged',survivorTicketId:a.ticketId,mergedTicketIds:[b.ticketId],
      scope:{level:'building',buildingId:asId('building')},reason:'collective work'}}])
    const main=asId<CaseId>('confidential-main-case'), guard=createMainYield(store,id=>id===a.reservationId?main:false)
    await guard.refresh(a.caseId)
    await guard.refresh()
    const texts=(id:CaseId)=>store.engine.eventsOfCase(id).flatMap(e=>e.payload.type==='agent.message_sent'?[e.payload.text]:[])
    expect(texts(a.caseId)).toEqual([])
    expect(texts(b.caseId)).toHaveLength(1)
    expect(texts(b.caseId)[0]).toContain('next step')
    for(const privateId of [main,a.caseId,a.reservationId]) expect(texts(b.caseId)[0]).not.toContain(privateId)
    expect(mainCaseFor(store.engine.world().cases[b.caseId])).toBeUndefined()
  }finally{store.close()}
})

test.each([false,true])('stored views survive an ownership outage and sensitive actions stay closed (integrated=%s)',async integrated=>{
  const dir=mkdtempSync(join(tmpdir(),'pilot-read-outage-')), store=openPilotStore(':memory:'), origin='http://127.0.0.1:8801', mainOrigin='https://ops.example.test'
  const main=asId<CaseId>('main/follow-up')
  let owner:CaseId|false=false, online=true
  const {app}=createPilotApp({store,origin,shareBaseUrl:integrated?mainOrigin:undefined,mediaDir:join(dir,'media'),passcode:'outage-test-staff',
    mainOwnsReservation:()=>{if(!online) throw new Error('unavailable');return owner}})
  const post=(path:string,body:unknown={},headers:Record<string,string>={})=>app.request(origin+path,{method:'POST',headers:{origin,'content-type':'application/json',...headers},body:JSON.stringify(body)})
  try{
    const login=await post('/api/pilot/login',{passcode:'outage-test-staff'},{'x-requested-with':'backoffice'})
    const staff={cookie:login.headers.get('set-cookie')!.split(';')[0],'x-requested-with':'backoffice'}
    const getStaff=(path:string)=>app.request(origin+path,{headers:staff})
    const desk=await (await getStaff('/api/pilot/desk')).json() as {reservations:{id:string}[]}
    const invitation=await (await post('/api/pilot/cases',{reservationId:desk.reservations[0].id,language:'en'},staff)).json() as {caseId:string;guestUrl:string}
    const c='/api/pilot/cases/'+invitation.caseId
    const guest='/api/pilot/g/'+new URL(invitation.guestUrl).pathname.split('/').at(-2)+'/cases/'+invitation.caseId
    expect((await post(guest+'/call/turn',{key:randomUUID(),text:'The sheets and bed linen are dirty.'})).status).toBe(200)
    const mediaId = store.ids.next('media')
    const caseId = asId<CaseId>(invitation.caseId)
    await store.transact(world => [{actor:{kind:'guest',reservationId:world.cases[caseId].reservationId},
      payload:{type:'guest.media_received',caseId,mediaId,kind:'photo',origin:'guest',mime:'image/jpeg',
        bytes:100,sha256:'0'.repeat(64),capturedLive:false}}])
    const before=await (await app.request(origin+guest+'/pilot')).json() as {messages:unknown[];plan?:unknown;attachments:{id:string}[]}
    expect(before.attachments.map(a=>a.id)).toEqual([mediaId])
    expect(before.plan).toBeTruthy()
    const beforeSeq=store.engine.world().seq
    online=false
    const deskOffline=await getStaff('/api/pilot/desk'),status=await app.request(origin+guest+'/pilot'),detail=await getStaff(c),work=await getStaff('/api/pilot/workload')
    for(const response of [deskOffline,status,detail,work]) expect(response.status).toBe(200)
    expect(await deskOffline.json()).toMatchObject({ownershipUnavailable:true,cases:[{id:invitation.caseId}]})
    expect(await detail.json()).toMatchObject({ownershipUnavailable:true,jobs:[],transcript:expect.any(Array)})
    const dto=await status.json() as {plan?:unknown}
    expect(dto).toMatchObject({ownershipUnavailable:true,tasks:[],attachments:[],speechAvailable:false,entryConsents:[],appointments:[],canConfirmResolution:false,messages:before.messages})
    expect(dto.plan).toBeUndefined()
    expect(await work.json()).toMatchObject({ownershipUnavailable:true})
    expect((await post(guest+'/call/turn',{key:randomUUID(),text:'New message'})).status).toBe(503)
    expect((await post(c+'/invite',{},staff)).status).toBe(503)
    expect((await getStaff(c+'/entry-demo')).status).toBe(503)
    expect((await getStaff(c+'/media/secret')).status).toBe(503)
    expect((await getStaff('/api/staff/cases/'+invitation.caseId+'/call/state')).status).toBe(503)
    expect((await post(c+'/jobs/some-job/technician-link',{},staff)).status).toBe(503)
    expect(store.engine.world().seq).toBe(beforeSeq)
    online=true
    expect((await (await app.request(origin+guest+'/pilot')).json() as {plan?:unknown}).plan).toBeTruthy()
    owner=main
    const archived=await (await getStaff(c)).json() as {mainCaseId:string;mainCaseUrl?:string}
    expect(await (await app.request(origin+guest+'/pilot')).json()).toMatchObject({handedToMain:true,attachments:[],tasks:[],speechAvailable:false})
    expect(archived.mainCaseId).toBe(main)
    expect(archived.mainCaseUrl).toBe(integrated ? mainOrigin+'/staff/case/main%2Ffollow-up' : undefined)
  }finally{store.close();rmSync(dir,{recursive:true,force:true})}
})

test('global SQLite outages use one failed probe across bookings until the short retry delay elapses',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'pilot-global-failure-')), file=join(dir,'events.sqlite')
  const get=mainSqliteOwnership(file), r=asId<ReservationId>('stay')
  const now=Date.now(), clock=vi.spyOn(Date,'now').mockReturnValue(now)
  let main:ReturnType<typeof createSqliteEventStore>|undefined
  try{
    expect(()=>get(r)).toThrow('main_ownership_unavailable')
    main=createSqliteEventStore({path:file,ids:{next:()=>asId(randomUUID())}})
    expect(()=>get(asId('another'))).toThrow('main_ownership_unavailable')
    clock.mockReturnValue(now+1100)
    expect(get(r)).toBe(false)
  }finally{clock.mockRestore();main?.close();rmSync(dir,{recursive:true,force:true})}
})


test.each(['ownership lookup', 'case operation'] as const)('withholds the guest case view when access ends during the %s', async stage => {
  const dir = mkdtempSync(join(tmpdir(), 'pilot-guest-view-')), store = openPilotStore(':memory:')
  const origin = 'http://127.0.0.1:8801'
  try {
    const { app, mainYield, reference } = createPilotApp({store, origin, mediaDir:dir, passcode:randomUUID()})
    const { id: reservationId, unitId } = reference.reservations[0]
    const { buildingId } = reference.units.find(unit => unit.id === unitId)!
    const caseId = await store.openCase({reservationId, unitId, buildingId, language:'en'})
    const {token} = store.tokens.issueGuestToken(reservationId)
    const base = origin + '/api/pilot/g/' + token + '/cases/' + caseId + '/pilot'
    let response: Response
    if (stage === 'ownership lookup') {
      const refresh = mainYield.refresh.bind(mainYield)
      vi.spyOn(mainYield, 'refresh').mockImplementationOnce(async (...args) => {
        await refresh(...args)
        store.tokens.revokeGuestToken(token)
      })
      response = await app.request(base)
    } else {
      const transact = store.transact.bind(store)
      vi.spyOn(store, 'transact').mockImplementationOnce(async (...args) => {
        const result = await transact(...args)
        store.tokens.revokeGuestToken(token)
        return result
      })
      response = await app.request(base + '/resume', {method:'POST', headers:{origin}})
    }
    expect(response.status).toBe(401)
    expect(response.headers.get('cache-control')).toContain('no-store')
    expect(await response.text()).toBe('')
  } finally { store.close(); rmSync(dir, {recursive:true, force:true}) }
})

test('a resolved Pilot follow-up defers to the main repair for the original guest, unit and category', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'main-checkout-owner-')), file = join(dir, 'events.sqlite')
  const main = createSqliteEventStore({ path: file, ids: { next: () => asId(randomUUID()) } })
  const opening = opened(undefined, { guestId: asId('original') })
  const { caseId, reservationId, unitId } = opening
  const issue = { unitId, guestId: opening.guestId, category: 'wifi' } as const
  try {
    const payloads: EventPayload[] = [opening, { type: 'case.classified', caseId, category:'wifi', playbookId:'wifi',
      confidence:1, model:{provider:'test',model:'test'} }, { type:'case.resolved', caseId, confirmedBy:'guest' }]
    await main.append(payloads.map(payload => ({ actor:{kind:'system',component:'test'},payload })),isoTime(new Date()))
    const lookup = mainSqliteOwnership(file)
    expect(lookup(reservationId)).toBe(false)
    expect(lookup(reservationId, issue)).toBe(caseId)
    expect(lookup(reservationId, { ...issue, guestId: asId('another-guest') })).toBe(false)
    expect(lookup(reservationId, { ...issue, category: 'heating' })).toBe(caseId)
    expect(lookup(reservationId, { ...issue, unitId: asId('different-unit') })).toBe(false)
    const legacy = opened(asId('legacy-case'), { reservationId: asId('legacy-stay'), unitId })
    const history: EventPayload[] = [legacy,
      { type:'case.classified', caseId:legacy.caseId, category:'wifi', playbookId:'wifi', confidence:1, model:{provider:'test',model:'test'} },
      { type:'case.resolved', caseId:legacy.caseId, confirmedBy:'staff' }]
    await main.append(history.map(payload => ({ actor:{kind:'system',component:'test'},payload })),isoTime(new Date()))
    expect(lookup(legacy.reservationId, issue)).toBe(false)
    expect(lookup(legacy.reservationId, issue, () => opening.guestId ?? undefined)).toBe(legacy.caseId)
  } finally {
    main.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test.each(['scheduled','awaiting_response','awaiting_rating','callback_offered','callback_requested','complete'] as const)(
  'only unfinished checkout outreach yields a closed Pilot case to a resolved main case (%s)', async phase => {
    const pilot = openPilotStore(':memory:')
    try {
      const reservationId = asId<ReservationId>('checkout-stay')
      const id = await pilot.openCase({ reservationId, unitId: asId('unit'), buildingId:asId('building'), language:'en' })
      await pilot.engine.submit([
        { actor:pilotTicketActor, payload:{type:'case.classified', caseId:id, playbookId:'wifi', category:'wifi',
          confidence:1, model:{provider:'test',model:'test'}} },
        { actor:pilotTicketActor, payload:{type:'case.resolved', caseId:id, confirmedBy:'staff'} },
      ])
      if (phase !== 'scheduled') await pilot.engine.submit([{ actor:pilotTicketActor, payload:{type:'agent.message_sent',
        caseId:id, kind:'info', messageId:pilot.ids.next('message'), text:'Fixture follow-up', serviceFollowUp:{phase} } }])
      const mainId = asId<CaseId>('main-case')
      await createMainYield(pilot, (_id, closed) => closed ? mainId : false).refresh()
      await pilot.tickServiceRecovery()
      const c = pilot.engine.world().cases[id]
      expect(mainCaseFor(c)).toBe(['complete','callback_requested'].includes(phase) ? undefined : mainId)
    } finally { pilot.close() }
  })

test('checkout matching never supersedes ongoing Pilot work with a closed main repair', async () => {
  const pilot = openPilotStore(':memory:')
  try {
    const {caseId, ticketId} = await approvedJob(pilot, 'occupied-repair')
    await pilot.engine.submit([
      { actor:pilotTicketActor, payload:{type:'case.classified', caseId, category:'wifi', playbookId:'wifi',
        confidence:1, model:{provider:'test',model:'test'}} },
      { actor:pilotTicketActor, payload:{type:'case.resolved', caseId, confirmedBy:'guest'} },
    ])
    const lookup: import('./main-ownership').MainCaseOwnership = (_id, closed) => closed ? asId('closed-main') : false
    await createMainYield(pilot, lookup).refresh()
    expect(mainCaseFor(pilot.engine.world().cases[caseId])).toBeUndefined()
    expect(pilot.engine.world().tickets[ticketId].status).not.toBe('closed')
  } finally { pilot.close() }
})
