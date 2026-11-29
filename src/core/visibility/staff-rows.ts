import { compareTicketUrgency, guestAttention } from '../ticket-urgency'
import { bundleKey } from '../knowledge/bundle'
import { contactCallTask, isCallOutQuestion } from '../reconciler/questions'
import { awaitsQuote, quoteEnquiryTarget } from '../reconciler/quote-enquiry'
import { equipmentLabel } from '../reconciler/brief'
import { say as reconcilerText } from '../reconciler/texts'
import { knowledgeQuestion, OFFICE_TEXT, say as decisionText } from '../decision/messages'
import { deskRevision } from '../ticket-desk'
import { WIFI_CHECK } from '../wifi'
import type {
  CaseState,
  Directory,
  EventEnvelope,
  EventPayload,
  IsoTime,
  MediaFinding,
  MediaId,
  MediaPurpose,
  PolicyRules,
  QuestionCard,
  QuestionState,
  Scope,
  StaffCaseRow,
  TicketRow,
  TicketState,
  TicketUpdated,
  ViewDeps,
  WorldState,
} from '@core/contracts'
import { contactCallLabel, pick } from '@shared/i18n'
import { STAFF_LANGUAGE, priorityLabel, teamLabel } from './labels'
import { defaultOptions, followUpLine, questionParts } from './question-card'
import {
  buildingNameOf,
  caseGuestName,
  contractorName,
  takenOverByStaff,
  humanize,
  knowledgeScopeLabel,
  lookup,
  oneLine,
  openQuestionsOf,
  playbookOf,
  scopeLabel,
  staffName,
  unitLabelOf,
} from './shared'
import { addMinutes, clockText, dayPrefix, isAfter } from './time'

/** Rows and cards of the back-office views. Written in STAFF_LANGUAGE (English). */

const L = STAFF_LANGUAGE

// ---------------------------------------------------------------------------------------------------
// Question cards
// ---------------------------------------------------------------------------------------------------

function triedLine(c: CaseState): string | undefined {
  if (c.selfHelp.length === 0) return undefined
  const outcome = (worked: boolean | null | undefined): string =>
    worked === true ? 'worked' : worked === false ? 'did not work' : worked === null ? 'unclear' : 'no result yet'
  return `Tried: ${c.selfHelp.map((a) => `${humanize(a.stepId)} (${outcome(a.worked)})`).join(', ')}`
}

function caseContext(c: CaseState, directory: Directory): string[] {
  const lines = [`${unitLabelOf(directory, c.unitId)} · ${buildingNameOf(directory, c.buildingId)}`, `Category: ${c.category ?? 'not classified yet'}`]
  const tried = triedLine(c)
  if (tried !== undefined) lines.push(tried)
  const summary = c.guestSummary[0]
  if (summary !== undefined) lines.push(`Guest: ${oneLine(summary, 120)}`)
  return lines
}

/** Guests are blocked while their case is not resolved; several cases of one stay count once. */
function waitingGuests(world: WorldState, q: QuestionState): number {
  const reservations = new Set<string>()
  for (const caseId of q.caseIds) {
    const c = lookup(world.cases, caseId)
    if (c !== undefined && c.status !== 'resolved') reservations.add(c.reservationId)
  }
  return reservations.size
}

const SIDE_BY_SIDE: readonly MediaPurpose[] = ['cleanliness', 'damage']
const SEVERITY_ORDER: Record<MediaFinding['severity'], number> = { hygiene: 0, defect: 0, minor: 1, normal: 2 }

/** The finding to point at: one the guest confirmed first, then the most serious; never one the guest rejected. */
function leadingFinding(findings: readonly MediaFinding[]): MediaFinding | undefined {
  const confirmedFirst = (f: MediaFinding): number => (f.confirmedByGuest === true ? 0 : 1)
  return findings
    .filter((f) => f.confirmedByGuest !== false)
    .map((f, order) => ({ f, order }))
    .sort((a, b) => confirmedFirst(a.f) - confirmedFirst(b.f) || SEVERITY_ORDER[a.f.severity] - SEVERITY_ORDER[b.f.severity] || a.order - b.order)[0]?.f
}

