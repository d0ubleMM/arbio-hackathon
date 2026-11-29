import { callLifecycle } from '../voice-handover/coordinator'
import { latestReview } from '../voice-handover/proposal'
import { randomUUID } from 'node:crypto'
import { own, permitsServiceVoucherDelivery, validServiceVoucherAnswer } from '../http/guards'
import { awaitsQuote, canAnswerQuote, quoteEnquiryTarget } from '@core/reconciler/quote-enquiry'
import { quoteWindowAvailable } from '@core/quote-window'
import { chosenOption, contactCallTask, isCallOutQuestion } from '@core/reconciler/questions'
import { bundleKey } from '@core/knowledge/bundle'
import { knowledgeScopeLabel, unitLabelOf } from '@core/visibility/shared'
import {
  asId,
  isoTime,
  type CaseId,
  type Clock,
  type IdGenerator,
  type IsoTime,
  type QuestionId,
  type RuleProposalId,
  type StaffId,
} from '../../core/contracts/ids'
import type { KnowledgeScope, LanguageTag, Money, Team } from '../../core/contracts/common'
import type { NewEvent } from '../../core/contracts/events'
import type { PlaybookSet } from '../../core/contracts/playbook'
import type { PolicyRules } from '../../core/contracts/policy'
import type { StaffAnswerDraft } from '../../core/contracts/ports'
import type { Directory } from '../../core/contracts/reference'
import type { Logger, RedactedText, Redactor } from '../../core/contracts/security'
import type { QuestionState, WorldState } from '../../core/contracts/state'
import type { QuestionCard, RuleProposalCard, StaffCaseRow, StaffInboxView } from '../../core/contracts/views'
import type { Engine, VisibilityApi } from '../../core/contracts/api'
import { buildSpokenBrief, itemKey, parseItemKey, pickNextUrgent, pickPrevItem, rankInbox } from './ranking'
import { createInboxRedactor, singleLine } from './redaction'
import type {
  AgentDirective,
  ChoiceEvaluation,
  ConfirmPendingResponse,
  DecisionTelemetry,
  DisambiguationCandidate,
  EffectPreview,
  FocusedUiItem,
  NavigatorInput,
  NavigatorOutput,
  PendingActionRecord,
  RankedInboxItem,
  RememberScope,
  StaffUiContext,
  StaffVoiceNavigator,
  StagedMutation,
  TargetOption,
  TeamFilter,
  VoiceNavIntent,
  VoiceNavResponse,
} from './types'

/**
 * Calibrated probability thresholds grounded in docs/research/verify-gemini.json:
 * gemini-decision-1 achieved 46/48 on routing and 47/48 on yes/no, while answers below 0.70
 * confidence dropped sharply (8/25). Mutations never auto-execute and always obey >= 0.70.
 */
export const THRESHOLDS = {
  MIN_NAV_PROB: 0.78,
  MIN_NAV_MARGIN: 0.20,
  MIN_TARGET_PROB_NAV: 0.75,
  MIN_TARGET_PROB_MUTATION: 0.70,
  MIN_TARGET_MARGIN: 0.15,
  MIN_MUTATION_PROB: 0.70,
  MIN_CONFIRM_PROB: 0.80,
  MIN_CONFIRM_REFERS_NOUL: 0.75,
  FREEFORM_CASCADE_NOUL: 0.65,
  PENDING_TTL_MS: 45_000,
  MAX_PENDING_RECORDS: 200,
  MAX_SECOND_FACTOR_ATTEMPTS: 3,
} as const

export interface StaffVoiceNavDeps {
  secondFactorAvailable?: boolean
  engine: Pick<Engine, 'world' | 'submit' | 'interpretStaffAnswer'> & Partial<Pick<Engine, 'eventsOfCase'>>
  visibility: Pick<VisibilityApi, 'staffInbox'>
  directory: Directory
  playbooks: PlaybookSet
  policyRules: PolicyRules
  clock: Clock
  confirmationClock?: Clock
  hasActiveStaffSession?: (sessionRef: string) => boolean
  hasActiveDeskCall?: (caseId: CaseId) => boolean
  ids: IdGenerator
  redactor: Redactor
  navigator: StaffVoiceNavigator
  logger?: Logger
  /** Optional modelFast polisher for dictated staff replies to guests. */
  draftStaffReply?: (input: {
    caseId: CaseId
    language: LanguageTag
    instruction: RedactedText
  }) => Promise<string>
}

export interface HandleCommandInput {
  staffId: StaffId
  /** Active session hash from HTTP cookie; binds pending actions to the exact session. */
  sessionHash?: string
  ownerId?: StaffId
  sessionActive?: () => boolean
  utterance: string
  uiContext: StaffUiContext
  signal?: AbortSignal
}

export type SecondFactorCheckResult =
  | { ok: true }
  | { ok: false; throttled?: boolean }

export interface ConfirmPendingInput {
  staffId: StaffId
  /** Active session hash from HTTP cookie; must match the session that staged the pending action. */
  sessionHash?: string
  ownerId?: StaffId
  sessionActive?: () => boolean
  pendingActionId: string
  decision: 'confirm' | 'cancel'
  /** Set true ONLY after the caller verified a real second factor (direct/unit callers). */
  secondFactorVerified?: boolean
  /**
   * Lazy verifier invoked ONLY after pending lookup, session ownership, expiry, cancel, and
   * requiresSecondFactor checks pass — preventing pre-lookup passcode oracles.
   */
  verifySecondFactor?: () => SecondFactorCheckResult
}

function formatEur(money: Money | undefined): string {
  if (!money) return ''
  return `€${(money.amountMinor / 100).toFixed(2).replace(/\.00$/, '')}`
}

/**
 * Classifies a proposal's text for approval/exception questions.
 * Fails closed to 'ambiguous' when wording is neither clearly negative nor clearly positive.
 */
function inferProposalDecision(proposalAnswer: string): 'approve' | 'reject' | 'ambiguous' {
  const lower = proposalAnswer.toLowerCase()
  if (
    /\b(?:reject\w*|deny|denied|denying|decline\w*|refuse\w*|do\s+not\s+approve|don'?t\s+approve|not\s+approve\w*|no\s+(?:refund|credit|compensation)|ablehn\w*|verweiger\w*|nicht\s+genehmig\w*|keine\s+(?:erstattung|gutschrift|kulanz))\b/i.test(
      lower,
    )
  ) {
    return 'reject'
  }
  if (/^(?:(?:please|bitte)\s+)?(?:approve\w*|accept\w*|grant\w*|allow\w*|credit\w*|refund\w*|compensate\w*|reimburse\w*|genehmig\w*|freigeb\w*|bewillig\w*|erstatt\w*|gutschrift)\b/i.test(lower) ||
      /^(?:yes,\s+send\b|ja,\s+.+\bschicken\b)/i.test(lower)) return 'approve'
  return 'ambiguous'
}

function storageReach(scope: KnowledgeScope, world: WorldState, directory: Directory, language: string): string {
  const units = scope.level === 'unit' ? 1 : scope.level === 'building'
    ? directory.listUnitsInBuilding?.(scope.buildingId).length
    : directory.listBuildings?.().reduce((sum, building) => sum + directory.listUnitsInBuilding(building.id).length, 0)
  const activeCases = Object.values(world.cases).filter(c => c.status !== 'resolved' && (scope.level === 'global' ||
    (scope.level === 'unit' ? c.unitId === scope.unitId : c.buildingId === scope.buildingId))).length
  const de = language.startsWith('de')
  const unitCount = units === undefined ? '' : de ? `${units} ${units === 1 ? 'Wohnung' : 'Wohnungen'} · ` :
    `${units} ${units === 1 ? 'unit' : 'units'} · `
  return de ? `${unitCount}${activeCases} ${activeCases === 1 ? 'offener Fall' : 'offene Fälle'} · gilt auch für künftige passende Fälle` :
    `${unitCount}${activeCases} open ${activeCases === 1 ? 'case' : 'cases'} · also applies to future matching cases`
}

function resolveStoreScope(
  requested: RememberScope,
  question: QuestionCard,
  world: WorldState,
  fallbackLevel?: 'case' | 'unit' | 'building' | 'global',
): KnowledgeScope | { level: 'case' } {
  const level = requested !== 'unspecified' ? requested :
    question.kind === 'approval' || question.kind === 'exception' ? 'case' : fallbackLevel ?? question.scopeHint.level
  if (level === 'case') return { level: 'case' }
  if (level === 'global') return { level: 'global' }

  const firstCase = question.caseIds.map((id) => world.cases[id]).find(Boolean)
  const buildingId =
    question.scopeHint.level === 'unit' || question.scopeHint.level === 'building'
      ? question.scopeHint.buildingId
      : firstCase?.buildingId
  const unitId = question.scopeHint.level === 'unit' ? question.scopeHint.unitId : firstCase?.unitId

  if (level === 'unit' && unitId && buildingId && question.caseIds.every((id) => world.cases[id]?.unitId === unitId)) {
    return { level: 'unit', unitId, buildingId }
  }
  if (level === 'building' && buildingId && question.caseIds.every((id) => world.cases[id]?.buildingId === buildingId)) {
    return { level: 'building', buildingId }
  }
  return { level: 'case' }
}

function extractSpokenReplyBody(raw: string): string {
  let cleaned = raw
    .replace(
      /^(?:please\s+|bitte\s+)?(?:tell\s+(?:them|the\s+guest)|reply(?:\s+to\s+(?:them|the\s+guest))?|message\s+(?:them|the\s+guest)|write\s+to\s+(?:them|the\s+guest)|sag\s+(?:ihnen|dem\s+gast)|schreib\s+(?:ihnen|dem\s+gast)|antworte(?:\s+dem\s+gast)?)\s*(?:that|dass|:|,)?\s*/i,
      '',
    )
    .trim()
  cleaned = cleaned
    .replace(
      /\s*(?:,?\s*(?:and|und)\s+)?(?:hand(?:\s+it)?\s+back(?:\s+to\s+(?:the\s+)?agent)?|return(?:\s+it)?\s+to\s+(?:the\s+)?agent|keep\s+handling(?:\s+it)?|gib\s+(?:es\s+)?zurück\s+an\s+(?:den\s+)?agent\w*|zurück\s+an\s+(?:den\s+)?agent\w*)[.!?]*$/i,
      '',
    )
    .trim()
  return cleaned || raw.trim()
}

