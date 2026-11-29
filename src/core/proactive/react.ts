import { pick } from '@shared/i18n'
import type {
  CaseClassified,
  CaseOpened,
  CaseState,
  CoreDeps,
  EventEnvelope,
  FactAssertion,
  FactsAsserted,
  IssueDetected,
  IssueState,
  LocalizedText,
  NewEvent,
  Playbook,
  QuestionAsked,
  Reservation,
  ReservationId,
  Unit,
  WorldState,
} from '@core/contracts'
import { guestOwnsCase } from '../guest-access'
import { guestLanguage, openCasesOf, scanContext } from './context'
import type { ScanContext } from './context'
import { staleMentions, staleQuestionBundle, unitScope } from './detect-knowledge'
import type { StaleMention } from './detect-knowledge'
import { evidenceRef, issueFacts } from './facts'
import { PROACTIVE_ACTOR } from './scan'

/** Recorded on the classification of a proactive case: the rules of this module, not a model. */
const RULES_MODEL = { provider: 'system', model: 'proactive-rules' } as const

function playbookFor(deps: CoreDeps, issue: IssueDetected): Playbook | undefined {
  return deps.playbooks.all.find((playbook) => playbook.category === issue.category)
}

function newEvent<P extends NewEvent['payload']>(payload: P, cause: EventEnvelope): NewEvent<P> {
  return { actor: PROACTIVE_ACTOR, causedBy: cause.id, payload }
}

/** Only facts the playbook declares: anything else would be noise in the case. */
function assertions(ctx: ScanContext, issue: IssueDetected, playbook: Playbook, cause: EventEnvelope, facts: [string, FactAssertion['value']][]): FactAssertion[] {
  const declared = new Set(playbook.facts.map((spec) => spec.key))
  return facts
    .filter(([key]) => declared.has(key))
    .map(([key, value]) => ({ key, value, provenance: 'system', at: ctx.now, sourceEventId: cause.id }))
}

/** A fact the case already holds from someone other than the system, or with the same value, is left alone. */
function newToCase(caseState: CaseState, assertion: FactAssertion): boolean {
  const known = Object.hasOwn(caseState.facts, assertion.key) ? caseState.facts[assertion.key] : undefined
  if (known === undefined) return true
  return known.provenance === 'system' && JSON.stringify(known.value) !== JSON.stringify(assertion.value)
}

/**
 * The open case of the reservation and category already handles the issue: no second case, but the facts of
 * this issue that the case does not know yet go into it, so that its playbook derives the new work (S02: the
 * lock not reachable at 23:46 while the battery case of the same stay is open needs the on-call work).
 */
function addToHandlingCase(ctx: ScanContext, issue: IssueDetected, handling: CaseState, reservation: Reservation, unit: Unit, cause: EventEnvelope): NewEvent[] {
  const playbook = (handling.playbookId === null ? undefined : ctx.deps.playbooks.byId[handling.playbookId]) ?? playbookFor(ctx.deps, issue)
  if (playbook === undefined) return []
  const facts = assertions(ctx, issue, playbook, cause, issueFacts(ctx, issue, reservation, unit)).filter((assertion) => newToCase(handling, assertion))
  if (facts.length === 0) return []
  const asserted: FactsAsserted = { type: 'facts.asserted', caseId: handling.id, assertions: facts, source: 'lookup' }
  return [newEvent(asserted, cause)]
}

/**
 * Opens a proactive case for the reservation the issue concerns most (the first one), classified into the
 * playbook of the issue's category, with the facts the issue stands for, so that the playbook's work rules
 * derive the tickets. An open case of that reservation with the same category already handles it.
 */
