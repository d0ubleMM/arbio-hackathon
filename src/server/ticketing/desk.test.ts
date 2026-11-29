import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { CaseId, Reservation, TicketId } from '@core/contracts'
import { decisionApi } from '@core/decision'
import { knowledgeApi } from '@core/knowledge'
import { proactiveApi } from '@core/proactive'
import { reconcilerApi } from '@core/reconciler'
import { signalsApi } from '@core/signals'
import { visibilityApi } from '@core/visibility'
import { deskRevision } from '@core/ticket-desk'
import { createEngine, createIdGenerator } from '../engine'
import { fakeCore, testDeps } from '../engine/test-support'
import { createApp } from '../http/app'
import { createHarness, json } from '../http/test-support'
import { selectAdapters } from '../http/wiring/adapters'
import { createSqliteEventStore } from '../store'

const base = '/api/staff/ticket-desk'
const disposers: Array<() => Promise<void> | void> = []
afterEach(async () => { while (disposers.length) await disposers.pop()!() })

async function service(path?: string) {
  const dir = path ?? mkdtempSync(join(tmpdir(),'arbio-desk-'))
  if (!path) disposers.push(() => rmSync(dir,{recursive:true,force:true}))
  const http = createHarness({demo:false,env:{DATA_DIR:dir}})
  const ids = createIdGenerator()
  const core = {...fakeCore(),decision:decisionApi,knowledge:knowledgeApi,reconciler:reconcilerApi,
    signals:signalsApi,visibility:visibilityApi,proactive:proactiveApi}
  const store = createSqliteEventStore({path:join(dir,'events.sqlite'),ids})
  const {deps} = testDeps({core,store})
  Object.assign(deps,{ids})
  const adapters = selectAdapters(http.deps.config,{clock:deps.clock,logger:deps.logger},{ticketDesk:true})
  deps.channels.contractor = adapters.contractor
  delete deps.sinks.tickets
  const engine = createEngine(deps)
  await engine.start()
  disposers.push(() => engine.stop())
  const app = createApp({...http.deps,ids,engine,directory:deps.directory,clock:deps.clock,
    core:{visibility:core.visibility,knowledge:core.knowledge},redactor:deps.security.redactor,
    contractorChannel:adapters.contractor})
  const headers = {cookie:await http.staffCookie(),'x-requested-with':'backoffice'}
  const send = (path:string,body:unknown) => app.fetch(json('POST',path,body,headers))
  const get = (path:string) => app.fetch(json('GET',path,undefined,headers))
  const stays = deps.directory.listReservations().filter(r => r.status === 'in_house' || r.status === 'upcoming')
  const book = stays.find(r => r.status === 'in_house' && Date.parse(r.checkOut) > +deps.clock.now())!
  const open = (r:Reservation = book) => engine.openCase({channel:'web',reservationId:r.id,language:'en'})
  const create = (cs:CaseId, extra:Record<string,unknown> = {}) => ({caseId:cs,requestId:randomUUID(),purpose:'service',team:'central_ops',
    priority:'normal',scope:'reservation',needsAccess:false,title:'Review the reservation',brief:'Check the current service arrangement.',...extra})
  async function save(input:ReturnType<typeof create>):Promise<TicketId> {
    const response = await send(base,input)
    expect(response.status).toBe(200)
    return (await response.json() as {ticketId:TicketId}).ticketId
  }
  const revision = (id:TicketId) => deskRevision(engine.world(),engine.world().tickets[id]!)
  const edit = (id:TicketId,action:Record<string,unknown>,note='Internal service desk note') => ({
    requestId:randomUUID(),revision:revision(id),note,action})
  const update = (id:TicketId,input:ReturnType<typeof edit>) => send(base+'/'+id+'/actions',input)
  const message = (caseId:CaseId,text:string) => engine.submit([{actor:{kind:'guest',reservationId:engine.world().cases[caseId]!.reservationId},
    payload:{type:'guest.message_received',caseId,messageId:ids.next('message'),text,via:'chat',mediaIds:[]}}])
  return {app,store,headers,dir,engine,deps,book,stays,open,create,save,revision,edit,update,send,get,message}
}

