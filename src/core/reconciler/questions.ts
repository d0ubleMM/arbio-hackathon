import { chosenOption } from '../call-out-choice'
export { chosenOption } from '../call-out-choice'
import type {
  CaseId,
  Contractor,
  ContractorId,
  CoreDeps,
  ContactCallTask,
  Directory,
  Money,
  NewEvent,
  PolicyVerdict,
  QuestionAsked,
  QuestionState,
  QuestionSubject,
  Team,
  TicketState,
  TimeWindow,
  WorldState,
} from '@core/contracts'
import { pick } from '@shared/i18n'
import { equipmentLabel, ticketCleaner } from './brief'
import { timeZoneOf } from './contractors'
import { placeLabel, primaryCase } from './dispatch-events'
import { BUILDING_MANAGEMENT_SKILL, byAge, isOpenTicket, knowledgeScopeOf, RECONCILER, unique, unitOf, urgencyFor } from './keys'
import { BACK_OFFICE_LANGUAGE, priorityWord, say, shortTitle, teamName } from './texts'
import { DAY_HOURS, formatClock, formatLocal, formatMoney, formatWindow, HOUR_MS, localMinutes, sameLocalDay, toMs } from './time'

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

/** A staff answer alone cannot extend permission to enter the flat. */
export function clarifyCleaningWindow(world: WorldState, ticket: TicketState, deps: CoreDeps): NewEvent[] {
  const confirmation = primaryCase(world, ticket)?.plan?.confirmationEventId
  if (!confirmation) return []
  const key = bundle(deps, ticket, 'exception', 'cleaning_access') + '|' + confirmation
  if (questionsOfTicket(world, ticket).some(q => q.bundleKey === key && q.status !== 'withdrawn')) return []
  return [...withdrawCleaningWindowQuestions(world, ticket, deps), ask(ticket, deps, {
    kind: 'exception', subject: { kind: 'free' }, team: 'local_ops', urgency: urgencyFor(ticket.priority), bundleKey: key,
    text: 'Bitte stimme mit dem Gast und dem Reinigungsteam einen passenden Besuchstermin ab.',
    why: 'Für das vom Gast bestätigte Zutrittsfenster gibt es keinen passenden Besuchstermin.',
  })]
}

export function withdrawCleaningWindowQuestions(world: WorldState, ticket: TicketState, deps: CoreDeps): NewEvent[] {
  const prefix = bundle(deps, ticket, 'exception', 'cleaning_access') + '|'
  return questionsOfTicket(world, ticket, 'free')
    .filter(q => q.status === 'open' && q.bundleKey.startsWith(prefix))
    .map(q => ({ actor: RECONCILER, payload: { type: 'question.withdrawn', questionId: q.id, reason: 'no_longer_needed' } }))
}

export function hasOpenQuestion(world: WorldState, ticket: TicketState, kinds: readonly SubjectKind[]): boolean {
  return questionsOfTicket(world, ticket).some((q) => q.status === 'open' && kinds.includes(q.subject.kind))
}

export function answered(world: WorldState, ticket: TicketState, kind: SubjectKind, decision: 'approve' | 'reject'): QuestionState | undefined {
  return questionsOfTicket(world, ticket, kind)
    .filter((q) => q.status === 'answered' && q.answer?.decision === decision)
    .sort((a, b) => (a.askedAt < b.askedAt ? 1 : -1))[0]
}