function openCase(ctx: ScanContext, issue: IssueDetected, cause: EventEnvelope): NewEvent[] {
  const reservationId = issue.reservationIds[0]
  const reservation = reservationId === undefined ? undefined : ctx.directory.getReservation(reservationId)
  const unit = reservation === undefined ? undefined : ctx.directory.getUnit(reservation.unitId)
  if (reservation === undefined || unit === undefined) return []
  const handling = openCasesOf(ctx.world, reservation.id).find((caseState) => guestOwnsCase(caseState,reservation) && caseState.category === issue.category)
  if (handling !== undefined) return addToHandlingCase(ctx, issue, handling, reservation, unit, cause)

  const caseId = ctx.deps.ids.next('case')
  const opened: CaseOpened = {
    type: 'case.opened',
    caseId,
    reservationId: reservation.id,
    guestId: reservation.guestId,
    unitId: unit.id,
    buildingId: unit.buildingId,
    channel: 'system',
    language: guestLanguage(ctx.directory, reservation),
    source: 'proactive',
    issueKey: issue.issueKey,
  }
  const playbook = playbookFor(ctx.deps, issue)
  if (playbook === undefined) return [newEvent(opened, cause)]

  const classified: CaseClassified = { type: 'case.classified', caseId, playbookId: playbook.id, category: playbook.category, confidence: 1, model: RULES_MODEL }
  const facts = assertions(ctx, issue, playbook, cause, issueFacts(ctx, issue, reservation, unit))
  const asserted: FactsAsserted = { type: 'facts.asserted', caseId, assertions: facts, source: 'lookup' }
  return [newEvent(opened, cause), newEvent(classified, cause), ...(facts.length === 0 ? [] : [newEvent(asserted, cause)])]
}

// ---------------------------------------------------------------------------------------------------
// Stale knowledge: one precise question to the back office
// ---------------------------------------------------------------------------------------------------

function namedList(mentions: StaleMention[]): string {
  return mentions.map((mention) => mention.named.map((name) => `"${name}"`).join(', ')).join(', ')
}

function installedList(mentions: StaleMention[]): string {
  return mentions.map((mention) => mention.installed).join(', ')
}

/**
 * A back-office text: it goes to Guest Communication as a question without a case (askToCorrect below) and
 * is never shown to a guest. Guest texts use du; this one keeps the formal address.
 */
function questionText(title: string, unitLabel: string, mentions: StaleMention[]): LocalizedText {
  const named = namedList(mentions)
  const installed = installedList(mentions)
  return {
    en: `The knowledge entry "${title}" names ${named}, but the unit data of ${unitLabel} says ${installed} is installed. Could you correct the entry (or switch it off for automatic replies) and confirm here?`,
    de: `Der Wissenseintrag „${title}“ nennt ${named}, laut Wohnungsdaten von ${unitLabel} ist aber ${installed} eingebaut. Könnten Sie den Eintrag korrigieren (oder für automatische Antworten sperren) und das hier kurz bestätigen?`,
  }
}

const WHY: LocalizedText = {
  en: 'Automatic replies and the agent use this entry; a wrong device name sends guests to steps that cannot work in this flat.',
  de: 'Automatische Antworten und der Assistent nutzen diesen Eintrag; ein falscher Gerätename schickt Gäste zu Schritten, die in dieser Wohnung nicht funktionieren.',
}

function askToCorrect(ctx: ScanContext, issue: IssueDetected, cause: EventEnvelope): NewEvent[] {
  const articleId = evidenceRef(issue, 'knowledge')
  const unit = issue.unitId === undefined ? undefined : ctx.directory.getUnit(issue.unitId)
  const article = unit === undefined ? undefined : ctx.directory.listArticles(unit.id).find((candidate) => candidate.id === articleId)
  if (unit === undefined || article === undefined) return []
  const mentions = staleMentions(article, unit)
  const bundleKey = staleQuestionBundle(ctx.deps, issue.issueKey, article.id, unit)
  if (mentions.length === 0 || ctx.deps.knowledge.findOpenQuestion(ctx.world, bundleKey) !== undefined) return []
  const language = ctx.directory.getBuilding(unit.buildingId)?.operatingLanguage ?? 'en'
  const asked: QuestionAsked = {
    type: 'question.asked',
    questionId: ctx.deps.ids.next('question'),
    caseIds: [],
    kind: 'knowledge',
    subject: { kind: 'free' },
    team: 'guest_comms',
    urgency: 'next_shift',
    text: pick(questionText(article.title, unit.label, mentions), language),
    why: pick(WHY, language),
    proposal: {
      answer: pick({ en: `Replace ${namedList(mentions)} with ${installedList(mentions)} in the entry.`, de: `Im Eintrag ${namedList(mentions)} durch ${installedList(mentions)} ersetzen.` }, language),
      basis: mentions.map((mention) => `equipment.${mention.slug}.brand / equipment.${mention.slug}.model`).join(', '),
    },
    bundleKey,
    knowledgeKey: `article.${article.id}.correction`,
    scopeHint: unitScope(unit),
  }
  return [newEvent(asked, cause)]
}

