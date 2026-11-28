import type {
  ContractorJobView,
  CraftsmanBrief,
  Directory,
  Guest,
  LanguageTag,
  TicketId,
  TicketState,
  ViewDeps,
  WorldState,
} from '@core/contracts'
import { priorityLabel, text } from './labels'
import { lookup } from './shared'
import { clockText, dayPrefix, windowText } from './time'

/**
 * The job a craftsman gets on WhatsApp. Briefs are written without guest data, but they are built from what
 * guests wrote, so every text is scrubbed once more: the names, phone numbers and e-mail addresses of the
 * guests of the ticket's cases, any phone number or e-mail address, and any amount of money.
 */

const EMAIL = /[\w.+-]+@[\w-]+(\.[\w-]+)+/g
const PHONE = /(?:\+|\b0)\d[\d\s()/-]{6,}\d/g
/** "€ 180", "EUR300", "180 €", "4.380,00 EUR", "180,- €" and "4.380,– Euro" (German price notation). */
const MONEY = /(?:€|\bEUR)\s?\d[\d.,]*(?:[,.][-–])?|\d[\d.,]*(?:[,.]?[-–])?\s?(?:€|\bEUR\b|\beuros?\b)/gi

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function guestsOf(world: WorldState, ticket: TicketState, directory: Directory): Guest[] {
  const reservationIds = new Set<string>(ticket.scope.level === 'reservation' ? [ticket.scope.reservationId] : [])
  for (const caseId of ticket.caseIds) {
    const c = lookup(world.cases, caseId)
    if (c !== undefined) reservationIds.add(c.reservationId)
  }
  return directory
    .listReservations()
    .filter((r) => reservationIds.has(r.id))
    .map((r) => directory.getGuest(r.guestId))
    .filter((g): g is Guest => g !== undefined)
}

type Scrub = (value: string) => string

function scrubber(guests: Guest[], replacement: string): Scrub {
  const names = guests.flatMap((g) => [g.displayName, ...g.displayName.split(/\s+/)]).filter((n) => n.trim().length >= 3)
  const contacts = guests.flatMap((g) => [g.phoneE164, g.email]).filter((v): v is string => v !== undefined && v !== '')
  const exact = [...new Set([...contacts, ...names])].sort((a, b) => b.length - a.length)
  const personal = exact.length === 0 ? undefined : new RegExp(`(?<!\\p{L})(?:${exact.map(escapeRegExp).join('|')})(?!\\p{L})`, 'giu')
  return (value) => {
    const withoutPeople = personal === undefined ? value : value.replace(personal, replacement)
    return withoutPeople.replace(EMAIL, replacement).replace(PHONE, '').replace(MONEY, '').replace(/[ \t]{2,}/g, ' ').trim()
  }
}

function scrubBrief(brief: CraftsmanBrief, scrub: Scrub): CraftsmanBrief {
  return {
    problem: brief.problem.map(scrub),
    tried: brief.tried.map((t) => ({ step: scrub(t.step), outcome: t.outcome })),
    equipment: brief.equipment.map((e) => ({ key: e.key, label: scrub(e.label), value: scrub(e.value), source: e.source })),
    missingEquipment: [...brief.missingEquipment],
    evidence: brief.evidence.map((e) => ({
      mediaId: e.mediaId,
      label: scrub(e.label),
      ...(e.box === undefined ? {} : { box: { ...e.box } }),
      ...(e.atSeconds === undefined ? {} : { atSeconds: e.atSeconds }),
    })),
    access: { mode: brief.access.mode, ...(brief.access.window === undefined ? {} : { window: { ...brief.access.window } }) },
    likelyParts: brief.likelyParts.map(scrub),
  }
}

const bullet = (line: string): string => `- ${line}`

interface JobText {
  view: Omit<ContractorJobView, 'messageText' | 'quickReplies'>
  wayIn: string[]
  now: Date
  timeZone: string
  language: LanguageTag
}

function accessLine(job: JobText): string {
  const { access } = job.view.brief
  const window = access.window === undefined ? '' : windowText(access.window, job.now, job.timeZone, job.language)
  if (access.mode === 'unknown') return text('job.access.unknown', job.language)
  return text(`job.access.${access.mode}`, job.language, { window }).trim()
}

