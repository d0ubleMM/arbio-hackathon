import type { IsoTime, TicketId } from './ids'
import type { Money } from './common'
import type { AgentAction } from './actions'
import type { SystemActionType } from './playbook'
import type { VerificationPurpose } from './security'
import type { Reservation } from './reference'
import type { CaseState, WorldState } from './state'

/**
 * The policy is the part of the system that no model and no message can talk its way past. Every action
 * that costs money, reveals a secret, lets someone into an apartment or changes a reservation is checked
 * here, in code, against rules that are data.
 */
export interface PolicyRules {
  version: number
  money: {
    /** Compensation the agent may grant alone, per case. */
    autoApproveMaxPerCase: Money
    /** Compensation the agent may grant alone, summed over all cases of one reservation. */
    autoApproveMaxPerReservation: Money
    /** Upper bound for any single compensation, as a share of the reservation's total price (0..1). */
    maxShareOfReservationTotal: number
    /** Per-category overrides of autoApproveMaxPerCase. */
    perCategory: Record<string, { autoApproveMax: Money }>
    /** Above this, even staff approval needs a second factor. */
    staffSecondFactorAbove: Money
  }
  systemActions: Record<SystemActionType, { verification?: VerificationPurpose; staffApproval: boolean }>
  /** Categories in which a person always takes over. */
  alwaysHumanCategories: string[]
  confidence: {
    /** Below this the agent does not act on a model's choice but asks or hands over. */
    actAbove: number
    /** Below this the case goes to a person. */
    handoverBelow: number
  }
  selfHelp: { maxAttemptsPerCase: number }
  verification: { validForMinutes: number; maxAttempts: number }
  media: {
    maxVideoSeconds: number
    maxUploadBytes: number
    /** Default window for media-based complaints if the playbook does not set one. */
    complaintWindowHoursAfterCheckIn: number
  }
  contractor: {
    /** A cost estimate above this needs back-office approval before work continues. */
    costApprovalAbove: Money
    reminderAfterMinutes: number
    escalateAfterMinutes: number
    /** Engaging an external firm always needs approval. */
    externalNeedsApproval: boolean
  }
  signals: {
    /** Number of guest contacts about the same problem at which a person is offered. */
    repeatContactOffer: number
    /** Number at which a person takes over without asking. */
    repeatContactHandover: number
    /** Minutes a guest may wait for the back office before a notice is raised. */
    longWaitMinutes: number
  }
}

export type PolicySubject =
  | { kind: 'agent_action'; action: AgentAction }
  | { kind: 'compensation'; ruleId: string; amount: Money; category: string }
  | { kind: 'system_action'; action: SystemActionType }
  | { kind: 'dispatch'; workRuleId: string; actFirst: boolean; external: boolean }
  | { kind: 'contractor_cost'; ticketId: TicketId; amount: Money }

export interface PolicyInput {
  subject: PolicySubject
  case: CaseState
  reservation: Reservation
  world: WorldState
  rules: PolicyRules
  now: IsoTime
}

export interface PolicyVerdict {
  /**
   * - allow: go ahead.
   * - allow_clipped: go ahead with clippedTo instead of the requested amount.
   * - needs_guest_verification: the guest must pass a one-time code first (see verification).
   * - needs_staff_approval: a back-office question of kind 'approval' is required first.
   * - deny: not possible; the agent explains and offers a person.
   */
  outcome: 'allow' | 'allow_clipped' | 'needs_guest_verification' | 'needs_staff_approval' | 'deny'
  clippedTo?: Money
  verification?: VerificationPurpose
  /** Identifiers of the policy rules that fired, for the audit trail. */
  ruleIds: string[]
  /** Internal reasons. Never shown to guests or contractors. */
  reasons: string[]
}
