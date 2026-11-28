import { asId } from '@core/contracts'
import type {
  CaseId,
  Contractor,
  ContractorId,
  CoreDeps,
  Money,
  NewEvent,
  PolicyVerdict,
  QuestionAsked,
  QuestionState,
  QuestionSubject,
  TicketState,
  TimeWindow,
  WorldState,
} from '@core/contracts'
import { pick } from '@shared/i18n'
import { equipmentLabel } from './brief'
import { timeZoneOf } from './contractors'
import { placeLabel } from './dispatch-events'
import { BUILDING_MANAGEMENT_SKILL, isOpenTicket, knowledgeScopeOf, RECONCILER, unique, unitOf, urgencyFor } from './keys'
import { BACK_OFFICE_LANGUAGE, priorityWord, say, shortTitle } from './texts'
import { formatLocal, formatMoney, formatWindow } from './time'

/**
 * The questions the reconciler puts to the back office: one precise question each, with the agent's own
 * proposal where it has one, instead of a guess. Each is asked once per ticket; the answer is routed back
 * by its subject (see react.ts). Written in the back-office language.
 */

const L = BACK_OFFICE_LANGUAGE

type SubjectKind = QuestionSubject['kind']

export function questionsOfTicket(world: WorldState, ticket: TicketState, kind?: SubjectKind): QuestionState[] {
  return Object.values(world.questions).filter((q) => q.ticketId === ticket.id && (kind === undefined || q.subject.kind === kind))
}

export function hasOpenQuestion(world: WorldState, ticket: TicketState, kinds: readonly SubjectKind[]): boolean {
  return questionsOfTicket(world, ticket).some((q) => q.status === 'open' && kinds.includes(q.subject.kind))
}

export function answered(world: WorldState, ticket: TicketState, kind: SubjectKind, decision: 'approve' | 'reject'): QuestionState | undefined {
  return questionsOfTicket(world, ticket, kind)
    .filter((q) => q.status === 'answered' && q.answer?.decision === decision)
    .sort((a, b) => (a.askedAt < b.askedAt ? 1 : -1))[0]
}

function ask(ticket: TicketState, deps: CoreDeps, fields: Omit<QuestionAsked, 'type' | 'questionId' | 'caseIds' | 'ticketId' | 'scopeHint'> & { scopeHint?: QuestionAsked['scopeHint'] }): NewEvent {
  return {
    actor: RECONCILER,
    payload: {
      type: 'question.asked',
      questionId: deps.ids.next('question'),
      caseIds: [...ticket.caseIds],
      ticketId: ticket.id,
      scopeHint: knowledgeScopeOf(ticket.scope),
      ...fields,
    },
  }
}

function bundle(deps: CoreDeps, ticket: TicketState, kind: QuestionAsked['kind'], topic: string): string {
  return deps.knowledge.bundleKey({ kind, topic: `${topic}:${ticket.id}`, scope: knowledgeScopeOf(ticket.scope) })
}

/**
 * An approval question names its contractor in the bundle key ("…|contractor:<id>"), so that the answer
 * approves exactly that contractor (and, for a call-out, the amount of the question) and nobody else.
 */
const CONTRACTOR_PIN = '|contractor:'

function pinned(bundleKey: string, contractor: Contractor): string {
  return `${bundleKey}${CONTRACTOR_PIN}${contractor.id}`
}

/** The contractor an approval question was asked about; undefined for questions that name none. */
export function pinnedContractorId(question: QuestionState): ContractorId | undefined {
  const at = question.bundleKey.lastIndexOf(CONTRACTOR_PIN)
  return at === -1 ? undefined : asId<ContractorId>(question.bundleKey.slice(at + CONTRACTOR_PIN.length))
}

/**
 * The after-hours call-out questions for the ticket's next visit: asked since its last dispatch. A cost
 * estimate (same subject, other bundle) or the call-out approved for an earlier visit never approves a new
 * call-out fee; every call-out is approved on its own.
 */
export function callOutQuestions(world: WorldState, ticket: TicketState, deps: CoreDeps): QuestionState[] {
  return questionsOfTicket(world, ticket, 'contractor_cost').filter((q) => isCallOutQuestion(q, ticket, deps) && (ticket.dispatchedAt === undefined || q.askedAt >= ticket.dispatchedAt))
}

