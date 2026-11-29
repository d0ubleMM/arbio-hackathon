import { isServiceVoucherApproval, isServiceVoucherDelivery } from '../contracts/service-recovery'
import type {
  CaseState,
  EffectId,
  EffectState,
  KnowledgeEntry,
  QuestionId,
  QuestionState,
  RuleProposalState,
  WorldState,
} from '@core/contracts'
import { caseStatusAfterQuestionAsked, caseStatusAfterQuestionClosed } from './status'
import { lookup, optional, put, union } from './util'
import { changeCase, changeCases, hasTicket, knownCases, putQuestion } from './world'
import type { Handlers } from './world'

// ---------------------------------------------------------------------------------------------------
// Back-office questions
// ---------------------------------------------------------------------------------------------------

function listOnCase(c: CaseState, questionId: QuestionId): CaseState {
  const questionIds = union(c.questionIds, [questionId])
  return questionIds === c.questionIds ? c : { ...c, questionIds }
}

function hasOpenQuestion(world: WorldState, c: CaseState): boolean {
  return c.questionIds.some((questionId) => lookup(world.questions, questionId)?.status === 'open')
}

/**
 * Answers or withdraws a question. Only an open question can be closed: a second answer, or an answer to
 * a withdrawn question, changes nothing.
 */
function closeQuestion(world: WorldState, questionId: QuestionId, close: (open: QuestionState) => QuestionState): WorldState {
  const question = lookup(world.questions, questionId)
  if (question === undefined || question.status !== 'open') return world
  const next = close(question)
  if (next === question) return world
  const closed = putQuestion(world, next)
  return changeCases(closed, question.caseIds, (c) => {
    const status = caseStatusAfterQuestionClosed(c.status, hasOpenQuestion(closed, c))
    return status === c.status ? c : { ...c, status }
  })
}

// ---------------------------------------------------------------------------------------------------
// Outbox
// ---------------------------------------------------------------------------------------------------

function changeEffect(world: WorldState, effectId: EffectId, change: (current: EffectState) => EffectState): WorldState {
  const current = lookup(world.effects, effectId)
  if (current === undefined) return world
  return { ...world, effects: put(world.effects, effectId, change(current)) }
}

// ---------------------------------------------------------------------------------------------------

