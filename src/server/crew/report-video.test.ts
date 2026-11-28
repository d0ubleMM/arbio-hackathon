import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { asId, type CaseId, type ContractorId, type TicketId } from '@core/contracts'
import { visibilityApi } from '../../core/visibility'
import { viewDeps } from '../../core/visibility/test-support'
import { createEngine } from '../engine/create-engine'
import { testDeps, someReservation } from '../engine/test-support'
import { createApp } from '../http/app'
import { createHarness, json } from '../http/test-support'
import { prepareRepairImport, repairImportMime } from '../pilot/repair-import'
import * as repairBridge from './repair-bridge'
import { createReportPreviews } from './report-video'
import { processRepairVideo } from '../pilot/repair-video'

vi.mock('../pilot/repair-import',async load => {
  const importer = await load<typeof import('../pilot/repair-import')>()
  return {...importer, prepareRepairImport:vi.fn(async (bytes:Buffer, mime:string) => {
    importer.repairImportMime(bytes,mime)
    return {bytes, mime:'video/mp4' as const, durationSeconds:2}
  })}
})

vi.mock('../pilot/repair-video', async load => ({
  ...await load<typeof import('../pilot/repair-video')>(),
  processRepairVideo: vi.fn(async () => ({
    durationSeconds: 2, narration: 'no_audio', draft: {workPerformed:'', failureReason:'', part:'', nextAction:'', result:'unknown'},
    visual: {status:'observed', observations:[{atSeconds:1.5, label:'Rote Geräteleuchte sichtbar'}]},
  })),
}))

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
  vi.clearAllMocks()
})
const file = Buffer.from('000000186674797069736f6d0000020069736f6d6d703432','hex')

async function fixture() {
  const dir=mkdtempSync(join(tmpdir(),'crew-report-')), h=createHarness({env:{DATA_DIR:dir}})
  const {deps}=testDeps(), reservation=someReservation(deps)
  const engine=createEngine(deps)
  cleanup.push(async () => { await engine.stop(); rmSync(dir,{recursive:true,force:true}) })
  await engine.start()
  const app=createApp({...h.deps,engine,ids:deps.ids,directory:deps.directory,media:deps.media,redactor:deps.security.redactor})
  const cs=await engine.openCase({reservationId:reservation.id,channel:'web'})
  const unit=deps.directory.getUnit(reservation.unitId)!
  const partner=deps.directory.listContractors({team:'maintenance'})[0]!
  const actor={kind:'agent',component:'reconciler'} as const
  async function createJob(name: string) {
    const id = asId<TicketId>(name)
    await engine.submit([{actor,payload:{type:'ticket.created',ticketId:id,caseIds:[cs],scope:{level:'unit',unitId:unit.id,buildingId:unit.buildingId},
    team:'maintenance',category:'heating',title:'Boiler repair',guestLabel:'Boiler repair',priority:'high',needsAccess:true,
    brief:{problem:['No heat'],tried:[],equipment:[],missingEquipment:[],evidence:[],access:{mode:'guest_present'},likelyParts:[]},
    derivedFrom:{playbookId:'staff_voice_follow_up',playbookVersion:1,workRuleId:'maintenance/1'},dedupeKey:'repair/' + id}},
    {actor,payload:{type:'ticket.accepted',ticketId:id,contractorId:partner.id}}])
    return id
  }
  const id = await createJob('fixture-repair')
  const staff={'x-requested-with':'backoffice',cookie:await h.staffCookie()}
  async function signIn() {
    const invite=await (await app.fetch(json('POST','/api/staff/crew/'+partner.id+'/invite',{},staff))).json()
    const login=await app.fetch(json('POST','/api/crew/login',invite,{'x-requested-with':'crew'}))
    return login.headers.get('set-cookie')!.split(';')[0]!
  }
  return { app, engine, deps, cs, id, createJob, reservation, signIn, crewId:partner.id }
}

