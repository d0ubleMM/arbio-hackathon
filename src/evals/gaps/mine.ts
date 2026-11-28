import type {
  CaseCategory,
  EventEnvelope,
  EventId,
  FactValue,
  GapKind,
  IsoTime,
  KnowledgeGap,
  KnowledgeScope,
  QuestionAsked,
  RuleEffect,
  Scope,
  UnitId,
} from '@core/contracts'
import { gapId, isCaseCategory, minutesBetween, normalizeText, primaryLanguage, scopeCovers, scopeKey } from './util'
import type { GapScope } from './util'

/**
 * Gap mining over the event log: one pass, in log order, no clock. Every rule below turns an event (or, for
 * language coverage, a whole case) into an occurrence of a gap identified by (kind, key, scope).
 */

const CASE_SCOPE: GapScope = { level: 'case' }

const KIND_ORDER: GapKind[] = [
  'unknown_unit_attribute',
  'missing_reference_data',
  'no_playbook',
  'low_confidence_decision',
  'model_output_rejected',
  'guest_corrected_understanding',
  'staff_overrode_proposal',
  'knowledge_conflict',
  'stale_knowledge',
  'wrong_team',
  'reopened_after_done',
  'language_coverage',
  'injection_attempt',
]

/** Kinds that a later knowledge entry for the same key and scope closes. */
const KNOWLEDGE_CLOSABLE: ReadonlySet<GapKind> = new Set<GapKind>(['unknown_unit_attribute', 'knowledge_conflict', 'stale_knowledge'])
/** Kinds whose closing knowledge must be confirmed by the back office (a craftsman's report is not enough). */
const NEEDS_CONFIRMED: ReadonlySet<GapKind> = new Set<GapKind>(['knowledge_conflict', 'stale_knowledge'])

const LOW_CONFIDENCE_FALLBACKS: ReadonlySet<string> = new Set(['low_confidence', 'invalid_choice', 'model_error'])
const COVERED_LANGUAGES: ReadonlySet<string> = new Set(['de', 'en'])

interface Occurrence {
  kind: GapKind
  key: string
  scope: GapScope
  category?: CaseCategory | undefined
  event: EventEnvelope
  /** Occurrences with the same dedupe key count once; their events still become evidence. */
  dedupe?: string
}

interface Accumulator {
  id: string
  kind: GapKind
  key: string
  scope: GapScope
  category?: CaseCategory
  occurrences: number
  firstSeen: IsoTime
  lastSeen: IsoTime
  lastSeq: number
  evidence: EventId[]
  waitMinutes: number
  seenDedupe: Set<string>
}

interface Closer {
  seq: number
  key: string
  scope: KnowledgeScope
  source: 'knowledge' | 'rule'
  confirmed: boolean
}

class GapBook {
  private readonly gaps = new Map<string, Accumulator>()

  add(occurrence: Occurrence): string {
    const id = gapId(occurrence.kind, occurrence.key, occurrence.scope)
    const { event } = occurrence
    let acc = this.gaps.get(id)
    if (acc === undefined) {
      acc = {
        id,
        kind: occurrence.kind,
        key: occurrence.key,
        scope: occurrence.scope,
        occurrences: 0,
        firstSeen: event.at,
        lastSeen: event.at,
        lastSeq: event.seq,
        evidence: [],
        waitMinutes: 0,
        seenDedupe: new Set(),
      }
      if (occurrence.category !== undefined) acc.category = occurrence.category
      this.gaps.set(id, acc)
    }
    if (acc.category === undefined && occurrence.category !== undefined) acc.category = occurrence.category
    const counted = occurrence.dedupe === undefined || !acc.seenDedupe.has(occurrence.dedupe)
    if (occurrence.dedupe !== undefined) acc.seenDedupe.add(occurrence.dedupe)
    if (counted) acc.occurrences += 1
    if (!acc.evidence.includes(event.id)) acc.evidence.push(event.id)
    if (event.at < acc.firstSeen) acc.firstSeen = event.at
    if (event.at > acc.lastSeen) acc.lastSeen = event.at
    if (event.seq > acc.lastSeq) acc.lastSeq = event.seq
    return id
  }