it('commits concurrent creates and edits exactly once, rejects stale drafts and replays exact receipts after process restart',async () => {
  const h = await service(), cs = await h.open()
  const input = h.create(cs)
  const responses = await Promise.all([h.send(base,input),h.send(base,input)])
  expect(responses.map(r => r.status)).toEqual([200,200])
  const [left,right] = await Promise.all(responses.map(r => r.json() as Promise<{ticketId:TicketId}>))
  const id = left!.ticketId
  expect(right!.ticketId).toBe(id)
  expect((await h.send(base,{...input,brief:'Different work'})).status).toBe(409)
  expect(h.engine.eventsOfCase(cs).filter(e => e.payload.type === 'ticket.created' && e.payload.ticketId === id)).toHaveLength(1)
  const note = h.edit(id,{kind:'note'},'Keep the room available')
  const stale = h.edit(id,{kind:'close'})
  expect((await Promise.all([h.update(id,note),h.update(id,note)])).map(r=>r.status)).toEqual([200,200])
  expect((await h.update(id,{...note,note:'Contradictory instructions'})).status).toBe(409)
  expect((await h.update(id,stale)).status).toBe(409)
  const priority = h.edit(id,{kind:'priority',priority:'high'}), transfer = h.edit(id,{kind:'transfer',team:'finance'})
  expect((await Promise.all([h.update(id,priority),h.update(id,transfer)])).map(r=>r.status).sort()).toEqual([200,409])
  expect((await h.update(id,h.edit(id,{kind:'transfer',team:'guest_comms'}))).status).toBe(200)
  expect((await h.update(id,h.edit(id,{kind:'priority',priority:'low'}))).status).toBe(200)
  await h.engine.tick()
  expect(h.engine.world().tickets[id]).toMatchObject({team:'guest_comms',priority:'low',deskPriority:'low',deskProgress:'queued'})
  const close = h.edit(id,{kind:'close'})
  expect((await h.update(id,close)).status).toBe(200)
  const archive = await (await h.get(base)).json() as {archive:{ticketId:string;revision:number}[]}
  expect(archive.archive.find(t => t.ticketId === id)?.revision).toBe(h.revision(id))
  const closed = await (await h.get(base+'/'+id)).json() as {ticket:{status:string;revision:number}}
  expect(closed.ticket).toMatchObject({status:'closed',revision:h.revision(id)})
  await h.engine.stop()
  const restarted = await service(h.dir)
  expect((await restarted.send(base,input)).status).toBe(200)
  expect((await restarted.update(id,note)).status).toBe(200)
  expect((await restarted.update(id,close)).status).toBe(200)
  expect(restarted.engine.eventsOfCase(cs).filter(e => e.payload.type === 'ticket.updated' && e.payload.reason === note.note)).toHaveLength(1)
  expect(restarted.engine.eventsOfCase(cs).filter(e => e.payload.type === 'ticket.closed' && e.payload.ticketId === id)).toHaveLength(1)
  expect((await restarted.update(id,restarted.edit(id,{kind:'reopen'}))).status).toBe(200)
  expect((await (await restarted.get(base)).json() as {archive:{ticketId:string}[]}).archive.some(t => t.ticketId === id)).toBe(false)
})

