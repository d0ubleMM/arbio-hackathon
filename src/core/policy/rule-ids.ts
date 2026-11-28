import type { LanguageTag, LocalizedText } from '@core/contracts'
import { pick } from '@shared/i18n'

/**
 * Stable identifiers of the policy rules. They are written into PolicyVerdict.ruleIds and therefore into the
 * event log and the analytics store: never rename one, only add.
 */
export const POLICY_RULE = {
  /** Total compensation of a reservation is bounded by a share of its price. Denies or clips. */
  moneyHardCap: 'money.hard_cap',
  /** More than the agent may grant alone in this case (default or per-category limit). */
  moneyAutoLimitCase: 'money.auto_limit_case',
  /** More than the agent may grant alone over all cases of the reservation. */
  moneyAutoLimitReservation: 'money.auto_limit_reservation',
  /** A rule approved by staff raised the per-case limit for this category. */
  moneyApprovedRule: 'money.approved_rule',
  /** The reservation's compensation would be so high that the staff approval itself needs a second factor. */
  moneyStaffSecondFactor: 'money.staff_second_factor',
  /** The reservation's compensation would be so high that senior people and Finance decide. */
  moneySeniorApproval: 'money.senior_approval',
  /** Fix first, compensate second: nothing is resolved, ended or underway yet. */
  moneyFixFirst: 'money.fix_first',
  moneyGuestRequest: 'money.guest_request',
  moneyInvalidAmount: 'money.invalid_amount',
  /** The case does not belong to the reservation whose price the limits were to be derived from. */
  moneyReservationMismatch: 'money.reservation_mismatch',
  /** The request names another category than the case, so it would be judged by another category's limits. */
  moneyCategoryMismatch: 'money.category_mismatch',
  /** The case was already granted compensation under this rule; a new proposal would replace that grant in the case record. */
  moneyAlreadyGranted: 'money.already_granted',
  /** alwaysHumanCategories: closes moves to the agent and sends money and system actions to a person. */
  actionAlwaysHuman: 'action.always_human',
  actionUnknown: 'action.unknown',
  systemStaffApproval: 'system.staff_approval',
  systemVerification: 'system.verification',
  systemUnknownAction: 'system.unknown_action',
  dispatchExternalApproval: 'dispatch.external_approval',
  contractorCostLimit: 'contractor.cost_limit',
  contractorOwnerConsent: 'contractor.owner_consent',
  consentVerification: 'consent.verification',
  consentUnknownPurpose: 'consent.unknown_purpose',
  unknownSubject: 'policy.unknown_subject',
  evaluationFailed: 'policy.evaluation_failed',
} as const

export type PolicyRuleId = (typeof POLICY_RULE)[keyof typeof POLICY_RULE]

/** One line per rule for the back office. Guests and contractors never see policy rules. */
export const POLICY_RULE_LABELS: Record<PolicyRuleId, LocalizedText> = {
  'money.hard_cap': {
    en: 'Compensation is capped at a share of the reservation price',
    de: 'Entschädigung ist auf einen Anteil des Reservierungspreises begrenzt',
  },
  'money.auto_limit_case': {
    en: 'Above the amount the assistant may grant alone in one case',
    de: 'Über dem Betrag, den der Assistent in einem Fall allein gewähren darf',
  },
  'money.auto_limit_reservation': {
    en: 'Above the amount the assistant may grant alone for one reservation',
    de: 'Über dem Betrag, den der Assistent für eine Reservierung allein gewähren darf',
  },
  'money.approved_rule': {
    en: 'Limit raised by a rule the back office approved',
    de: 'Grenze durch eine vom Backoffice freigegebene Regel angehoben',
  },
  'money.staff_second_factor': {
    en: 'Approving this amount needs a second factor',
    de: 'Die Freigabe dieses Betrags braucht einen zweiten Faktor',
  },
  'money.senior_approval': {
    en: 'A very large amount: senior people and Finance decide',
    de: 'Sehr hoher Betrag: Leitung und Finanzen entscheiden',
  },
  'money.fix_first': {
    en: 'Fix first: compensation only once the problem is solved, the stay is over or a repair is underway',
    de: 'Erst reparieren: Entschädigung erst, wenn das Problem gelöst, der Aufenthalt vorbei oder eine Reparatur unterwegs ist',
  },
  'money.guest_request': {
    en: 'The guest must explicitly request compensation for this case',
    de: 'Der Gast muss für diesen Fall ausdrücklich um Entschädigung bitten',
  },
  'money.invalid_amount': {
    en: 'The amount is not a valid sum of money',
    de: 'Der Betrag ist keine gültige Geldsumme',
  },
  'money.reservation_mismatch': {
    en: 'Case and reservation do not belong together',
    de: 'Fall und Reservierung gehören nicht zusammen',
  },
  'money.category_mismatch': {
    en: 'The request names another category than the case',
    de: 'Die Anfrage nennt eine andere Kategorie als der Fall',
  },
  'money.already_granted': {
    en: 'This compensation was already granted in this case; more is decided by a person',
    de: 'Diese Entschädigung wurde in diesem Fall schon gewährt; über mehr entscheidet ein Mensch',
  },
  'action.always_human': {
    en: 'A person always handles this category',
    de: 'Diese Kategorie bearbeitet immer ein Mensch',
  },
  'action.unknown': {
    en: 'Unknown action',
    de: 'Unbekannte Aktion',
  },
  'system.staff_approval': {
    en: 'This system action needs approval by the back office',
    de: 'Diese Systemaktion braucht eine Freigabe durch das Backoffice',
  },
  'system.verification': {
    en: 'The guest has to confirm a one-time code first',
    de: 'Der Gast muss zuerst einen Einmalcode bestätigen',
  },
  'system.unknown_action': {
    en: 'There is no rule for this system action',
    de: 'Für diese Systemaktion gibt es keine Regel',
  },
  'dispatch.external_approval': {
    en: 'Engaging an external firm needs approval',
    de: 'Die Beauftragung einer externen Firma braucht eine Freigabe',
  },
  'contractor.cost_limit': {
    en: 'The cost estimate is above the approval limit',
    de: 'Die Kostenschätzung liegt über der Freigabegrenze',
  },
  'contractor.owner_consent': {
    en: 'The owner has to agree in writing before this cost is incurred',
    de: 'Der Eigentümer muss diesen Kosten vorher schriftlich zustimmen',
  },
  'consent.verification': {
    en: 'The guest has to confirm a one-time code for this consent',
    de: 'Der Gast muss für diese Zustimmung einen Einmalcode bestätigen',
  },
  'consent.unknown_purpose': {
    en: 'Unknown kind of consent',
    de: 'Unbekannte Art von Zustimmung',
  },
  'policy.unknown_subject': {
    en: 'Unknown kind of request',
    de: 'Unbekannte Art von Anfrage',
  },
  'policy.evaluation_failed': {
    en: 'The rules could not be evaluated, so nothing was allowed',
    de: 'Die Regeln konnten nicht ausgewertet werden, deshalb wurde nichts erlaubt',
  },
}

export function isPolicyRuleId(ruleId: string): ruleId is PolicyRuleId {
  return Object.hasOwn(POLICY_RULE_LABELS, ruleId)
}

/** Back-office label of a rule id in German or English (other languages get English); an unknown id is returned unchanged. */
export function describePolicyRule(ruleId: string, language: LanguageTag): string {
  return isPolicyRuleId(ruleId) ? pick(POLICY_RULE_LABELS[ruleId], language) : ruleId
}