function whenLine(job: JobText): string | undefined {
  const { view, now, timeZone, language } = job
  if (view.window !== undefined) return text('job.window', language, { window: windowText(view.window, now, timeZone, language) })
  if (view.dueBy === undefined) return undefined
  const due = new Date(view.dueBy)
  return text('job.due', language, { day: dayPrefix(due, now, timeZone, language), time: clockText(due, timeZone) })
}

function messageText(job: JobText): string {
  const { view, language } = job
  const { brief } = view
  const address = `${view.address.street}, ${view.address.postalCode} ${view.address.city}`
  const unit = view.floor === undefined ? view.unitLabel : `${view.unitLabel}, ${text('job.floor', language, { floor: view.floor })}`
  const lines: string[] = [text('job.header', language, { priority: priorityLabel(view.priority, language) }), view.title, text('job.where', language, { address, unit })]
  if (brief.problem.length > 0) lines.push(text('job.problem', language), ...brief.problem.map(bullet))
  if (brief.tried.length > 0) lines.push(text('job.tried', language), ...brief.tried.map((t) => bullet(`${t.step}: ${text(`job.outcome.${t.outcome}`, language)}`)))
  if (brief.equipment.length > 0) lines.push(text('job.equipment', language), ...brief.equipment.map((e) => bullet(`${e.label}: ${e.value}`)))
  if (brief.missingEquipment.length > 0) lines.push(text('job.missingEquipment', language, { keys: brief.missingEquipment.join(', ') }))
  if (brief.likelyParts.length > 0) lines.push(text('job.parts', language, { parts: brief.likelyParts.join(', ') }))
  if (view.mediaIds.length > 0) lines.push(text('job.evidence', language, { count: view.mediaIds.length }))
  lines.push(accessLine(job))
  if (job.wayIn.length > 0) lines.push(text('job.way', language, { steps: job.wayIn.join(' → ') }))
  const when = whenLine(job)
  if (when !== undefined) lines.push(when)
  lines.push(text('job.reply', language))
  return lines.join('\n')
}

function quickReplies(ticket: TicketState, language: LanguageTag): { id: string; label: string }[] {
  const reply = (id: 'accept' | 'decline' | 'done') => ({ id: `${id}:${ticket.id}`, label: text(`job.reply.${id}`, language) })
  switch (ticket.status) {
    case 'open':
    case 'dispatching':
    case 'dispatched':
      return [reply('accept'), reply('decline')]
    case 'accepted':
    case 'scheduled':
    case 'awaiting_follow_up':
      return [reply('done')]
    // Reported done, declined or closed: nothing left to tap.
    case 'done_unconfirmed':
    case 'declined':
    case 'closed':
      return []
  }
}

export function contractorJob(world: WorldState, ticketId: TicketId, deps: ViewDeps, language: LanguageTag): ContractorJobView {
  const ticket = lookup(world.tickets, ticketId)
  if (ticket === undefined) throw new Error(`ticket not found: ${ticketId}`)
  const building = deps.directory.getBuilding(ticket.scope.buildingId)
  const unit = ticket.scope.level === 'building' ? undefined : deps.directory.getUnit(ticket.scope.unitId)
  const scrub = scrubber(guestsOf(world, ticket, deps.directory), text('job.guest', language))
  const brief = scrubBrief(ticket.brief, scrub)
  const view: JobText['view'] = {
    ticketId: ticket.id,
    title: scrub(ticket.title),
    priority: ticket.priority,
    address: building?.address ?? { street: '', postalCode: '', city: '', country: '' },
    unitLabel: unit?.label ?? building?.name ?? '',
    ...(unit?.floor === undefined ? {} : { floor: unit.floor }),
    brief,
    ...(ticket.dueBy === undefined ? {} : { dueBy: ticket.dueBy }),
    ...(ticket.window === undefined ? {} : { window: { ...ticket.window } }),
    mediaIds: brief.evidence.map((e) => e.mediaId),
  }
  const wayIn = [...(unit?.checkInSteps ?? [])].sort((a, b) => a.order - b.order).map((s) => scrub(s.title))
  const timeZone = building?.timezone ?? deps.policyRules.backOffice.timezone
  return {
    ...view,
    messageText: messageText({ view, wayIn, now: deps.clock.now(), timeZone, language }),
    quickReplies: quickReplies(ticket, language),
  }
}
