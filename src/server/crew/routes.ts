import { asId, isoTime, type Contractor, type CrewAction, type HttpDeps, type TicketId, type TicketState, type WorldState } from '@core/contracts'
import type { Context, Hono } from 'hono'
import { getCookie, setCookie, deleteCookie } from 'hono/cookie'
import { z } from 'zod'
import { createReportPreviews, readVideoReport, reportMediaError, saveReportVideo } from './report-video'
import { acceptsRepairSourceType } from '../../shared/repair-import'
import { readBody } from '../pilot/media'
import { prepareRepairImport, repairImportMaxBytes } from '../pilot/repair-import'
import { processRepairVideo } from '../pilot/repair-video'
import type { RepairVisualReader } from '../pilot/repair-visual'
import { createRateLimiter } from '../security/rate-limiter'
import { arrivalCommand, crewArrival, reportArrival } from './arrival'
import { requiresCompletionVideo } from '../../core/ticket-desk'
import { pilotRepairs } from './repair-bridge'
import { availabilityNotice, registerAvailabilityReply, type CrewNotice } from './availability'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { crewPushEndpoint, crewPushSubscription, crewPushRecipients } from './push'
import { crewStore, SESSION_SECONDS } from './store'
import type { AppEnv, RouteContext } from '../http/types'
import { readJson } from '../http/body'
import { own, staffGrant, viewDeps } from '../http/guards'
import { conflict, fail, rateLimited } from '../http/respond'

const cookie='arbio_crew'
const roleOf=(c: Contractor) => c.team === 'cleaning' ? 'cleaning' : 'maintenance'
const activeStatuses=['dispatching','dispatched','accepted','scheduled','awaiting_follow_up','done_unconfirmed']
const actionSchema = z.discriminatedUnion('kind', [
  z.strictObject({kind:z.literal('accept')}), z.strictObject({kind:z.literal('decline')}),
  z.strictObject({kind:z.literal('schedule'),window:z.strictObject({from:z.iso.datetime(),to:z.iso.datetime()})}),
  z.strictObject({kind:z.literal('report'),outcome:z.enum(['done','partial','needs_part','no_access','wrong_team','not_done']),note:z.string().trim().min(1).max(1500)}),
])
const reportable = (job: TicketState) => ['accepted','scheduled','awaiting_follow_up'].includes(job.status)

