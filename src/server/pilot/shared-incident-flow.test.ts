import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { asId, isoTime, type BuildingId, type ReservationId, type StaffId, type UnitId } from '../../core/contracts/ids'
import type { ExternalTicket } from '../../core/contracts/ports'
import { createDirectory } from '../directory'
import { createRedactor, createSecretResolver } from '../security'
import { createPilotCases } from './cases'
import { createPilotIntelligence } from './intelligence'
import { loadPilotReference } from './reference'
import { openPilotStore, type PilotStore } from './store'
import { createPilotTicketBridge } from './ticket-bridge'
import { createWorkloadOperations } from './workload-operations'

const cleanup: (()=>void)[]=[]
afterEach(()=>{while(cleanup.length) cleanup.pop()!()})
const buildingId=asId<BuildingId>('building-for-test'), staffId=asId<StaffId>('staff')
const staff={kind:'staff',staffId} as const
function fixture() {
  const dir=mkdtempSync(join(tmpdir(),'shared-repair-')), path=join(dir,'test.db')
  cleanup.push(()=>rmSync(dir,{recursive:true,force:true}))
  let n=0
  const clock={now:()=>new Date(Date.parse('2026-11-28T12:00:00Z')+n*1000)}
  const connect=()=>{const s=openPilotStore(path,{clock});cleanup.push(s.close);return s}
  const {reference}=loadPilotReference(), directory=createDirectory(reference)
  const redactor=createRedactor({directory,secrets:createSecretResolver(reference.secrets)})
  const service=(s:PilotStore)=>createPilotCases(s,directory,redactor,createPilotIntelligence({directory,redactor,logger:{info(){},warn(){},error(){}}}))
  const create=vi.fn(async (_card:ExternalTicket,_key:{idempotencyKey:string})=>({externalId:'CENTRAL-1'}))
  const update=vi.fn(async (_id:string,_patch:unknown,_key:{idempotencyKey:string})=>{})
  const close=vi.fn(async (_id:string,_reason:string,_key:{idempotencyKey:string})=>{})
  const connector={name:'test',create,update,close}
  const bridge=(s:PilotStore)=>createPilotTicketBridge({store:s,directory,mode:'external',connector})
  async function authorize(s:PilotStore, approve=true) {
    const id=++n, unitId=asId<UnitId>('private-unit-'+id), reservationId=asId<ReservationId>('private-reservation-'+id)
    const caseId=await s.openCase({buildingId,unitId,reservationId,language:'en'})
    const marker='private suitcase '+id
    const guest={kind:'guest',reservationId} as const
    await s.engine.submit([{actor:staff,payload:{type:'facts.asserted',caseId,source:'staff_answer',assertions:[
      {key:'hot_water.scope',value:'building',provenance:'staff_stated',at:isoTime(s.clock.now())}]}}])
    await service(s).engine.submit([{actor:guest,payload:{type:'guest.message_received',caseId,messageId:s.ids.next('message'),mediaIds:[],via:'chat',
      text:'No hot water throughout the apartment. I already checked all the fixtures. '+marker}}])
    const plan=s.engine.world().cases[caseId].plan
    if (!plan) throw Error('Expected a guest-confirmable work plan')
    if(approve) await service(s).confirmPlan(caseId,reservationId,plan.planId,plan.version)
    return {caseId,reservationId,unitId,marker,ticketId:s.engine.world().cases[caseId].ticketIds[0]}
  }
  return {connect,service,connector,bridge,authorize,merge:(s:PilotStore)=>createWorkloadOperations(s,{directory}).syncIncidents()}
}