const sameRoom = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase()

/**
 * The flat's own reference picture (Directory: unit.referenceMedia, e.g. taken after the last cleaning), of the
 * finding's room. Without a room, the newest one. A reference attached to the case is the last resort.
 */
function referencePicture(c: CaseState, directory: Directory, room: string | undefined): MediaId | undefined {
  const pictures = [...(directory.getUnit(c.unitId)?.referenceMedia ?? [])].sort((a, b) => Date.parse(b.takenAt) - Date.parse(a.takenAt))
  const fromUnit = room === undefined ? pictures[0] : pictures.find((p) => sameRoom(p.room, room))
  return fromUnit?.mediaId ?? c.media.findLast((m) => m.origin === 'reference')?.mediaId
}

/** For cleanliness and damage: the guest's latest analysed picture next to the reference picture of the flat. */
function sideBySide(c: CaseState, directory: Directory): QuestionCard['media'] {
  const guest = c.media.findLast(
    (m) => (m.origin === 'guest' || m.origin === 'live_session') && m.analysis !== undefined && SIDE_BY_SIDE.includes(m.analysis.purpose),
  )
  if (guest === undefined) return undefined
  const finding = leadingFinding(guest.analysis?.findings ?? [])
  const reference = referencePicture(c, directory, finding?.room)
  return {
    guestMediaId: guest.mediaId,
    ...(reference === undefined ? {} : { referenceMediaId: reference }),
    ...(finding?.box === undefined ? {} : { box: { ...finding.box } }),
    ...(finding === undefined ? {} : { label: finding.label }),
  }
}

/** Use the same instruction in the inbox and ticket. Preserve custom questions and their wording. */
function officeInstruction(q: QuestionState, directory: Directory): string {
  if (q.subject.kind !== 'unit_attribute') return q.text
  const { attributeKey: key, unitId } = q.subject
  const unit = unitLabelOf(directory, unitId)
  for (const lang of ['de', 'en'] as const) {
    const fallback = decisionText(OFFICE_TEXT.knowledgeFallback, lang, { unit, key })
    const plain = knowledgeQuestion(key, unit, lang)
    if (plain === fallback) continue
    if (q.text === fallback || q.text === reconcilerText('qKnowledgeText', lang, { unit, key, label: equipmentLabel(key, lang) })) return plain
  }
  return q.text
}

function callReason(q: QuestionState, call: QuestionCard['contactCall']): string {
  if (call?.kind === 'building_management') {
    if (q.why === 'Nur die Hausverwaltung kann die Anlagen des Hauses reparieren und sagen, wann sie wieder laufen; niemand von Arbio fasst sie an (HOW_WE_WORK #11). Ohne Plan nach 15 Minuten erneut anrufen; die Gäste bekommen alle 30 Minuten ein Update.') return reconcilerText('qBuildingWhy', 'de')
    if (q.why === 'Only the building management can repair the building’s own systems and say when they work again; nobody from Arbio touches them (HOW_WE_WORK #11). Call again after 15 minutes without a plan; the guests get an update every 30 minutes.') return reconcilerText('qBuildingWhy', 'en')
  }
  return q.why
}