/** Whether a contractor_cost question asked about an after-hours call-out (and not about a craftsman's estimate). */
export function isCallOutQuestion(question: QuestionState, ticket: TicketState, deps: CoreDeps): boolean {
  const base = bundle(deps, ticket, 'approval', 'contractor_cost_after_hours')
  return question.bundleKey === base || question.bundleKey.startsWith(`${base}${CONTRACTOR_PIN}`)
}

/** The work in the back office's language: the rule's own title where the ticket comes from a rule. */
function work(ticket: TicketState, deps: CoreDeps): string {
  const rule = deps.playbooks.byId[ticket.derivedFrom.playbookId]?.work.find((r) => r.id === ticket.derivedFrom.workRuleId)
  return shortTitle(rule === undefined ? ticket.title : pick(rule.title, L))
}

/** " (above the approval limit of 150.00 EUR)" where the amount is above the rules' limit. */
function overLimit(amount: Money, deps: CoreDeps): string {
  const limit = deps.policyRules.contractor.costApprovalAbove
  return amount.amountMinor > limit.amountMinor ? say('overLimit', L, { limit: formatMoney(limit, L) }) : ''
}

function ownerNote(verdict: PolicyVerdict): string {
  return verdict.ownerConsent === true ? say('ownerConsent', L) : ''
}

/** The policy's own labels of the rules that fired, for a refusal. */
export function ruleLabels(verdict: PolicyVerdict, deps: CoreDeps): string {
  const labels = unique(verdict.ruleIds).map((id) => deps.policy.describeRule(id, L))
  return labels.length === 0 ? '' : ` (${labels.map((l) => l.charAt(0).toLowerCase() + l.slice(1)).join('; ')})`
}

// ---------------------------------------------------------------------------------------------------

export function externalApprovalQuestion(world: WorldState, ticket: TicketState, contractor: Contractor, window: TimeWindow | undefined, verdict: PolicyVerdict, deps: CoreDeps): NewEvent {
  const timeZone = timeZoneOf(ticket, deps)
  const when = window === undefined ? '' : say('qExternalWhen', L, { window: formatWindow(window, timeZone, L) })
  return ask(ticket, deps, {
    kind: 'approval',
    subject: { kind: 'external_contractor', ticketId: ticket.id },
    team: verdict.approverTeam ?? deps.policyRules.contractor.approvalTeam,
    urgency: urgencyFor(ticket.priority),
    text: say('qExternalText', L, { name: contractor.name, place: placeLabel(world, ticket, deps), work: work(ticket, deps) }),
    why: say('qExternalWhy', L, { rules: '' }),
    proposal: { answer: say('qExternalAnswer', L, { name: contractor.name, when }), basis: say('qExternalBasis', L, { name: contractor.name }) },
    options: [say('optApprove', L), say('optReject', L)],
    bundleKey: pinned(bundle(deps, ticket, 'approval', 'external_contractor'), contractor),
  })
}

/** The two options of an after-hours call-out, as the question lists them. */
export function afterHoursOptions(contractor: Contractor, fee: Money, nextSlot: TimeWindow | undefined, timeZone: string): { now: string; next?: string } {
  return {
    now: say('optNow', L, { name: contractor.name, fee: formatMoney(fee, L) }),
    ...(nextSlot === undefined ? {} : { next: say('optNext', L, { slot: formatLocal(nextSlot.from, timeZone, L) }) }),
  }
}

export function afterHoursCostQuestion(
  world: WorldState,
  ticket: TicketState,
  contractor: Contractor,
  fee: Money,
  nextSlot: TimeWindow | undefined,
  verdict: PolicyVerdict,
  deps: CoreDeps,
): NewEvent {
  const timeZone = timeZoneOf(ticket, deps)
  const options = afterHoursOptions(contractor, fee, nextSlot, timeZone)
  const urgent = ticket.priority === 'emergency' || ticket.priority === 'high'
  const params = { name: contractor.name, fee: formatMoney(fee, L), work: work(ticket, deps), place: placeLabel(world, ticket, deps) }
  const text = nextSlot === undefined ? say('qAfterHoursOne', L, params) : say('qAfterHoursTwo', L, { ...params, slot: formatLocal(nextSlot.from, timeZone, L) })
  const due = ticket.dueBy === undefined ? '' : say('dueNote', L, { due: formatLocal(ticket.dueBy, timeZone, L) })
  const external = contractor.external ? say('qAlsoExternal', L, { name: contractor.name }) : ''
  return ask(ticket, deps, {
    kind: 'approval',
    subject: { kind: 'contractor_cost', ticketId: ticket.id },
    team: verdict.approverTeam ?? deps.policyRules.contractor.approvalTeam,
    urgency: urgencyFor(ticket.priority),
    text,
    why: `${say('qAfterHoursWhy', L, { name: contractor.name, rules: overLimit(fee, deps) })}${due}${ownerNote(verdict)}${external}`,
    proposal: {
      answer: urgent || options.next === undefined ? options.now : options.next,
      basis: say(urgent ? 'basisUrgent' : 'basisNotUrgent', L, { priority: priorityWord(ticket.priority, L) }),
    },
    options: options.next === undefined ? [options.now, say('optReject', L)] : [options.now, options.next],
    amount: fee,
    bundleKey: pinned(bundle(deps, ticket, 'approval', 'contractor_cost_after_hours'), contractor),
  })
}