  addWait(id: string, minutes: number): void {
    const acc = this.gaps.get(id)
    if (acc !== undefined) acc.waitMinutes += minutes
  }

  finish(closers: Closer[]): KnowledgeGap[] {
    const result: KnowledgeGap[] = []
    for (const acc of this.gaps.values()) {
      const closed = closers.some((closer) => closes(closer, acc))
      const gap: KnowledgeGap = {
        id: acc.id,
        kind: acc.kind,
        key: acc.key,
        scope: acc.scope,
        occurrences: acc.occurrences,
        firstSeen: acc.firstSeen,
        lastSeen: acc.lastSeen,
        evidence: acc.evidence,
        guestWaitMinutes: acc.waitMinutes,
        status: closed ? 'closed' : 'open',
      }
      if (acc.category !== undefined) gap.category = acc.category
      result.push(gap)
    }
    return sortGaps(result)
  }
}

function closes(closer: Closer, acc: Accumulator): boolean {
  if (closer.seq <= acc.lastSeq || closer.key !== acc.key) return false
  // Only knowledge closes a gap: a stored entry, or an approved rule that answers the key from now on. Both
  // say what the value is for a place, so they close only the kinds that are about a missing or disputed value.
  if (!KNOWLEDGE_CLOSABLE.has(acc.kind)) return false
  if (NEEDS_CONFIRMED.has(acc.kind) && !closer.confirmed) return false
  return scopeCovers(closer.scope, acc.scope)
}

export function sortGaps(gaps: KnowledgeGap[]): KnowledgeGap[] {
  return [...gaps].sort((a, b) => {
    const kind = KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind)
    if (kind !== 0) return kind
    if (a.key !== b.key) return a.key < b.key ? -1 : 1
    const sa = scopeKey(a.scope)
    const sb = scopeKey(b.scope)
    return sa === sb ? 0 : sa < sb ? -1 : 1
  })
}

interface CaseInfo {
  language: string
  category: string | null
  classifiedWithPlaybook: boolean
  handedOver: boolean
  unclassifiedEvidence: EventEnvelope[]
  openedEvent: EventEnvelope
  lastEvent: EventEnvelope
}

interface TicketInfo {
  category: string
  caseIds: string[]
  scope: Scope
}

interface StoredKnowledge {
  key: string
  scope: KnowledgeScope
  value: FactValue
  seq: number
}

/** A guest (or several, through question.case_added) waiting for a back-office answer. */
interface PendingWait {
  gapIds: string[]
  since: IsoTime
}

function caseIdOf(event: EventEnvelope): string | undefined {
  const payload: unknown = event.payload
  if (typeof payload === 'object' && payload !== null && 'caseId' in payload) {
    const value = (payload as { caseId: unknown }).caseId
    return typeof value === 'string' ? value : undefined
  }
  return undefined
}

function unitScopeOf(scope: Scope): KnowledgeScope {
  return scope.level === 'building' ? { level: 'building', buildingId: scope.buildingId } : { level: 'unit', unitId: scope.unitId, buildingId: scope.buildingId }
}

function unitIdOf(scope: Scope): UnitId | undefined {
  return scope.level === 'building' ? undefined : scope.unitId
}

function valueText(value: FactValue): string {
  if (value === null) return ''
  if (Array.isArray(value)) return normalizeText(value.join(' '))
  return normalizeText(String(value))
}

const APPROVE_WORDS = 'approve|approved|yes|ja|accept|accepted|genehmigen|genehmigt|freigeben|freigegeben|ok|okay|grant|granted'
const REJECT_WORDS = 'reject|rejected|decline|declined|deny|denied|no|nein|ablehnen|abgelehnt|ablehnung'
const NEGATION = "not|don t|do not|dont|never|nicht|kein|keine|keinesfalls|nie"

/**
 * What a proposal says about an approval: 'unclear' when it says both ("No objection, approve"), so that a
 * mixed wording is not counted as the back office overriding the agent. "nicht genehmigen" is a rejection.
 */