function validVisit(deps:HttpDeps, world:WorldState, job:TicketState, window:{from:string;to:string}):boolean {
  const from = Date.parse(window.from), to = Date.parse(window.to)
  if (!(from > +deps.clock.now() && to > from)) return false
  const scope = job.scope
  if (!job.needsAccess || scope.level === 'building') return true
  return job.caseIds.some(id => {
    const cs = own(world.cases,id)
    if (!cs || cs.unitId !== scope.unitId || (scope.level === 'reservation' && cs.reservationId !== scope.reservationId)) return false
    const booking = deps.directory.getReservation(cs.reservationId)
    return !!booking && booking.unitId === scope.unitId && (booking.status === 'in_house' || booking.status === 'upcoming') &&
      from >= Date.parse(booking.checkIn) && to <= Date.parse(booking.checkOut)
  })
}
export function registerCrewRoutes(app:Hono<AppEnv>,ctx:RouteContext,visual?:RepairVisualReader) {
  const {deps}=ctx
  const videoUploads = new Set<string>()
  const previews = createReportPreviews()
  const analysisBudget = createRateLimiter({ capacity: 6, refillPerSecond: 1 / 45, clock: { now: () => new Date() } })
  let database: ReturnType<typeof crewStore> | undefined
  const base = new URL(deps.config.publicBaseUrl)
  const subject = process.env.CREW_PUSH_SUBJECT || (base.protocol === 'https:' ? base.origin : undefined)
  const store=()=>database ??=crewStore(deps.config.dataDir,subject)
  let stopPush: (() => void) | undefined
  function stopPushIfIdle() {
    if (stopPush && !store().hasPushDevices()) stopPush()
  }
  function observePush() {
    if (stopPush) return
    const db=store()
    const recipientsFor=crewPushRecipients(deps.engine.world(),status=>activeStatuses.includes(status))
    const unsubscribe=deps.engine.subscribe((batch,world)=>{
      for(const [partner,revision] of recipientsFor(batch,world))
        void db.notify(partner,revision).catch(()=>deps.logger.warn('crew.push_unavailable',{}))
    })
    const retry=setInterval(()=>{
      stopPushIfIdle()
      if (stopPush) void db.flushPush().catch(()=>deps.logger.warn('crew.push_unavailable',{}))
    },15_000)
    retry.unref()
    stopPush=()=>{
      clearInterval(retry)
      unsubscribe()
      stopPush=undefined
    }
    void db.flushPush().catch(()=>deps.logger.warn('crew.push_unavailable',{}))
  }
  // Restore persisted devices at startup; deployments without push do not need an engine listener.
  if (existsSync(join(deps.config.dataDir,'crew','access.sqlite')) && store().hasPushDevices()) observePush()
  const session=(c:Context<AppEnv>)=>getCookie(c,cookie) ?? ''
  const contractor=(c:Context<AppEnv>)=>{
    const id=store().identity(session(c))
    return id && deps.directory.getContractor(id)
  }
  const secure=deps.config.publicBaseUrl.startsWith('https:')
  app.use('/api/crew/*',async(c,next)=>{
    if(c.req.method!=='GET' && c.req.header('x-requested-with')!=='crew') return fail(c,'forbidden')
    return next()
  })
  registerAvailabilityReply(app,deps,contractor)
  app.get('/api/staff/crew',c=>{
    const auth=staffGrant(c,deps,{mutating:false})
    if(!auth.ok) return auth.response
    return c.json(deps.directory.listContractors().map(p=>({id:p.id,name:p.name,role:roleOf(p)})))
  })
  app.post('/api/staff/crew/:id/invite',c=>{
    const auth=staffGrant(c,deps,{mutating:true})
    if(!auth.ok) return auth.response
    const partner=deps.directory.getContractor(asId(c.req.param('id')))
    return partner ? c.json({code:store().invite(partner.id),role:roleOf(partner)}) : fail(c,'not_found')
  })
  app.post('/api/crew/login',async c=>{
    const budget=ctx.loginLimiter.take('crew-login:'+c.get('clientAddress'),2)
    if(!budget.ok) return rateLimited(c,budget.retryAfterSeconds)
    const body=await readJson(c,z.strictObject({code:z.string().trim().min(12).max(64),role:z.enum(['cleaning','maintenance'])}))
    if(!body.ok) return body.response
    const token=store().login(body.data.code,id=>{
      const person=deps.directory.getContractor(id)
      return !!person && roleOf(person)===body.data.role
    })
    if(!token) return fail(c,'unauthorized')
    if(session(c)) { previews.logout(session(c)); store().logout(session(c)) }
    setCookie(c,cookie,token,{path:'/api/crew',httpOnly:true,secure,sameSite:'Strict',maxAge:SESSION_SECONDS})
    return c.json({ok:true})
  })
  app.post('/api/crew/logout',c=>{
    previews.logout(session(c))
    store().logout(session(c))
    stopPushIfIdle()
    deleteCookie(c,cookie,{path:'/api/crew'})
    return c.json({ok:true})
  })
  app.get('/api/crew/jobs',c=>{
    const member=contractor(c)
    if(!member) return fail(c,'unauthorized')
    const world=deps.engine.world()
    const jobs=Object.values(world.tickets).filter(t=>t.contractorId===member.id && activeStatuses.includes(t.status)).map(t=>{
      const v=deps.core.visibility.contractorJob(world,t.id,viewDeps(deps),'de')
      // Free text can repeat a guest's typed secret. The card gets only the reservation-redacted version.
      const scrub=(line:string)=>t.caseIds.reduce((text,id)=>{
        const cs=own(world.cases,id)
        return cs && deps.redactor ? String(deps.redactor.forReservation(cs.reservationId)(text)) : ''
      },line)
      return {id:t.id,title:scrub(v.title),unit:v.unitLabel,street:v.address.street,priority:t.priority,status:t.status,
        arrival:crewArrival(deps,world,t),allowVideo:t.caseIds.length===1,requireCompletionVideo:requiresCompletionVideo(t),details:v.brief.problem.map(scrub).filter(Boolean),access:v.brief.access.mode,accessWindow:v.brief.access.window,asOf:deps.clock.now().toISOString(),window:v.window,dueBy:v.dueBy}
    })
    const notices = Object.values(world.effects).reverse().flatMap<CrewNotice>(effect => {
      if (effect.request.purpose === 'availability_enquiry') {
        const notice = availabilityNotice(deps,member,effect)
        return notice ? [notice] : []
      }
      const {to,content,relatesTo} = effect.request
      if (effect.status !== 'delivered' || to.kind !== 'contractor' || to.contractorId !== member.id ||
          !['text','reminder'].includes(content.kind) || !('text' in content)) return []
      const refs = relatesTo.ticketId ? world.tickets[relatesTo.ticketId]?.caseIds ?? [] : relatesTo.caseId ? [relatesTo.caseId] : []
      if (!refs.length || !deps.redactor) return []
      const line = refs.reduce((text,id) => {
        const cs = own(world.cases,id)
        return cs && deps.redactor ? String(deps.redactor.forReservation(cs.reservationId)(text)) : ''
      },content.text)
      return line ? [{id:effect.id, at:effect.requestedAt, text:line}] : []
    }).slice(0,50)
    return c.json({crewId:member.id,name:member.name,role:roleOf(member),jobs,notices,pushKey:store().publicKey})
  })
  app.get('/api/crew/repairs',async c=>{
    const member=contractor(c)
    if (!member) return fail(c,'unauthorized')
    const result=await pilotRepairs(member.id).catch(()=>undefined)
    if (contractor(c)?.id !== member.id) return fail(c,'unauthorized')
    return c.json({crewId:member.id,jobs:result?.jobs ?? [],available:!!result})
  })
  app.post('/api/crew/repairs/:id/open',async c=>{
    const member=contractor(c)
    if (!member) return fail(c,'unauthorized')
    const result=await pilotRepairs(member.id,c.req.param('id')).catch(()=>undefined)
    if (contractor(c)?.id !== member.id) return fail(c,'unauthorized')
    if (result?.missing) return fail(c,'not_found')
    if (!result?.path || !/^\/t\/[a-zA-Z0-9_-]+$/.test(result.path)) return fail(c,'unavailable')
    return c.json({crewId:member.id,path:result.path})
  })
  app.post('/api/crew/jobs/:id/report-preview', async c => {
    const member = contractor(c)
    if (!member) return fail(c, 'unauthorized')
    const ticketId = asId<TicketId>(c.req.param('id'))
    const job = own(deps.engine.world().tickets, ticketId)
    if (!job || job.contractorId !== member.id || job.caseIds.length !== 1) return fail(c, 'not_found')
    if (!reportable(job)) return conflict(c)
    const mime = c.req.header('content-type') ?? ''
    if (!acceptsRepairSourceType(mime)) return fail(c, 'invalid_request', 415)
    if (videoUploads.has(member.id) || videoUploads.size >= 2) return rateLimited(c, 5)
    const budget = analysisBudget.take(member.id)
    if (!budget.ok) return rateLimited(c, budget.retryAfterSeconds)
    const scope = { session: session(c), contractorId: member.id, caseId: job.caseIds[0], ticketId }
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(160_000)])
    const current = () => {
      const ticket = own(deps.engine.world().tickets, ticketId)
      return !signal.aborted && store().identity(scope.session) === member.id && ticket?.contractorId === member.id &&
        ticket.caseIds.length === 1 && ticket.caseIds[0] === scope.caseId && reportable(ticket)
    }
    videoUploads.add(member.id)
    try {
      const bytes = await readBody(c.req.raw, repairImportMaxBytes, signal)
      if (!current()) return conflict(c)
      const clip = await prepareRepairImport(bytes, mime, signal)
      if (!current()) return conflict(c)
      const language = c.req.header('content-language') === 'en' ? 'en' : 'de'
      const analysis = await processRepairVideo({ ...clip, language, signal, visual, mayAnalyzeFrame: current })
      if (!current()) return conflict(c)
      return c.json({ ...analysis, previewId: previews.stage(scope, clip) })
    } catch (error) {
      return reportMediaError(c, error)
    } finally { videoUploads.delete(member.id) }
  })
  app.post('/api/crew/jobs/:id/arrival',async c=>{
    const member=contractor(c)
    if (!member) return fail(c,'unauthorized')
    const body=await readJson(c,arrivalCommand)
    if (!body.ok) return body.response
    const result=await reportArrival(deps,asId<TicketId>(c.req.param('id')),member.id,body.data,()=>store().identity(session(c))===member.id)
    return result==='ok' ? c.json({ok:true}) : result==='missing' ? fail(c,'not_found') : conflict(c)
  })
  app.post('/api/crew/jobs/:id/actions',async c=>{
    const member=contractor(c)
    if(!member) return fail(c,'unauthorized')
    const id=asId<TicketId>(c.req.param('id'))
    const t=own(deps.engine.world().tickets,id)
    if(!t) return fail(c,'not_found')
    const schema=z.strictObject({requestId:z.uuid(),action:actionSchema,previewId:z.uuid().optional()})
    const multipart = c.req.header('content-type')?.startsWith('multipart/form-data')
    if (multipart && (t.contractorId!==member.id || t.caseIds.length!==1)) return fail(c,'not_found')
    if (multipart && (videoUploads.size>=2 || videoUploads.has(member.id))) return rateLimited(c,5)
    let holdsUploadSlot = Boolean(multipart)
    if (holdsUploadSlot) videoUploads.add(member.id)
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(160_000)])
    try {
      const upload=multipart ? await readVideoReport(c,signal) : undefined
      if (upload instanceof Response) return upload
      const body=upload ? schema.safeParse(upload.data) : await readJson(c,schema)
      if ('success' in body ? !body.success : !body.ok) return 'response' in body ? body.response : fail(c,'invalid_request')
      const data='data' in body ? body.data : undefined
      if (!data) return fail(c,'invalid_request')
      const {action,requestId,previewId}=data
      if ((upload && previewId) || ((upload || previewId) && action.kind!=='report')) return fail(c,'invalid_request')
      const prefix = ['crew',member.id,id,requestId,''].join(':')
      const signature = createHash('sha256').update(JSON.stringify(action))
      if (upload) signature.update(upload.video)
      if (previewId) signature.update('prepared/' + previewId)
      const receipt = prefix + signature.digest('hex')
      const priorReceipt = () => t.caseIds.flatMap(caseId => deps.engine.eventsOfCase(caseId)).find(e =>
        e.payload.type === 'contractor.message_received' && e.payload.ticketId === id && e.payload.contractorId === member.id &&
        e.payload.channelMessageId.startsWith(prefix))?.payload
      const currentSession = () => store().identity(session(c)) === member.id
      if (!currentSession()) return fail(c,'unauthorized')
      const previous = priorReceipt()
      if (previous?.type === 'contractor.message_received')
        return previous.channelMessageId === receipt ? c.json({ok:true}) : conflict(c)
      if (t.contractorId !== member.id) return fail(c,'not_found')
      if (previewId) {
        if (videoUploads.has(member.id) || videoUploads.size >= 2) return rateLimited(c, 5)
        videoUploads.add(member.id)
        holdsUploadSlot = true
      }
      if (action.kind === 'schedule' && !validVisit(deps,deps.engine.world(),t,action.window)) return conflict(c)
      const crewAction:CrewAction=action.kind==='schedule' ? {kind:'schedule',window:{from:isoTime(new Date(action.window.from)),to:isoTime(new Date(action.window.to))}} : action
      if (action.kind === 'report' && action.outcome === 'done' && requiresCompletionVideo(t) && !upload && !previewId)
        return fail(c,'invalid_request')
      const hasVideo = Boolean(upload || previewId)
      if (hasVideo && (t.caseIds.length !== 1 || !reportable(t))) return conflict(c)
      const scope = { session: session(c), contractorId: member.id, ticketId: id, caseId: t.caseIds[0] }
      const clip = upload ? await prepareRepairImport(upload.video, upload.mime, signal) : previewId ? previews.get(scope, previewId) : undefined
      if (previewId && !clip) return fail(c,'invalid_request',410)
      if (!currentSession()) return fail(c,'unauthorized')
      const currentTicket = own(deps.engine.world().tickets, id)
      if (hasVideo && (!currentTicket || currentTicket.contractorId !== member.id || !reportable(currentTicket) ||
          currentTicket.caseIds.length !== 1 || currentTicket.caseIds[0] !== scope.caseId)) return conflict(c)
      const video = clip && await saveReportVideo(deps,scope.caseId,clip)
      try {
        await deps.engine.handleContractorMessages([{...(video ? {crewVideoId:video.id} : {}),contractorId:member.id,ticketId:id,crewAction,fromE164:'',providerMessageId:receipt,
          at:isoTime(deps.clock.now()),text:action.kind==='report'?action.note:action.kind}],world=>{
          const job = own(world.tickets,id)
          return currentSession() && job?.contractorId === member.id &&
            (action.kind !== 'schedule' || validVisit(deps,world,job,action.window)) &&
            (action.kind !== 'report' || action.outcome !== 'done' || !requiresCompletionVideo(job) || Boolean(video)) &&
            (!video || (reportable(job) && job.caseIds.length === 1 && job.caseIds[0] === t.caseIds[0]))
        })
        if (!currentSession()) return fail(c,'unauthorized')
        const recorded = priorReceipt()
        if (recorded?.type !== 'contractor.message_received' || recorded.channelMessageId !== receipt) return conflict(c)
        if (previewId) previews.remove(previewId)
        return c.json({ok:true})
      } finally {
        if (video && !deps.engine.world().tickets[id]?.reports.some(r=>r.details.proofMediaIds?.includes(video.id))) await deps.media.delete(video.id)
      }
    } catch (error) { return reportMediaError(c, error) }
    finally {if (holdsUploadSlot) videoUploads.delete(member.id)}
  })
  app.post('/api/crew/push',async c=>{
    if(!contractor(c)) return fail(c,'unauthorized')
    const body=await readJson(c,crewPushSubscription)
    if(!body.ok) return body.response
    if(!store().subscribe(session(c),body.data)) return conflict(c)
    observePush()
    return c.json({ok:true})
  })
  app.post('/api/crew/push/status',async c=>{
    if(!contractor(c)) return fail(c,'unauthorized')
    const body=await readJson(c,crewPushEndpoint)
    if(!body.ok) return body.response
    return c.json({enabled:store().pushEnabled(session(c),body.data.endpoint)})
  })
  app.delete('/api/crew/push',async c=>{
    if(!contractor(c)) return fail(c,'unauthorized')
    const body=await readJson(c,crewPushEndpoint)
    if(!body.ok) return body.response
    store().unsubscribe(session(c),body.data.endpoint)
    stopPushIfIdle()
    return c.json({ok:true})
  })
}