it('permits multi-reservation building incidents only inside that building and returns only linkable cases to the editor',async () => {
  const h = await service(), origin = await h.open()
  const building = (r:Reservation) => h.deps.directory.getUnit(r.unitId)!.buildingId
  const next = h.stays.find(r => r.id !== h.book.id && building(r) === building(h.book))!
  const away = h.stays.find(r => building(r) !== building(h.book))!
  const same = await h.open(next), other = await h.open(away)
  const single = await h.save(h.create(origin))
  expect((await h.update(single,h.edit(single,{kind:'link',caseId:same}))).status).toBe(409)
  const shared = await h.save(h.create(origin,{scope:'building'}))
  const metadata = await (await h.get(base+'/'+shared)).json() as {linkableCaseIds:string[]}
  expect(metadata.linkableCaseIds).toContain(same)
  expect(metadata.linkableCaseIds).not.toContain(other)
  expect((await h.update(shared,h.edit(shared,{kind:'link',caseId:other}))).status).toBe(409)
  const link = h.edit(shared,{kind:'link',caseId:same})
  expect((await Promise.all([h.update(shared,link),h.update(shared,link)])).map(r => r.status)).toEqual([200,200])
  expect(h.engine.world().tickets[shared]?.caseIds).toEqual([origin,same])
})

it('rejects unsolicited or wrongly scoped money work and closes the review if the booked guest withdraws the request',async () => {
  const h = await service(), cs = await h.open()
  const work = {purpose:'refund_review',team:'guest_experience'}
  await h.message(cs,'The room is cold.')
  expect((await h.send(base,h.create(cs,work))).status).toBe(409)
  expect((await h.send(base,h.create(cs,{team:'finance',title:'Reimburse the guest'}))).status).toBe(409)
  await h.message(cs,'I would like a refund for my stay.')
  for (const bad of [{scope:'building'},{scope:'unit'},{needsAccess:true},{team:'maintenance'}])
    expect((await h.send(base,h.create(cs,{...work,...bad}))).status).toBe(409)
  const id = await h.save(h.create(cs,work))
  expect((await h.update(id,h.edit(id,{kind:'transfer',team:'cleaning'}))).status).toBe(409)
  const another = await h.open(h.stays.find(r => r.id !== h.book.id)!)
  await h.message(another,'Please refund my booking.')
  expect((await h.update(id,h.edit(id,{kind:'link',caseId:another}))).status).toBe(409)
  expect((await h.update(id,h.edit(id,{kind:'transfer',team:'finance'}))).status).toBe(200)
  await h.message(cs,'I no longer want a refund, thank you.')
  expect(h.engine.world().tickets[id]).toMatchObject({status:'closed',closedReason:'no_longer_needed',caseIds:[cs]})
  expect((await h.update(id,h.edit(id,{kind:'reopen'}))).status).toBe(409)
})

it('enforces the linked stay at crew booking and delivers a cancelled visit to both the crew page and the guest conversation once',async () => {
  const h = await service(), cs = await h.open()
  const id = await h.save(h.create(cs,{title:'Inspect window seal',team:'maintenance',needsAccess:true}))
  // The job has been taken on; scheduling below uses the assigned contractor session.
  const partner = h.deps.directory.listContractors({team:'maintenance',buildingId:h.engine.world().cases[cs]!.buildingId})[0]!
  await h.engine.submit([{actor:{kind:'contractor',contractorId:partner.id},payload:{type:'ticket.accepted',ticketId:id,contractorId:partner.id}}])
  const invitation = await (await h.send('/api/staff/crew/'+partner.id+'/invite',{})).json()
  const login = await h.app.fetch(json('POST','/api/crew/login',invitation,{'x-requested-with':'crew'}))
  expect(login.status).toBe(200)
  const crew = {cookie:login.headers.get('set-cookie')!.split(';')[0]!, 'x-requested-with':'crew'}
  const schedule = (from:number,to:number) => ({requestId:randomUUID(),action:{kind:'schedule',window:{from:new Date(from).toISOString(),to:new Date(to).toISOString()}}})
  const book = (body:unknown) => h.app.fetch(json('POST','/api/crew/jobs/'+id+'/actions',body,crew))
  const now = +h.deps.clock.now(), end = Date.parse(h.book.checkOut)
  expect((await book(schedule(end+60_000,end+120_000))).status).toBe(409)
  expect((await book(schedule(now-3_600_000,now+60_000))).status).toBe(409)
  const valid = schedule(now+60_000,now+120_000)
  expect((await book(valid)).status).toBe(200)
  expect(h.engine.world().tickets[id]?.window).toEqual(valid.action.window)
  const close = h.edit(id,{kind:'close'},'Internal scheduling note only')
  expect((await h.update(id,close)).status).toBe(200)
  expect((await h.update(id,close)).status).toBe(200)
  const list = await (await h.app.fetch(json('GET','/api/crew/jobs',undefined,crew))).json() as {jobs:{id:string}[];notices:{text:string}[]}
  expect(list.jobs.some(t => t.id === id)).toBe(false)
  expect(list.notices.filter(n => /closed this job/.test(n.text))).toHaveLength(1)
  const guest = h.engine.world().cases[cs]!.transcript.map(m => m.text)
  expect(guest.filter(x => /visit to your apartment has been cancelled/.test(x))).toHaveLength(1)
  expect(guest).not.toContain(close.note)
  expect((await h.update(id,h.edit(id,{kind:'reopen'}))).status).toBe(200)
  expect(h.engine.world().tickets[id]?.window).toBeUndefined()
  expect(h.engine.world().tickets[id]?.acceptedAt).toBeUndefined()
  expect(h.engine.world().tickets[id]?.status).not.toBe('scheduled')
})

