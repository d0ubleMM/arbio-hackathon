import type {
  CaseId,
  EffectId,
  IsoTime,
  QuestionId,
  RuleProposalId,
  StaffId,
  TicketId,
} from '../../core/contracts/ids'
import type { KnowledgeScope, LanguageTag, Money, Team } from '../../core/contracts/common'
import type { RedactedText } from '../../core/contracts/security'

export type InboxTab = 'questions' | 'cases' | 'issues' | 'tickets' | 'notices' | 'rules'
export type NavItemKind = 'question' | 'case' | 'issue' | 'ticket' | 'notice' | 'rule'
export type TeamFilter = Team | 'all'

export interface FocusedUiItem {
  kind: NavItemKind
  id: string
}

export interface StaffUiContext {
  activeTab: InboxTab
  teamFilter?: TeamFilter
  focused?: FocusedUiItem
  /** Recently viewed item keys (e.g. "q:Q1", "c:C2"), newest last, for "go back". */
  recentItemKeys?: string[]
  /** Currently visible IDs per tab, if the client wants to bias candidate ranking. */
  visibleIds?: Partial<Record<InboxTab, string[]>>
  /** Active confirmation awaiting "yes" / "no", if any. */
  pendingActionId?: string
  language: LanguageTag
}

export interface RankedInboxItem {
  /** Prefixed stable key: q:<id>, c:<id>, i:<issueKey>, t:<id>, n:<id>, r:<id>. */
  key: string
  kind: NavItemKind
  id: string
  /** 0 (critical safety/security) to 6 (rule proposals). Lower is more urgent. */
  tier: 0 | 1 | 2 | 3 | 4 | 5 | 6
  /** Deterministic secondary sort key (higher = more urgent within the same tier). */
  score: number
  urgencyLabel: 'critical' | 'now' | 'elevated' | 'normal' | 'low'
  team?: Team
  caseIds: CaseId[]
  unitLabel?: string
  buildingName?: string
  title: string
  subtitle: string
  waitingGuests: number
  waitingSince?: IsoTime
  amount?: Money
  searchTokens: string[]
}

export const VOICE_NAV_INTENTS = [
  'unclear',
  'cancel_pending',
  'close_detail',
  'read_brief',
  'next_urgent',
  'prev_item',
  'switch_tab',
  'filter_team',
  'focus_item',
  'confirm_pending',
  'take_over_case',
  'return_to_agent',
  'answer_question_proposal',
  'answer_question_option',
  'answer_question_approve',
  'answer_question_reject',
  'answer_question_freeform',
  'request_quote',
  'approve_rule',
  'reject_rule',
  'guide_agent_action',
  'send_staff_message',
] as const

export type VoiceNavIntent = (typeof VOICE_NAV_INTENTS)[number]

export const AGENT_DIRECTIVES = [
  'none',
  'ask_guest_clarification',
  'request_media',
  'offer_live_session',
  'dispatch_or_escalate_ticket',
  'offer_compensation',
  'check_resolution',
  'handover_to_human',
  'return_to_agent',
  'custom_instruction',
] as const

export type AgentDirective = (typeof AGENT_DIRECTIVES)[number]

export type RememberScope = 'case' | 'unit' | 'building' | 'global' | 'unspecified'

export interface CandidateProbability<K extends string = string> {
  key: K
  probability: number
}

export interface ChoiceEvaluation<K extends string = string> {
  key: K
  probability: number
  confidence: number
  runnerUp?: CandidateProbability<K>
  /** p(top1) - p(top2). Wide margin means unambiguous selection. */
  margin: number
  topCandidates: CandidateProbability<K>[]
}

export interface NoulEvaluation {
  /** Calibrated P(true) clamped to [0.01, 0.99]. */
  probability: number
  confidence: number
}

export interface TargetOption {
  key: string
  label: string
}

export interface NavigatorInput {
  utterance: RedactedText
  uiSummary: RedactedText
  /** Ordered list of selectable item keys (always starts with 'current'). */
  targetOptions: TargetOption[]
  /** Present only when a staged confirmation is currently awaiting staff approval. */
  pendingConfirmationSummary?: RedactedText
  /** Present only when a QuestionCard with discrete options[] is focused. */
  focusedQuestionOptions?: TargetOption[]
  /** True when a case is focused/open so agent steering directives apply. */
  caseSteeringAvailable: boolean
}

export interface NavigatorOutput {
  model: string
  latencyMs: number
  intent: ChoiceEvaluation<VoiceNavIntent>
  target: ChoiceEvaluation<string>
  tab: ChoiceEvaluation<InboxTab | 'none'>
  teamFilter: ChoiceEvaluation<TeamFilter | 'none'>
  rememberScope: ChoiceEvaluation<RememberScope>
  hasFreeformPayload: NoulEvaluation
  modifiesAmount: NoulEvaluation
  refersToPendingConfirm?: NoulEvaluation
  questionOption?: ChoiceEvaluation<string>
  agentDirective?: ChoiceEvaluation<AgentDirective>
}