export function questionCard(world: WorldState, q: QuestionState, directory: Directory, now: number): QuestionCard {
  const first = q.caseIds.map((id) => lookup(world.cases, id)).find((c): c is CaseState => c !== undefined)
  const ticket = q.ticketId && lookup(world.tickets, q.ticketId)
  const contactCall = contactCallTask(world, q, directory, { knowledge: { bundleKey } })
  // One question per card: the first one is asked, the others of a multi-part text follow as context lines.
  const contactName = contactCall?.contacts.length === 1 ? contactCall.contacts[0]!.name : undefined
  const instruction = contactCall ? contactCallLabel(contactCall.kind, 'de', contactName) : officeInstruction(q, directory)
  const [asked = instruction, ...followUps] = questionParts(instruction)
  const context = [...followUps.map(followUpLine), ...(first === undefined ? [] : caseContext(first, directory))]
  if (q.caseIds.length > 1) context.push(`${q.caseIds.length} cases share this question`)
  const media = first === undefined ? undefined : sideBySide(first, directory)
  // Every exception can be answered by a tap: the question's own options, else fixed ones (question-card.ts).
  const options = q.options !== undefined && q.options.length > 0 ? q.options : (defaultOptions(q, asked) ?? q.options)
  const enquiry = quoteEnquiryTarget(world, q, directory, now)
  return {
    ...(media === undefined ? {} : { media }),
    questionId: q.id,
    kind: q.kind,
    team: q.team,
    urgency: q.urgency,
    text: contactCall ? instruction : asked,
    why: callReason(q, contactCall),
    context: contactCall ? [contactCall.work, ...context] : context,
    ...(contactCall && { contactCall: { ...contactCall, instruction: q.text } }),
    ...(q.proposal === undefined ? {} : { proposal: { ...q.proposal } }),
    ...(options === undefined || contactCall ? {} : { options: [...options] }),
    ...(ticket && q.subject.kind === 'contractor_cost' && isCallOutQuestion(q,ticket,{knowledge:{bundleKey}}) ? {afterHoursCallOut:true as const} : {}),
    ...(q.amount === undefined ? {} : { amount: { ...q.amount } }),
    ...(q.subject.kind === 'external_contractor' && q.subject.quote
      ? { quoteOptions: q.subject.quote.options.map(({ label, window, cost }) => ({ label, window: { ...window }, ...(cost ? { cost: { ...cost } } : {}) })) } : {}),
    ...(enquiry && !enquiry.outstanding ? { canRequestQuote: true } : {}),
    ...(awaitsQuote(world, q, directory, now) ? { awaitingOffer: true } : {}),
    waitingGuests: waitingGuests(world, q),
    waitingSince: q.askedAt,
    caseIds: [...q.caseIds],
    ...(q.ticketId === undefined ? {} : { ticketId: q.ticketId }),
    scopeHint: q.scopeHint,
    scopeLabel: knowledgeScopeLabel(q.scopeHint, directory, L),
  }
}

/** Urgent first, then the question that blocks the most guests, then the one that has waited longest. */
export function compareQuestionCards(a: QuestionCard, b: QuestionCard): number {
  const urgency = (card: QuestionCard): number => (card.urgency === 'now' ? 0 : 1)
  return urgency(a) - urgency(b) || b.waitingGuests - a.waitingGuests || Date.parse(a.waitingSince) - Date.parse(b.waitingSince)
}

// ---------------------------------------------------------------------------------------------------
// Case rows
// ---------------------------------------------------------------------------------------------------

/** Since when the guest waits for us (not for themselves). */
function waitingSince(world: WorldState, c: CaseState): IsoTime | undefined {
  switch (c.status) {
    case 'handed_over':
      return c.handover?.at ?? c.lastGuestActivityAt
    case 'waiting_staff':
      return openQuestionsOf(world, c).map((q) => q.askedAt).sort()[0] ?? c.lastGuestActivityAt
    case 'waiting_contractor': {
      const tickets = c.ticketIds.map((id) => lookup(world.tickets, id)).filter((t): t is TicketState => t !== undefined && t.status !== 'closed')
      return tickets.map((t) => t.dispatchedAt ?? t.createdAt).sort()[0] ?? c.lastGuestActivityAt
    }
    case 'open':
      return c.lastGuestActivityAt
    case 'waiting_guest':
    case 'resolved':
      return undefined
  }
}

export function caseHeadline(c: CaseState, deps: Pick<ViewDeps, 'playbooks'>): string {
  const summary = c.guestSummary[0]
  if (summary !== undefined) return oneLine(summary, 120)
  const playbook = playbookOf(c, deps.playbooks)
  if (playbook !== undefined) return pick(playbook.title, L)
  const lastGuest = c.transcript.findLast((m) => m.from === 'guest')
  return lastGuest === undefined ? 'New case' : oneLine(lastGuest.text, 120)
}

