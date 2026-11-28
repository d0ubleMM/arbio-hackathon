import type { Condition, FactSpec, FactStage, FactValue, Money } from '@core/contracts'

/**
 * Building blocks shared by the seed playbooks. Everything here returns plain data: a playbook written
 * with these helpers is the same JSON-safe object as one written out by hand.
 *
 * How the playbooks use conditions:
 * - Work rules are evaluated on confirmed facts only, where a fact that was merely inferred counts as
 *   unknown and { not: ... } over it is therefore true. Work rules compare positively (is, isOneOf) so that
 *   no ticket appears before the guest has confirmed what it rests on.
 * - Self-help steps and handover conditions also see inferred facts, so not(...) is safe there.
 */

export const is = (fact: string, value: FactValue): Condition => ({ fact, op: 'eq', value })
export const isOneOf = (fact: string, value: FactValue[]): Condition => ({ fact, op: 'in', value })
export const below = (fact: string, value: number): Condition => ({ fact, op: 'lt', value })
export const confirmed = (fact: string): Condition => ({ fact, op: 'confirmed' })
export const not = (condition: Condition): Condition => ({ not: condition })
export const allOf = (...conditions: Condition[]): Condition => ({ all: conditions })
export const anyOf = (...conditions: Condition[]): Condition => ({ any: conditions })

/** Whole euros as money in cents. */
export const euros = (whole: number): Money => ({ amountMinor: whole * 100, currency: 'EUR' })

/** Input for the nights of a percentage compensation (RESERVED_FACTS.nightsAffected). */
export const NIGHTS_AFFECTED = 'problem.nights_affected'

/** What no guest is ever told, whatever the case is about. Each playbook adds its own points. */
export const neverSayAnywhere: string[] = [
  'internal costs, prices, budgets or surcharges for repairs, call-outs or cleaning',
  'names, phone numbers or company names of craftsmen, cleaners, owners or the building management',
  'who is to blame, or any hint that the guest caused the problem',
  'an arrival time or a finished-by time before a time window has been confirmed',
  'door codes, key-box codes or Wi-Fi passwords in normal chat text',
  'ticket numbers, internal notes, policy limits or how the assistant reached a decision',
]

/**
 * Shared between the tap and the water leak playbook under the same key, so that the fact survives when a
 * case moves from one to the other.
 */
export function waterOnFloorFact(requiredFor: FactStage[]): FactSpec {
  return {
    key: 'water.on_floor',
    type: 'boolean',
    description:
      'true if water from this problem reaches the floor: a puddle, a wet floor, or water running out of the cabinet under the basin. false if all the water ends up in the basin, bathtub or shower tray. Leave unset if not mentioned and not visible.',
    source: 'guest',
    askGuest: { en: 'Is any water getting onto the floor?', de: 'Läuft Wasser auf den Boden?' },
    summary: { en: 'Water on the floor: {{value}}', de: 'Wasser auf dem Boden: {{value}}' },
    requiredFor,
  }
}

/** Shared between hot water and heating: both can be the same gas boiler. Read from a photo, never asked. */
export const boilerErrorCodeFact: FactSpec = {
  key: 'boiler.error_code',
  type: 'text',
  description:
    'Error code or message on the display of the boiler or water heater, exactly as shown (for example "F.28" or "E9"). Only if the guest states it or it is readable in a photo. Never guess a code.',
  source: 'media',
  summary: { en: 'Display of the boiler shows: {{value}}', de: 'Anzeige an der Therme: {{value}}' },
  requiredFor: [],
}