function proposalDecision(answer: string): 'approve' | 'reject' | 'unclear' | undefined {
  const text = ` ${normalizeText(answer)} `
  const negatedApproval = new RegExp(` (${NEGATION})( \\S+)? (${APPROVE_WORDS}) `).test(text)
  const approval = new RegExp(` (${APPROVE_WORDS}) `).test(text) && !negatedApproval
  const rejection = new RegExp(` (${REJECT_WORDS}) `).test(text) || negatedApproval
  if (approval && rejection) return 'unclear'
  if (rejection) return 'reject'
  if (approval) return 'approve'
  return undefined
}

/** Whether the staff answer differs from what the agent proposed. */
export function answerDiffersFromProposal(
  proposal: string,
  answer: { decision?: 'approve' | 'reject'; understoodAs: string; value?: FactValue },
): boolean {
  if (answer.decision !== undefined) {
    const proposed = proposalDecision(proposal)
    // An unclear proposal cannot be overridden by a yes or no.
    if (proposed === 'unclear') return false
    if (proposed !== undefined) return proposed !== answer.decision
  }
  const proposed = normalizeText(proposal)
  if (proposed === '') return false
  if (answer.value !== undefined && answer.value !== null && valueText(answer.value) === proposed) return false
  const understood = normalizeText(answer.understoodAs)
  // An empty restatement says nothing about the proposal.
  if (understood === '' || understood === proposed) return false
  const contains = ` ${understood} `.includes(` ${proposed} `) || ` ${proposed} `.includes(` ${understood} `)
  return !contains
}

function caseCategoryOf(info: CaseInfo | undefined): CaseCategory | undefined {
  return info !== undefined && isCaseCategory(info.category) ? info.category : undefined
}

function sortedEvents(events: EventEnvelope[]): EventEnvelope[] {
  return [...events].sort((a, b) => a.seq - b.seq)
}