export function costEstimateQuestion(world: WorldState, ticket: TicketState, contractor: Contractor | undefined, amount: Money, note: string, verdict: PolicyVerdict, deps: CoreDeps): NewEvent {
  const name = contractor?.name ?? say('theCraftsman', L)
  const report = note === '' ? '' : say('qEstimateReport', L, { note })
  return ask(ticket, deps, {
    kind: 'approval',
    subject: { kind: 'contractor_cost', ticketId: ticket.id },
    team: verdict.approverTeam ?? deps.policyRules.contractor.approvalTeam,
    urgency: urgencyFor(ticket.priority),
    text: say('qEstimateText', L, { name, amount: formatMoney(amount, L), work: work(ticket, deps), place: placeLabel(world, ticket, deps) }),
    why: `${say('qEstimateWhy', L, { rules: overLimit(amount, deps) })}${ownerNote(verdict)}${report}`,
    options: [say('optApprove', L), say('optReject', L)],
    amount,
    bundleKey: bundle(deps, ticket, 'approval', 'contractor_cost_estimate'),
  })
}

export function noContractorQuestion(
  world: WorldState,
  ticket: TicketState,
  earliest: TimeWindow | undefined,
  why: string,
  deps: CoreDeps,
  text?: string,
): NewEvent {
  const timeZone = timeZoneOf(ticket, deps)
  const due = ticket.dueBy === undefined ? '' : say('qNobodyDue', L, { due: formatLocal(ticket.dueBy, timeZone, L) })
  return ask(ticket, deps, {
    kind: 'exception',
    subject: { kind: 'no_contractor', ticketId: ticket.id },
    team: 'local_ops',
    urgency: urgencyFor(ticket.priority),
    text: text ?? say('qNobodyText', L, { work: work(ticket, deps), place: placeLabel(world, ticket, deps), due }),
    why,
    ...(earliest === undefined
      ? {}
      : { proposal: { answer: say('qNobodyAnswer', L, { window: formatWindow(earliest, timeZone, L) }), basis: say('qNobodyBasis', L) } }),
    bundleKey: bundle(deps, ticket, 'exception', 'no_contractor'),
  })
}

// ---------------------------------------------------------------------------------------------------
// Missing equipment and building systems (phases of reconcile)
// ---------------------------------------------------------------------------------------------------

function knowledgeBundle(deps: CoreDeps, ticket: TicketState, key: string): string | undefined {
  const unitId = unitOf(ticket.scope)
  if (unitId === undefined) return undefined
  // The same inputs as the decision module's knowledge questions, so that both share one open question.
  return deps.knowledge.bundleKey({ kind: 'knowledge', knowledgeKey: key, topic: key, scope: { level: 'unit', unitId, buildingId: ticket.scope.buildingId } })
}

/** Whether the back office already answered the question for this key (also when it did not know). */
export function keyWasAnswered(world: WorldState, ticket: TicketState, key: string, deps: CoreDeps): boolean {
  const bundleKey = knowledgeBundle(deps, ticket, key)
  return bundleKey !== undefined && Object.values(world.questions).some((q) => q.bundleKey === bundleKey && q.status === 'answered')
}