it('takes one video report from the assigned crew session and replays the exact action receipt',async()=>{
  const { app, engine, deps, cs, id, reservation, signIn } = await fixture()
  let cookie = await signIn()
  const requestId=randomUUID()
  const recorderMime = 'video/mp4;codecs=avc1,mp4a.40.2'
  expect(repairImportMime(file,recorderMime)).toBe('video/mp4')
  const send=(text:string,cookieValue=cookie)=>{
    const form=new FormData()
    form.set('action',JSON.stringify({requestId,action:{kind:'report',outcome:'done',note:text}}))
    form.set('video',new Blob([file],{type:recorderMime}),'repair.mp4')
    return app.request('/api/crew/jobs/'+id+'/actions',{method:'POST',headers:{cookie:cookieValue,'x-requested-with':'crew'},body:form})
  }
  expect((await send('Heat restored','')).status).toBe(401)
  vi.mocked(prepareRepairImport).mockImplementationOnce(async bytes=>{
    await app.fetch(json('POST','/api/crew/logout',{}, {cookie,'x-requested-with':'crew'}))
    return {bytes:Buffer.from(bytes),mime:'video/mp4',durationSeconds:2}
  })
  expect((await send('Heat restored')).status).toBe(401)
  expect(engine.world().tickets[id].reports).toHaveLength(0)
  cookie = await signIn()
  expect((await send('Heat restored')).status).toBe(200)
  expect((await send('Heat restored')).status).toBe(200)
  expect((await send('New details')).status).toBe(409)
  expect(prepareRepairImport).toHaveBeenCalledTimes(2)
  const reports=engine.world().tickets[id].reports
  expect(reports).toHaveLength(1)
  const proof=reports[0].details.proofMediaIds![0]
  const world=engine.world()
  expect(visibilityApi.staffCase(world,cs,engine.eventsOfCase(cs),viewDeps()).media).toContainEqual(expect.objectContaining({mediaId:proof,kind:'video'}))
  expect(visibilityApi.guestMayReadMedia(world,reservation.id,proof)).toBe(false)
  expect(await deps.media.getMeta(proof)).toMatchObject({origin:'contractor',caseId:cs,kind:'video'})
})

it('keeps the analysis private to one job and session until an explicit, replayable report confirmation', async () => {
  const {app, engine, deps, id, createJob, signIn} = await fixture()
  const other = await createJob('another-repair')
  const cookie = await signIn()
  const headers = {cookie, 'x-requested-with':'crew'}
  const fromFile = () => app.request('/api/crew/jobs/' + id + '/report-preview', {
    method:'POST', headers:{...headers, 'content-type':'video/mp4'}, body:file,
  })
  const requestId = randomUUID()
  const confirm = (ticketId: TicketId, previewId?:string, session=cookie, note='Gerät geprüft') => app.fetch(json(
    'POST', '/api/crew/jobs/' + ticketId + '/actions',
    {requestId, action:{kind:'report', outcome:'done', note}, ...(previewId ? {previewId} : {})},
    {...headers,cookie:session},
  ))
  expect((await confirm(id)).status).toBe(400)
  const preview = await fromFile()
  expect(preview.status).toBe(200)
  const proposal = await preview.json() as {previewId: string}
  expect(proposal).toMatchObject({
    narration:'no_audio', draft:{result:'unknown'}, visual:{status:'observed', observations:[{atSeconds:1.5,label:'Rote Geräteleuchte sichtbar'}]},
  })
  expect(engine.world().tickets[id].reports).toHaveLength(0)
  expect((await confirm(other,proposal.previewId)).status).toBe(410)
  const secondSession = await signIn()
  expect((await confirm(id,proposal.previewId,secondSession)).status).toBe(410)
  let notifyStarted!: () => void
  let releaseWrite!: () => void
  const started = new Promise<void>(resolve => { notifyStarted = resolve })
  const blocked = new Promise<void>(resolve => { releaseWrite = resolve })
  const put = deps.media.put.bind(deps.media)
  const writes = vi.spyOn(deps.media,'put').mockImplementationOnce(async media => {
    notifyStarted()
    await blocked
    return put(media)
  })
  const saving = confirm(id,proposal.previewId)
  await started
  try {
    expect((await confirm(id,proposal.previewId)).status).toBe(429)
  } finally { releaseWrite() }
  expect((await saving).status).toBe(200)
  expect((await confirm(id,proposal.previewId)).status).toBe(200)
  expect(writes).toHaveBeenCalledTimes(1)
  expect((await confirm(id,proposal.previewId,cookie,'Geänderter Bericht')).status).toBe(409)
  expect(engine.world().tickets[id].reports).toHaveLength(1)
  expect(engine.world().tickets[id].reports[0].details.proofMediaIds).toHaveLength(1)
  expect(engine.world().tickets[other].reports).toHaveLength(0)
  expect(prepareRepairImport).toHaveBeenCalledTimes(1)
  expect(processRepairVideo).toHaveBeenCalledTimes(1)
})

