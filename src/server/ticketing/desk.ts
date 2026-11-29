import type { Hono } from 'hono'
import { z } from 'zod'
import { asId, isoTime, type CaseId, type HttpDeps, type NewEvent, type ReservationId, type TicketId, type TicketState, type TicketUpdated } from '@core/contracts'
import { isCompensationWork } from '@core/compensation-request'
import { scopeFor } from '@core/reconciler/keys'
import { DESK_PLAYBOOK, DESK_PRIORITIES, DESK_TEAMS, deskRevision, scopeCovers, validDeskRefund } from '@core/ticket-desk'
import { readJson } from '../http/body'
import { caseCallFiling, deskDigest as hash } from './call-filing'
import { own, staffGrant, viewDeps } from '../http/guards'
import { conflict, fail } from '../http/respond'
import type { AppEnv } from '../http/types'
import { ticketRow } from '@core/visibility/staff-rows'

const choices = {team:z.enum(DESK_TEAMS),priority:z.enum(DESK_PRIORITIES)}
const note = z.string().trim().min(1).max(900)
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/)
const create = z.strictObject({requestId:z.uuid(),caseId:id,title:z.string().trim().min(3).max(160),brief:note,
  team:choices.team,priority:choices.priority,scope:z.enum(['reservation','unit','building']),needsAccess:z.boolean(),
  purpose:z.enum(['service','refund_review']),dueBy:z.iso.datetime().optional(),
  source:z.discriminatedUnion('kind',[
    z.strictObject({kind:z.literal('conversation'),ref:id.nullable()}),
    z.strictObject({kind:z.literal('manual')}),
  ]).optional()})
const action = z.discriminatedUnion('kind',[
  z.strictObject({kind:z.literal('transfer'),team:choices.team}),z.strictObject({kind:z.literal('priority'),priority:choices.priority}),
  z.strictObject({kind:z.literal('deadline'),dueBy:z.iso.datetime().nullable()}),z.strictObject({kind:z.literal('link'),caseId:id}),
  z.strictObject({kind:z.enum(['note','working','blocked','close','reopen'])}),
])
const edit = z.strictObject({requestId:z.uuid(),revision:z.number().int().nonnegative(),note,action})
const money = /\b(?:refund(?:s|ed|ing)?|reimburs(?:e|ed|ing|ement)s?|compensat(?:e|ed|ing|ion)|money back|cash back|price reduction|(?:financial|booking|guest) credit|discount|voucher|(?:rück)?erstatt(?:ung|en|et)|entschädig(?:ung|en)|gutschrift|rabatt|preisnachlass|geld zurück|rembours(?:ement|er)|rimborso|reembolso)\b/iu

function prior(deps:HttpDeps,ticket:TicketState,requestId:string) {
  for (const caseId of ticket.caseIds) {
    const receipt = deps.engine.eventsOfCase(caseId).find(e => e.payload.type === 'ticket.updated' &&
      e.payload.ticketId === ticket.id && e.payload.deskRequest?.id === requestId)?.payload
    if (receipt?.type === 'ticket.updated') return receipt.deskRequest?.signature
  }
}