export function mineGaps(events: EventEnvelope[]): KnowledgeGap[] {
  const ordered = sortedEvents(events)
  const book = new GapBook()
  const closers: Closer[] = []
  const cases = new Map<string, CaseInfo>()
  const tickets = new Map<string, TicketInfo>()
  const questions = new Map<string, { asked: QuestionAsked; at: IsoTime }>()
  const knowledge = new Map<string, StoredKnowledge>()
  const rules = new Map<string, RuleEffect>()
  const waits = new Map<string, Map<string, PendingWait>>()

  const lastEvent = ordered[ordered.length - 1]

  for (const event of ordered) {
    const caseId = caseIdOf(event)
    if (caseId !== undefined) {
      const info = cases.get(caseId)
      if (info !== undefined) info.lastEvent = event
    }
    const p = event.payload
    switch (p.type) {
      case 'case.opened': {
        cases.set(p.caseId, {
          language: p.language,
          category: null,
          classifiedWithPlaybook: false,
          handedOver: false,
          unclassifiedEvidence: [],
          openedEvent: event,
          lastEvent: event,
        })
        break
      }
      case 'case.classified': {
        const info = cases.get(p.caseId)
        if (info !== undefined) {
          if (p.category !== null) info.category = p.category
          if (p.playbookId !== null) info.classifiedWithPlaybook = true
          else info.unclassifiedEvidence.push(event)
        }
        if (p.playbookId === null) {
          book.add({ kind: 'no_playbook', key: 'unclassified', scope: CASE_SCOPE, event, dedupe: p.caseId })
        }
        break
      }
      case 'case.handed_over': {
        const info = cases.get(p.caseId)
        if (info !== undefined) {
          info.handedOver = true
          info.unclassifiedEvidence.push(event)
        }
        if (p.reason === 'no_playbook') {
          book.add({ kind: 'no_playbook', key: 'unclassified', scope: CASE_SCOPE, event, dedupe: p.caseId })
        }
        break
      }
      case 'decision.recorded': {
        if (p.fallback !== undefined && LOW_CONFIDENCE_FALLBACKS.has(p.fallback)) {
          book.add({
            kind: 'low_confidence_decision',
            key: p.chosen.type,
            scope: CASE_SCOPE,
            category: caseCategoryOf(cases.get(p.caseId)),
            event,
          })
        }
        break
      }
      case 'security.flagged': {
        const category = p.caseId === undefined ? undefined : caseCategoryOf(cases.get(p.caseId))
        if (p.kind === 'model_output_rejected') {
          book.add({ kind: 'model_output_rejected', key: p.detail, scope: CASE_SCOPE, category, event })
        } else if (p.kind === 'injection_suspected') {
          book.add({ kind: 'injection_attempt', key: 'guest_message', scope: CASE_SCOPE, category, event })
        }
        break
      }
      case 'plan.correction_requested': {
        const info = cases.get(p.caseId)
        book.add({
          kind: 'guest_corrected_understanding',
          key: info?.category ?? 'unknown',
          scope: CASE_SCOPE,
          category: caseCategoryOf(info),
          event,
        })
        break
      }
      case 'question.asked': {
        questions.set(p.questionId, { asked: p, at: event.at })
        if (p.subject.kind === 'unit_attribute') {
          const firstCase = p.caseIds[0]
          const id = book.add({
            kind: 'unknown_unit_attribute',
            key: p.subject.attributeKey,
            scope: p.scopeHint,
            category: firstCase === undefined ? undefined : caseCategoryOf(cases.get(firstCase)),
            event,
          })
          // One wait per guest: a case listed twice waits once; a question without cases still blocks someone.
          const waiting = new Map<string, PendingWait>()
          const listed = p.caseIds.length > 0 ? p.caseIds : ['']
          for (const waitingCase of listed) if (!waiting.has(waitingCase)) waiting.set(waitingCase, { gapIds: [id], since: event.at })
          waits.set(p.questionId, waiting)
        }
        break
      }
      case 'question.case_added': {
        const question = questions.get(p.questionId)
        // Only a question that is still open makes another guest wait; a case already waiting is not counted twice.
        const waiting = waits.get(p.questionId)
        if (question !== undefined && question.asked.subject.kind === 'unit_attribute' && waiting !== undefined && !waiting.has(p.caseId)) {
          const id = book.add({
            kind: 'unknown_unit_attribute',
            key: question.asked.subject.attributeKey,
            scope: question.asked.scopeHint,
            event,
          })
          waiting.set(p.caseId, { gapIds: [id], since: event.at })
        }
        break
      }
      case 'question.answered': {
        const question = questions.get(p.questionId)
        if (question !== undefined && question.asked.proposal !== undefined) {
          const differs = answerDiffersFromProposal(question.asked.proposal.answer, {
            ...(p.decision === undefined ? {} : { decision: p.decision }),
            understoodAs: p.understoodAs,
            ...(p.value === undefined ? {} : { value: p.value }),
          })
          if (differs) {
            const firstCase = question.asked.caseIds[0]
            const id = book.add({
              kind: 'staff_overrode_proposal',
              key: question.asked.bundleKey,
              scope: question.asked.scopeHint,
              category: firstCase === undefined ? undefined : caseCategoryOf(cases.get(firstCase)),
              event,
            })
            book.addWait(id, minutesBetween(question.at, event.at))
          }
        }
        settleWaits(waits, book, p.questionId, event.at)
        break
      }
      case 'question.withdrawn': {
        settleWaits(waits, book, p.questionId, event.at)
        break
      }
      case 'knowledge.stored': {
        knowledge.set(p.knowledgeId, { key: p.key, scope: p.scope, value: p.value, seq: event.seq })
        closers.push({ seq: event.seq, key: p.key, scope: p.scope, source: 'knowledge', confirmed: p.trust === 'confirmed' })
        break
      }
      case 'knowledge.retired': {
        knowledge.delete(p.knowledgeId)
        break
      }
      case 'knowledge.conflict_detected': {
        book.add({ kind: 'knowledge_conflict', key: p.key, scope: p.scope, event })
        break
      }
      case 'rule.proposed': {
        rules.set(p.ruleProposalId, p.effect)
        break
      }
      case 'rule.decided': {
        const effect = rules.get(p.ruleProposalId)
        // An approved compensation rule changes who decides an amount; it answers no knowledge gap. Keyed by a
        // category, it would otherwise close reopened, wrong-team and correction gaps of that category.
        if (p.approved && effect !== undefined && effect.kind === 'auto_answer') {
          closers.push({ seq: event.seq, key: effect.key, scope: effect.scope, source: 'rule', confirmed: true })
        }
        break
      }
      case 'ticket.created': {
        tickets.set(p.ticketId, { category: p.category, caseIds: [...p.caseIds], scope: p.scope })
        break
      }
      case 'ticket.case_linked': {
        const ticket = tickets.get(p.ticketId)
        if (ticket !== undefined && !ticket.caseIds.includes(p.caseId)) ticket.caseIds.push(p.caseId)
        break
      }
      case 'ticket.updated': {
        const ticket = tickets.get(p.ticketId)
        if (ticket !== undefined && p.changes.scope !== undefined) ticket.scope = p.changes.scope
        break
      }
      case 'ticket.work_reported': {
        const ticket = tickets.get(p.ticketId)
        const category = ticket !== undefined && isCaseCategory(ticket.category) ? ticket.category : undefined
        if (p.outcome === 'wrong_team') {
          book.add({ kind: 'wrong_team', key: ticket?.category ?? 'unknown', scope: CASE_SCOPE, category, event })
        }
        const unitId = ticket === undefined ? undefined : unitIdOf(ticket.scope)
        if (ticket !== undefined && unitId !== undefined) {
          for (const learned of p.details.learned ?? []) {
            const stored = latestForUnit(knowledge, learned.attributeKey, unitId)
            if (stored !== undefined && valueText(stored.value) !== normalizeText(learned.value)) {
              book.add({ kind: 'stale_knowledge', key: learned.attributeKey, scope: unitScopeOf(ticket.scope), category, event })
            }
          }
        }
        break
      }
      case 'ticket.reopened': {
        const ticket = tickets.get(p.ticketId)
        const category = ticket !== undefined && isCaseCategory(ticket.category) ? ticket.category : undefined
        book.add({ kind: 'reopened_after_done', key: ticket?.category ?? 'unknown', scope: CASE_SCOPE, category, event })
        break
      }
      case 'case.reopened': {
        const info = cases.get(p.caseId)
        book.add({
          kind: 'reopened_after_done',
          key: info?.category ?? 'unknown',
          scope: CASE_SCOPE,
          category: caseCategoryOf(info),
          event,
        })
        break
      }
      default:
        break
    }
  }

  if (lastEvent !== undefined) {
    for (const questionId of [...waits.keys()]) settleWaits(waits, book, questionId, lastEvent.at)
  }

  for (const [caseId, info] of cases) {
    const language = primaryLanguage(info.language)
    if (COVERED_LANGUAGES.has(language)) continue
    if (!info.handedOver && info.classifiedWithPlaybook) continue
    const category = caseCategoryOf(info)
    book.add({ kind: 'language_coverage', key: language, scope: CASE_SCOPE, category, event: info.openedEvent, dedupe: caseId })
    for (const evidence of info.unclassifiedEvidence) {
      book.add({ kind: 'language_coverage', key: language, scope: CASE_SCOPE, category, event: evidence, dedupe: caseId })
    }
    if (info.unclassifiedEvidence.length === 0) {
      // Never classified at all: the case's last event shows how long it stayed so.
      book.add({ kind: 'language_coverage', key: language, scope: CASE_SCOPE, category, event: info.lastEvent, dedupe: caseId })
    }
  }

  return book.finish(closers)
}

function settleWaits(waits: Map<string, Map<string, PendingWait>>, book: GapBook, questionId: string, at: IsoTime): void {
  const list = waits.get(questionId)
  if (list === undefined) return
  for (const wait of list.values()) {
    const minutes = minutesBetween(wait.since, at)
    for (const id of wait.gapIds) book.addWait(id, minutes)
  }
  waits.delete(questionId)
}

function latestForUnit(knowledge: Map<string, StoredKnowledge>, key: string, unitId: UnitId): StoredKnowledge | undefined {
  let latest: StoredKnowledge | undefined
  for (const entry of knowledge.values()) {
    if (entry.key !== key || entry.scope.level !== 'unit' || entry.scope.unitId !== unitId) continue
    if (latest === undefined || entry.seq > latest.seq) latest = entry
  }
  return latest
}
