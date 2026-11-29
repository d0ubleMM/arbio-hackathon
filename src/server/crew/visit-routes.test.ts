import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { asId, type CrewVisitEvidence, type MediaInput, type TicketId } from '@core/contracts'
import { SAMPLE_HEIC } from '../../adapters/gemini/media-samples'
import { crewAnalysisBudget } from './analysis-budget'
import { visibilityApi } from '../../core/visibility'
import { createEngine } from '../engine/create-engine'
import { someReservation, testDeps } from '../engine/test-support'
import { createApp } from '../http/app'
import { body as readResponse, createHarness, json } from '../http/test-support'

it('records two authenticated crew photos against the selected visit and compares only the chosen before photo', async () => {
  const dir = mkdtempSync(join(tmpdir(),'crew-visit-http-'))
  const {deps} = testDeps()
  const engine = createEngine(deps)
  const h = createHarness({env:{DATA_DIR:dir}})
  const compare = vi.fn(async ({reference,current,referencePurpose}:{reference:MediaInput;current:MediaInput;referencePurpose:string}) => {
    expect(referencePurpose).toBe('before_work')
    expect(Buffer.from((await deps.media.read(reference.mediaId))!)).toEqual(Buffer.from(reference.bytes))
    expect(Buffer.from((await deps.media.read(current.mediaId))!)).toEqual(Buffer.from(current.bytes))
    expect(current.mediaId).not.toBe(reference.mediaId)
    return {sameArea:true,verdict:'unclear' as const,observation:'Different markings visible.'}
  })
  const photoReader = vi.fn(async () => 'Visible surface')
  const app = createApp({...h.deps,core:{...h.deps.core,visibility:visibilityApi},engine,directory:deps.directory,media:deps.media,redactor:deps.security.redactor,
    crewVisitAnalysis:{photo:photoReader,compareCleaningPair:compare}})
  await engine.start()
  try {
    const stay = someReservation(deps)
    const caseId = await engine.openCase({reservationId:stay.id,channel:'web'})
    const crew = deps.directory.listContractors({team:'cleaning'})[0]!
    const other = deps.directory.listContractors({team:'maintenance'})[0]!
    const ticketId = asId<TicketId>('photo-work')
    const actor = {kind:'agent',component:'reconciler'} as const
    await engine.submit([{actor,payload:{type:'ticket.created',ticketId,caseIds:[caseId],
      scope:{level:'unit',unitId:stay.unitId,buildingId:deps.directory.getUnit(stay.unitId)!.buildingId},
      team:'cleaning',category:'cleanliness',title:'Clean sink',guestLabel:'Clean sink',priority:'normal',needsAccess:true,
      brief:{problem:['Stain on sink'],tried:[],equipment:[],missingEquipment:[],evidence:[],access:{mode:'guest_present'},likelyParts:[]},
      derivedFrom:{playbookId:'cleanliness',playbookVersion:1,workRuleId:'clean'},dedupeKey:'sink/visit'}},
    {actor,payload:{type:'ticket.accepted',ticketId,contractorId:crew.id}}])
    const staff = {cookie:await h.staffCookie(),'x-requested-with':'backoffice'}
    async function login(id:string) {
      const invite = await (await app.fetch(json('POST','/api/staff/crew/'+id+'/invite',{},staff))).json()
      const reply = await app.fetch(json('POST','/api/crew/login',invite,{'x-requested-with':'crew'}))
      expect(reply.status).toBe(200)
      return reply.headers.get('set-cookie')!.split(';')[0]!
    }
    const cookie = await login(crew.id)
    const foreign = await login(other.id)
    type Scope = {caseId:string;visitId:string;before:{mediaId:string;subject:string}[]}
    const jobs = async () => {
      const res = await app.request('/api/crew/jobs',{headers:{cookie}})
      expect(res.status).toBe(200)
      return (await readResponse<{jobs:{id:string;visitMedia:Scope[]}[]}>(res)).jobs
    }
    async function evidence(res: Response) {
      expect(res.status).toBe(200)
      return readResponse<{ok:true;evidence:CrewVisitEvidence}>(res)
    }
    const scope = (await jobs()).find(j => j.id === ticketId)!.visitMedia[0]!
    expect(scope.caseId).toBe(caseId)
    const upload = (auth:string, phase:string,requestId:string, beforeId?:string,visitId=scope.visitId,source?:{data:Uint8Array;mime:string},reviewRoom?:string) => {
      const form = new FormData()
      for (const [key,value] of Object.entries({caseId,visitId,subject:'Sink basin',phase,requestId,text:'Inspection note'})) form.set(key,value)
      if (reviewRoom) form.set('guestReviewRoom',reviewRoom)
      if (beforeId) form.set('beforeMediaId',beforeId)
      const png = readFileSync(new URL('../../../web/public/crew-icon-'+(phase==='before'?192:512)+'.png',import.meta.url))
      form.set('photo',new Blob([source ? new Uint8Array(source.data) : png],{type:source?.mime ?? 'image/png'}),'fixture')
      return app.request('/api/crew/jobs/'+ticketId+'/visit-media',{method:'POST',body:form,headers:{cookie:auth,'x-requested-with':'crew'}})
    }
    expect((await upload('', 'before',randomUUID())).status).toBe(401)
    expect((await upload(foreign,'before',randomUUID())).status).toBe(404)
    expect((await upload(cookie,'before',randomUUID(),undefined,'old-visit')).status).toBe(409)
    const key = randomUUID()
    const before = await evidence(await upload(cookie,'before',key,undefined,scope.visitId,undefined,'bathroom'))
    expect(before.evidence.guestReviewRoom).toBe('bathroom')
    expect((await upload(cookie,'before',key)).status).toBe(409)
    expect((await upload(cookie,'progress',randomUUID(),undefined,scope.visitId,undefined,'bathroom')).status).toBe(400)
    expect(before).toMatchObject({ok:true,evidence:{subject:'Sink basin',phase:'before',description:'Inspection note',visualSummary:'Visible surface',caseId,ticketId,contractorId:crew.id,visitId:scope.visitId}})
    expect(before.ok).toBe(true)
    const replay = await evidence(await upload(cookie,'before',key,undefined,scope.visitId,undefined,'bathroom'))
    expect(replay.evidence.mediaId).toBe(before.evidence.mediaId)
    expect(photoReader).toHaveBeenCalledTimes(1)
    expect(photoReader).toHaveBeenCalledWith(expect.objectContaining({phase:'before',narration:'Sink basin\nInspection note'}))
    expect((await upload(cookie,'after',randomUUID(),'unknown-image')).status).toBe(409)
    const after = await evidence(await upload(cookie,'after',randomUUID(),before.evidence.mediaId))
    expect(after.evidence.comparison).toMatchObject({referenceMediaId:before.evidence.mediaId,referencePurpose:'before_work',verdict:'unclear'})
    expect(compare).toHaveBeenCalledTimes(1)
    expect(engine.world().tickets[ticketId].status).toBe('accepted')
    expect(engine.world().tickets[ticketId].visitEvidence).toHaveLength(2)
    expect((await jobs()).find(j => j.id === ticketId)!.visitMedia[0]!.before).toEqual([{mediaId:before.evidence.mediaId,subject:'Sink basin'}])
    for (const mime of ['image/heic','application/octet-stream']) {
      const iphone = await evidence(await upload(cookie,'progress',randomUUID(),undefined,scope.visitId,{data:SAMPLE_HEIC,mime}))
      expect(iphone.evidence.mime).toBe('image/jpeg')
      expect(Array.from((await deps.media.read(iphone.evidence.mediaId))!.slice(0,3))).toEqual([255,216,255])
    }
    const broken = await upload(cookie,'progress',randomUUID(),undefined,scope.visitId,{data:SAMPLE_HEIC.slice(0,64),mime:'image/heic'})
    expect(broken.status).toBe(415)
    // One further charge from the same engine/crew key exhausts the six-slot preview/upload budget.
    expect(crewAnalysisBudget(engine).take(crew.id).ok).toBe(true)
    expect((await upload(cookie,'progress',randomUUID())).status).toBe(429)
    expect((await evidence(await upload(cookie,'before',key,undefined,scope.visitId,undefined,'bathroom'))).evidence.mediaId).toBe(before.evidence.mediaId)
    await app.request('/api/crew/logout',{method:'POST',headers:{cookie,'x-requested-with':'crew'}})
    expect((await upload(cookie,'before',key)).status).toBe(401)
  } finally { await engine.stop(); rmSync(dir,{recursive:true,force:true}) }
})
