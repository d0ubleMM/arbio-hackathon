import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect,it,vi } from 'vitest'
import { asId, type TicketId } from '@core/contracts'
import { createEngine } from '../engine/create-engine'
import { testDeps, someReservation } from '../engine/test-support'
import { createApp } from '../http/app'
import { createHarness, json } from '../http/test-support'
import { sanitizePilotMedia } from '../pilot/media-sanitize'

vi.mock('../pilot/media-sanitize',async orig=>({...await orig<typeof import('../pilot/media-sanitize')>(),sanitizePilotMedia:vi.fn(async(bytes:Buffer)=>bytes)}))

it('takes one video report from the assigned crew session and replays the exact action receipt',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'crew-report-')), h=createHarness({env:{DATA_DIR:dir}})
  const {deps}=testDeps(), reservation=someReservation(deps)
  const engine=createEngine(deps)
  try {
    await engine.start()
    const app=createApp({...h.deps,engine,ids:deps.ids,directory:deps.directory,media:deps.media,redactor:deps.security.redactor})
    const id=asId<TicketId>('fixture-repair'), cs=await engine.openCase({reservationId:reservation.id,channel:'web'})
    const unit=deps.directory.getUnit(reservation.unitId)!
    const partner=deps.directory.listContractors({team:'maintenance'})[0]!
    const actor={kind:'agent',component:'reconciler'} as const
    await engine.submit([{actor,payload:{type:'ticket.created',ticketId:id,caseIds:[cs],scope:{level:'unit',unitId:unit.id,buildingId:unit.buildingId},
      team:'maintenance',category:'heating',title:'Boiler repair',guestLabel:'Boiler repair',priority:'high',needsAccess:true,
      brief:{problem:['No heat'],tried:[],equipment:[],missingEquipment:[],evidence:[],access:{mode:'guest_present'},likelyParts:[]},
      derivedFrom:{playbookId:'staff_voice_follow_up',playbookVersion:1,workRuleId:'maintenance/1'},dedupeKey:'voice/repair'}},
      {actor,payload:{type:'ticket.accepted',ticketId:id,contractorId:partner.id}}])
    const staff={'x-requested-with':'backoffice',cookie:await h.staffCookie()}
    const invite=await (await app.fetch(json('POST','/api/staff/crew/'+partner.id+'/invite',{},staff))).json()
    const login=await app.fetch(json('POST','/api/crew/login',invite,{'x-requested-with':'crew'}))
    const cookie=login.headers.get('set-cookie')!.split(';')[0]!, requestId=randomUUID()
    const file=Buffer.from('000000186674797069736f6d0000020069736f6d6d703432','hex')
    const send=(text:string,cookieValue=cookie)=>{
      const form=new FormData()
      form.set('action',JSON.stringify({requestId,action:{kind:'report',outcome:'done',note:text}}))
      form.set('video',new Blob([file],{type:'video/mp4'}),'repair.mp4')
      return app.request('/api/crew/jobs/'+id+'/actions',{method:'POST',headers:{cookie:cookieValue,'x-requested-with':'crew'},body:form})
    }
    expect((await send('Heat restored','')).status).toBe(401)
    expect((await send('Heat restored')).status).toBe(200)
    expect((await send('Heat restored')).status).toBe(200)
    expect((await send('New details')).status).toBe(409)
    expect(sanitizePilotMedia).toHaveBeenCalledTimes(1)
    const reports=engine.world().tickets[id].reports
    expect(reports).toHaveLength(1)
    const proof=reports[0].details.proofMediaIds![0]
    expect(await deps.media.getMeta(proof)).toMatchObject({origin:'contractor',caseId:cs,kind:'video'})
  } finally {await engine.stop();rmSync(dir,{recursive:true,force:true})}
})