export const officeHandlers = {
  'question.asked': (world, p, at) => {
    if (lookup(world.questions, p.questionId) !== undefined) return world
    // Only what exists is linked, so that every id held by a question can be looked up.
    const caseIds = knownCases(world, p.caseIds)
    const ticketId = p.ticketId !== undefined && hasTicket(world, p.ticketId) ? p.ticketId : undefined
    const question: QuestionState = {
      id: p.questionId,
      caseIds,
      ...optional('ticketId', ticketId),
      kind: p.kind,
      subject: p.subject,
      team: p.team,
      urgency: p.urgency,
      text: p.text,
      why: p.why,
      ...optional('proposal', p.proposal),
      ...optional('options', p.options),
      bundleKey: p.bundleKey,
      ...optional('knowledgeKey', p.knowledgeKey),
      ...optional('amount', p.amount),
      scopeHint: p.scopeHint,
      status: 'open',
      askedAt: at,
    }
    return changeCases(putQuestion(world, question), caseIds, (c) => ({
      ...listOnCase(c, question.id),
      status: caseStatusAfterQuestionAsked(c.status),
    }))
  },

  // Not a row of the status table: the case joins the question without a change of status.
  'question.case_added': (world, p) => {
    const question = lookup(world.questions, p.questionId)
    if (question === undefined || lookup(world.cases, p.caseId) === undefined) return world
    const caseIds = union(question.caseIds, [p.caseId])
    const joined = caseIds === question.caseIds ? world : putQuestion(world, { ...question, caseIds })
    return changeCase(joined, p.caseId, (c) => listOnCase(c, question.id))
  },

  // A quote request is recorded in the log and keeps the booking question open.
  'question.quote_requested': (world) => world,

  'question.answered': (world, p, at) =>
    closeQuestion(world, p.questionId, (open) => (!p.decision && isServiceVoucherApproval(open.subject) ||
      isServiceVoucherDelivery(open) && (!p.decision && p.value !== 'offer' || p.store.as !== 'none' || p.store.scope.level !== 'case')) ? open : ({
      ...open,
      status: 'answered',
      answer: {
        staffId: p.staffId,
        via: p.via,
        answerText: p.answerText,
        understoodAs: p.understoodAs,
        ...optional('value', p.value),
        ...optional('decision', p.decision),
        ...optional('amount', p.amount),
        store: p.store,
        at,
      },
    })),

  'question.withdrawn': (world, p) => closeQuestion(world, p.questionId, (open) => ({ ...open, status: 'withdrawn' })),

  'knowledge.stored': (world, p, at) => {
    if (lookup(world.knowledge, p.knowledgeId) !== undefined) return world
    const entry: KnowledgeEntry = {
      id: p.knowledgeId,
      kind: p.kind,
      key: p.key,
      value: p.value,
      scope: p.scope,
      author: p.author,
      trust: p.trust,
      at,
      ...optional('sourceQuestionId', p.sourceQuestionId),
      ...optional('sourceTicketId', p.sourceTicketId),
      ...optional('supersedes', p.supersedes),
      ...optional('note', p.note),
      retired: false,
    }
    const superseded = p.supersedes === undefined ? undefined : lookup(world.knowledge, p.supersedes)
    const stored = put(world.knowledge, entry.id, entry)
    const knowledge = superseded === undefined ? stored : put(stored, superseded.id, { ...superseded, retired: true })
    return { ...world, knowledge }
  },

  'knowledge.retired': (world, p) => {
    const entry = lookup(world.knowledge, p.knowledgeId)
    if (entry === undefined || entry.retired) return world
    return { ...world, knowledge: put(world.knowledge, entry.id, { ...entry, retired: true }) }
  },

  // A person decides the conflict; until then nothing in the state changes.
  'knowledge.conflict_detected': (world) => world,

  'rule.proposed': (world, p, at) => {
    if (lookup(world.ruleProposals, p.ruleProposalId) !== undefined) return world
    const proposal: RuleProposalState = {
      id: p.ruleProposalId,
      basedOn: [...p.basedOn],
      text: p.text,
      effect: p.effect,
      status: 'proposed',
      proposedAt: at,
    }
    return { ...world, ruleProposals: put(world.ruleProposals, proposal.id, proposal) }
  },

  // Decided once: a second decision must not add the rule to approvedRules again.
  'rule.decided': (world, p) => {
    const proposal = lookup(world.ruleProposals, p.ruleProposalId)
    if (proposal === undefined || proposal.status !== 'proposed') return world
    const decided: RuleProposalState = { ...proposal, status: p.approved ? 'approved' : 'rejected', decidedBy: p.staffId }
    return {
      ...world,
      ruleProposals: put(world.ruleProposals, decided.id, decided),
      approvedRules: p.approved ? [...world.approvedRules, decided.effect] : world.approvedRules,
    }
  },

  'outbound.requested': (world, p, at) => {
    if (lookup(world.effects, p.effectId) !== undefined) return world
    const effect: EffectState = { id: p.effectId, request: p, status: 'pending', requestedAt: at }
    return { ...world, effects: put(world.effects, effect.id, effect) }
  },

  'outbound.delivered': (world, p) =>
    changeEffect(world, p.effectId, (effect) => {
      const { failure: _earlierAttempt, ...rest } = effect
      return { ...rest, status: 'delivered', ...optional('providerMessageId', p.providerMessageId) }
    }),

  'outbound.failed': (world, p) =>
    changeEffect(world, p.effectId, (effect) => ({
      ...effect,
      status: 'failed',
      failure: { reason: p.reason, retryable: p.retryable },
    })),

  // Flags are for the audit trail and the staff notices, which are built from the log.
  'security.flagged': (world) => world,
} satisfies Partial<Handlers>
