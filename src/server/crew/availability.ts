import { asId, isoTime, type Contractor, type EffectId, type EffectState, type HttpDeps, type WorldState } from '@core/contracts'
import { CASE_CATEGORIES } from '@core/contracts'
import { categoryLabelDe } from '@core/knowledge/text'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { readJson } from '../http/body'
import { own } from '../http/guards'
import { conflict, fail } from '../http/respond'
import type { AppEnv } from '../http/types'

export interface CrewNotice {
  id: string
  at: string
  text: string
  availability?: 'open' | 'replied' | 'closed'
}

export function deliveredEnquiry(world: WorldState, effect: EffectState | undefined) {
  if (!effect || effect.status !== 'delivered') return
  const req = effect.request
  if (req.channel !== 'web' || req.purpose !== 'availability_enquiry' ||
      req.content.kind !== 'text' || req.to.kind !== 'contractor') return
  const ticket = own(world.tickets,req.relatesTo.ticketId)
  if (!ticket || (req.relatesTo.caseId && !ticket.caseIds.includes(req.relatesTo.caseId))) return
  return {ticket,contractorId:req.to.contractorId}
}

function enquiry(deps: HttpDeps, member: Contractor, effect: EffectState | undefined) {
  if (!effect) return
  const delivered = deliveredEnquiry(deps.engine.world(),effect)
  if (delivered?.contractorId !== member.id) return
  const {ticket} = delivered
  const receipt = 'crew-availability:' + effect.id
  const received = () => {
    for (const id of ticket.caseIds) {
      const reply = deps.engine.eventsOfCase(id).find(({actor,payload}) => actor.kind === 'contractor' && actor.contractorId === member.id &&
        payload.type === 'external.message_received' && payload.availabilityEnquiry?.effectId === effect.id &&
        payload.availabilityEnquiry.contractorId === member.id && payload.availabilityEnquiry.ticketId === ticket.id)?.payload
      if (reply?.type === 'external.message_received') return reply
    }
  }
  const open = !ticket.contractorId && !ticket.mergedInto && ['open','declined'].includes(ticket.status)
  return { ticket, ticketId:ticket.id, receipt, received, open }
}

export function availabilityNotice(deps: HttpDeps, member: Contractor, effect: EffectState): CrewNotice | undefined {
  const item = enquiry(deps,member,effect)
  if (!item) return
  const category = CASE_CATEGORIES.find(category => category === item.ticket.category)
  const city = deps.directory.getBuilding(item.ticket.scope.buildingId)?.address.city
  const subject = category ? categoryLabelDe(category) : 'Serviceeinsatz'
  return {
    id:effect.id, at:effect.requestedAt,
    text:`Terminanfrage für ${subject}${city ? ' in ' + city : ''}. Wann wären ein früher und ein regulärer Termin möglich? Bitte nenne auch Anfahrt, Stundensatz und einen möglichen Notdienstzuschlag.`,
    availability:item.received() ? 'replied' : item.open ? 'open' : 'closed',
  }
}

const answer = z.strictObject({text:z.string().trim().min(1).max(700)})

export function registerAvailabilityReply(app: Hono<AppEnv>, deps: HttpDeps, contractor: (c:Context<AppEnv>) => Contractor | undefined) {
  app.post('/api/crew/notices/:id/reply',async c => {
    const member = contractor(c)
    if (!member) return fail(c,'unauthorized')
    const effectId = asId<EffectId>(c.req.param('id'))
    const item = enquiry(deps,member,own(deps.engine.world().effects,effectId))
    if (!item) return fail(c,'not_found')
    const body = await readJson(c,answer)
    if (!body.ok) return body.response
    const text = body.data.text
    const previous = item.received()
    if (previous) return previous.text === text ? c.json({ok:true}) : conflict(c)
    if (!item.open) return conflict(c)
    await deps.engine.handleContractorMessages([{
      availabilityReplyTo:effectId, contractorId:member.id, ticketId:item.ticketId,
      fromE164:'', providerMessageId:item.receipt, at:isoTime(deps.clock.now()), text,
    }])
    return item.received()?.text === text ? c.json({ok:true}) : conflict(c)
  })
}