it('withholds a draft when a crew member signs out during analysis', async () => {
  const {app, engine, id, signIn} = await fixture()
  const headers = {cookie:await signIn(), 'x-requested-with':'crew'}
  vi.mocked(processRepairVideo).mockImplementationOnce(async input => {
    expect(await input.mayAnalyzeFrame?.()).toBe(true)
    await app.fetch(json('POST','/api/crew/logout',{},headers))
    expect(await input.mayAnalyzeFrame?.()).toBe(false)
    return {durationSeconds:2,narration:'no_audio',draft:{workPerformed:'',failureReason:'',part:'',nextAction:'',result:'unknown'}}
  })
  const res = await app.request('/api/crew/jobs/' + id + '/report-preview', {
    method:'POST', headers:{...headers, 'content-type':'video/mp4'}, body:file,
  })
  expect(res.status).toBe(409)
  expect(await res.text()).not.toContain('previewId')
  expect(engine.world().tickets[id].reports).toHaveLength(0)
})


it('keeps small reviewed drafts for several technicians within the shared byte budget', () => {
  const drafts = createReportPreviews()
  const clip = {bytes:file, mime:'video/mp4' as const, durationSeconds:2}
  const scopes = Array.from({length:6},(_,i) => ({
    session:'session-' + i, contractorId:asId<ContractorId>('crew-' + i),
    ticketId:asId<TicketId>('ticket-' + i), caseId:asId<CaseId>('case-' + i),
  }))
  const ids = scopes.map(scope => drafts.stage(scope,clip))
  for (const [i,scope] of scopes.entries()) expect(drafts.get(scope,ids[i])).toBe(clip)
  drafts.stage({...scopes[0], ticketId:asId<TicketId>('second')},clip)
  drafts.stage({...scopes[0], ticketId:asId<TicketId>('third')},clip)
  expect(drafts.get(scopes[0],ids[0])).toBeUndefined()
  expect(drafts.get(scopes[1],ids[1])).toBe(clip)
  for (const scope of scopes) drafts.logout(scope.session)
})


it('identifies the crew on listings, unavailable listings and freshly opened repairs', async () => {
  const {app, signIn, crewId} = await fixture()
  const headers = {cookie:await signIn(), 'x-requested-with':'crew'}
  const job = {id:'fixture-job',title:'Assigned repair',unit:'Fixture flat'}
  const path = '/t/fixture-access'
  const bridge = vi.spyOn(repairBridge,'pilotRepairs')
    .mockResolvedValueOnce({jobs:[job]}).mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce({path}).mockResolvedValueOnce({missing:true}).mockResolvedValueOnce(undefined)
  try {
    const list = () => app.request('/api/crew/repairs',{headers})
    expect(await (await list()).json()).toEqual({crewId,jobs:[job],available:true})
    expect(await (await list()).json()).toEqual({crewId,jobs:[],available:false})
    const open = () => app.fetch(json('POST','/api/crew/repairs/fixture-job/open',{},headers))
    expect(await (await open()).json()).toEqual({crewId,path})
    expect((await open()).status).toBe(404)
    expect((await open()).status).toBe(503)
  } finally { bridge.mockRestore() }
})

it.each(['list','open'] as const)('withholds the pilot repair %s response if its crew session ended during lookup', async kind => {
  const {app, signIn} = await fixture()
  const headers = {cookie:await signIn(), 'x-requested-with':'crew'}
  const bridge = vi.spyOn(repairBridge,'pilotRepairs').mockImplementationOnce(async () => {
    await app.fetch(json('POST','/api/crew/logout',{},headers))
    return {jobs:[{id:'fixture-job',title:'Private repair',unit:'Fixture flat'}],path:'/t/fixture-access'}
  })
  try {
    const result = kind === 'list'
      ? await app.request('/api/crew/repairs',{headers})
      : await app.fetch(json('POST','/api/crew/repairs/fixture-job/open',{},headers))
    expect(bridge).toHaveBeenCalledOnce()
    expect(result.status).toBe(401)
    expect(await result.text()).not.toMatch(/Private repair|fixture-access/)
  } finally { bridge.mockRestore() }
})
