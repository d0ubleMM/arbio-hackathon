import type { CaseId, LiveFactValue, LiveSessionBrief } from '@core/contracts'

type Redact = (text: string) => string

function redactValue(value: LiveFactValue, redact: Redact): LiveFactValue {
  if (typeof value === 'string') return redact(value)
  if (Array.isArray(value)) return value.map(redact)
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
    openPoints: brief.openPoints.map(redact),
    knownFacts: brief.knownFacts.map((fact) => ({ key: fact.key, value: redactValue(fact.value, redact) })),
    selfHelp: brief.selfHelp.map((step) => ({
      ...step,
      instruction: redact(step.instruction),
      ...(step.successCheck === undefined ? {} : { successCheck: redact(step.successCheck) }),
    })),
  }
}
