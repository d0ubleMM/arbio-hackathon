import type { CaseId, EventEnvelope, NewEvent, SecurityFlagged } from '@core/contracts'
import { newEvent, PERCEPTION_ACTOR } from './context'

/** Closed vocabulary for the detail of security.flagged. Never the offending content. */
export type FlagDetail =
  | 'guest_message'
  | 'imported_history'
  | 'plan_correction'
  | 'media_narration'
  | 'external_message'
  | 'contractor_message'
  | 'staff_answer'
  | 'unknown_playbook'
  | 'fact_key_unknown'
  | 'fact_value_invalid'
  | 'fact_already_confirmed'
  | 'structured_answer_invalid'
  | 'media_finding_invalid'
  | 'interpretation_invalid'
  | 'contractor_channel'
  | `model_manipulation;authenticity:${AuthenticityLabel}`

export type AuthenticityLabel = 'no_signal' | 'ai_watermark_found' | 'ai_declared' | 'provenance_present' | 'unavailable' | 'not_checked'

export function flag(kind: SecurityFlagged['kind'], detail: FlagDetail, caseId: CaseId | undefined, cause?: EventEnvelope): NewEvent<SecurityFlagged> {
  const payload: SecurityFlagged = caseId === undefined ? { type: 'security.flagged', kind, detail } : { type: 'security.flagged', caseId, kind, detail }
  return newEvent(PERCEPTION_ACTOR, payload, cause)
}