function staffHandler(owner: CaseState['owner'], deps: ViewDeps): StaffCaseRow['staffHandler'] {
  if (owner.kind !== 'staff') return
  const { staffId } = owner
  const viewer = deps.staffViewer
  if (viewer?.ownerId === staffId) return { kind: 'self' }
  const name = viewer?.members.find(person => person.id === staffId)?.name || staffName(deps.directory, staffId)
  if (name && name !== staffId) return { kind: 'named', name }
  if (viewer?.canReclaim(staffId)) return { kind: 'available' }
}

export function caseRow(world: WorldState, c: CaseState, deps: ViewDeps): StaffCaseRow {
  const since = waitingSince(world, c)
  const handler = staffHandler(c.owner, deps)
  const last = c.transcript.at(-1)
  return {
    caseId: c.id,
    ...(last && { chat: {
      guestName: caseGuestName(c, deps.directory),
      at: last.at,
      from: last.from,
      preview: oneLine(last.text, 140),
      hasAttachment: last.mediaIds.length > 0,
    } }),
    unitLabel: unitLabelOf(deps.directory, c.unitId),
    buildingName: buildingNameOf(deps.directory, c.buildingId),
    category: c.category,
    status: c.status,
    headline: caseHeadline(c, deps),
    handledBy: takenOverByStaff(c) ? 'team' : 'assistant',
    ...(handler && { staffHandler: handler }),
    signals: [...new Set(c.signals.map((s) => s.kind))],
    openedAt: c.openedAt,
    ...(since === undefined ? {} : { waitingSince: since }),
    ...(c.handover === undefined ? {} : { handoverReason: c.handover.reason }),
    source: c.source,
  }
}

/** Cases a person has to look at first, then the guest who has waited longest. */
export function compareCaseRows(a: StaffCaseRow, b: StaffCaseRow): number {
  const needsPerson = (row: StaffCaseRow): number => (row.status === 'handed_over' || row.status === 'waiting_staff' ? 0 : 1)
  const since = (row: StaffCaseRow): number => (row.waitingSince === undefined ? Number.POSITIVE_INFINITY : Date.parse(row.waitingSince))
  return needsPerson(a) - needsPerson(b) || since(a) - since(b) || Date.parse(b.openedAt) - Date.parse(a.openedAt)
}

// ---------------------------------------------------------------------------------------------------
// Ticket rows
// ---------------------------------------------------------------------------------------------------

interface NextStep {
  owner: TicketRow['owner']
  actionTeam?: TicketRow['team']
  questionId?: QuestionCard['questionId']
  nextCall?: TicketRow['nextCall']
  text: string
}