export function registerTicketDesk(app:Hono<AppEnv>,deps:HttpDeps) {
  app.get('/api/staff/ticket-desk',c => {
    const auth = staffGrant(c,deps,{mutating:false})
    if (!auth.ok) return auth.response
    const world = deps.engine.world()
    const reservations = deps.directory.listReservations().filter(r => r.status === 'upcoming' || r.status === 'in_house')
      .map(r => ({id:r.id,unit:deps.directory.getUnit(r.unitId)?.label ?? r.unitId,checkIn:r.checkIn,checkOut:r.checkOut}))
    const archive = Object.values(world.tickets).filter(t => t.status === 'closed' && !t.mergedInto)
      .sort((a,b) => b.updatedAt.localeCompare(a.updatedAt)).map(t => ticketRow(world,t,viewDeps(deps)))
    return c.json({reservations,archive})
  })
  app.get('/api/staff/ticket-desk/:id',c => {
    const auth = staffGrant(c,deps,{mutating:false})
    if (!auth.ok) return auth.response
    const world = deps.engine.world()
    const ticket = own(world.tickets,asId<TicketId>(c.req.param('id')))
    if (!ticket || ticket.mergedInto) return fail(c,'not_found')
    const refundReview = isCompensationWork(ticket)
    const linkableCaseIds = Object.values(world.cases).filter(cs => cs.status !== 'resolved' && !ticket.caseIds.includes(cs.id) &&
      scopeCovers(ticket.scope,cs) && (!refundReview || validDeskRefund(ticket,[...ticket.caseIds.map(id => own(world.cases,id)),cs]))).map(cs => cs.id)
    return c.json({ticket:ticketRow(world,ticket,viewDeps(deps)),refundReview,linkableCaseIds})
  })
  app.post('/api/staff/ticket-desk/guest-link',async c => {
    const auth = staffGrant(c,deps,{mutating:true})
    if (!auth.ok) return auth.response
    const parsed = await readJson(c,z.strictObject({reservationId:id}))
    if (!parsed.ok) return parsed.response
    const r = deps.directory.getReservation(asId<ReservationId>(parsed.data.reservationId))
    if (!r || !['upcoming','in_house'].includes(r.status)) return fail(c,'not_found')
    const {token,expiresAt} = deps.tokens.issueGuestToken(r.id)
    if (!deps.tokens.verifyGuestToken(token)) return conflict(c)
    return c.json({url:new URL('/c/' + encodeURIComponent(token),deps.config.publicBaseUrl).href,expiresAt})
  })
  app.post('/api/staff/ticket-desk',async c => {
    const auth = staffGrant(c,deps,{mutating:true})
    if (!auth.ok) return auth.response
    const parsed = await readJson(c,create)
    if (!parsed.ok) return parsed.response
    const input = parsed.data
    const cs = own(deps.engine.world().cases,asId<CaseId>(input.caseId))
    if (!cs) return fail(c,'not_found')
    const ticketId = asId<TicketId>('desk-' + hash(auth.staffId,input.requestId).slice(0,32))
    const source = input.source
    const initial = source ? undefined : caseCallFiling(deps,cs.id)
    const ref = source?.kind === 'conversation' ? source.ref : initial?.ref
    const receipt = {id:input.requestId, signature:hash(auth.staffId,input), ...(ref && {primaryCall:{caseId:cs.id,ref}})}
    const actor = {kind:'staff',staffId:auth.staffId} as const
    if (!deps.redactor) return fail(c,'unavailable')
    const clean = deps.redactor.forReservation(cs.reservationId)
    const refund = input.purpose === 'refund_review' || money.test(input.title + ' ' + input.brief)
    const scope = scopeFor(input.scope,cs)
    const events:NewEvent[] = [{actor,payload:{type:'ticket.created',ticketId,caseIds:[cs.id],
      team:input.team,priority:input.priority,scope,category:cs.category ?? 'other',
      title:clean(input.title),guestLabel:'Service follow-up',needsAccess:input.needsAccess,
      ...(input.dueBy ? {dueBy:isoTime(new Date(input.dueBy))} : {}),...(refund ? {skill:'refunds'} : {}),
      brief:{problem:[clean(input.brief)],tried:[],equipment:[],missingEquipment:[],evidence:[],access:{mode:'unknown'},likelyParts:[]},
      derivedFrom:{playbookId:DESK_PLAYBOOK,playbookVersion:1,workRuleId:ticketId},dedupeKey:ticketId}},
      {actor,payload:{type:'ticket.updated',ticketId,changes:{},reason:'Created by the service desk',deskRequest:receipt}}]
    const canFile = () => {
      if (source?.kind === 'manual') return true
      const filing = caseCallFiling(deps,cs.id)
      return (!filing || filing.status === 'operator') &&
        (ref ?? null) === (filing?.ref ?? null)
    }
    await deps.engine.submit(events,w => !own(w.tickets,ticketId) && canFile() && !!w.cases[cs.id] && w.cases[cs.id].status !== 'resolved' &&
      (!refund || validDeskRefund({...input,scope},[w.cases[cs.id]])),{atomic:true})
    const saved = own(deps.engine.world().tickets,ticketId)
    if (saved) return prior(deps,saved,input.requestId) === receipt.signature ? c.json({ticketId}) : conflict(c)
    if (source?.kind === 'conversation' && ref) {
      const filing = caseCallFiling(deps,cs.id)
      if (filing?.ref === ref && (filing.status === 'filed' || filing.status === 'approved') && filing.ticketIds.length)
        return c.json({ticketId:filing.ticketIds[0],ticketIds:filing.ticketIds,alreadyFiled:true})
    }
    return conflict(c)
  })
  app.post('/api/staff/ticket-desk/:id/actions',async c => {
    const auth = staffGrant(c,deps,{mutating:true})
    if (!auth.ok) return auth.response
    const parsed = await readJson(c,edit)
    if (!parsed.ok) return parsed.response
    const input = parsed.data, a = input.action
    const t = own(deps.engine.world().tickets,asId<TicketId>(c.req.param('id')))
    if (!t || !t.caseIds.length) return fail(c,'not_found')
    const cs = deps.engine.world().cases[t.caseIds[0]]
    if (!cs) return fail(c,'not_found')
    const receipt = {id:input.requestId,signature:hash(auth.staffId,input)}
    const actor = {kind:'staff',staffId:auth.staffId} as const
    const changes:TicketUpdated['changes'] = {}
    if (a.kind === 'transfer') { changes.team = a.team; changes.deskProgress = 'queued' }
    if (a.kind === 'working' || a.kind === 'blocked') changes.deskProgress = a.kind
    if (a.kind === 'priority') changes.priority = a.priority
    if (a.kind === 'deadline') changes.dueBy = a.dueBy ? isoTime(new Date(a.dueBy)) : null
    if (!deps.redactor) return fail(c,'unavailable')
    const reason = deps.redactor.forReservation(cs.reservationId)(input.note)
    const events:NewEvent[] = [{actor,payload:{type:'ticket.updated',ticketId:t.id,changes,reason,deskRequest:receipt}}]
    if (a.kind === 'link') events.push({actor,payload:{type:'ticket.case_linked',ticketId:t.id,caseId:asId<CaseId>(a.caseId)}})
    if (a.kind === 'reopen') events.push({actor,payload:{type:'ticket.reopened',ticketId:t.id,reason}})
    const handledContacts = t.caseIds.map(caseId => ({caseId,count:deps.engine.world().cases[caseId].guestContactCount}))
    if (a.kind === 'close') {
      events.push({actor,payload:{type:'ticket.closed',ticketId:t.id,reason:'staff_closed',handledContacts}})
      if (t.contractorId && ['dispatching','dispatched','accepted','scheduled','awaiting_follow_up'].includes(t.status))
        events.push({actor:{kind:'system',component:'service-desk'},payload:{type:'outbound.requested',effectId:deps.ids.next('effect'),to:{kind:'contractor',contractorId:t.contractorId},
          channel:'web',content:{kind:'text',text:'The service team closed this job. No further visit is scheduled.'},relatesTo:{ticketId:t.id,caseId:cs.id}}})
      if (t.needsAccess && t.window && Date.parse(t.window.to) > +deps.clock.now() && ['scheduled','accepted','awaiting_follow_up'].includes(t.status)) {
        const notified = new Set<ReservationId>()
        const affected = t.caseIds.map(id => deps.engine.world().cases[id]).filter(c => c && c.status !== 'resolved')
          .sort((left,right) => Number(right.channel === 'whatsapp') - Number(left.channel === 'whatsapp'))
        for (const guestCase of affected) {
          if (notified.has(guestCase.reservationId)) continue
          notified.add(guestCase.reservationId)
          events.push({actor:{kind:'system',component:'service-desk'},payload:{type:'agent.message_sent',kind:'status',caseId:guestCase.id,
            messageId:deps.ids.next('message'),relatesTo:{ticketId:t.id},text:guestCase.language.startsWith('de') ?
              'Der geplante Besuch in Ihrem Apartment wurde abgesagt. Sie müssen für diesen Termin nicht vor Ort sein.' :
              'The scheduled visit to your apartment has been cancelled. You do not need to be there for this appointment.'}})
        }
      }
    }
    await deps.engine.submit(events,w => {
      const live = own(w.tickets,t.id)
      if (!live || live.mergedInto || deskRevision(w,live) !== input.revision || prior(deps,live,input.requestId)) return false
      if (isCompensationWork(live) && a.kind !== 'close') {
        const linked = live.caseIds.map(id => own(w.cases,id))
        if (a.kind === 'link') linked.push(own(w.cases,asId<CaseId>(a.caseId)))
        if (!validDeskRefund({...live,team:a.kind === 'transfer' ? a.team : live.team},linked)) return false
      }
      if (a.kind === 'reopen') return live.status === 'closed' && live.caseIds.some(id => w.cases[id]?.status !== 'resolved')
      if (live.status === 'closed') return false
      if (a.kind === 'transfer' || a.kind === 'working' || a.kind === 'blocked')
        return ['open','declined'].includes(live.status) && !Object.values(w.questions).some(q => q.ticketId === t.id && q.status === 'open') &&
          !(a.kind === 'transfer' && a.team === live.team) && !(a.kind === live.deskProgress)
      if (a.kind === 'link') {
        const linked = own(w.cases,asId<CaseId>(a.caseId))
        return !!linked && linked.status !== 'resolved' && scopeCovers(live.scope,linked) && !live.caseIds.includes(linked.id)
      }
      if (a.kind === 'close') return handledContacts.every(r => w.cases[r.caseId]?.guestContactCount === r.count)
      return true
    },{atomic:true})
    return prior(deps,t,input.requestId) === receipt.signature ? c.json({ok:true}) : conflict(c)
  })
}
