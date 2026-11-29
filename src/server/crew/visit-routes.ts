import { isCrewReviewRoom } from '../../core/contracts/crew-evidence'
import { asId, type CaseId, type Contractor, type HttpDeps, type MediaId, type TicketId, type TicketState } from '@core/contracts'
import type { Context, Hono } from 'hono'
import { readBody } from '../pilot/media'
import { repairImportMaxBytes } from '../pilot/repair-import'
import { conflict, fail, rateLimited } from '../http/respond'
import type { AppEnv } from '../http/types'
import { currentCrewVisit, listCrewVisitEvidence } from './visit-evidence'
import { submitCrewVisitUpload } from './visit-upload'
import { reportMediaError } from './report-video'

export function crewVisitChoices(deps: HttpDeps, member: Contractor, ticket: TicketState) {
  return ticket.caseIds.flatMap(id => {
    const scope = currentCrewVisit(deps,member.id,ticket.id,id)
    if (!scope) return []
    const cs = deps.engine.world().cases[id]!
    const label = cs.guestSummary[0]
    const scrub = deps.redactor?.forReservation(cs.reservationId)
    return [{caseId:id,visitId:scope.visitId,caseLabel:label && scrub ? String(scrub(label)).slice(0,160) : undefined,
      before:listCrewVisitEvidence(deps,scope).filter(e => e.phase === 'before' && e.kind === 'photo').map(e => ({mediaId:e.mediaId,subject:e.subject}))}]
  })
}

const fields = new Set(['requestId','caseId','visitId','phase','subject','text','beforeMediaId','guestReviewRoom','photo','video','audio'])
export function registerCrewVisitUploads(app: Hono<AppEnv>, deps: HttpDeps, contractor: (c: Context<AppEnv>) => Contractor | undefined | null | '', busy: Set<string>) {
  app.post('/api/crew/jobs/:id/visit-media',async c => {
    const member = contractor(c)
    if (!member) return fail(c,'unauthorized')
    const ticketId = asId<TicketId>(c.req.param('id'))
    const ticket = deps.engine.world().tickets[ticketId]
    if (!ticket || ticket.contractorId !== member.id) return fail(c,'not_found')
    if (!ticket.caseIds.some(id => currentCrewVisit(deps,member.id,ticketId,id))) return conflict(c)
    const sessionCurrent = () => { const current = contractor(c); return Boolean(current && current.id === member.id) }
    if (busy.has(member.id) || busy.size >= 2) return rateLimited(c,5)
    const contentType = c.req.header('content-type') ?? ''
    if (!/^multipart\/form-data\s*;/i.test(contentType)) return fail(c,'invalid_request')
    busy.add(member.id)
    try {
      const signal = AbortSignal.any([c.req.raw.signal,AbortSignal.timeout(180_000)])
      const bytes = await readBody(c.req.raw,repairImportMaxBytes + 64 * 1024,signal)
      if (!sessionCurrent()) return fail(c,'unauthorized')
      let form: FormData
      try { form = await new Response(bytes,{headers:{'content-type':contentType}}).formData() }
      catch { return fail(c,'invalid_request') }
      for (const [key,value] of form) {
        if (!fields.has(key) || form.getAll(key).length !== 1 ||
          (['audio','photo','video'].includes(key) ? !(value instanceof File) || !value.size : typeof value !== 'string')) return fail(c,'invalid_request')
      }
      const text = (key: string) => String(form.get(key) ?? '')
      const requestId = text('requestId'), caseId = asId<CaseId>(text('caseId')), phase = text('phase')
      const photo = form.get('photo'), video = form.get('video'), voice = form.get('audio')
      if (!caseId || !requestId || !['before','progress','after'].includes(phase) || Boolean(photo) === Boolean(video)) return fail(c,'invalid_request')
      const scope = currentCrewVisit(deps,member.id,ticketId,caseId)
      if (!scope || text('visitId') !== scope.visitId) return conflict(c)
      const reviewRoom = form.get('guestReviewRoom')
      if (reviewRoom !== null && !isCrewReviewRoom(reviewRoom)) return fail(c,'invalid_request')
      const file = (photo ?? video) as File
      const load = async (f: File) => ({bytes:new Uint8Array(await f.arrayBuffer()),mime:f.type})
      const result = await submitCrewVisitUpload(deps,{scope,requestId,phase:phase as 'before'|'progress'|'after',subject:text('subject'),text:text('text'),
        ...(reviewRoom && {guestReviewRoom:reviewRoom}),
        beforeMediaId:text('beforeMediaId') ? asId<MediaId>(text('beforeMediaId')) : undefined,
        media:{...await load(file),kind:photo ? 'photo' : 'video'},voice:voice instanceof File ? await load(voice) : undefined},
        () => !!sessionCurrent(),signal)
      if (!sessionCurrent()) return fail(c,'unauthorized')
      if (!result.ok) return result.reason === 'invalid' ? fail(c,'invalid_request') : conflict(c)
      c.header('Cache-Control','no-store')
      return c.json(result)
    } catch (error) { return reportMediaError(c,error) }
    finally { busy.delete(member.id) }
  })
}