function nextStep(world: WorldState, t: TicketState, directory: Directory, rules: PolicyRules, now: Date): NextStep {
  const question = Object.values(world.questions).find((q) => q.ticketId === t.id && q.status === 'open')
  if (question !== undefined) {
    const call = contactCallTask(world, question, directory, { knowledge: { bundleKey } })
    const contactName = call?.contacts.length === 1 ? call.contacts[0]!.name : undefined
    const instruction = call ? contactCallLabel(call.kind, L, contactName) : officeInstruction(question, directory)
    return {
      owner: 'staff', actionTeam: question.team, questionId: question.id, text: `${teamLabel(question.team, L)}: ${oneLine(instruction, 120)}`,
      ...(call && { nextCall: { kind: call.kind, ...(contactName && { contactName }) } }),
    }
  }
  if (t.status === 'open' && (t.deskProgress || ['guest_comms','central_ops','guest_experience','finance'].includes(t.team))) {
    const team = teamLabel(t.team,L)
    const next = t.deskProgress === 'working' ? 'is working on this ticket' : t.deskProgress === 'blocked' ? 'is waiting for a follow-up' : 'has the next action'
    return {owner:'staff',actionTeam:t.team,text:team + ' ' + next}
  }
  const who = contractorName(directory, t.contractorId) ?? 'The contractor'
  const tz = directory.getBuilding(t.scope.buildingId)?.timezone ?? rules.backOffice.timezone
  switch (t.status) {
    case 'open':
      return { owner: 'agent', text: 'Find a contractor and send the job' }
    case 'declined':
      return { owner: 'agent', text: 'Find another contractor (the last one declined)' }
    case 'dispatching':
      return { owner: 'agent', text: `Sending the job to ${who}` }
    case 'dispatched': {
      const escalation = t.dispatchedAt === undefined ? '' : `, escalation at ${clockText(addMinutes(t.dispatchedAt, rules.contractor.escalateAfterMinutes), tz)}`
      return { owner: 'contractor', text: `${who} has to accept the job (reminders sent: ${t.remindersSent}${escalation})` }
    }
    case 'accepted':
      return { owner: 'contractor', text: `${who} has to give a time` }
    case 'scheduled': {
      const window = t.window === undefined ? '' : ` ${clockText(new Date(t.window.from), tz)}–${clockText(new Date(t.window.to), tz)}`
      const late = t.window !== undefined && isAfter(now, t.window.to) ? ' (window passed, no report yet)' : ''
      return { owner: 'contractor', text: `${who} comes${window}${late}` }
    }
    case 'awaiting_follow_up': {
      const part = t.reports.at(-1)?.details.partNeeded
      return { owner: 'contractor', text: `${who} has to come back${part === undefined ? '' : ` (part: ${oneLine(part, 60)})`}` }
    }
    case 'done_unconfirmed':
      return { owner: 'guest', text: 'The guest has to confirm that it works' }
    case 'closed':
      return { owner: 'agent', text: 'Nothing, closed' }
  }
}

// ---------------------------------------------------------------------------------------------------
// The latest change of a ticket, in plain words
// ---------------------------------------------------------------------------------------------------

type TicketChange = TicketState['changes'][number]

interface ChangeContext {
  directory: Directory
  now: Date
  timeZone: string
}

function whenText(value: IsoTime, ctx: ChangeContext): string {
  const date = new Date(value)
  return `${dayPrefix(date, ctx.now, ctx.timeZone, L)}${clockText(date, ctx.timeZone)}`
}

function updatedText(changes: TicketUpdated['changes'], ctx: ChangeContext): string {
  const parts: string[] = []
  if (changes.window === null) parts.push('time window removed')
  else if (changes.window !== undefined) parts.push(`new time window ${whenText(changes.window.from, ctx)}–${clockText(new Date(changes.window.to), ctx.timeZone)}`)
  if (changes.dueBy === null) parts.push('deadline removed')
  else if (changes.dueBy !== undefined) parts.push(`due by ${whenText(changes.dueBy, ctx)}`)
  if (changes.priority !== undefined) parts.push(`priority ${priorityLabel(changes.priority, L)}`)
  if (changes.scope !== undefined) parts.push(`now for ${scopeLabel(changes.scope, ctx.directory, L)}`)
  if (changes.brief !== undefined) parts.push('job brief updated')
  if (changes.title !== undefined) parts.push('new title')
  if (changes.guestLabel !== undefined) parts.push('new wording for the guest')
  return parts.length === 0 ? 'Ticket changed' : `Changed: ${parts.join(', ')}`
}

function mergedText(count: number, scope: Scope, ctx: ChangeContext): string {
  return `Merged with ${count} other ticket${count === 1 ? '' : 's'}, now for ${scopeLabel(scope, ctx.directory, L)}`
}

/** The event behind a recorded change: the fold keeps only time and reason, the log knows what changed. */
function changeEvent(events: readonly EventEnvelope[], t: TicketState, change: TicketChange): EventPayload | undefined {
  return events.findLast((e) => {
    const p = e.payload
    if (e.at !== change.at) return false
    if (p.type === 'ticket.updated') return p.ticketId === t.id && p.reason === change.reason
    return p.type === 'ticket.merged' && p.survivorTicketId === t.id && p.reason === change.reason
  })?.payload
}