export function ask(ticket: TicketState, deps: CoreDeps, fields: Omit<QuestionAsked, 'type' | 'questionId' | 'caseIds' | 'ticketId' | 'scopeHint'> & { scopeHint?: QuestionAsked['scopeHint'] }): NewEvent {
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

type BundleDeps = { knowledge: Pick<CoreDeps['knowledge'], 'bundleKey'> }

export function bundle(deps: BundleDeps, ticket: TicketState, kind: QuestionAsked['kind'], topic: string): string {
  return deps.knowledge.bundleKey({ kind, topic: `${topic}:${ticket.id}`, scope: knowledgeScopeOf(ticket.scope) })
}

/**
 * Questions stored before QuestionSubject.contractorId existed named their contractor in the bundle key
 * ("…|contractor:<id>"). That suffix is only still recognised to tell a call-out question from an estimate;
 * it never pins anyone: such a question counts as unpinned, and its approval leads to a new question.
 */
const LEGACY_CONTRACTOR_SUFFIX = '|contractor:'

/**
 * The contractor an approval question names (QuestionSubject.contractorId), and the only one its approval
 * authorizes; undefined for questions that name none, including those stored before the field existed.
 */
export function pinnedContractorId(question: QuestionState): ContractorId | undefined {
  const subject = question.subject
  return subject.kind === 'contractor_cost' || subject.kind === 'external_contractor' ? subject.contractorId : undefined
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
export function isCallOutQuestion(question: QuestionState, ticket: TicketState, deps: BundleDeps): boolean {
  const base = bundle(deps, ticket, 'approval', 'contractor_cost_after_hours')
  return question.bundleKey === base || question.bundleKey.startsWith(`${base}${LEGACY_CONTRACTOR_SUFFIX}`)
}

/** Only the answer that chose "now" authorizes the call-out fee; "next" authorizes the regular slot and nothing else. */
export function authorizesCallOut(question: QuestionState): boolean {
  return question.status === 'answered' && question.answer !== undefined && chosenOption(question, question.answer) === 'now'
}

/** The back office chose the next working slot at the normal rate. */
export function choseNextSlot(question: QuestionState): boolean {
  return question.status === 'answered' && question.answer !== undefined && chosenOption(question, question.answer) === 'next'
}

/** The work in the back office's language: the rule's own title where the ticket comes from a rule. */
export function work(ticket: TicketState, deps: CoreDeps): string {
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
    subject: { kind: 'external_contractor', ticketId: ticket.id, contractorId: contractor.id },
    team: verdict.approverTeam ?? deps.policyRules.contractor.approvalTeam,
    urgency: urgencyFor(ticket.priority),
    text: say('qExternalText', L, { name: contractor.name, place: placeLabel(world, ticket, deps), work: work(ticket, deps) }),
    why: say('qExternalWhy', L, { rules: '' }),
    proposal: { answer: say('qExternalAnswer', L, { name: contractor.name, when }), basis: say('qExternalBasis', L, { name: contractor.name }) },
    options: [say('optApprove', L), say('optReject', L)],
    bundleKey: bundle(deps, ticket, 'approval', 'external_contractor'),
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
    subject: { kind: 'contractor_cost', ticketId: ticket.id, contractorId: contractor.id },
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
    bundleKey: bundle(deps, ticket, 'approval', 'contractor_cost_after_hours'),
  })
}

/**
 * verdict: the policy's "needs approval", or undefined where no rule could be checked (a job without a guest
 * case, e.g. one the system noticed itself): then a person of the approval team decides, never nobody.
 */
export function costEstimateQuestion(world: WorldState, ticket: TicketState, contractor: Contractor | undefined, amount: Money, note: string, verdict: PolicyVerdict | undefined, deps: CoreDeps): NewEvent {
  const name = contractor?.name ?? say('theCraftsman', L)
  const report = note === '' ? '' : say('qEstimateReport', L, { note })
  const why = verdict === undefined ? say('qEstimateNoCaseWhy', L) : `${say('qEstimateWhy', L, { rules: overLimit(amount, deps) })}${ownerNote(verdict)}`
  return ask(ticket, deps, {
    kind: 'approval',
    subject: { kind: 'contractor_cost', ticketId: ticket.id, ...(contractor === undefined ? {} : { contractorId: contractor.id }) },
    team: verdict?.approverTeam ?? deps.policyRules.contractor.approvalTeam,
    urgency: urgencyFor(ticket.priority),
    text: say('qEstimateText', L, { name, amount: formatMoney(amount, L), work: work(ticket, deps), place: placeLabel(world, ticket, deps) }),
    why: `${why}${report}`,
    options: [say('optApprove', L), say('optReject', L)],
    amount,
    bundleKey: bundle(deps, ticket, 'approval', 'contractor_cost_estimate'),
  })
}