function wantsReturnToAgentAfter(raw: string): boolean {
  return /\b(?:hand(?:\s+it)?\s+back|return(?:\s+it)?\s+to\s+(?:the\s+)?agent|keep\s+handling|zurück\s+an\s+(?:den\s+)?agent)\b/i.test(
    raw,
  )
}

function directiveSummary(directive: AgentDirective, language: LanguageTag): string {
  const de = language.toLowerCase().startsWith('de')
  switch (directive) {
    case 'ask_guest_clarification':
      return de ? 'Agent soll beim Gast nachfragen' : 'Direct agent to ask guest for clarification'
    case 'request_media':
      return de ? 'Agent soll Foto oder Video anfordern' : 'Direct agent to request photo/video from guest'
    case 'offer_live_session':
      return de ? 'Agent soll Live-Kamerasitzung anbieten' : 'Direct agent to offer a live camera inspection'
    case 'dispatch_or_escalate_ticket':
      return de ? 'Agent soll Handwerker-Ticket eskalieren' : 'Direct agent to proceed/escalate contractor dispatch'
    case 'offer_compensation':
      return de ? 'Agent soll Kulanz gemäß Richtlinie anbieten' : 'Direct agent to offer playbook compensation'
    case 'check_resolution':
      return de ? 'Agent soll Lösungsbestätigung einholen' : 'Direct agent to run resolution check'
    case 'handover_to_human':
      return de ? 'Fall beim Team behalten' : 'Keep case escalated to staff'
    case 'return_to_agent':
      return de ? 'Agent soll Fall weiterführen' : 'Return case to assistant'
    case 'custom_instruction':
      return de ? 'Individuelle Anweisung an Agent' : 'Send custom guidance note to agent'
    case 'none':
      return de ? 'Agent anleiten' : 'Guide assistant'
  }
}

function toTelemetry(output: NavigatorOutput, cascadedToModelFast: boolean): DecisionTelemetry {
  return {
    model: output.model,
    latencyMs: output.latencyMs,
    outputTokens: 0,
    intent: output.intent.key,
    intentProb: output.intent.probability,
    intentMargin: output.intent.margin,
    target: output.target.key,
    targetProb: output.target.probability,
    targetMargin: output.target.margin,
    hasFreeformProb: output.hasFreeformPayload.probability,
    cascadedToModelFast,
  }
}

