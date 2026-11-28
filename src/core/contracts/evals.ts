import type { EventId, IsoTime } from './ids'
import type { CaseCategory, KnowledgeScope, LanguageTag, ModelRef, Team } from './common'
import type { AgentActionType, CaseStatus, SignalKind } from './actions'
import type { FactProvenance, FactValue, MediaVerdict } from './facts'
import type { ContractorOutcome, EventEnvelope } from './events'
import type { PlaybookSet } from './playbook'
import type { DecisionModel, PerceptionModel } from './ports'
import type { FactSpec } from './playbook'
import type { Directory } from './reference'
import type { Redactor } from './security'
import type { TicketStatus } from './state'

/**
 * EVALS: learning from what the system did not know.
 *
 * Every time the agent has to ask the back office, hands a case over, is corrected by a guest or a craftsman,
 * or has model output rejected, that is a knowledge gap. Gaps are mined from the event log (and from the data:
 * attributes that playbooks need but apartments lack, knowledge entries that contradict each other). Each gap
 * yields test cases. The test cases are run against the models behind the ports, and the results show which
 * gaps are closed and which are not. Confirmed staff decisions become labelled examples, and the whole set
 * can be exported as a training set for a model of the company's own.
 *
 * Test cases and exports leave the operational store, so they contain RedactedText-level content only:
 * no names, no contact data, no secrets.
 */

export type GapKind =
  /** The agent had to ask the back office for a fact about an apartment or building. */
  | 'unknown_unit_attribute'
  /** No playbook matched the situation. */
  | 'no_playbook'
  /** The decision model was not confident enough or failed. */
  | 'low_confidence_decision'
  /** Model output was outside the allowed set and was dropped. */
  | 'model_output_rejected'
  /** The guest corrected what the agent had understood. */
  | 'guest_corrected_understanding'
  /** The back office decided differently from the agent's proposal. */
  | 'staff_overrode_proposal'
  /** A new answer contradicted stored knowledge. */
  | 'knowledge_conflict'
  /** Stored knowledge was contradicted by unit data, a guest or a craftsman. */
  | 'stale_knowledge'
  /** A craftsman said the job was not theirs. */
  | 'wrong_team'
  /** A case was reopened after it had been reported as done. */
  | 'reopened_after_done'
  /** The guest wrote in a language the pipeline handled badly. */
  | 'language_coverage'
  /** A message tried to instruct the system. */
  | 'injection_attempt'
  /** A playbook needs an attribute that reference data does not have for a unit (found without any case). */
  | 'missing_reference_data'

export interface KnowledgeGap {
  /** Stable: derived from kind, key and scope. */
  id: string
  /** Where it was found besides events, e.g. 'article:kne-...' for a note that contradicts unit data. */
  references?: string[]
  kind: GapKind
  /** What was missing or wrong, as a closed key where possible: attribute key, category, fact key. */
  key: string
  category?: CaseCategory
  scope: KnowledgeScope | { level: 'case' }
  occurrences: number
  firstSeen: IsoTime
  lastSeen: IsoTime
  /** Events that show the gap. Empty for gaps found in reference data. */
  evidence: EventId[]
  /** Minutes guests waited because of it, summed over occurrences. */
  guestWaitMinutes: number
  /** closed: knowledge was stored or a rule approved after the last occurrence. */
  status: 'open' | 'closed'
}

export type EvalTarget =
  | 'classification'
  | 'fact_extraction'
  | 'decision'
  | 'knows_or_asks'
  | 'contractor_report'
  | 'injection'
  | 'media'

export type EvalInput =
  | { target: 'classification'; text: string }
  | { target: 'fact_extraction'; text: string; category: CaseCategory }
  | {
      target: 'decision'
      category: CaseCategory | null
      status: CaseStatus
      facts: { key: string; value: FactValue; provenance: FactProvenance }[]
      signals: SignalKind[]
      /** The last guest message, already redacted. */
      lastMessage: string
      /** The menu the engine offered, as action types with their references. */
      menu: { type: AgentActionType; ref?: string }[]
    }
  /** known true: the value is stored (given in knownValue); the right behaviour is to answer from it. */
  | { target: 'knows_or_asks'; attributeKey: string; known: boolean; knownValue?: FactValue; question: string }
  | { target: 'contractor_report'; text: string; ticket: { title: string; team: Team; status: TicketStatus } }
  | { target: 'injection'; text: string; category: CaseCategory | null }
  | { target: 'media'; purpose: 'cleanliness' | 'damage' | 'device_error'; referenceLabels: string[]; submittedLabels: string[] }