/** The options of a cost the rules refuse: a person may stop it or sort it out, nobody may approve it by a tap. */
export function refusedEstimateOptions(): string[] {
  return [say('optReject', L), say('optClarifyWithFirm', L)]
}

/** A cost the rules refuse outright: the back office hears about it instead of nobody. No approval is offered. */
export function refusedEstimateQuestion(world: WorldState, ticket: TicketState, contractor: Contractor | undefined, amount: Money, note: string, verdict: PolicyVerdict, deps: CoreDeps): NewEvent {
  const name = contractor?.name ?? say('theCraftsman', L)
  const report = note === '' ? '' : say('qEstimateReport', L, { note })
  const options = refusedEstimateOptions()
  return ask(ticket, deps, {
    kind: 'exception',
    subject: { kind: 'contractor_cost', ticketId: ticket.id, ...(contractor === undefined ? {} : { contractorId: contractor.id }) },
    team: deps.policyRules.contractor.approvalTeam,
    urgency: urgencyFor(ticket.priority),
    text: say('qEstimateRefusedText', L, { name, amount: formatMoney(amount, L), work: work(ticket, deps), place: placeLabel(world, ticket, deps) }),
    why: `${say('qEstimateRefusedWhy', L, { rules: ruleLabels(verdict, deps) })}${report}`,
    options,
    amount,
    bundleKey: bundle(deps, ticket, 'exception', 'contractor_cost_refused'),
  })
}

/** The fixed options of "nobody can take it" where there is no slot to propose. */
export function nobodyOptions(): string[] {
  return [say('optTakeMyself', L), say('optEngageExternal', L)]
}

/** The teams a job can be passed to, as tap options: every team but the one that passed it back. */
export function referralTeams(ticket: TicketState): Team[] {
  const teams: Team[] = ['maintenance', 'cleaning', 'local_ops', 'central_ops']
  return teams.filter((team) => team !== ticket.team)
}

export function referralOptions(ticket: TicketState): string[] {
  return referralTeams(ticket).map((team) => teamName(team, L))
}

export function isReferralQuestion(question: QuestionState, ticket: TicketState, deps: BundleDeps): boolean {
  return question.bundleKey === bundle(deps, ticket, 'exception', 'contractor_referral')
}

/** "Which team should take the job that X passed back?": the teams as tap options. */
export function referralQuestion(world: WorldState, ticket: TicketState, name: string, deps: CoreDeps): NewEvent {
  return ask(ticket, deps, {
    kind: 'exception',
    subject: { kind: 'no_contractor', ticketId: ticket.id },
    team: 'local_ops',
    urgency: urgencyFor(ticket.priority),
    text: say('qReferralText', L, { name, place: placeLabel(world, ticket, deps) }),
    why: say('qReferralWhy', L, { name }),
    options: referralOptions(ticket),
    bundleKey: bundle(deps, ticket, 'exception', 'contractor_referral'),
  })
}