it('creates one authorized building job after three separate guest approvals, retries identically, and keeps guest answers independent',async()=>{
  const f=fixture()
  let store=f.connect(), bridge=f.bridge(store)
  const guests=[await f.authorize(store),await f.authorize(store),await f.authorize(store)]
  expect(new Set(guests.map(g=>store.engine.world().tickets[g.ticketId].derivedFrom.workRuleId)).size).toBe(3)
  expect(guests.every(g=>!store.engine.world().tickets[g.ticketId].needsAccess)).toBe(true)
  await f.merge(store)
  const canonical=Object.values(store.engine.world().tickets).find(t=>t.caseIds.length===3)!
  expect(canonical.scope.level).toBe('building')
  f.connector.create.mockRejectedValueOnce(new Error('Lost acknowledgement'))
  await expect(bridge.sync()).rejects.toThrow('retry')
  store.close();store=f.connect();bridge=f.bridge(store)
  await Promise.all([bridge.sync(),bridge.sync()])
  expect(f.connector.create).toHaveBeenCalledTimes(2)
  expect(f.connector.create.mock.calls[0]).toEqual(f.connector.create.mock.calls[1])
  const [card]=f.connector.create.mock.calls[0]
  expect(card).toMatchObject({scopeLabel:'building',title:expect.stringContaining('building hot water')})
  expect(card).not.toHaveProperty('unitId')
  expect(JSON.stringify(card)).not.toMatch(/private|case_|media_|reservation|consented/)
  expect(Object.values(store.engine.world().tickets).filter(t=>t.externalId)).toHaveLength(1)
  const done=(id:string)=>bridge.report({externalId:'CENTRAL-1',status:'done',receiptId:id})
  expect(await done('first-fix')).toBe('applied')
  expect(await done('first-fix')).toBe('duplicate')
  const cases=f.service(store)
  for(const g of guests) {
    const w=store.engine.world(), c=w.cases[g.caseId]
    expect(cases.canConfirm(c,w)).toBe(true)
    expect(c.transcript.at(-1)?.text).toContain('resolved for you')
    expect(c.transcript.some(m=>guests.some(other=>other.caseId!==g.caseId&&m.text.includes(other.marker)))).toBe(false)
  }
  const [a,b,c]=guests
  await cases.resolution(a.caseId,a.reservationId,true)
  expect(store.engine.world().tickets[canonical.id].status).toBe('done_unconfirmed')
  await cases.resolution(b.caseId,b.reservationId,false)
  expect(store.engine.world().tickets[canonical.id].status).toBe('open')
  expect(cases.canConfirm(store.engine.world().cases[c.caseId],store.engine.world())).toBe(true)
  await cases.resolution(c.caseId,c.reservationId,true)
  expect(store.engine.world().tickets[canonical.id].status).toBe('open')
  await bridge.sync()
  expect(f.connector.close).not.toHaveBeenCalled()
  const before=store.engine.world().cases[c.caseId].transcript.length
  await store.engine.submit([{actor:staff,payload:{type:'case.returned_to_agent',caseId:b.caseId,staffId}}])
  expect(await done('second-fix')).toBe('applied')
  expect(store.engine.world().cases[c.caseId].transcript.length).toBe(before)
  await cases.resolution(b.caseId,b.reservationId,true)
  await bridge.sync()
  expect(f.connector.close).toHaveBeenCalledExactlyOnceWith('CENTRAL-1','guest_confirmed',expect.anything())
  expect(guests.every(g=>store.engine.world().cases[g.caseId].status==='resolved')).toBe(true)
})

it('upgrades a previously submitted survivor and rejects a foreign linked case that has no source approval',async()=>{
  const f=fixture(),store=f.connect(),bridge=f.bridge(store)
  const first=await f.authorize(store)
  await bridge.sync()
  await f.authorize(store);await f.authorize(store);await f.merge(store)
  expect(store.engine.world().tickets[first.ticketId].scope.level).toBe('building')
  await bridge.sync()
  expect(f.connector.create).toHaveBeenCalledOnce()
  expect(f.connector.update.mock.calls.some(([,patch])=>JSON.stringify(patch).includes('"unitId":null'))).toBe(true)
  const patches=f.connector.update.mock.calls.length
  await bridge.sync()
  expect(f.connector.update.mock.calls).toHaveLength(patches)
  const unapproved=await f.authorize(store,false)
  await store.engine.submit([{actor:staff,payload:{type:'ticket.case_linked',ticketId:first.ticketId,caseId:unapproved.caseId}}])
  const seq=store.engine.world().seq
  expect(await bridge.report({externalId:'CENTRAL-1',receiptId:'wrong-group',status:'done'})).toBe('unavailable')
  expect(store.engine.world().seq).toBe(seq)
  await bridge.sync()
  expect(f.connector.update.mock.calls).toHaveLength(patches)
})