export interface StaffVoiceNavigator {
  readonly model: string
  evaluate(input: NavigatorInput, options?: { signal?: AbortSignal }): Promise<NavigatorOutput>
}

export interface DecisionTelemetry {
  model: string
  latencyMs: number
  outputTokens: 0
  intent: VoiceNavIntent
  intentProb: number
  intentMargin: number
  target: string
  targetProb: number
  targetMargin: number
  hasFreeformProb: number
  cascadedToModelFast: boolean
}

export type UiNavAction =
  | { type: 'focus_item'; itemKind: NavItemKind; id: string; key: string; history?: 'back' }
  | { type: 'switch_tab'; tab: InboxTab }
  | { type: 'filter_team'; team: TeamFilter }
  | { type: 'close_detail' }
  | { type: 'read_brief'; text: string; itemKind?: NavItemKind; id?: string }

export interface EffectPreview {
  actionLabel: string
  affectedCases: number
  amount?: Money
  approvalTotal?: Money
  scopeLabel?: string
  storeAs?: 'fact' | 'precedent' | 'none'
  storeScope?: 'case' | 'unit' | 'building' | 'global'
  draftText?: string
  note?: string
}

export interface DisambiguationCandidate {
  key: string
  kind: NavItemKind | 'intent'
  id: string
  label: string
  probability: number
  suggestedCommand: string
}

export type VoiceNavResponse =
  | {
      kind: 'ui_action'
      transcript: string
      action: UiNavAction
      telemetry: DecisionTelemetry
    }
  | {
      kind: 'stage_confirmation'
      transcript: string
      pendingActionId: string
      expiresAt: IsoTime
      summary: string
      effectPreview: EffectPreview
      /** True when policy requires explicit UI tap + second factor (e.g. high-value payout). */
      requiresTapOnly: boolean
      requiresSecondFactor: boolean
      telemetry: DecisionTelemetry
    }
  | {
      kind: 'committed'
      transcript: string
      pendingActionId: string
      summary: string
      committedEventTypes: string[]
      telemetry: DecisionTelemetry
    }
  | {
      kind: 'disambiguate'
      transcript: string
      prompt: string
      candidates: DisambiguationCandidate[]
      telemetry: DecisionTelemetry
    }
  | {
      kind: 'no_op'
      transcript: string
      reason: 'empty_utterance' | 'unclear' | 'nothing_urgent' | 'cancelled' | 'stale_pending' | 'invalid_target'
      message: string
      telemetry?: DecisionTelemetry
    }

export type ConfirmPendingResponse =
  | {
      ok: true
      pendingActionId: string
      status: 'committed' | 'cancelled'
      summary: string
      committedEventTypes: string[]
    }
  | {
      ok: false
      reason: 'not_found' | 'forbidden' | 'expired' | 'stale_state' | 'second_factor_required' | 'invalid_passcode'
      message: string
    }

export type StagedMutation =
  | { kind: 'request_quote'; questionId: QuestionId; outstandingId?: EffectId }
  | {
      kind: 'answer_question'
      questionId: QuestionId
      answerText: string
      understoodAs: string
      value?: string | number | boolean | string[] | null
      decision?: 'approve' | 'reject'
      amount?: Money
      store: { as: 'fact' | 'precedent' | 'none'; scope: KnowledgeScope | { level: 'case' } }
    }
  | {
      kind: 'decide_rule'
      ruleProposalId: RuleProposalId
      approved: boolean
    }
  | {
      kind: 'take_over_case'
      caseId: CaseId
    }
  | {
      kind: 'return_to_agent'
      caseId: CaseId
      note?: string
    }
  | {
      kind: 'send_staff_message'
      caseId: CaseId
      text: string
      returnToAgentAfter: boolean
      returnNote?: string
    }
  | {
      kind: 'guide_agent_action'
      caseId: CaseId
      directive: AgentDirective
      note: string
    }

export interface PendingActionRecord {
  id: string
  staffId: StaffId
  /** SHA-256 hex digest of the active staff session cookie that staged this action (when routed over HTTP). */
  sessionHash?: string
  createdAt: IsoTime
  expiresAt: IsoTime
  worldSeq: number
  /** Serialized target-entity snapshot captured at staging time to detect concurrent state changes. */
  entityFingerprint?: string
  /** Number of failed 2FA passcode attempts against this staged action. */
  failedSecondFactorAttempts?: number
  summary: string
  effectPreview: EffectPreview
  requiresTapOnly: boolean
  requiresSecondFactor: boolean
  mutation: StagedMutation
  /** Optional target ticket/case reference for UI focus after commit. */
  relatedTicketId?: TicketId
}
