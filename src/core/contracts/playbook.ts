import type { CaseCategory, LocalizedText, Money, ScopeLevel, Team, TicketPriority } from './common'
import type { FactValue, MediaPurpose } from './facts'

/**
 * A playbook is the written-down knowledge of what to do in one kind of case: which facts matter, what the
 * guest can try alone, which work goes to which team at which scope, what the guest is told and when a
 * person takes over. Playbooks are data. The engine evaluates them deterministically; models only read
 * situations into facts and choose among the moves a playbook allows.
 */

/**
 * Deterministic condition over the facts of a case.
 * - A fact is unknown when it has no assertion, a null value or blank text. With confirmedOnly, a fact
 *   whose provenance is not confirmed (see isConfirmed) also counts as unknown.
 * - A comparison on an unknown fact is false. Only { op: 'unknown' } is true for an unknown fact.
 * - 'not' is plain negation: { not: { fact, op: 'eq', value } } is true for an unknown fact, while
 *   { fact, op: 'neq', value } is false. Choose deliberately.
 * - eq and neq compare without type coercion (the string 'true' is not the boolean true) and compare lists by
 *   content in order. in and not_in compare the whole value with each listed value; there is no 'contains'.
 * - gt, gte, lt and lte hold only for numbers.
 */
export type Condition =
  | { fact: string; op: 'eq' | 'neq'; value: FactValue }
  | { fact: string; op: 'in' | 'not_in'; value: FactValue[] }
  | { fact: string; op: 'gt' | 'gte' | 'lt' | 'lte'; value: number }
  | { fact: string; op: 'known' | 'unknown' | 'confirmed' }
  | { all: Condition[] }
  | { any: Condition[] }
  | { not: Condition }
  | { always: true }

/** 'self_help': needed before the guest can be coached. 'plan': needed before a plan can be proposed. */
export type FactStage = 'self_help' | 'plan'

export interface FactSpec {
  key: string
  type: 'enum' | 'boolean' | 'number' | 'text'
  /** Allowed values for type 'enum'. A model may only return one of these. */
  options?: string[]
  /** Tells the perception model what to extract. Written for a model, in English. */
  description: string
  /** How the fact is obtained. 'unit_attribute' and 'reservation' are looked up and never asked. */
  source: 'guest' | 'media' | 'unit_attribute' | 'reservation' | 'contractor'
  /** For source 'unit_attribute': the key in Unit.attributes and in the knowledge store. */
  attributeKey?: string
  /** Question put to the guest when the fact is missing (source 'guest'). */
  askGuest?: LocalizedText
  /** One line for the "this is what I understood" summary. {{value}} (the translated value) is its only placeholder. */
  summary?: LocalizedText
  /** Guest-facing translations of enum options. */
  optionLabels?: Record<string, LocalizedText>
  requiredFor: FactStage[]
}

export interface SelfHelpStep {
  id: string
  when: Condition
  /** May contain {{unit.<attributeKey>}} placeholders. Must never contain or reference secrets. */
  instruction: LocalizedText
  /** Unit attributes the instruction needs. If one is unknown the step is not offered. */
  requiresAttributes: string[]
  /** What should be observable if the step worked. Used by live sessions and the resolution check. */
  successCheck?: LocalizedText
  /** The fact this step is expected to change and the value that means "solved". */
  resolves?: { fact: string; value: FactValue }
  maxAttempts: number
  /** Whether a live session may coach this step in real time. */
  liveCoachable: boolean
}

/** A piece of evidence the craftsman needs, e.g. "type plate of the boiler". */
export interface EvidenceSpec {
  id: string
  description: LocalizedText
  kind: 'still' | 'clip'
  required: boolean
  hint?: LocalizedText
}

export type DueRule =
  | { kind: 'asap' }
  | { kind: 'within_hours'; hours: number }
  | { kind: 'before_next_checkin'; bufferHours: number }
  | { kind: 'before_checkout' }

