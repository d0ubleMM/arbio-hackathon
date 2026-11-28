import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { z } from 'zod'
import { createPilotApp } from './app'
import { openPilotStore } from './store'

const origin = 'http://127.0.0.1:8801'
const auth = { cookie:'', 'content-type':'application/json', 'x-requested-with':'backoffice', origin }
const reply = z.object({
  status:z.string(), handledBy:z.string(), tasks:z.array(z.object({status:z.string(),ticketSource:z.string()})),
  plan:z.object({id:z.string(),version:z.number()}).optional(),canConfirmResolution:z.boolean(),
})
it('persists a real guest link, dispatches through the external simulator and waits for guest confirmation', async () => {
  const dir=mkdtempSync(join(tmpdir(),'arbio-pilot-flow-'))
  let time=new Date('2026-11-28T14:00:00Z')
  const clock={now:()=>time}
  let store=openPilotStore(join(dir,'case.sqlite'),{clock})
  const start=()=>createPilotApp({simulateJobs:true,origin,store,mediaDir:join(dir,'media'),passcode:'test-staff-access-code'})
  let pilot=start()
  const staff={...auth}
  const post=(url:string,b:unknown,headers:Record<string,string>={'content-type':'application/json',origin})=>pilot.app.request(origin+url,{
    method:'POST',headers,body:JSON.stringify(b)})
  try {
    expect((await pilot.app.request(origin+'/api/pilot/desk')).status).toBe(401)
    const login=await post('/api/pilot/login',{passcode:'test-staff-access-code'},staff)
    expect(login.status).toBe(200);staff.cookie=login.headers.get('set-cookie')!.split(';')[0]
    const list=z.object({reservations:z.array(z.object({id:z.string()})),cases:z.array(z.unknown())}).parse(
      await (await pilot.app.request(origin+'/api/pilot/desk',{headers:staff})).json())
    expect(list.cases).toEqual([])
    const create=async(i:number,key:string)=>z.object({caseId:z.string(),guestUrl:z.string()}).parse(await (
      await post('/api/pilot/cases',{reservationId:list.reservations[i].id,language:'en'},{...staff,'idempotency-key':key})).json())
    const retry=randomUUID(), first=await create(0,retry), second=await create(1,randomUUID())
    expect((await create(0,retry)).caseId).toBe(first.caseId)
    const token=new URL(first.guestUrl).pathname.split('/')[2], guest='/api/g/'+token+'/cases/'+first.caseId
    expect((await pilot.app.request(origin+guest.replace(first.caseId,second.caseId)+'/pilot')).status).toBe(404)
    expect((await post(guest+'/call/turn',{key:randomUUID(),text:'The bed linen is dirty.'})).status).toBe(200)
    const view=async()=>reply.parse(await (await pilot.app.request(origin+guest+'/pilot')).json())
    const before=await view()
    expect(before.plan).toBeDefined();expect(before.tasks).toHaveLength(0)
    expect((await post(guest+'/plan-confirm',before.plan)).status).toBe(200)
    await pilot.bridge.sync()
    expect((await view()).tasks).toEqual([{status:'scheduled',ticketSource:'simulated'}])
    expect((await post(guest+'/resolution',{worked:true})).status).toBe(409)
    store.close();store=openPilotStore(join(dir,'case.sqlite'),{clock});pilot=start()
    time=new Date(time.getTime()+20*60_000+1)
    await pilot.bridge.sync()
    expect((await view()).canConfirmResolution).toBe(true)
    expect((await post(guest+'/resolution',{worked:true})).status).toBe(200)
    expect((await view()).status).toBe('resolved')
    expect((await view()).tasks).toEqual([{status:'closed',ticketSource:'simulated'}])
    const staffView=await pilot.app.request(origin+'/api/pilot/cases/'+first.caseId,{headers:staff})
    const detail=z.object({jobs:z.array(z.object({externalId:z.string()})),transcript:z.array(z.unknown()),partnerJobs:z.array(z.unknown()).optional()})
      .parse(await staffView.json())
    expect(detail.jobs).toHaveLength(1);expect(detail.transcript.length).toBeGreaterThan(1)
    expect((await post('/api/pilot/logout',{},staff)).status).toBe(204)
    expect((await pilot.app.request(origin+'/api/pilot/desk',{headers:staff})).status).toBe(401)
  } finally {store.close();rmSync(dir,{recursive:true,force:true})}
})
