import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect,it } from 'vitest'
import { asId, type Contractor, type EffectId, type OutboundRequested, type TicketId } from '@core/contracts'
import { createEngine } from '../engine/create-engine'
import { someReservation, testDeps } from '../engine/test-support'
import { createApp } from '../http/app'
import { body, createHarness, json } from '../http/test-support'
import type { CrewNotice } from './availability'

it('collects one availability reply only from the invited contractor, without granting the job or access',async () => {
  const dir=mkdtempSync(join(tmpdir(),'crew-enquiry-'))
  const h=createHarness({env:{DATA_DIR:dir}})
  const {deps}=testDeps()
  const engine=createEngine(deps)
  try {
    await engine.start()
    const app=createApp({...h.deps,engine,directory:deps.directory,redactor:deps.security.redactor})
    const staff={cookie:await h.staffCookie(),'x-requested-with':'backoffice'}
    async function signIn(person:Contractor){
      const invitation = await body(await app.fetch(json('POST','/api/staff/crew/'+person.id+'/invite',{},staff)))
      const login=await app.fetch(json('POST','/api/crew/login',invitation,{'x-requested-with':'crew'}))
      return {cookie:login.headers.get('set-cookie')!.split(';')[0],'x-requested-with':'crew'}
    }
    const [partner,other]=deps.directory.listContractors({team:'maintenance'})
    const own=await signIn(partner), foreign=await signIn(other)
    const reservation=someReservation(deps), unit=deps.directory.getUnit(reservation.unitId)!
    const caseId=await engine.openCase({reservationId:reservation.id,channel:'web'})
    const ticketId=asId<TicketId>('enquiry-test-job')
    const effectId=asId<EffectId>('enquiry-test-offer')
    const actor={kind:'agent',component:'reconciler'} as const
    await engine.submit([{actor,payload:{type:'ticket.created',ticketId,caseIds:[caseId],
      scope:{level:'unit',unitId:unit.id,buildingId:unit.buildingId},team:'maintenance',category:'heating',
      title:'PRIVATE-JOB-TITLE',guestLabel:'Heating',priority:'high',needsAccess:true,
      brief:{problem:['PRIVATE-JOB-BRIEF'],tried:[],equipment:[],missingEquipment:[],evidence:[],access:{mode:'guest_present'},likelyParts:[]},
      derivedFrom:{playbookId:'heating',playbookVersion:1,workRuleId:'test'},dedupeKey:'enquiry-test'}}])
    const enquiry:OutboundRequested={type:'outbound.requested',to:{kind:'contractor',contractorId:partner.id},
      channel:'web',purpose:'availability_enquiry',content:{kind:'text',text:'PRIVATE-DISPATCH-CONTEXT'},relatesTo:{caseId,ticketId},effectId}
    await engine.submit([{actor,payload:enquiry}])
    const list=async(headers:Record<string,string>)=>body<{jobs:unknown[];notices:CrewNotice[]}>(await app.fetch(json('GET','/api/crew/jobs',undefined,headers)))
    const path='/api/crew/notices/'+effectId+'/reply'
    const send=(headers:Record<string,string>,text:string,url=path)=>app.fetch(json('POST',url,{text},headers))
    const desk=await list(own)
    expect(desk.jobs).toEqual([])
    expect(desk.notices).toHaveLength(1)
    expect(desk.notices[0]).toMatchObject({id:effectId,availability:'open'})
    expect(desk.notices[0].text).toContain('Heizungsausfall')
    expect(desk.notices[0].text).toContain(deps.directory.getBuilding(unit.buildingId)!.address.city)
    expect(JSON.stringify(desk)).not.toContain('PRIVATE-')
    expect((await list(foreign)).notices).toEqual([])
    expect((await send({'x-requested-with':'crew'},'10 Uhr')).status).toBe(401)
    expect((await send({cookie:own.cookie},'10 Uhr')).status).toBe(403)
    expect((await send(foreign,'10 Uhr')).status).toBe(404)
    const failed = asId<EffectId>('failed-enquiry')
    await engine.submit([{actor,payload:{...enquiry,effectId:failed}}])
    await engine.submit([{actor,payload:{type:'outbound.failed',effectId:failed,reason:'undelivered',retryable:false}}])
    expect((await send(own,'10 Uhr','/api/crew/notices/'+failed+'/reply')).status).toBe(404)
    expect((await list(own)).notices).toHaveLength(1)
    expect((await send(own,' ')).status).toBe(400)
    expect((await send(own,'A'.repeat(701))).status).toBe(400)
    const reply='Heute 14 Uhr mit 60 € Zuschlag, morgen 9 Uhr ohne Zuschlag. Stundensatz 80 €.'
    expect((await Promise.all([send(own,reply),send(own,reply)])).map(r=>r.status)).toEqual([200,200])
    expect((await send(own,'Anderer Termin')).status).toBe(409)
    expect((await list(own)).notices[0].availability).toBe('replied')
    const job=engine.world().tickets[ticketId]
    expect(job.contractorId).toBeUndefined()
    expect(job.status).toBe('open')
    expect(engine.eventsOfCase(caseId).filter(({payload})=>payload.type==='contractor.message_received' && payload.ticketId===ticketId)).toHaveLength(1)
    const next=asId<EffectId>('enquiry-test-next')
    await engine.submit([{actor,payload:{...enquiry,effectId:next}},{actor,payload:{type:'ticket.accepted',contractorId:other.id,ticketId}}])
    expect((await send(own,reply,'/api/crew/notices/'+next+'/reply')).status).toBe(409)
    expect((await list(own)).jobs).toEqual([])
  } finally {await engine.stop();rmSync(dir,{recursive:true,force:true})}
})