/** Work for one team. The reconciler turns matching rules into tickets and keeps them up to date. */
export interface WorkRule {
  id: string
  when: Condition
  team: Team
  skill?: string
  /** 'reservation': ends with the stay. 'unit': survives the guest. 'building': shared by several units. */
  scopeLevel: ScopeLevel
  /** Internal title for the team. */
  title: LocalizedText
  /** What the guest sees as the step label. */
  guestLabel: LocalizedText
  priority: TicketPriority
  due: DueRule
  /** Someone has to enter the apartment. */
  needsAccess: boolean
  /** Emergencies: dispatch before the guest has confirmed the plan. */
  actFirst: boolean
  /** Unit attribute keys the craftsman needs (e.g. "bathroom.tap.model"). Looked up and put on the ticket. */
  equipment: string[]
  /** true: a missing equipment attribute is asked from the back office before dispatch. */
  blockOnMissingEquipment: boolean
  /** Ids from Playbook.evidence that belong on this ticket. */
  evidence: string[]
  likelyParts?: LocalizedText[]
}

export interface CompensationRule {
  id: string
  when: Condition
  kind: 'refund' | 'discount' | 'voucher'
  basis:
    | { type: 'percent_of_nightly_rate'; percent: number; nightsFact?: string }
    | { type: 'fixed'; amount: Money }
  /** Existing 'proactive' rules may be previewed on a plan after the guest requests compensation. All offers require a request. */
  offer: 'proactive' | 'on_request'
}

export type SystemActionType =
  | 'resend_access_code'
  | 'share_wifi_credentials'
  | 'grant_late_checkout'
  | 'grant_early_checkin'
  | 'send_unit_info'

export type SystemPrecondition =
  | { kind: 'gap_to_next_checkin_hours_gte'; hours: number }
  | { kind: 'gap_from_previous_checkout_hours_gte'; hours: number }

/** Something the system can do itself, decided from reservation data and bounded by the policy. */
export interface SystemActionRule {
  id: string
  when: Condition
  action: SystemActionType
  precondition?: SystemPrecondition
  /** Guest-facing confirmation once done, and refusal text if the precondition fails. */
  confirmation: LocalizedText
  refusal?: LocalizedText
}

export interface Playbook {
  id: string
  version: number
  /** Stable category key from CASE_CATEGORIES. One playbook per category. */
  category: CaseCategory
  title: LocalizedText
  /** For the classifier: what kind of situation this playbook covers. English. */
  description: string
  /** Typical guest phrasings in several languages, for the classifier. */
  examples: string[]
  safety: {
    /** true: act first, summarise afterwards; no confirmation card before dispatch. */
    emergency: boolean
    /**
     * true: a person always takes over; the agent only acknowledges and gathers facts. PlaybookApi.shouldHandOver
     * does not include this flag; the decision module checks it separately.
     */
    alwaysHuman: boolean
    /** Immediate safety advice shown to the guest (e.g. "leave the apartment, do not use switches"). */
    guestSafetyNote?: LocalizedText
  }
  facts: FactSpec[]
  selfHelp: SelfHelpStep[]
  evidence: EvidenceSpec[]
  work: WorkRule[]
  compensation: CompensationRule[]
  systemActions: SystemActionRule[]
  media?: {
    purpose: MediaPurpose
    request: 'always' | 'when_unclear' | 'never'
    /** Media-based complaints only count within this many hours after check-in (e.g. cleanliness). */
    windowHoursAfterCheckIn?: number
    /** Offer a live session when a recording leaves something unclear. */
    offerLiveSessionWhenUnclear: boolean
  }
  guestMessaging: {
    /** Things the guest is never told (internal costs, contractor names, blame). */
    neverSay: string[]
    tone?: string
  }
  /** Any of these being true hands the case to a person. */
  handoverWhen: Condition[]
  /** Several reports of the same kind become one incident ticket at this scope. */
  incident?: { mergeScope: 'building' | 'unit'; minReports: number; withinHours: number }
}

export interface PlaybookSet {
  all: Playbook[]
  byId: Record<string, Playbook>
}