/** One knowledge question per unknown equipment key of an open ticket; a question already open gets the cases. */
export function equipmentQuestionPhase(world: WorldState, deps: CoreDeps): NewEvent[] {
  const events: NewEvent[] = []
  const asked = new Set<string>()
  for (const ticket of Object.values(world.tickets).filter(isOpenTicket)) {
    const unitId = unitOf(ticket.scope)
    if (unitId === undefined) continue
    for (const key of ticket.brief.missingEquipment) {
      const bundleKey = knowledgeBundle(deps, ticket, key)
      if (bundleKey === undefined || keyWasAnswered(world, ticket, key, deps)) continue
      const open = deps.knowledge.findOpenQuestion(world, bundleKey)
      if (open !== undefined) {
        events.push(...addCases(open, ticket.caseIds))
        continue
      }
      if (asked.has(bundleKey)) continue
      asked.add(bundleKey)
      events.push(
        ask(ticket, deps, {
          kind: 'knowledge',
          subject: { kind: 'unit_attribute', attributeKey: key, unitId },
          team: 'local_ops',
          urgency: urgencyFor(ticket.priority),
          text: say('qKnowledgeText', L, { unit: placeLabel(world, ticket, deps), label: equipmentLabel(key, L), key }),
          why: say('qKnowledgeWhy', L, { work: work(ticket, deps) }),
          bundleKey,
          knowledgeKey: key,
          scopeHint: { level: 'unit', unitId, buildingId: ticket.scope.buildingId },
        }),
      )
    }
  }
  return events
}

function addCases(question: QuestionState, caseIds: readonly CaseId[]): NewEvent[] {
  return caseIds
    .filter((caseId) => !question.caseIds.includes(caseId))
    .map((caseId) => ({ actor: RECONCILER, payload: { type: 'question.case_added', questionId: question.id, caseId } }))
}

export function isBuildingSystemWork(ticket: TicketState): boolean {
  return ticket.skill === BUILDING_MANAGEMENT_SKILL
}

/**
 * HOW_WE_WORK #11: nobody from Arbio touches the building's own systems. The ticket stays with its team;
 * the step only a person can take (calling the building management's emergency line) becomes one question
 * to Guest Communication, now.
 */
export function buildingSystemPhase(world: WorldState, deps: CoreDeps): NewEvent[] {
  const events: NewEvent[] = []
  for (const ticket of Object.values(world.tickets).filter(isOpenTicket)) {
    if (!isBuildingSystemWork(ticket) || questionsOfTicket(world, ticket, 'free').some((q) => q.kind === 'exception')) continue
    events.push(buildingManagementQuestion(world, ticket, deps))
  }
  return events
}

function buildingManagementNames(world: WorldState, ticket: TicketState, deps: CoreDeps): string[] {
  const unitId =
    unitOf(ticket.scope) ??
    ticket.caseIds.map((id) => world.cases[id]?.unitId).find((id) => id !== undefined) ??
    deps.directory.listUnitsInBuilding(ticket.scope.buildingId)[0]?.id
  if (unitId === undefined) return []
  return deps.directory
    .partiesForUnit(unitId)
    .filter((p) => p.role === 'building_management')
    .map((p) => p.name)
}

function buildingManagementQuestion(world: WorldState, ticket: TicketState, deps: CoreDeps): NewEvent {
  const names = buildingManagementNames(world, ticket, deps)
  const who = names.length === 0 ? '' : ` (${names.join(', ')})`
  return ask(ticket, deps, {
    kind: 'exception',
    subject: { kind: 'free' },
    team: 'guest_comms',
    urgency: 'now',
    text: say('qBuildingText', L, { who, work: work(ticket, deps), place: placeLabel(world, ticket, deps) }),
    why: say('qBuildingWhy', L),
    bundleKey: bundle(deps, ticket, 'exception', 'building_management_call'),
  })
}

const TICKET_SUBJECTS: ReadonlySet<SubjectKind> = new Set<SubjectKind>(['contractor_cost', 'external_contractor', 'no_contractor', 'free'])

/** Questions about a ticket that was closed or merged meanwhile are no longer needed. */
export function withdrawPhase(world: WorldState): NewEvent[] {
  return Object.values(world.questions)
    .filter((q) => q.status === 'open' && q.ticketId !== undefined && TICKET_SUBJECTS.has(q.subject.kind))
    .filter((q) => {
      const ticket = q.ticketId === undefined ? undefined : world.tickets[q.ticketId]
      return ticket !== undefined && !isOpenTicket(ticket)
    })
    .map((q) => ({ actor: RECONCILER, payload: { type: 'question.withdrawn', questionId: q.id, reason: 'no_longer_needed' } }))
}