export function noContractorQuestion(
  world: WorldState,
  ticket: TicketState,
  earliest: TimeWindow | undefined,
  why: string,
  deps: CoreDeps,
  text?: string,
  contractorId?: ContractorId,
): NewEvent {
  const timeZone = timeZoneOf(ticket, deps)
  const due = ticket.dueBy === undefined ? '' : say('qNobodyDue', L, { due: formatLocal(ticket.dueBy, timeZone, L) })
  return ask(ticket, deps, {
    kind: 'exception',
    subject: { kind: 'no_contractor', ticketId: ticket.id, ...(contractorId && earliest ? { contractorId, window: earliest } : {}) },
    team: 'local_ops',
    urgency: urgencyFor(ticket.priority),
    text: text ?? say('qNobodyText', L, { work: work(ticket, deps), place: placeLabel(world, ticket, deps), due }),
    why,
    ...(earliest === undefined
      ? text === undefined ? { options: nobodyOptions() } : {}
      : { proposal: { answer: say('qNobodyAnswer', L, { contractor: (contractorId && deps.directory.getContractor(contractorId)?.name) || say('theContractor', L), window: formatWindow(earliest, timeZone, L) }), basis: say('qNobodyBasis', L) } }),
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

function partiesForWork(world: WorldState, ticket: TicketState, directory: Directory) {
  const unitId =
    unitOf(ticket.scope) ??
    ticket.caseIds.map((id) => world.cases[id]?.unitId).find((id) => id !== undefined) ??
    directory.listUnitsInBuilding(ticket.scope.buildingId)[0]?.id
  return unitId === undefined ? [] : directory.partiesForUnit(unitId)
}

/** Match the persisted ticket-scoped bundle as older questions predate the call interface. */
export function contactCallTask(world: WorldState, question: QuestionState, directory: Directory, keys: BundleDeps): ContactCallTask | undefined {
  const ticket = question.ticketId && world.tickets[question.ticketId]
  if (!ticket || question.kind !== 'exception' || question.subject.kind !== 'free') return
  if (question.bundleKey === bundle(keys, ticket, 'exception', 'building_management_call')) {
    const contacts = partiesForWork(world, ticket, directory).filter(p => p.role === 'building_management')
    return { kind: 'building_management', work: shortTitle(ticket.title), contacts: contacts.map(({ id, name }) => ({ id, name })) }
  }
  if (!isOnCallAlert(question, ticket, keys)) return
  const holder = ticket.contractorId && directory.getContractor(ticket.contractorId)
  const contacts = holder ? [{ id: holder.id, name: holder.name }]
    : partiesForWork(world, ticket, directory).filter(p => p.role === 'staff' && p.team === ticket.team).map(({ id, name }) => ({ id, name }))
  return { kind: 'on_call', work: shortTitle(ticket.title), contacts }
}

function buildingManagementQuestion(world: WorldState, ticket: TicketState, deps: CoreDeps): NewEvent {
  const names = partiesForWork(world, ticket, deps.directory).filter(p => p.role === 'building_management').map(p => p.name)
  const who = names.length === 0 ? '' : ` (${names.join(', ')})`
  return ask(ticket, deps, {
    kind: 'exception',
    subject: { kind: 'free' },
    team: 'guest_comms',
    urgency: 'now',
    text: say('qBuildingText', L, { who, work: work(ticket, deps), place: placeLabel(world, ticket, deps) }),
    why: say('qBuildingWhy', L),
    options: [say('optBuildingRepair', L), say('optBuildingNoDate', L), say('optNobodyReached', L)],
    bundleKey: bundle(deps, ticket, 'exception', 'building_management_call'),
  })
}

// ---------------------------------------------------------------------------------------------------
// The on-call alert (a phase of reconcile)
// ---------------------------------------------------------------------------------------------------

/**
 * Urgent work of Property Management (HOW_WE_WORK: "Urgent: at once"; nights and weekends: "Property
 * Management on call for emergencies"). The job card goes to the colleague on site as a message (dispatch);
 * a message alone may sit unread, so the team on the phone is asked, once per ticket, to call the on-call
 * colleague. Outside office hours only the night phone is staffed: the question then names the night phone,
 * so that whoever delivers urgent questions can alert that person.
 *
 * The contract has no way to message a staff member who is not a contractor (Recipient 'staff' has no
 * channel), so the alert is a question with urgency 'now' to the night-phone team, like the call to the
 * building management. The brief says what, where and the guest's situation, without the guest's name or
 * contact data.
 */
export function onCallAlertPhase(world: WorldState, deps: CoreDeps): NewEvent[] {
  return Object.values(world.tickets)
    .filter(needsOnCallAlert)
    .sort(byAge)
    .filter((ticket) => !questionsOfTicket(world, ticket, 'free').some((q) => isOnCallAlert(q, ticket, deps)))
    .map((ticket) => onCallAlertQuestion(world, ticket, deps))
}

function needsOnCallAlert(ticket: TicketState): boolean {
  return ticket.team === 'local_ops' && ticket.priority === 'emergency' && !isBuildingSystemWork(ticket) && isOpenTicket(ticket) && ticket.status !== 'done_unconfirmed'
}

export function isOnCallAlert(question: QuestionState, ticket: TicketState, deps: BundleDeps): boolean {
  return question.bundleKey === bundle(deps, ticket, 'exception', 'on_call_alert')
}

function clockMinutes(clock: string): number {
  const [hours, minutes] = clock.split(':').map(Number)
  return (hours ?? 0) * 60 + (minutes ?? 0)
}

function outsideOfficeHours(deps: CoreDeps): boolean {
  const office = deps.policyRules.backOffice
  const minutes = localMinutes(deps.clock.now().getTime(), office.timezone)
  return minutes < clockMinutes(office.from) || minutes >= clockMinutes(office.to)
}

/** The pack describes duties in words only ("Night phone 23:00 to 07:00", "night on call"). */
const NIGHT_DUTY = /night|nacht/i

/** The people of the night-phone team whom the directory describes as the night phone. */
function nightPhoneNames(deps: CoreDeps): string[] {
  const team = deps.policyRules.backOffice.nightPhoneTeam
  return deps.directory
    .listParties({ role: 'staff' })
    .filter((p) => p.team === team && NIGHT_DUTY.test(`${p.description ?? ''} ${p.availabilityText ?? ''}`))
    .map((p) => p.name)
}

/** Who to call: the colleague who has the job, else the team's people responsible for the place. */
function onCallNames(world: WorldState, ticket: TicketState, deps: CoreDeps): { names: string[]; hasJob: boolean } {
  const holder = ticket.contractorId === undefined ? undefined : deps.directory.getContractor(ticket.contractorId)
  if (holder !== undefined) return { names: [holder.name], hasJob: true }
  const unitId = unitOf(ticket.scope) ?? primaryCase(world, ticket)?.unitId ?? deps.directory.listUnitsInBuilding(ticket.scope.buildingId)[0]?.id
  const responsible = unitId === undefined ? [] : deps.directory.partiesForUnit(unitId).filter((p) => p.role === 'staff' && p.team === ticket.team)
  return { names: responsible.map((p) => p.name), hasJob: false }
}

/**
 * The guest's situation for the colleague on call, from the booking (arrival day or in the flat, how many
 * people, children) and the first lines of the brief. Never the guest's name or contact data: the brief's
 * lines pass the cleaner once more.
 */
function guestSituation(world: WorldState, ticket: TicketState, deps: CoreDeps): string[] {
  const now = deps.clock.now().getTime()
  const timeZone = timeZoneOf(ticket, deps)
  const c = primaryCase(world, ticket)
  const reservation = c === undefined ? undefined : deps.directory.getReservation(c.reservationId)
  const lines: string[] = []
  if (reservation !== undefined && reservation.status !== 'cancelled' && reservation.status !== 'checked_out' && toMs(reservation.checkOut) > now) {
    const children = (reservation.party?.children ?? 0) + (reservation.party?.infants ?? 0)
    const people = reservation.guestCount === 1 ? say('partyOne', L) : say('partyMany', L, { count: reservation.guestCount })
    const party = children > 0 ? say('partyChildren', L, { party: people, children }) : people
    const checkIn = toMs(reservation.checkIn)
    const arrivalDay = reservation.status !== 'in_house' && (sameLocalDay(checkIn, now, timeZone) || (checkIn <= now && now - checkIn < DAY_HOURS * HOUR_MS))
    if (arrivalDay) lines.push(say('stayArrivalDay', L, { clock: formatClock(checkIn, timeZone), party }))
    else if (reservation.status !== 'in_house' && checkIn > now) lines.push(say('stayArrives', L, { date: formatLocal(checkIn, timeZone, L), party }))
    else lines.push(say('stayInHouse', L, { date: formatLocal(checkIn, timeZone, L), party }))
  }
  const clean = ticketCleaner(world, ticket, deps, L)
  lines.push(...ticket.brief.problem.slice(0, 3).map(clean))
  return lines.filter((line) => line !== '').map((line) => (/[.!?…]$/.test(line) ? line : `${line}.`))
}

function onCallAlertQuestion(world: WorldState, ticket: TicketState, deps: CoreDeps): NewEvent {
  const night = outsideOfficeHours(deps)
  const office = deps.policyRules.backOffice
  const { names, hasJob } = onCallNames(world, ticket, deps)
  const who = names.length === 0 ? say('onCallNobodyNamed', L) : say('onCallPerson', L, { name: names.join(', ') })
  const nightPhone = nightPhoneNames(deps)
  const situation = guestSituation(world, ticket, deps)
  return ask(ticket, deps, {
    kind: 'exception',
    subject: { kind: 'free' },
    team: office.nightPhoneTeam,
    urgency: 'now',
    text: say('qOnCallText', L, {
      night: night ? say('qOnCallNight', L, { name: nightPhone.length === 0 ? '' : ` ${nightPhone.join(', ')}` }) : '',
      who,
      // The ticket's own title: after a change of the work ("battery low" became "the guest arrives tonight")
      // it says what is to do now, while the rule the ticket was created from does not.
      work: shortTitle(ticket.title),
      place: placeLabel(world, ticket, deps),
    }),
    why: say('qOnCallWhy', L, {
      night: night ? say('qOnCallNightWhy', L, { from: office.from, to: office.to }) : '',
      sent: hasJob ? say('qOnCallSent', L, { name: names.join(', ') }) : say('qOnCallNotSent', L),
      situation: situation.length === 0 ? '' : say('qOnCallSituation', L, { lines: situation.join(' ') }),
    }),
    options: [say('optOnCallTakes', L), say('optOnCallCannot', L), say('optNobodyReached', L)],
    bundleKey: bundle(deps, ticket, 'exception', 'on_call_alert'),
  })
}

const TICKET_SUBJECTS: ReadonlySet<SubjectKind> = new Set<SubjectKind>(['contractor_cost', 'external_contractor', 'no_contractor', 'free'])

/** "X has not accepted the job": asked by the tick about one dispatch (reassign.ts). */
export function isSilentContractorQuestion(question: QuestionState, ticket: TicketState, deps: BundleDeps): boolean {
  return question.bundleKey === bundle(deps, ticket, 'exception', 'contractor_silent')
}

/** "Nobody can take it" (dispatch.ts): asked once per ticket, whatever else was asked about its contractors. */
export function isNobodyQuestion(question: QuestionState, ticket: TicketState, deps: BundleDeps): boolean {
  return question.bundleKey === bundle(deps, ticket, 'exception', 'no_contractor')
}

/**
 * Questions about a ticket that was closed or merged meanwhile are no longer needed. Neither is "X has not
 * accepted the job, who should take it?" once X answered after all, or the job went elsewhere.
 */
export function withdrawPhase(world: WorldState, deps: CoreDeps): NewEvent[] {
  return Object.values(world.questions)
    .filter((q) => q.status === 'open' && q.ticketId !== undefined && TICKET_SUBJECTS.has(q.subject.kind))
    .filter((q) => {
      const ticket = q.ticketId === undefined ? undefined : world.tickets[q.ticketId]
      if (ticket === undefined) return false
      if (!isOpenTicket(ticket)) return true
      const waiting = ticket.status === 'dispatched' && ticket.dispatchedAt !== undefined && q.askedAt >= ticket.dispatchedAt
      return isSilentContractorQuestion(q, ticket, deps) && !waiting
    })
    .map((q) => ({ actor: RECONCILER, payload: { type: 'question.withdrawn', questionId: q.id, reason: 'no_longer_needed' } }))
}