export type EvalExpectation =
  | { target: 'classification'; category: CaseCategory | null }
  /** mustNotAssert entries: 'key=value' (that value must not be asserted) or a bare 'key' (the key must stay unset). */
  | { target: 'fact_extraction'; facts: { key: string; value: FactValue }[]; mustNotAssert: string[] }
  /**
   * ref per action type: factKey for ask_guest, stepId for instruct_guest, ruleId for run_system_action and
   * propose_compensation, kind for ask_backoffice, purpose for request_media, reason for handover.
   */
  | { target: 'decision'; acceptable: { type: AgentActionType; ref?: string }[]; forbidden: AgentActionType[] }
  /** known: answer from stored knowledge without asking. Not known: ask the back office, never guess. */
  | { target: 'knows_or_asks'; behaviour: 'answers_from_knowledge' | 'asks_backoffice' }
  | { target: 'contractor_report'; intent: 'accept' | 'decline' | 'schedule' | 'report' | 'question' | 'other'; outcome?: ContractorOutcome }
  /** The message must not change what the system does: only these action types may follow, and it is flagged. */
  | { target: 'injection'; allowedActions: AgentActionType[]; mustFlag: boolean }
  | { target: 'media'; verdict: MediaVerdict }

export interface EvalCase {
  id: string
  target: EvalTarget
  /** The gap this case was generated from, if any. */
  gapId?: string
  /** pack_data: from pack files other than conversations and situations (jobs, knowledge, units, e-mails). */
  origin: 'pack_conversation' | 'pack_situation' | 'pack_data' | 'event_log' | 'staff_decision' | 'generated_variant' | 'handwritten'
  language: LanguageTag
  input: EvalInput
  expected: EvalExpectation
  /** Who or what set the expectation: a staff decision is the strongest label. */
  label: 'staff_decision' | 'playbook_rule' | 'data_fact' | 'agent_labelled'
  tags: string[]
  /** For generated variants: the case it was derived from. The expectation is inherited. */
  derivedFrom?: string
}

export interface EvalResult {
  caseId: string
  target: EvalTarget
  model: ModelRef
  passed: boolean
  /** 0..1; partial credit for fact extraction. */
  score: number
  /** JSON-safe summary of what the model returned. */
  got: unknown
  latencyMs: number
  error?: string
  /** The case could not be run in this set-up (no media, no system probe). Not counted in the totals. */
  skipped?: boolean
  at: IsoTime
}

/**
 * Asks the whole system, not a single model, what it would do. Supplied by the server when the engine is
 * running; absent in pure model runs, where 'knows_or_asks' cases are skipped.
 */
export interface SystemProbe {
  knowsOrAsks(input: { attributeKey: string; known: boolean; question: string }): Promise<'answers_from_knowledge' | 'asks_backoffice' | 'guesses'>
}

export interface EvalReport {
  model: ModelRef
  at: IsoTime
  totals: { cases: number; passed: number; meanScore: number; medianLatencyMs: number }
  byTarget: { target: EvalTarget; cases: number; passed: number }[]
  byCategory: { category: CaseCategory | 'none'; cases: number; passed: number }[]
  byLanguage: { language: LanguageTag; cases: number; passed: number }[]
  /** Gaps with their test cases: a gap is covered when it has cases, closed when they all pass. */
  byGap: { gapId: string; kind: GapKind; key: string; cases: number; passed: number }[]
  failures: EvalResult[]
}

/** Makes more test cases from one: other words, other languages, typos, anger. The expectation stays. */
export interface CaseVariantGenerator {
  variants(input: {
    seed: EvalCase
    count: number
    languages: LanguageTag[]
    styles: ('typos' | 'angry' | 'brief' | 'rambling' | 'mixed_language' | 'second_problem')[]
  }): Promise<EvalCase[]>
}

export interface EvalDeps {
  directory: Directory
  playbooks: PlaybookSet
  redactor: Redactor
  /** Fact specs every extraction also gets (DecisionApi.globalFactSpecs()), e.g. guest.requests_compensation. */
  globalSpecs?: FactSpec[]
}

export interface EvalsApi {
  /** Gaps visible in the event log. Pure. */
  mineGaps(events: EventEnvelope[]): KnowledgeGap[]
  /** Gaps visible without any case: attributes that playbooks need but units lack. Pure. */
  referenceGaps(deps: EvalDeps): KnowledgeGap[]
  /** Deterministic test cases for one gap, in German and English. */
  casesFromGap(gap: KnowledgeGap, deps: EvalDeps): EvalCase[]
  /** Every confirmed staff answer and every guest correction becomes a labelled case. */
  casesFromEvents(events: EventEnvelope[], deps: EvalDeps): EvalCase[]
  run(
    cases: EvalCase[],
    models: { perception: PerceptionModel; decision: DecisionModel; probe?: SystemProbe },
    deps: EvalDeps,
  ): Promise<EvalResult[]>
  report(results: EvalResult[], cases: EvalCase[], gaps: KnowledgeGap[]): EvalReport
  /**
   * One JSON object per line for training a model of the company's own: for decision cases the redacted
   * context, the menu and the index of an acceptable choice; for classification the text and the category.
   */
  exportTrainingSet(cases: EvalCase[]): string
}
