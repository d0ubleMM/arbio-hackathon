import type { CaseId, LiveFactValue, LiveSessionBrief } from '@core/contracts'
import { BRIEF_LIMITS, clip } from '@core/decision/reactions/live-limits'

type Redact = (text: string) => string

/**
 * Redaction can lengthen a text (a placeholder such as [CLEANER_NAME] is longer than a short name), and the live
 * package refuses a brief with one field over its limit. So every redacted text is cut to its limit again.
 */
function fitted(text: string, redact: Redact, max: number): string {
  return clip(redact(text), max)
}

function redactValue(value: LiveFactValue, redact: Redact): LiveFactValue {
  if (typeof value === 'string') return fitted(value, redact, BRIEF_LIMITS.factText)
  if (Array.isArray(value)) return value.map((item) => fitted(item, redact, BRIEF_LIMITS.factListItem))
  return value
}

/**
 * The brief goes to the live engine and from there to a model provider. Its case-derived text (facts the guest
 * stated, open points from media analysis, steps rendered with unit data) is redacted for the reservation here,
 * at the boundary, so that a guest who wrote their name or number into a message does not reach the provider.
 * caseRef is how the live sink finds the case again, so it is always the case id.
 */
export function briefForProvider(brief: LiveSessionBrief, caseId: CaseId, redact: Redact): LiveSessionBrief {
  return {
    ...brief,
    caseRef: caseId,
    openPoints: brief.openPoints.map((point) => fitted(point, redact, BRIEF_LIMITS.text)),
    knownFacts: brief.knownFacts.map((fact) => ({ key: fact.key, value: redactValue(fact.value, redact) })),
    reference: brief.reference.map((item) => ({
      ...item,
      ...(item.room === undefined ? {} : { room: fitted(item.room, redact, BRIEF_LIMITS.room) }),
      ...(item.label === undefined ? {} : { label: fitted(item.label, redact, BRIEF_LIMITS.label) }),
    })),
    selfHelp: brief.selfHelp.map((step) => ({
      ...step,
      instruction: fitted(step.instruction, redact, BRIEF_LIMITS.instruction),
      ...(step.successCheck === undefined ? {} : { successCheck: fitted(step.successCheck, redact, BRIEF_LIMITS.text) }),
    })),
  }
}