/**
 * A case of the reservation that is still being read (opened, never classified, opened recently) gets the
 * first say: an issue waits until that case is classified, so that it lands in that case when the topic
 * matches instead of opening a second one (an imported conversation is classified a moment after it opens).
 */
const CLASSIFICATION_WAIT_MS = 10 * 60_000

function awaitingClassification(ctx: ScanContext, reservationId: ReservationId): boolean {
  const current = ctx.directory.getReservation(reservationId)
  return openCasesOf(ctx.world, reservationId).some(
    (caseState) =>
      guestOwnsCase(caseState,current) && caseState.category === null &&
      caseState.classificationConfidence === undefined &&
      ctx.nowMs - Date.parse(caseState.openedAt) < CLASSIFICATION_WAIT_MS,
  )
}

function covered(world: WorldState, issueKey: string): boolean {
  return Object.values(world.cases).some((caseState) => caseState.issueKeys.includes(issueKey))
}

function asDetected(issue: IssueState): IssueDetected {
  const detected: IssueDetected = {
    type: 'issue.detected',
    issueKey: issue.issueKey,
    kind: issue.kind,
    category: issue.category,
    reservationIds: [...issue.reservationIds],
    priority: issue.priority,
    summary: issue.summary,
    evidence: [...issue.evidence],
  }
  if (issue.unitId !== undefined) detected.unitId = issue.unitId
  if (issue.buildingId !== undefined) detected.buildingId = issue.buildingId
  if (issue.actBy !== undefined) detected.actBy = issue.actBy
  return detected
}

/**
 * The open issues of a reservation that no case took yet, in detection order. Of several with the same
 * category only the first is acted on; the others join its case once that case is classified.
 */
function waitingIssues(world: WorldState, reservationId: ReservationId): IssueState[] {
  return Object.values(world.issues).filter(
    (issue) => issue.status === 'open' && issue.reservationIds[0] === reservationId && !covered(world, issue.issueKey),
  )
}

function firstOfItsCategory(world: WorldState, issue: IssueDetected, reservationId: ReservationId): boolean {
  const first = waitingIssues(world, reservationId).find((candidate) => candidate.category === issue.category)
  return first === undefined || first.issueKey === issue.issueKey
}

/** On a classification: the issues of that reservation that waited for it are taken up now. */
function afterClassification(world: WorldState, event: EventEnvelope, deps: CoreDeps, caseId: string): NewEvent[] {
  const caseState = Object.values(world.cases).find((candidate) => candidate.id === caseId)
  if (caseState === undefined) return []
  const ctx = scanContext(world, deps)
  if (awaitingClassification(ctx, caseState.reservationId)) return []
  const events: NewEvent[] = []
  const opened = new Set<string>()
  for (const issue of waitingIssues(world, caseState.reservationId)) {
    if (opened.has(issue.category)) continue
    const produced = openCase(ctx, asDetected(issue), event)
    if (produced.some((produce) => produce.payload.type === 'case.opened')) opened.add(issue.category)
    events.push(...produced)
  }
  return events
}

/**
 * Reactor: on issue.detected, a case for the reservation the issue concerns most (or the facts into an open
 * case of that reservation and category); while a case of that reservation is still being classified, the
 * issue waits and is taken up on its classification. For an issue without reservations, a knowledge question
 * to Guest Communication.
 */
export function react(world: WorldState, event: EventEnvelope, deps: CoreDeps): NewEvent[] {
  const payload = event.payload
  if (payload.type === 'case.classified') return afterClassification(world, event, deps, payload.caseId)
  if (payload.type !== 'issue.detected') return []
  const issue = payload
  if (covered(world, issue.issueKey)) return []
  const ctx = scanContext(world, deps)
  const reservationId = issue.reservationIds[0]
  if (reservationId !== undefined) {
    if (awaitingClassification(ctx, reservationId)) return []
    if (!firstOfItsCategory(world, issue, reservationId)) return []
    return openCase(ctx, issue, event)
  }
  return issue.kind === 'stale_knowledge' ? askToCorrect(ctx, issue, event) : []
}