function changeText(world: WorldState, t: TicketState, change: TicketChange, events: readonly EventEnvelope[], ctx: ChangeContext): string {
  const p = changeEvent(events, t, change)
  if (p?.type === 'ticket.updated') return updatedText(p.changes, ctx)
  if (p?.type === 'ticket.merged') return mergedText(p.mergedTicketIds.filter((id) => id !== t.id).length, p.scope, ctx)
  // Without the log: a merge is recognisable by the tickets it closed at that moment.
  const absorbed = Object.values(world.tickets).filter((other) => other.mergedInto === t.id && other.closedAt === change.at)
  return absorbed.length > 0 ? mergedText(absorbed.length, t.scope, ctx) : 'Ticket details changed'
}

function lastChange(world: WorldState, t: TicketState, deps: ViewDeps, events: readonly EventEnvelope[]): TicketRow['lastChange'] {
  const latest = t.changes.reduce<TicketChange | undefined>((best, change) => (best === undefined || !isAfter(best.at, change.at) ? change : best), undefined)
  if (latest === undefined) return undefined
  const ctx: ChangeContext = { directory: deps.directory, now: deps.clock.now(), timeZone: deps.directory.getBuilding(t.scope.buildingId)?.timezone ?? deps.policyRules.backOffice.timezone }
  const reason = latest.reason.trim()
  return { at: latest.at, text: changeText(world, t, latest, events, ctx), ...(reason === '' ? {} : { reason }) }
}

/** events: the log or part of it; with it the latest change says exactly what changed. */
export function ticketRow(world: WorldState, t: TicketState, deps: ViewDeps, events: readonly EventEnvelope[] = []): TicketRow {
  const step = nextStep(world, t, deps.directory, deps.policyRules, deps.clock.now())
  const attention = guestAttention(world,t,deps.clock.now())
  const name = contractorName(deps.directory, t.contractorId)
  const change = lastChange(world, t, deps, events)
  const resolvedCases = t.caseIds.flatMap(caseId => {
    const linked = lookup(world.cases, caseId)
    return linked?.status === 'resolved' ? [{ caseId, unitLabel: unitLabelOf(deps.directory, linked.unitId) }] : []
  })
  return {
    ticketId: t.id,
    category: t.category,
    ...(attention ? {attention} : {}),
    revision:deskRevision(world,t),
    ...(t.caseIds.some(id=>world.cases[id]?.channel==='whatsapp') ? {sourceChannel:'whatsapp' as const} : {}),
    ...(t.deskProgress ? {deskProgress:t.deskProgress} : {}),
    title: t.title,
    ...(t.derivedFrom.workRuleId === WIFI_CHECK ? { wifiDiagnostics: t.brief.problem } : {}),
    team: t.team,
    scope: t.scope,
    scopeLabel: scopeLabel(t.scope, deps.directory, L),
    priority: t.priority,
    status: t.status,
    nextStep: step.text,
    ...(step.questionId && { nextQuestionId: step.questionId }),
    ...(step.nextCall && { nextCall: step.nextCall }),
    owner: step.owner,
    ...(step.actionTeam && { actionTeam: step.actionTeam }),
    ...(t.contractorId === undefined ? {} : { contractorId: t.contractorId }),
    ...(name === undefined ? {} : { contractorName: name }),
    ...(t.dueBy === undefined ? {} : { dueBy: t.dueBy }),
    ...(t.window === undefined ? {} : { window: { ...t.window } }),
    caseIds: [...t.caseIds],
    ...(resolvedCases.length > 0 && { resolvedCases }),
    ...(t.externalId === undefined ? {} : { externalId: t.externalId }),
    ...(change === undefined ? {} : { lastChange: change }),
  }
}

export const compareTicketRows = compareTicketUrgency