export function createStaffVoiceNavController(deps: StaffVoiceNavDeps) {
  const pendingStore = new Map<string, PendingActionRecord>()
  const confirming = new Set<string>()

  function nowDate(): Date {
    return deps.clock.now()
  }

  function confirmationNow(): Date {
    return (deps.confirmationClock ?? deps.clock).now()
  }

  function pruneExpired(): void {
    const nowMs = confirmationNow().getTime()
    for (const [id, rec] of pendingStore) {
      if (Date.parse(rec.expiresAt) + THRESHOLDS.PENDING_TTL_MS <= nowMs) pendingStore.delete(id)
    }

  }

  function getInboxAndRank(teamFilter?: TeamFilter): {
    world: WorldState
    inbox: StaffInboxView
    ranked: RankedInboxItem[]
  } {
    const world = deps.engine.world()
    const inbox = deps.visibility.staffInbox(world, {
      directory: deps.directory,
      playbooks: deps.playbooks,
      policyRules: deps.policyRules,
      clock: deps.clock,
    })
    const ranked = rankInbox(inbox, { teamFilter, now: isoTime(nowDate()) })
    return { world, inbox, ranked }
  }

  function isValidMoney(value: unknown): value is Money {
    if (typeof value !== 'object' || value === null) return false
    const money = value as { amountMinor?: unknown; currency?: unknown }
    return (
      typeof money.amountMinor === 'number' &&
      Number.isSafeInteger(money.amountMinor) &&
      money.amountMinor >= 0 &&
      money.currency === 'EUR'
    )
  }

  function exceedsMoneyLevel(amountMinor: number, level: unknown): boolean {
    return !(isValidMoney(level) && amountMinor <= level.amountMinor)
  }

  function checkRequiresSecondFactor(amount: Money): boolean {
    const money = deps.policyRules?.money
    return exceedsMoneyLevel(amount.amountMinor, money?.staffSecondFactorAbove) ||
      exceedsMoneyLevel(amount.amountMinor, money?.seniorApprovalAbove)
  }

  function buildTargetDisambiguation(
    rankedByKey: Map<string, RankedInboxItem>,
    targetEval: ChoiceEvaluation<string>,
    utterance: string,
    telemetry: DecisionTelemetry,
    language: LanguageTag,
    fallbackCandidates?: RankedInboxItem[],
    focusedItem?: RankedInboxItem,
  ): VoiceNavResponse {
    const de = language.toLowerCase().startsWith('de')
    const rawItems =
      fallbackCandidates ??
      targetEval.topCandidates
        .map((c) => ({
          item: c.key === 'current' ? focusedItem : rankedByKey.get(c.key),
          prob: c.probability,
        }))
        .filter((e): e is { item: RankedInboxItem; prob: number } => Boolean(e.item))
        .map((e) => e.item)

    const seenKeys = new Set<string>()
    const dedupedItems: RankedInboxItem[] = []
    for (const item of rawItems) {
      if (seenKeys.has(item.key)) continue
      seenKeys.add(item.key)
      dedupedItems.push(item)
    }

    const probLookup = new Map(targetEval.topCandidates.map((c) => [c.key, c.probability]))
    const candidates: DisambiguationCandidate[] = dedupedItems.slice(0, 3).map((item) => ({
      key: item.key,
      kind: item.kind,
      id: item.id,
      label: item.title,
      probability: probLookup.get(item.key) ?? (focusedItem?.key === item.key ? probLookup.get('current') : undefined) ?? 0.33,
      suggestedCommand: `open ${item.id}`,
    }))

    if (candidates.length === 0) {
      return {
        kind: 'no_op',
        transcript: utterance,
        reason: 'unclear',
        message: de
          ? 'Ich bin nicht sicher, welcher Eintrag gemeint ist. Bitte wiederholen oder direkt antippen.'
          : 'Not sure which item you meant. Please clarify or tap directly.',
        telemetry,
      }
    }

    return {
      kind: 'disambiguate',
      transcript: utterance,
      prompt: de
        ? 'Welchen Eintrag meinst du genau?'
        : 'Which item did you mean?',
      candidates,
      telemetry,
    }
  }

  function computeEntityFingerprint(world: WorldState, mutation: StagedMutation): string | undefined {
    switch (mutation.kind) {
      case 'request_quote':
      case 'answer_question': {
        const q = world.questions[mutation.questionId]
        if (!q) return undefined
        return JSON.stringify({
          question: q,
          ticket: q.ticketId ? world.tickets[q.ticketId] : undefined,
          cases: q.caseIds.map((caseId) => {
            const c = world.cases[caseId]
            return c && { id: c.id, status: c.status, reservationId: c.reservationId,
              compensation: q.subject.kind === 'compensation' ? c.compensation : undefined }
          }),
        })
      }
      case 'decide_rule': {
        const rule = world.ruleProposals[mutation.ruleProposalId]
        if (!rule) return undefined
        return JSON.stringify({
          kind: 'rule',
          status: rule.status,
          text: rule.text,
          effect: rule.effect,
          proposedAt: rule.proposedAt,
        })
      }
      case 'take_over_case':
      case 'return_to_agent':
      case 'send_staff_message':
      case 'guide_agent_action': {
        const c = world.cases[mutation.caseId]
        if (!c) return undefined
        return JSON.stringify({
          kind: 'case',
          lastSeq: c.lastSeq,
          status: c.status,
          owner: c.owner,
          handover: c.handover,
          wantsHuman: c.wantsHuman,
          openedAt: c.openedAt,
        })
      }
    }
  }

  function stageMutation(input: {
    staffId: StaffId
    sessionHash?: string
    world: WorldState
    utterance: string
    summary: string
    effectPreview: EffectPreview
    ownerId?: StaffId
    de?: boolean
    requiresSecondFactor: boolean
    mutation: StagedMutation
    telemetry: DecisionTelemetry
  }): VoiceNavResponse {
    if (input.requiresSecondFactor && deps.secondFactorAvailable === false) {
      return { kind: 'no_op', transcript: input.utterance, reason: 'invalid_target', telemetry: input.telemetry,
        message: input.de ? 'Für diese Freigabe muss ein Authentikator eingerichtet sein.' : 'This approval requires a configured staff authenticator.' }
    }
    if ('caseId' in input.mutation && !permitsCaseMutation(input.world, input.mutation, input.ownerId ?? input.staffId)) {
      return { kind: 'no_op', transcript: input.utterance, reason: 'invalid_target', telemetry: input.telemetry,
        message: input.de ? 'Diese Aktion ist bei der aktuellen Zuständigkeit oder im Anruf nicht verfügbar.' :
          'This action is unavailable for the current owner or call.' }
    }
    if (input.mutation.kind === 'answer_question') {
      const question = own(input.world.questions, input.mutation.questionId)
      if (!question || !validServiceVoucherAnswer(question, input.mutation) ||
          !permitsServiceVoucherDelivery(input.world, question, input.staffId, input.ownerId ?? input.staffId, deps.hasActiveStaffSession)) {
        return { kind: 'no_op', transcript: input.utterance, reason: 'invalid_target', telemetry: input.telemetry,
          message: input.de ? 'Diese Antwort ist für den aktuellen Fall oder seine Zuständigkeit nicht verfügbar.' :
            'This answer is unavailable for the current case or its owner.' }
      }
    }
    pruneExpired()
    // Supersede any previously staged pending action for this staff session so old IDs cannot be confirmed later.
    for (const [existingId, existing] of pendingStore) {
      if (existing.staffId === input.staffId && existing.sessionHash === input.sessionHash) {
        pendingStore.delete(existingId)
      }
    }
    if (pendingStore.size >= THRESHOLDS.MAX_PENDING_RECORDS) pendingStore.delete(pendingStore.keys().next().value!)
    const now = confirmationNow()
    const id = randomUUID()
    const expiresAt = isoTime(new Date(now.getTime() + THRESHOLDS.PENDING_TTL_MS))
    const record: PendingActionRecord = {
      id,
      staffId: input.staffId,
      ...(input.sessionHash !== undefined ? { sessionHash: input.sessionHash } : {}),
      createdAt: isoTime(now),
      expiresAt,
      worldSeq: input.world.seq,
      entityFingerprint: computeEntityFingerprint(input.world, input.mutation),
      failedSecondFactorAttempts: 0,
      summary: input.summary,
      effectPreview: input.effectPreview,
      requiresTapOnly: input.requiresSecondFactor,
      requiresSecondFactor: input.requiresSecondFactor,
      mutation: input.mutation,
    }
    pendingStore.set(id, record)

    return {
      kind: 'stage_confirmation',
      transcript: input.utterance,
      pendingActionId: id,
      expiresAt,
      summary: input.summary,
      effectPreview: input.effectPreview,
      requiresTapOnly: record.requiresTapOnly,
      requiresSecondFactor: record.requiresSecondFactor,
      telemetry: input.telemetry,
    }
  }

  async function commitPending(input: ConfirmPendingInput): Promise<ConfirmPendingResponse> {
    const record = pendingStore.get(input.pendingActionId)
    if (!record) {
      pruneExpired()
      return { ok: false, reason: 'not_found', message: 'Pending action not found or already expired.' }
    }
    if (record.staffId !== input.staffId || record.sessionHash !== input.sessionHash) {
      pruneExpired()
      return { ok: false, reason: 'forbidden', message: 'This confirmation belongs to another staff session.' }
    }
    if (Date.parse(record.expiresAt) <= confirmationNow().getTime()) {
      pendingStore.delete(record.id)
      pruneExpired()
      return { ok: false, reason: 'expired', message: 'Confirmation expired. Please repeat the command.' }
    }
    pruneExpired()
    if (confirming.has(record.id)) {
      return { ok: false, reason: 'stale_state', message: 'This action is already being confirmed.' }
    }

    if (input.decision === 'cancel') {
      pendingStore.delete(record.id)
      return {
        ok: true,
        pendingActionId: record.id,
        status: 'cancelled',
        summary: record.summary,
        committedEventTypes: [],
      }
    }

    const m = record.mutation
    const ownerId = input.ownerId ?? input.staffId
    const matchesPreview = (world: WorldState) =>
      world.seq >= record.worldSeq && record.entityFingerprint !== undefined &&
      computeEntityFingerprint(world, m) === record.entityFingerprint &&
      (!('caseId' in m) || permitsCaseMutation(world, m, ownerId)) &&
      (m.kind !== 'answer_question' || questionStillActionable(world, m, input.staffId, ownerId)) &&
      (m.kind !== 'request_quote' || quoteRequestTarget(world, m.questionId) !== undefined)
    const world = deps.engine.world()
    if (input.sessionActive?.() === false || !matchesPreview(world)) {
      pendingStore.delete(record.id)
      return { ok: false, reason: 'stale_state', message: 'This item changed since staging. Please review and repeat the command.' }
    }

    const needsSecondFactor = (current: WorldState): boolean =>
      record.requiresSecondFactor ||
      (m.kind === 'answer_question' && approvalImpact(current, current.questions[m.questionId], m).requiresSecondFactor) ||
      (m.kind === 'decide_rule' && m.approved && current.ruleProposals[m.ruleProposalId]?.effect.kind === 'auto_approve_compensation')
    const requiresSecondFactor = needsSecondFactor(world)
    const verify = requiresSecondFactor && !input.secondFactorVerified ? input.verifySecondFactor : undefined
    if (requiresSecondFactor && !input.secondFactorVerified && !verify) {
      return { ok: false, reason: 'second_factor_required', message: 'Second-factor verification is required for this approval.' }
    }

    const actor = { kind: 'staff' as const, staffId: input.staffId }
    const events: NewEvent[] = []

    switch (m.kind) {
      case 'request_quote': {
        const target = quoteRequestTarget(world, m.questionId)!
        if (m.outstandingId !== undefined && target.outstanding?.id !== m.outstandingId) {
          pendingStore.delete(record.id)
          return { ok: false, reason: 'stale_state', message: 'The quote request is ready to retry. Please review and repeat the command.' }
        }
        if (!target.outstanding) events.push({ actor,
          payload: { type: 'question.quote_requested', questionId: m.questionId, staffId: input.staffId } })
        break
      }
      case 'answer_question': {
        const q = world.questions[m.questionId]
        if (!q || q.status !== 'open') {
          pendingStore.delete(record.id)
          return { ok: false, reason: 'stale_state', message: 'This question is no longer open.' }
        }
        events.push({
          actor,
          payload: {
            type: 'question.answered',
            questionId: m.questionId,
            staffId: input.staffId,
            via: 'voice',
            answerText: m.answerText,
            understoodAs: m.understoodAs,
            ...(m.value !== undefined ? { value: m.value } : {}),
            ...(m.decision !== undefined ? { decision: m.decision } : {}),
            ...(m.amount !== undefined ? { amount: m.amount } : {}),
            store: m.store,
          },
        })
        break
      }

      case 'decide_rule': {
        const rule = world.ruleProposals[m.ruleProposalId]
        if (!rule || rule.status !== 'proposed') {
          pendingStore.delete(record.id)
          return { ok: false, reason: 'stale_state', message: 'This rule proposal has already been decided.' }
        }
        events.push({
          actor,
          payload: {
            type: 'rule.decided',
            ruleProposalId: m.ruleProposalId,
            staffId: input.staffId,
            approved: m.approved,
          },
        })
        break
      }

      case 'take_over_case': {
        const c = world.cases[m.caseId]
        if (!c || c.status === 'resolved') {
          pendingStore.delete(record.id)
          return { ok: false, reason: 'stale_state', message: 'Case is no longer active.' }
        }
        events.push({
          actor,
          payload: { type: 'case.taken_over', caseId: m.caseId, staffId: ownerId, via: 'chat' },
        })
        break
      }

      case 'return_to_agent': {
        const c = world.cases[m.caseId]
        if (!c || c.status === 'resolved') {
          pendingStore.delete(record.id)
          return { ok: false, reason: 'stale_state', message: 'Case is no longer active.' }
        }
        if (c.owner.kind === 'staff' && c.owner.staffId !== ownerId) {
          pendingStore.delete(record.id)
          return { ok: false, reason: 'stale_state', message: 'Another staff member owns this case.' }
        }
        events.push({
          actor,
          payload: {
            type: 'case.returned_to_agent',
            caseId: m.caseId,
            staffId: input.staffId,
            ...(m.note ? { note: m.note } : {}),
          },
        })
        break
      }

      case 'send_staff_message': {
        const c = world.cases[m.caseId]
        if (!c || c.status === 'resolved') {
          pendingStore.delete(record.id)
          return { ok: false, reason: 'stale_state', message: 'Case is no longer active.' }
        }
        if (c.owner.kind === 'staff' && c.owner.staffId !== ownerId) {
          pendingStore.delete(record.id)
          return { ok: false, reason: 'stale_state', message: 'Another staff member owns this case.' }
        }
        if (c.owner.kind === 'agent') {
          events.push({
            actor,
            payload: { type: 'case.taken_over', caseId: m.caseId, staffId: ownerId, via: 'chat' },
          })
        }
        events.push({
          actor,
          payload: {
            type: 'staff.message_sent',
            caseId: m.caseId,
            staffId: input.staffId,
            messageId: deps.ids.next('message'),
            text: m.text,
          },
        })
        if (m.returnToAgentAfter) {
          events.push({
            actor,
            payload: {
              type: 'case.returned_to_agent',
              caseId: m.caseId,
              staffId: input.staffId,
              ...(m.returnNote ? { note: m.returnNote } : {}),
            },
          })
        }
        break
      }

      case 'guide_agent_action': {
        const c = world.cases[m.caseId]
        if (!c || c.status === 'resolved') {
          pendingStore.delete(record.id)
          return { ok: false, reason: 'stale_state', message: 'Case is no longer active.' }
        }
        if (m.directive === 'handover_to_human') {
          events.push({
            actor,
            payload: { type: 'case.taken_over', caseId: m.caseId, staffId: ownerId, via: 'chat' },
          })
        } else {
          if (c.status !== 'handed_over') {
            pendingStore.delete(record.id)
            return {
              ok: false,
              reason: 'stale_state',
              message: 'Case is no longer handed over to staff.',
            }
          }
          events.push({
            actor,
            payload: {
              type: 'case.returned_to_agent',
              caseId: m.caseId,
              staffId: input.staffId,
              note: m.note,
            },
          })
        }
        break
      }
    }

    // Claim before queueing. A code is checked only after the serialized writer confirms the preview is current.
    let verdict: SecondFactorCheckResult | undefined
    const admitted = (latest: WorldState): boolean => {
      if (pendingStore.get(record.id) !== record || Date.parse(record.expiresAt) <= confirmationNow().getTime() ||
          input.sessionActive?.() === false || !matchesPreview(latest) ||
          (m.kind === 'request_quote' && quoteRequestTarget(latest, m.questionId)?.outstanding)) return false
      if (!requiresSecondFactor && needsSecondFactor(latest)) return false
      verdict ??= verify?.()
      return verdict?.ok !== false
    }
    confirming.add(record.id)
    let committed: Awaited<ReturnType<Engine['submit']>>
    try {
      committed = events.length === 0 ? [] : await deps.engine.submit(events, admitted, { atomic: true })
    } catch (error) {
      pendingStore.delete(record.id)
      throw error
    } finally {
      confirming.delete(record.id)
    }
    if (verdict?.ok === false) {
      if (verdict.throttled) {
        return { ok: false, reason: 'second_factor_required', message: 'Too many second-factor verification attempts. Please wait before retrying.' }
      }
      record.failedSecondFactorAttempts = (record.failedSecondFactorAttempts ?? 0) + 1
      if (record.failedSecondFactorAttempts >= THRESHOLDS.MAX_SECOND_FACTOR_ATTEMPTS) {
        pendingStore.delete(record.id)
        return { ok: false, reason: 'invalid_passcode',
          message: 'Too many invalid second-factor attempts. Confirmation cancelled; please repeat the command.' }
      }
      return { ok: false, reason: 'invalid_passcode', message: 'Invalid second-factor passcode.' }
    }
    pendingStore.delete(record.id)
    const alreadyRequested = () => {
      const latest = deps.engine.world()
      return m.kind === 'request_quote' && Date.parse(record.expiresAt) > confirmationNow().getTime() &&
        input.sessionActive?.() !== false && matchesPreview(latest) && quoteRequestTarget(latest, m.questionId)?.outstanding
    }
    if (committed.length < events.length && !alreadyRequested()) {
      return { ok: false, reason: 'stale_state', message: 'This action was not saved. Please review and repeat the command.' }
    }
    const committedEventTypes = committed.slice(0, events.length).map((e) => e.payload.type)
    deps.logger?.info('staff voice action committed', {
      staffId: input.staffId,
      kind: m.kind,
      events: committedEventTypes.join(','),
    })
    return {
      ok: true,
      pendingActionId: record.id,
      status: 'committed',
      summary: record.summary,
      committedEventTypes,
    }
  }

  function quoteRequestTarget(world: WorldState, questionId: QuestionId) {
    const q = Object.hasOwn(world.questions, questionId) ? world.questions[questionId] : undefined
    return q?.status === 'open' ? quoteEnquiryTarget(world, q, deps.directory, nowDate().getTime()) : undefined
  }

  function questionStillActionable(world: WorldState, mutation: Extract<StagedMutation, { kind: 'answer_question' }>,
    staffId: StaffId, ownerId: StaffId): boolean {
    const q = own(world.questions, mutation.questionId)
    if (!q || q.status !== 'open' || contactCallTask(world, q, deps.directory, { knowledge: { bundleKey } })) return false
    const now = nowDate().getTime()
    return validServiceVoucherAnswer(q, mutation) &&
      permitsServiceVoucherDelivery(world, q, staffId, ownerId, deps.hasActiveStaffSession) &&
      canAnswerQuote(q, mutation, now, awaitsQuote(world, q, deps.directory, now))
  }

  function isContractorCallOut(world: WorldState, question: QuestionState): boolean {
    if (question.subject.kind !== 'contractor_cost') return false
    const ticket = world.tickets[question.subject.ticketId]
    return !!ticket && isCallOutQuestion(question, ticket, { knowledge: { bundleKey } })
  }

  function approvalImpact(world: WorldState, q: QuestionState, m: Extract<StagedMutation, { kind: 'answer_question' }>) {
    if (m.decision === 'reject' || (q.kind !== 'approval' && q.kind !== 'exception')) return { requiresSecondFactor: false }
    if (q.subject.kind === 'external_contractor' && q.subject.quote?.options.length === 0 &&
      m.decision === undefined && m.amount === undefined) return { requiresSecondFactor: false }
    const amount = m.amount ?? q.amount
    if (isContractorCallOut(world, q) && chosenOption(q, m) === 'next') return { requiresSecondFactor: false }
    const linked = [...new Set(q.caseIds)].filter((id) => world.cases[id]?.status !== 'resolved')
    const singleCharge = q.subject.kind === 'contractor_cost' || q.subject.kind === 'external_contractor' || q.subject.kind === 'no_contractor'
    let charges = [amount]
    if (!singleCharge) {
      const subject = q.subject
      charges = linked.map((id) => amount ?? (subject.kind === 'compensation'
        ? world.cases[id]?.compensation.find((entry) => entry.ruleId === subject.ruleId && entry.status === 'proposed')?.requested
        : undefined))
      if (charges.length === 0) charges = [amount]
    }
    const known = charges.filter((charge) => charge !== undefined)
    if (known.some((charge) => !isValidMoney(charge))) return { requiresSecondFactor: true, invalid: true }
    if (known.length === 0) {
      const unspecifiedCharge = singleCharge || q.subject.kind === 'compensation'
      return { requiresSecondFactor: unspecifiedCharge, unspecifiedCharge }
    }
    const total = known.reduce((sum, charge) => sum + charge.amountMinor, 0)
    if (!Number.isSafeInteger(total)) return { requiresSecondFactor: true, invalid: true }
    const approvalTotal: Money = { amountMinor: total, currency: 'EUR' }
    const previewAmount = amount ?? (known.every((charge) => charge.amountMinor === known[0].amountMinor) ? known[0] : undefined)
    return { requiresSecondFactor: checkRequiresSecondFactor(approvalTotal), approvalTotal, previewAmount }
  }

  function permitsCaseMutation(
    world: WorldState,
    mutation: Extract<StagedMutation, { caseId: CaseId }>,
    ownerId: StaffId,
  ): boolean {
    const c = world.cases[mutation.caseId]
    if (!c || c.status === 'resolved') return false
    const claiming = mutation.kind === 'take_over_case' ||
      mutation.kind === 'guide_agent_action' && mutation.directive === 'handover_to_human'
    const history = deps.engine.eventsOfCase?.(mutation.caseId)
    if (!history) return false
    const call = callLifecycle(history)
    if (!call.callId && latestReview(history)?.status === 'review') return false
    const returns = mutation.kind === 'return_to_agent' ||
      mutation.kind === 'send_staff_message' && mutation.returnToAgentAfter ||
      mutation.kind === 'guide_agent_action' && mutation.directive !== 'handover_to_human'
    if ((call.phase === 'staff' || deps.hasActiveDeskCall?.(mutation.caseId)) &&
        (returns || claiming || c.owner.kind !== 'staff')) return false
    if (claiming && c.owner.kind === 'staff' && c.owner.staffId === ownerId) return false
    if (c.owner.kind === 'staff' && c.owner.staffId !== ownerId) {
      return claiming && deps.hasActiveStaffSession?.(c.owner.staffId) === false
    }
    if (mutation.kind === 'return_to_agent') return c.owner.kind === 'staff' || c.status === 'handed_over'
    if (mutation.kind === 'guide_agent_action' && !claiming) return c.status === 'handed_over'
    return true
  }

  function resolveConcreteTarget(
    output: NavigatorOutput,
    uiContext: StaffUiContext,
    ranked: readonly RankedInboxItem[],
    rankedByKey: Map<string, RankedInboxItem>,
    expectedKind?: 'question' | 'case' | 'rule',
  ): { ok: true; item: RankedInboxItem } | { ok: false; disambiguate?: RankedInboxItem[]; reason: 'ambiguous' | 'missing' } {
    if (uiContext.focused && !rankedByKey.has(itemKey(uiContext.focused.kind, uiContext.focused.id))) {
      return { ok: false, reason: 'missing' }
    }
    if (output.target.key === 'none') {
      return { ok: false, reason: 'missing' }
    }
    if (
      output.target.probability < THRESHOLDS.MIN_TARGET_PROB_MUTATION ||
      output.target.margin < THRESHOLDS.MIN_TARGET_MARGIN
    ) {
      return { ok: false, reason: 'ambiguous' }
    }
    if (output.target.key !== 'current') {
      const found = rankedByKey.get(output.target.key)
      if (!found) return { ok: false, reason: 'missing' }
      if (!expectedKind || found.kind === expectedKind) return { ok: true, item: found }
      // Allow answering a question when staff focused a case that has a single open question
      if (expectedKind === 'question' && found.kind === 'case') {
        const linkedQuestions = ranked.filter(
          (r) => r.kind === 'question' && r.caseIds.includes(asId<CaseId>(found.id)),
        )
        if (linkedQuestions.length === 1) return { ok: true, item: linkedQuestions[0] }
        if (linkedQuestions.length > 1) return { ok: false, reason: 'ambiguous', disambiguate: linkedQuestions }
      }
      if (expectedKind === 'case') {
        const linkedCases = found.caseIds
          .map((cid) => rankedByKey.get(itemKey('case', cid)))
          .filter((c): c is RankedInboxItem => Boolean(c))
        if (linkedCases.length === 1) return { ok: true, item: linkedCases[0] }
        if (linkedCases.length > 1) return { ok: false, reason: 'ambiguous', disambiguate: linkedCases }
      }
      return { ok: false, reason: 'missing' }
    }

    // Target is 'current': if a focused item was supplied by the UI, bind strictly to it (or its linked
    // question/case). Never silently fall through to an unrelated open item when focus is stale or mismatched.
    if (uiContext.focused) {
      const focusedItem = rankedByKey.get(itemKey(uiContext.focused.kind, uiContext.focused.id))
      if (!focusedItem) {
        return { ok: false, reason: 'missing' }
      }
      if (!expectedKind || focusedItem.kind === expectedKind) return { ok: true, item: focusedItem }
      if (expectedKind === 'question' && focusedItem.kind === 'case') {
        const linkedQuestions = ranked.filter(
          (r) => r.kind === 'question' && r.caseIds.includes(asId<CaseId>(focusedItem.id)),
        )
        if (linkedQuestions.length === 1) return { ok: true, item: linkedQuestions[0] }
        if (linkedQuestions.length > 1) return { ok: false, reason: 'ambiguous', disambiguate: linkedQuestions }
        return { ok: false, reason: 'missing' }
      }
      if (expectedKind === 'case') {
        const linkedCases = focusedItem.caseIds
          .map((cid) => rankedByKey.get(itemKey('case', cid)))
          .filter((c): c is RankedInboxItem => Boolean(c))
        if (linkedCases.length === 1) return { ok: true, item: linkedCases[0] }
        if (linkedCases.length > 1) return { ok: false, reason: 'ambiguous', disambiguate: linkedCases }
        return { ok: false, reason: 'missing' }
      }
      return { ok: false, reason: 'missing' }
    }

    // No focused item at all: only pick automatically if there is exactly ONE matching open item!
    if (expectedKind) {
      const ofKind = ranked.filter((r) => r.kind === expectedKind)
      if (ofKind.length === 1) return { ok: true, item: ofKind[0] }
      if (ofKind.length > 1) return { ok: false, reason: 'ambiguous', disambiguate: ofKind }
    }

    return { ok: false, reason: 'missing' }
  }

  async function handleCommand(input: HandleCommandInput): Promise<VoiceNavResponse> {
    pruneExpired()
    const rawUtterance = input.utterance.trim()
    const de = input.uiContext.language.toLowerCase().startsWith('de')
    if (!rawUtterance) {
      return {
        kind: 'no_op',
        transcript: '',
        reason: 'empty_utterance',
        message: de ? 'Kein Sprachbefehl erkannt.' : 'No voice command detected.',
      }
    }

    const { world, inbox, ranked } = getInboxAndRank(input.uiContext.teamFilter)
    const rankedByKey = new Map(ranked.map((item) => [item.key, item]))
    const activePending =
      input.uiContext.pendingActionId
        ? pendingStore.get(input.uiContext.pendingActionId)
        : undefined
    const validPending =
      activePending &&
      activePending.staffId === input.staffId &&
      activePending.sessionHash === input.sessionHash &&
      Date.parse(activePending.expiresAt) > confirmationNow().getTime()
        ? activePending
        : undefined

    // Scrub utterance and every candidate label across all active reservations before hitting external models.
    const allCaseIds = new Set<CaseId>(inbox.cases.map((c) => c.caseId))
    for (const q of inbox.questions) for (const cid of q.caseIds) allCaseIds.add(cid)
    for (const i of inbox.issues) for (const cid of i.caseIds) allCaseIds.add(cid)
    for (const t of inbox.tickets) for (const cid of t.caseIds) allCaseIds.add(cid)
    for (const n of inbox.notices) if (n.caseId) allCaseIds.add(n.caseId)
    const redact = createInboxRedactor(world, deps.redactor, allCaseIds, { directory: deps.directory })
    const redactedUtterance = redact(rawUtterance)

    const focusedKey = input.uiContext.focused
      ? itemKey(input.uiContext.focused.kind, input.uiContext.focused.id)
      : undefined
    const focusedItem = focusedKey ? rankedByKey.get(focusedKey) : undefined
    const focusedQuestion: QuestionCard | undefined =
      focusedItem?.kind === 'question'
        ? inbox.questions.find((q) => q.questionId === focusedItem.id)
        : undefined

    const targetOptions: TargetOption[] = [
      {
        key: 'current',
        label: focusedItem
          ? `Currently focused [${focusedItem.key}]: ${redact(focusedItem.title)} ${redact(focusedItem.subtitle)}`
          : 'No item currently focused.',
      },
      ...ranked
        .filter((item) => item.key !== focusedItem?.key)
        .slice(0, 47)
        .map((item) => ({
          key: item.key,
          label: singleLine(`${redact(item.title)} ${redact(item.subtitle)}`, 240),
        })),
    ]

    const uiSummaryLines = [
      `active_tab: ${input.uiContext.activeTab}`,
      `team_filter: ${input.uiContext.teamFilter ?? 'all'}`,
      `focused: ${focusedItem ? focusedItem.key : 'none'}`,
      `counts: open_cases=${inbox.counts.openCases}, waiting_guests=${inbox.counts.waitingGuests}, questions_open=${inbox.counts.questionsOpen}, open_tickets=${inbox.counts.openTickets}, proactive_issues=${inbox.issues.filter((i) => i.status === 'open').length}, rules=${inbox.ruleProposals.length}`,
    ]
    if (focusedQuestion) {
      uiSummaryLines.push(`focused_question_kind: ${focusedQuestion.kind} (${focusedQuestion.team})`)
      if (focusedQuestion.proposal) {
        uiSummaryLines.push(`focused_question_proposal: ${singleLine(redact(focusedQuestion.proposal.answer), 240)}`)
      }
      if (focusedQuestion.amount) {
        uiSummaryLines.push(`focused_question_amount: ${formatEur(focusedQuestion.amount)}`)
      }
    }

    const focusedQuestionOptions: TargetOption[] | undefined =
      focusedQuestion?.options && focusedQuestion.options.length > 0
        ? focusedQuestion.options.map((opt, idx) => ({
            key: `option_${idx + 1}`,
            label: `Option ${idx + 1}: ${redact(opt)}`,
          }))
        : undefined

    const caseSteeringAvailable = Boolean(
      focusedItem?.kind === 'case' ||
        (focusedItem && focusedItem.caseIds.length > 0) ||
        inbox.cases.some((c) => c.status !== 'resolved'),
    )

    const navInput: NavigatorInput = {
      utterance: redactedUtterance,
      uiSummary: redact(uiSummaryLines.join('\n')),
      targetOptions,
      ...(validPending ? { pendingConfirmationSummary: redact(validPending.summary) } : {}),
      ...(focusedQuestionOptions ? { focusedQuestionOptions } : {}),
      caseSteeringAvailable,
    }

    const decision = await deps.navigator.evaluate(navInput, { signal: input.signal })
    input.signal?.throwIfAborted()
    if (input.sessionActive?.() === false) throw new Error('Staff session has ended')
    const telemetry = toTelemetry(decision, false)
    const intent: VoiceNavIntent = decision.intent.key

    // 1. Confirmation / Cancellation of staged pending action
    if (intent === 'cancel_pending') {
      const cancelRefersOk =
        !validPending ||
        !decision.refersToPendingConfirm ||
        decision.refersToPendingConfirm.probability >= THRESHOLDS.MIN_CONFIRM_REFERS_NOUL
      if (decision.intent.probability < THRESHOLDS.MIN_MUTATION_PROB || !cancelRefersOk) {
        return {
          kind: 'no_op',
          transcript: rawUtterance,
          reason: 'unclear',
          message: de
            ? 'Ich bin nicht sicher, ob abgebrochen werden soll. Bitte wiederholen oder antippen.'
            : 'Not confident enough to cancel. Please repeat or tap Cancel.',
          telemetry,
        }
      }
      if (validPending) {
        await commitPending({
          staffId: input.staffId,
          sessionHash: input.sessionHash,
          pendingActionId: validPending.id,
          decision: 'cancel',
        })
      }
      return {
        kind: 'no_op',
        transcript: rawUtterance,
        reason: 'cancelled',
        message: de ? 'Abgebrochen.' : 'Cancelled.',
        telemetry,
      }
    }

    if (intent === 'confirm_pending') {
      if (!validPending) {
        return {
          kind: 'no_op',
          transcript: rawUtterance,
          reason: 'stale_pending',
          message: de ? 'Es wartet keine Bestätigung mehr.' : 'There is no pending action to confirm.',
          telemetry,
        }
      }
      const refersProb = decision.refersToPendingConfirm?.probability ?? 0
      if (decision.intent.probability < THRESHOLDS.MIN_CONFIRM_PROB || refersProb < THRESHOLDS.MIN_CONFIRM_REFERS_NOUL) {
        return {
          kind: 'stage_confirmation',
          transcript: rawUtterance,
          pendingActionId: validPending.id,
          expiresAt: validPending.expiresAt,
          summary: validPending.summary,
          effectPreview: validPending.effectPreview,
          requiresTapOnly: validPending.requiresTapOnly,
          requiresSecondFactor: validPending.requiresSecondFactor,
          telemetry,
        }
      }
      if (validPending.requiresTapOnly) {
        return {
          kind: 'stage_confirmation',
          transcript: rawUtterance,
          pendingActionId: validPending.id,
          expiresAt: validPending.expiresAt,
          summary: de
            ? `${validPending.summary} (Freigabe per Klick + Zweitfaktor erforderlich)`
            : `${validPending.summary} (Tap + second-factor verification required)`,
          effectPreview: validPending.effectPreview,
          requiresTapOnly: true,
          requiresSecondFactor: validPending.requiresSecondFactor,
          telemetry,
        }
      }
      const res = await commitPending({
        staffId: input.staffId,
        sessionHash: input.sessionHash,
        ownerId: input.ownerId,
        sessionActive: input.sessionActive,
        pendingActionId: validPending.id,
        decision: 'confirm',
      })
      if (!res.ok) {
        return {
          kind: 'no_op',
          transcript: rawUtterance,
          reason: 'stale_pending',
          message: res.message,
          telemetry,
        }
      }
      return {
        kind: 'committed',
        transcript: rawUtterance,
        pendingActionId: validPending.id,
        summary: res.summary,
        committedEventTypes: res.committedEventTypes,
        telemetry,
      }
    }

    // 2. Unclear or below minimum floor.
    // Equivalent approval synonyms (answer_question_proposal + answer_question_approve) may share
    // probability mass ONLY when the resolved target question actually has an approve-worded proposal.
    const approvalSynonyms = new Set<VoiceNavIntent>(['answer_question_proposal', 'answer_question_approve'])
    let effectiveIntentProb = decision.intent.probability
    if (
      effectiveIntentProb < THRESHOLDS.MIN_MUTATION_PROB &&
      approvalSynonyms.has(intent) &&
      decision.intent.runnerUp &&
      approvalSynonyms.has(decision.intent.runnerUp.key) &&
      decision.intent.runnerUp.key !== intent
    ) {
      const candidateTarget = resolveConcreteTarget(decision, input.uiContext, ranked, rankedByKey, 'question')
      if (candidateTarget.ok) {
        const targetQuestion = inbox.questions.find((q) => q.questionId === candidateTarget.item.id)
        if (
          targetQuestion &&
          (targetQuestion.kind === 'approval' || targetQuestion.kind === 'exception') &&
          targetQuestion.proposal &&
          inferProposalDecision(targetQuestion.proposal.answer) === 'approve'
        ) {
          effectiveIntentProb = Math.min(1, decision.intent.probability + decision.intent.runnerUp.probability)
        }
      }
    }

    if (intent === 'unclear' || effectiveIntentProb < THRESHOLDS.MIN_MUTATION_PROB) {
      return {
        kind: 'no_op',
        transcript: rawUtterance,
        reason: 'unclear',
        message: de
          ? 'Ich bin nicht sicher, was du ausführen möchtest. Bitte wiederholen oder antippen.'
          : 'Not confident enough to act. Please rephrase or tap directly.',
        telemetry,
      }
    }

    // 3. Read-only UI Navigation (auto-executes only above high confidence + margin)
    if (
      intent === 'next_urgent' ||
      intent === 'prev_item' ||
      intent === 'close_detail' ||
      intent === 'read_brief' ||
      intent === 'switch_tab' ||
      intent === 'filter_team' ||
      intent === 'focus_item'
    ) {
      if (
        decision.intent.probability < THRESHOLDS.MIN_NAV_PROB ||
        decision.intent.margin < THRESHOLDS.MIN_NAV_MARGIN
      ) {
        if (intent === 'focus_item') {
          return buildTargetDisambiguation(
            rankedByKey,
            decision.target,
            rawUtterance,
            telemetry,
            input.uiContext.language,
            undefined,
            focusedItem,
          )
        }
        return {
          kind: 'no_op',
          transcript: rawUtterance,
          reason: 'unclear',
          message: de
            ? 'Ich bin nicht sicher, was du ausführen möchtest. Bitte wiederholen oder antippen.'
            : 'Not confident enough to act. Please rephrase or tap directly.',
          telemetry,
        }
      }

      if (intent === 'next_urgent') {
        const next = pickNextUrgent(ranked, focusedKey)
        if (!next) {
          return {
            kind: 'no_op',
            transcript: rawUtterance,
            reason: 'nothing_urgent',
            message: de ? 'Aktuell keine offenen Einträge.' : 'No open inbox items right now.',
            telemetry,
          }
        }
        return {
          kind: 'ui_action',
          transcript: rawUtterance,
          action: { type: 'focus_item', itemKind: next.kind, id: next.id, key: next.key },
          telemetry,
        }
      }

      if (intent === 'prev_item') {
        const prev = pickPrevItem(ranked, focusedKey, input.uiContext.recentItemKeys)
        if (!prev) {
          return {
            kind: 'no_op',
            transcript: rawUtterance,
            reason: 'nothing_urgent',
            message: de ? 'Kein vorheriger Eintrag vorhanden.' : 'No previous item available.',
            telemetry,
          }
        }
        return {
          kind: 'ui_action',
          transcript: rawUtterance,
          action: { type: 'focus_item', itemKind: prev.kind, id: prev.id, key: prev.key, history: 'back' },
          telemetry,
        }
      }

      if (intent === 'close_detail') {
        return {
          kind: 'ui_action',
          transcript: rawUtterance,
          action: { type: 'close_detail' },
          telemetry,
        }
      }

      if (intent === 'read_brief') {
        const targetFocused: FocusedUiItem | undefined =
          decision.target.key !== 'current' &&
          decision.target.probability >= THRESHOLDS.MIN_TARGET_PROB_NAV &&
          decision.target.margin >= THRESHOLDS.MIN_TARGET_MARGIN
            ? parseItemKey(decision.target.key)
            : input.uiContext.focused
        const brief = buildSpokenBrief(inbox, ranked, targetFocused, input.uiContext.language)
        return {
          kind: 'ui_action',
          transcript: rawUtterance,
          action: {
            type: 'read_brief',
            text: brief.text,
            itemKind: brief.item?.kind,
            id: brief.item?.id,
          },
          telemetry,
        }
      }

      if (intent === 'switch_tab') {
        if (decision.tab.key === 'none' || decision.tab.probability < THRESHOLDS.MIN_MUTATION_PROB) {
          return {
            kind: 'no_op',
            transcript: rawUtterance,
            reason: 'unclear',
            message: de ? 'Welchen Reiter soll ich öffnen?' : 'Which inbox tab should I open?',
            telemetry,
          }
        }
        return {
          kind: 'ui_action',
          transcript: rawUtterance,
          action: { type: 'switch_tab', tab: decision.tab.key },
          telemetry,
        }
      }

      if (intent === 'filter_team') {
        if (decision.teamFilter.key === 'none' || decision.teamFilter.probability < THRESHOLDS.MIN_MUTATION_PROB) {
          return {
            kind: 'no_op',
            transcript: rawUtterance,
            reason: 'unclear',
            message: de ? 'Nach welchem Team soll ich filtern?' : 'Which team should I filter by?',
            telemetry,
          }
        }
        return {
          kind: 'ui_action',
          transcript: rawUtterance,
          action: { type: 'filter_team', team: decision.teamFilter.key },
          telemetry,
        }
      }

      // focus_item
      if (
        decision.target.key === 'current' &&
        focusedItem &&
        decision.target.probability >= THRESHOLDS.MIN_TARGET_PROB_NAV &&
        decision.target.margin >= THRESHOLDS.MIN_TARGET_MARGIN
      ) {
        return {
          kind: 'ui_action',
          transcript: rawUtterance,
          action: { type: 'focus_item', itemKind: focusedItem.kind, id: focusedItem.id, key: focusedItem.key },
          telemetry,
        }
      }
      if (
        decision.target.key === 'current' ||
        decision.target.key === 'none' ||
        decision.target.probability < THRESHOLDS.MIN_TARGET_PROB_NAV ||
        decision.target.margin < THRESHOLDS.MIN_TARGET_MARGIN
      ) {
        return buildTargetDisambiguation(
          rankedByKey,
          decision.target,
          rawUtterance,
          telemetry,
          input.uiContext.language,
          undefined,
          focusedItem,
        )
      }
      const focusedTarget = rankedByKey.get(decision.target.key)
      if (!focusedTarget) {
        return {
          kind: 'no_op',
          transcript: rawUtterance,
          reason: 'invalid_target',
          message: de ? 'Eintrag nicht gefunden.' : 'Item not found in inbox.',
          telemetry,
        }
      }
      return {
        kind: 'ui_action',
        transcript: rawUtterance,
        action: { type: 'focus_item', itemKind: focusedTarget.kind, id: focusedTarget.id, key: focusedTarget.key },
        telemetry,
      }
    }

    // 4. Question-answering mutations (closed-choice OR modelFast cascade)
    if (
      intent === 'answer_question_proposal' ||
      intent === 'answer_question_option' ||
      intent === 'answer_question_approve' ||
      intent === 'answer_question_reject' ||
      intent === 'answer_question_freeform' ||
      intent === 'request_quote'
    ) {
      const targetRes = resolveConcreteTarget(decision, input.uiContext, ranked, rankedByKey, 'question')
      if (!targetRes.ok) {
        if (targetRes.reason === 'ambiguous') {
          return buildTargetDisambiguation(
            rankedByKey,
            decision.target,
            rawUtterance,
            telemetry,
            input.uiContext.language,
            targetRes.disambiguate,
            focusedItem,
          )
        }
        return {
          kind: 'no_op',
          transcript: rawUtterance,
          reason: 'invalid_target',
          message: de ? 'Keine passende offene Frage gefunden.' : 'No matching open question found.',
          telemetry,
        }
      }

      const question = inbox.questions.find((q) => q.questionId === targetRes.item.id)
      if (!question) {
        return {
          kind: 'no_op',
          transcript: rawUtterance,
          reason: 'invalid_target',
          message: de ? 'Frage ist nicht mehr offen.' : 'Question is no longer open.',
          telemetry,
        }
      }

      const questionState = world.questions[question.questionId]
      if (!questionState) return { kind: 'no_op', transcript: rawUtterance, reason: 'invalid_target',
        message: de ? 'Frage ist nicht mehr offen.' : 'Question is no longer open.', telemetry }
      if (contactCallTask(world, questionState, deps.directory, { knowledge: { bundleKey } })) {
        return {
          kind: 'no_op', transcript: rawUtterance, reason: 'invalid_target',
          message: de ? 'Öffne die Frage und prüfe den Anruf im Posteingang.' : 'Open the question and review the call in the inbox.',
          telemetry,
        }
      }
      const actualScope = question.scopeLabel
      const units = new Set(question.caseIds.map(id => world.cases[id]?.unitId).filter(id => id !== undefined))
      const labels = [...units].slice(0, 3).map(id => unitLabelOf(deps.directory, id))
      const targetLabel = labels.length ? labels.join(', ') + (units.size > 3 ? ` (+${units.size - 3})` : '') : actualScope
      const questionTarget = `${question.text} · ${targetLabel}`
      const affectedCases = new Set(question.caseIds).size
      if (intent === 'request_quote') {
        const target = quoteRequestTarget(world, question.questionId)
        if (!target) return { kind: 'no_op', transcript: rawUtterance, reason: 'invalid_target',
          message: de ? 'Für diese Frage kann kein Angebot angefragt werden.' : 'No quote can be requested for this question.', telemetry }
        const contractor = deps.directory.getContractor(target.contractorId)?.name ?? (de ? 'Betrieb' : 'business')
        const summary = target.outstanding
          ? de ? `Angebot von ${contractor} bereits angefragt` : `Quote already requested from ${contractor}`
          : de ? `Verfügbarkeit und Angebot von ${contractor} anfragen` : `Ask ${contractor} for availability and a quote`
        return stageMutation({
          ownerId: input.ownerId, de,
          staffId: input.staffId, sessionHash: input.sessionHash, world, utterance: rawUtterance, summary,
          effectPreview: { actionLabel: `${summary} · ${questionTarget}`, affectedCases, scopeLabel: actualScope,
            note: de ? 'Die Frage bleibt bis zur Rückmeldung des Betriebs offen.' : 'The question stays open for the business’s reply.' },
          requiresSecondFactor: false,
          mutation: { kind: 'request_quote', questionId: question.questionId, outstandingId: target.outstanding?.id }, telemetry,
        })
      }
      const waitingForQuote = awaitsQuote(world, questionState, deps.directory, nowDate().getTime())
      if (intent !== 'answer_question_reject' && waitingForQuote) {
        return { kind: 'no_op', transcript: rawUtterance, reason: 'invalid_target',
          message: de ? 'Das Angebot des Betriebs steht noch aus.' : 'The business’s quote is still pending.', telemetry }
      }
      const callOut = isContractorCallOut(world, questionState)
      const quote = questionState.subject.kind === 'external_contractor' ? questionState.subject.quote : undefined
      if (quote && intent !== 'answer_question_option' && intent !== 'answer_question_reject') {
        return { kind: 'no_op', transcript: rawUtterance, reason: 'unclear',
          message: de ? 'Bitte wähle genau eines der angebotenen Zeitfenster.' : 'Choose one of the offered time slots.', telemetry }
      }
      const shouldCascade = !quote && intent !== 'answer_question_reject' && (
        intent === 'answer_question_freeform' ||
        decision.hasFreeformPayload.probability >= THRESHOLDS.FREEFORM_CASCADE_NOUL ||
        decision.modifiesAmount.probability >= THRESHOLDS.FREEFORM_CASCADE_NOUL)

      let mutation: Extract<StagedMutation, { kind: 'answer_question' }>
      let summary: string
      let effectAmount = question.amount
      let cascaded = false

      const effectiveRememberScope: RememberScope =
        decision.rememberScope.probability >= THRESHOLDS.MIN_MUTATION_PROB
          ? decision.rememberScope.key
          : 'unspecified'

      if (shouldCascade) {
        cascaded = true
        const draft: StaffAnswerDraft = await deps.engine.interpretStaffAnswer({
          questionId: question.questionId,
          text: rawUtterance,
        })
        input.signal?.throwIfAborted()
        if (
          (question.kind === 'approval' || question.kind === 'exception') && draft.decision === undefined
        ) {
          return {
            kind: 'no_op',
            transcript: rawUtterance,
            reason: 'unclear',
            message: de
              ? 'Ich konnte keine eindeutige Entscheidung erkennen. Bitte klar genehmigen oder ablehnen.'
              : 'Could not determine a clear approval or rejection. Please clarify.',
            telemetry: toTelemetry(decision, cascaded),
          }
        }
        const scope = resolveStoreScope(effectiveRememberScope, question, world, draft.suggestedStore.scopeLevel)
        const storeAs: 'fact' | 'precedent' | 'none' =
          scope.level === 'case'
            ? 'none'
            : draft.suggestedStore.as !== 'none'
              ? draft.suggestedStore.as
              : draft.value !== undefined
                ? 'fact'
                : draft.decision !== undefined
                  ? 'precedent'
                  : 'none'
        effectAmount = draft.decision === 'approve' ? draft.amount ?? question.amount : undefined
        summary = draft.understoodAs
        mutation = {
          kind: 'answer_question',
          questionId: question.questionId,
          answerText: draft.answerText,
          understoodAs: draft.understoodAs,
          ...(draft.value !== undefined ? { value: draft.value } : {}),
          ...(draft.decision !== undefined ? { decision: draft.decision } : {}),
          ...(effectAmount !== undefined ? { amount: effectAmount } : {}),
          store: { as: storeAs, scope },
        }
      } else {
        const scope = resolveStoreScope(effectiveRememberScope, question, world)
        let answerDecision: 'approve' | 'reject' | undefined
        let answerValue: string | undefined
        let answerText = rawUtterance
        let understoodAs: string

        if (intent === 'answer_question_proposal') {
          if (!question.proposal) {
            return {
              kind: 'no_op',
              transcript: rawUtterance,
              reason: 'invalid_target',
              message: de ? 'Diese Frage hat keinen Vorschlag.' : 'This question has no suggested proposal.',
              telemetry,
            }
          }
          if (question.kind === 'approval' || question.kind === 'exception') {
            const inferred = callOut && question.options?.includes(question.proposal.answer)
              ? 'approve' : inferProposalDecision(question.proposal.answer)
            if (inferred === 'ambiguous') {
              return {
                kind: 'no_op',
                transcript: rawUtterance,
                reason: 'unclear',
                message: de
                  ? 'Der Vorschlag ist nicht eindeutig als Genehmigung oder Ablehnung formuliert. Bitte explizit entscheiden.'
                  : 'The suggested proposal is ambiguous. Please approve or reject explicitly.',
                telemetry,
              }
            }
            answerDecision = inferred
            if (inferred === 'reject') effectAmount = undefined
          } else {
            answerValue = question.proposal.answer
          }
          understoodAs = de
            ? `Verstanden: Vorschlag übernehmen („${question.proposal.answer}“)`
            : `Understood: Accept proposal ("${question.proposal.answer}")`
        } else if (intent === 'answer_question_option') {
          if (!question.options || question.options.length === 0) {
            return {
              kind: 'no_op',
              transcript: rawUtterance,
              reason: 'invalid_target',
              message: de ? 'Diese Frage hat keine Auswahloptionen.' : 'This question has no selectable options.',
              telemetry,
            }
          }
          const optionMatchesTarget = focusedQuestion?.questionId === question.questionId
          const chosenOpt =
            optionMatchesTarget && decision.questionOption
              ? (() => {
                  const optMatch = decision.questionOption.key.match(/^option_(\d+)$/)
                  return optMatch ? question.options![Number(optMatch[1]) - 1] : undefined
                })()
              : undefined
          if (
            !optionMatchesTarget ||
            !decision.questionOption ||
            !chosenOpt ||
            decision.questionOption.probability < THRESHOLDS.MIN_MUTATION_PROB
          ) {
            return {
              kind: 'disambiguate',
              transcript: rawUtterance,
              prompt: de ? 'Welche Option soll gewählt werden?' : 'Which option should be selected?',
              candidates: question.options.slice(0, 3).map((opt, idx) => ({
                key: `opt_${idx}`,
                kind: 'intent',
                id: `opt_${idx}`,
                label: opt,
                probability: 1 / Math.min(3, question.options!.length),
                suggestedCommand: `option ${idx + 1}`,
              })),
              telemetry,
            }
          }
          answerValue = chosenOpt
          answerText = chosenOpt
          if (quote && !quote.options.length) {
            if (!canAnswerQuote(questionState, { answerText: chosenOpt, store: { as: 'none', scope: { level: 'case' } } }, nowDate().getTime(), false))
              return { kind: 'no_op', transcript: rawUtterance, reason: 'invalid_target', message: de ? 'Diese Auswahl ist nicht verfügbar.' : 'This choice is unavailable.', telemetry }
            effectAmount = undefined
          } else if (quote) {
            const offered = quote.options.find((option) => option.label === chosenOpt)
            if (!offered || !quoteWindowAvailable(offered.window, nowDate().getTime())) {
              return { kind: 'no_op', transcript: rawUtterance, reason: 'invalid_target',
                message: de ? 'Dieses Angebot ist nicht mehr aktuell.' : 'This offer is no longer current.', telemetry }
            }
            answerDecision = 'approve'
            effectAmount = offered.cost
          } else if (question.kind === 'approval' || question.kind === 'exception') {
            const optionDecision = inferProposalDecision(chosenOpt)
            if (optionDecision === 'reject') {
              answerDecision = 'reject'
              effectAmount = undefined
            } else if (optionDecision === 'approve' || callOut) {
              answerDecision = 'approve'
            }
            if (answerDecision === undefined) return { kind: 'no_op', transcript: rawUtterance, reason: 'unclear',
              message: de ? 'Bitte genehmige oder lehne eindeutig ab.' : 'Choose a clear approval or rejection.', telemetry }
          }
          understoodAs = de ? `Verstanden: Option „${chosenOpt}“` : `Understood: Select "${chosenOpt}"`
        } else if (intent === 'answer_question_reject') {
          if (question.kind !== 'approval' && question.kind !== 'exception') {
            return {
              kind: 'no_op',
              transcript: rawUtterance,
              reason: 'invalid_target',
              message: de
                ? 'Diese Wissensfrage kann nicht abgelehnt werden. Bitte gib die Antwort direkt an.'
                : 'This knowledge question cannot be rejected directly. Please provide the answer.',
              telemetry,
            }
          }
          answerDecision = 'reject'
          effectAmount = undefined
          understoodAs = de
            ? `Verstanden: Ablehnen (${question.scopeLabel})`
            : `Understood: Reject (${question.scopeLabel})`
        } else if (intent === 'answer_question_approve') {
          if (question.kind !== 'approval' && question.kind !== 'exception') {
            return {
              kind: 'no_op',
              transcript: rawUtterance,
              reason: 'invalid_target',
              message: de
                ? 'Diese Wissensfrage kann nicht genehmigt werden. Bitte wähle eine Option oder nenne die Antwort.'
                : 'This knowledge question cannot be approved directly. Please select an option or state the answer.',
              telemetry,
            }
          }
          answerDecision = 'approve'
          const amt = effectAmount ? ` ${formatEur(effectAmount)}` : ''
          understoodAs = de
            ? `Verstanden: Genehmigen${amt} (${question.scopeLabel})`
            : `Understood: Approve${amt} (${question.scopeLabel})`
        } else {
          return {
            kind: 'no_op',
            transcript: rawUtterance,
            reason: 'unclear',
            message: de
              ? 'Ich bin nicht sicher, welche Antwort gemeint ist. Bitte wiederholen.'
              : 'Not confident enough to stage an answer. Please rephrase.',
            telemetry,
          }
        }

        const storeAs: 'fact' | 'precedent' | 'none' =
          scope.level === 'case'
            ? 'none'
            : answerValue !== undefined
              ? 'fact'
              : answerDecision !== undefined
                ? 'precedent'
                : 'none'
        summary = understoodAs
        mutation = {
          kind: 'answer_question',
          questionId: question.questionId,
          answerText,
          understoodAs,
          ...(answerValue !== undefined ? { value: answerValue } : {}),
          ...(answerDecision !== undefined ? { decision: answerDecision } : {}),
          ...(answerDecision === 'approve' && effectAmount ? { amount: effectAmount } : {}),
          store: { as: storeAs, scope },
        }
      }

      if (callOut) {
        const slot = chosenOption(questionState, mutation)
        const offer = slot === undefined ? undefined : question.options?.[slot === 'now' ? 0 : 1]
        if (slot === 'next') mutation.amount = undefined
        if (offer) {
          const pinnedFee = questionState.amount
          if (slot === 'now' && mutation.amount && (!pinnedFee ||
            mutation.amount.currency !== pinnedFee.currency || mutation.amount.amountMinor !== pinnedFee.amountMinor)) {
            return { kind: 'no_op', transcript: rawUtterance, reason: 'invalid_target',
              message: de ? 'Bitte fordere ein Angebot für geänderte Konditionen an.' : 'Request a quote for different terms.', telemetry }
          }
          summary = de ? `Verstanden: ${offer}` : `Understood: ${offer}`
          mutation.value = offer
          mutation.understoodAs = summary
          mutation.amount = slot === 'now' ? pinnedFee : undefined
        }
      }
      if (callOut || waitingForQuote || quote || mutation.store.as === 'none') mutation.store = { as: 'none', scope: { level: 'case' } }
      const impact = approvalImpact(world, questionState, mutation)
      if (impact.invalid) return { kind: 'no_op', transcript: rawUtterance, reason: 'invalid_target',
        message: de ? 'Der Betrag kann nicht sicher bestätigt werden.' : 'This amount cannot be confirmed.', telemetry }
      const scopeLabel = mutation.store.scope.level === 'case'
        ? targetLabel : `${knowledgeScopeLabel(mutation.store.scope, deps.directory, input.uiContext.language)} · ${storageReach(mutation.store.scope, world, deps.directory, input.uiContext.language)}`

      return stageMutation({
        ownerId: input.ownerId, de,
        staffId: input.staffId,
        sessionHash: input.sessionHash,
        world,
        utterance: rawUtterance,
        summary,
        effectPreview: {
          actionLabel: de ? `Frage beantworten – ${questionTarget}` : `Answer question – ${questionTarget}`,
          affectedCases,
          ...(impact.previewAmount ? { amount: impact.previewAmount } : {}),
          ...(impact.approvalTotal ? { approvalTotal: impact.approvalTotal } : {}),
          scopeLabel,
          storeAs: mutation.store.as,
          storeScope: mutation.store.scope.level,
          ...(impact.unspecifiedCharge ? { note: de ? 'Es liegt kein bezifferter Betrag vor.' : 'No amount has been quoted.' } : {}),
        },
        requiresSecondFactor: impact.requiresSecondFactor,
        mutation,
        telemetry: toTelemetry(decision, cascaded),
      })
    }

    // 5. Rule proposal mutations
    if (intent === 'approve_rule' || intent === 'reject_rule') {
      const targetRes = resolveConcreteTarget(decision, input.uiContext, ranked, rankedByKey, 'rule')
      if (!targetRes.ok) {
        if (targetRes.reason === 'ambiguous') {
          return buildTargetDisambiguation(
            rankedByKey,
            decision.target,
            rawUtterance,
            telemetry,
            input.uiContext.language,
            targetRes.disambiguate,
            focusedItem,
          )
        }
        return {
          kind: 'no_op',
          transcript: rawUtterance,
          reason: 'invalid_target',
          message: de ? 'Kein offener Regelvorschlag gefunden.' : 'No open rule proposal found.',
          telemetry,
        }
      }
      const rule: RuleProposalCard | undefined = inbox.ruleProposals.find((r) => r.ruleProposalId === targetRes.item.id)
      const worldRule = rule ? world.ruleProposals[rule.ruleProposalId] : undefined
      if (!rule || !worldRule || worldRule.status !== 'proposed') {
        return {
          kind: 'no_op',
          transcript: rawUtterance,
          reason: 'invalid_target',
          message: de ? 'Regelvorschlag nicht gefunden.' : 'Rule proposal not found.',
          telemetry,
        }
      }
      const approved = intent === 'approve_rule'
      if (approved && worldRule.effect.kind === 'auto_approve_compensation' && !isValidMoney(worldRule.effect.max)) {
        return { kind: 'no_op', transcript: rawUtterance, reason: 'invalid_target',
          message: de ? 'Der Höchstbetrag dieser Regel ist ungültig.' : 'The rule’s maximum amount is invalid.', telemetry }
      }
      const requiresSecondFactor =
        approved && worldRule.effect.kind === 'auto_approve_compensation'
      const rulePreviewAmount =
        approved && worldRule.effect.kind === 'auto_approve_compensation' && isValidMoney(worldRule.effect.max)
          ? worldRule.effect.max
          : undefined
      return stageMutation({
        ownerId: input.ownerId, de,
        staffId: input.staffId,
        sessionHash: input.sessionHash,
        world,
        utterance: rawUtterance,
        summary: approved
          ? de
            ? `Regel aktivieren: ${rule.text}`
            : `Approve automation rule: ${rule.text}`
          : de
            ? `Regel ablehnen: ${rule.text}`
            : `Reject rule proposal: ${rule.text}`,
        effectPreview: {
          actionLabel: approved
            ? de ? 'Regel aktivieren' : 'Approve rule'
            : de ? 'Regel ablehnen' : 'Reject rule',
          affectedCases: 0,
          scopeLabel: worldRule.effect.kind === 'auto_answer'
            ? knowledgeScopeLabel(worldRule.effect.scope, deps.directory, input.uiContext.language)
            : worldRule.effect.category,
          note: approved ? (de ? 'Gilt für passende zukünftige Entscheidungen.' : 'Applies to matching future decisions.') : undefined,
          ...(rulePreviewAmount ? { amount: rulePreviewAmount } : {}),
        },
        requiresSecondFactor,
        mutation: { kind: 'decide_rule', ruleProposalId: rule.ruleProposalId, approved },
        telemetry,
      })
    }

    // 6. Case ownership & agent-guiding mutations
    const caseTargetRes = resolveConcreteTarget(decision, input.uiContext, ranked, rankedByKey, 'case')
    if (!caseTargetRes.ok) {
      if (caseTargetRes.reason === 'ambiguous') {
        return buildTargetDisambiguation(
          rankedByKey,
          decision.target,
          rawUtterance,
          telemetry,
          input.uiContext.language,
          caseTargetRes.disambiguate,
          focusedItem,
        )
      }
      return {
        kind: 'no_op',
        transcript: rawUtterance,
        reason: 'invalid_target',
        message: de ? 'Kein aktiver Fall ausgewählt.' : 'No active case selected.',
        telemetry,
      }
    }

    const caseRow: StaffCaseRow | undefined = inbox.cases.find((c) => c.caseId === caseTargetRes.item.id)
    const caseState = caseRow ? world.cases[caseRow.caseId] : undefined
    if (!caseRow || !caseState) {
      return {
        kind: 'no_op',
        transcript: rawUtterance,
        reason: 'invalid_target',
        message: de ? 'Fall nicht mehr verfügbar.' : 'Case is no longer available.',
        telemetry,
      }
    }

    if (intent === 'take_over_case') {
      return stageMutation({
        ownerId: input.ownerId, de,
        staffId: input.staffId,
        sessionHash: input.sessionHash,
        world,
        utterance: rawUtterance,
        summary: de
          ? `Fall übernehmen: ${caseRow.unitLabel} (${caseRow.headline})`
          : `Take over case: ${caseRow.unitLabel} (${caseRow.headline})`,
        effectPreview: {
          actionLabel: de ? 'Fall übernehmen' : 'Take over case',
          affectedCases: 1,
        },
        requiresSecondFactor: false,
        mutation: { kind: 'take_over_case', caseId: caseRow.caseId },
        telemetry,
      })
    }

    if (intent === 'return_to_agent') {
      const hasNote = decision.hasFreeformPayload.probability >= THRESHOLDS.FREEFORM_CASCADE_NOUL
      const note = hasNote ? singleLine(rawUtterance, 260) : undefined
      return stageMutation({
        ownerId: input.ownerId, de,
        staffId: input.staffId,
        sessionHash: input.sessionHash,
        world,
        utterance: rawUtterance,
        summary: de
          ? `Fall an Agent zurückgeben: ${caseRow.unitLabel}`
          : `Return case to agent: ${caseRow.unitLabel}`,
        effectPreview: {
          actionLabel: de ? 'An Agent zurückgeben' : 'Return to agent',
          affectedCases: 1,
          ...(note ? { note } : {}),
        },
        requiresSecondFactor: false,
        mutation: { kind: 'return_to_agent', caseId: caseRow.caseId, note },
        telemetry,
      })
    }

    if (intent === 'send_staff_message') {
      const returnAfter = wantsReturnToAgentAfter(rawUtterance)
      let draftText: string
      let cascaded = false
      if (deps.draftStaffReply) {
        cascaded = true
        draftText = await deps.draftStaffReply({
          caseId: caseRow.caseId,
          language: caseState.language,
          instruction: redactedUtterance,
        })
      } else {
        draftText = extractSpokenReplyBody(rawUtterance)
      }
      const summary = returnAfter
        ? de
          ? `Nachricht an ${caseRow.unitLabel} senden und an Agent zurückgeben`
          : `Send reply to ${caseRow.unitLabel} and return case to agent`
        : de
          ? `Nachricht an Gast in ${caseRow.unitLabel} senden`
          : `Send message to guest in ${caseRow.unitLabel}`

      input.signal?.throwIfAborted()
      if (!draftText.trim()) return { kind: 'no_op', transcript: rawUtterance, reason: 'unclear',
        message: de ? 'Bitte diktiere eine Nachricht.' : 'Dictate a message to send.', telemetry }
      return stageMutation({
        ownerId: input.ownerId, de,
        staffId: input.staffId,
        sessionHash: input.sessionHash,
        world,
        utterance: rawUtterance,
        summary,
        effectPreview: {
          actionLabel: returnAfter
            ? de ? 'Senden + an Agent' : 'Send + return to agent'
            : caseState.owner.kind === 'agent'
              ? (de ? 'Fall übernehmen und Gastnachricht senden' : 'Take over the case and send the guest message')
              : (de ? 'Nachricht senden' : 'Send guest message'),
          affectedCases: 1,
          draftText,
        },
        requiresSecondFactor: false,
        mutation: {
          kind: 'send_staff_message',
          caseId: caseRow.caseId,
          text: draftText,
          returnToAgentAfter: returnAfter,
          ...(returnAfter ? { returnNote: 'Staff sent update and returned conversation to assistant.' } : {}),
        },
        telemetry: toTelemetry(decision, cascaded),
      })
    }

    // guide_agent_action
    const directive: AgentDirective | undefined =
      decision.agentDirective &&
      decision.agentDirective.key !== 'none' &&
      decision.agentDirective.probability >= THRESHOLDS.MIN_MUTATION_PROB
        ? decision.agentDirective.key
        : decision.hasFreeformPayload.probability >= THRESHOLDS.FREEFORM_CASCADE_NOUL
          ? 'custom_instruction'
          : undefined
    if (!directive) {
      return {
        kind: 'no_op',
        transcript: rawUtterance,
        reason: 'unclear',
        message: de
          ? 'Welche Anweisung soll an den Agent gegeben werden? Bitte genauer angeben.'
          : 'Not sure which directive to give the assistant. Please be more specific.',
        telemetry,
      }
    }
    if (directive !== 'handover_to_human' && caseState.status !== 'handed_over') {
      return {
        kind: 'no_op',
        transcript: rawUtterance,
        reason: 'invalid_target',
        message: de
          ? 'Anweisungen beim Zurückgeben an den Agent sind nur für übernommene Fälle möglich.'
          : 'Returning a case with an assistant directive is only available for handed-over cases; answer open questions or take over the case first.',
        telemetry,
      }
    }
    const directiveLabel = directiveSummary(directive, input.uiContext.language)
    const note = `[Directive: ${directive}] ${singleLine(rawUtterance, 260)}`

    return stageMutation({
      ownerId: input.ownerId, de,
      staffId: input.staffId,
      sessionHash: input.sessionHash,
      world,
      utterance: rawUtterance,
      summary: `${directiveLabel} (${caseRow.unitLabel})`,
      effectPreview: {
        actionLabel: directive === 'handover_to_human' ? (de ? 'Fall selbst übernehmen' : 'Take ownership of the case') :
          (de ? 'An den Agenten zurückgeben. Die Anweisung gilt beim nächsten möglichen Schritt.' :
          'Return the case to the agent with guidance for its next available action.'),
        affectedCases: 1,
        note,
      },
      requiresSecondFactor: false,
      mutation: {
        kind: 'guide_agent_action',
        caseId: caseRow.caseId,
        directive,
        note,
      },
      telemetry,
    })
  }

  return {
    getRankedInbox(teamFilter?: TeamFilter) {
      const { inbox, ranked } = getInboxAndRank(teamFilter)
      return { ranked, counts: inbox.counts, updatedAt: inbox.updatedAt }
    },
    handleCommand,
    confirmPending: commitPending,
    /** Exposed for unit tests inspecting TTL/state. */
    pendingCount() {
      pruneExpired()
      return [...pendingStore.values()].filter((record) => Date.parse(record.expiresAt) > confirmationNow().getTime()).length
    },
    /** Clears all staged pending actions (e.g. when a demo fixture resets). */
    clearPending() {
      pendingStore.clear()
    },
  }
}

export type StaffVoiceNavController = ReturnType<typeof createStaffVoiceNavController>
