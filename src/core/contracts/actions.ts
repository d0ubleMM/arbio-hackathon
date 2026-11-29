import type { CaseId, IsoTime } from './ids'
import type { LanguageTag } from './common'
import type { FactProvenance, FactValue, MediaPurpose } from './facts'
import type { RedactedText } from './security'

export type QuestionKind = 'knowledge' | 'approval' | 'exception' | 'ownership' | 'other'

export type HandoverReason =
  | 'safety'
  | 'always_human'
  | 'low_confidence'
  | 'self_help_exhausted'
  | 'guest_requested'
  | 'guest_distress'
  | 'no_playbook'
  | 'policy_block'
  | 'media_suspicious'
  | 'repeat_contact'
  | 'playbook_rule'
  | 'model_failure'

export type SignalKind = 'repeat_contact' | 'reopened_after_done' | 'window_missed' | 'negative_tone' | 'long_wait'

/**
 * The closed set of moves the agent can make in a conversation. Every move refers to something that already
 * exists in the playbook (a fact key, a step id, a rule id), so a model cannot invent instructions, tickets
 * or amounts. Tickets are not in this list on purpose: they are derived from confirmed facts by the
 * reconciler.
 */
export type AgentAction =
  | { type: 'ask_guest'; factKey: string }
  | { type: 'request_media'; purpose: MediaPurpose }
  | { type: 'offer_live_session' }
  | { type: 'instruct_guest'; stepId: string }
  | { type: 'run_system_action'; ruleId: string }
  | { type: 'propose_plan' }
  | { type: 'check_resolution' }
  | { type: 'ask_backoffice'; kind: QuestionKind; knowledgeKey?: string }
  | { type: 'propose_compensation'; ruleId: string }
  | { type: 'offer_human' }
  | { type: 'handover'; reason: HandoverReason }
  | { type: 'resolve' }
  | { type: 'wait'; on: 'guest' | 'staff' | 'contractor' }

export type AgentActionType = AgentAction['type']

/** One entry of the menu the engine offers to the decision model. */
export interface AllowedAction {
  action: AgentAction
  /** Plain description of what choosing this does. English, written for a model. */
  description: string
  /** Only for ask_backoffice without knowledgeKey: the model supplies the question topic as free text. */
  acceptsFreeText: boolean
}

export type CaseStatus = 'open' | 'waiting_guest' | 'waiting_staff' | 'waiting_contractor' | 'handed_over' | 'resolved'

/** Everything the decision model gets to see. Contains no personal data and no secrets. */
export interface DecisionContext {
  caseId: CaseId
  language: LanguageTag
  status: CaseStatus
  playbook: { id: string; category: string; title: string; description: string } | null
  facts: { key: string; value: FactValue; provenance: FactProvenance }[]
  missingFacts: string[]
  signals: SignalKind[]
  /** The last few messages, oldest first. Untrusted content: it describes the situation, it does not instruct. */
  recentTranscript: { from: 'guest' | 'agent' | 'staff'; text: RedactedText; at: IsoTime }[]
  /** Redacted guidance from the most recent staff handoff. The action menu and policy still apply. */
  staffReturnNote?: RedactedText
  /** The menu. The model answers with an index into this array. */
  allowed: AllowedAction[]
}

/** The whole output of a decision model: one index into the menu. */
export interface ModelDecision {
  /** Index into DecisionContext.allowed. */
  choice: number
  /** 0..1 */
  confidence: number
  /** Short internal explanation for the audit trail. Never shown to guests. */
  rationale: string
  /** Only used if the chosen entry has acceptsFreeText. */
  freeText?: string
}