it('keeps the transferred ticket through a rule escalation and restores its manual urgency when the emergency ends',async () => {
  const {s01,S01_FACTS,assertFacts} = await import('@core/reconciler/test-support')
  const {log,deps,caseId} = s01({facts:{...S01_FACTS,'household.small_child':false,'heating.room_temperature_c':18}})
  const reconcile = () => log.addAll(reconcilerApi.reconcile(log.world,deps))
  reconcile()
  const job = Object.values(log.world.tickets).find(t => t.derivedFrom.workRuleId === 'repair_boiler')!
  log.add({type:'ticket.updated',ticketId:job.id,changes:{priority:'normal',team:'local_ops',deskProgress:'queued'},
    reason:'Property management coordinates the visit',deskRequest:{id:randomUUID(),signature:'recorded'}})
  assertFacts(log,caseId,{'household.small_child':true},'guest_confirmed')
  reconcile()
  expect(log.world.tickets[job.id]).toMatchObject({team:'local_ops',priority:'emergency',deskPriority:'normal'})
  expect(Object.values(log.world.tickets).filter(t => /repair_boiler/.test(t.derivedFrom.workRuleId))).toHaveLength(1)
  assertFacts(log,caseId,{'household.small_child':false},'guest_confirmed')
  reconcile()
  expect(log.world.tickets[job.id]).toMatchObject({team:'local_ops',priority:'normal'})
  assertFacts(log,caseId,{'household.small_child':true},'guest_confirmed')
  reconcile()
  log.add({type:'ticket.closed',ticketId:job.id,reason:'staff_closed',handledContacts:[{caseId,count:log.world.cases[caseId]!.guestContactCount}]})
  reconcile()
  expect(Object.values(log.world.tickets).filter(t => /repair_boiler/.test(t.derivedFrom.workRuleId))).toHaveLength(1)
})

it('marks only the native after-hours cost question for tariff selection in the staff view',async () => {
  const {s01} = await import('@core/reconciler/test-support')
  const {questionCard} = await import('@core/visibility/staff-rows')
  const {log,deps} = s01()
  log.addAll(reconcilerApi.reconcile(log.world,{...deps,knowledge:knowledgeApi}))
  const approval = Object.values(log.world.questions).find(q => q.subject.kind === 'contractor_cost' && q.amount)!
  expect(questionCard(log.world,approval,deps.directory,deps.clock.now().getTime())).toMatchObject({afterHoursCallOut:true,amount:approval.amount,options:approval.options})
  expect(questionCard(log.world,{...approval,bundleKey:'estimate'},deps.directory,deps.clock.now().getTime()).afterHoursCallOut).toBeUndefined()
})
