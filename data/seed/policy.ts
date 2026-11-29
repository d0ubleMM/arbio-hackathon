import type { Money, PolicyRules } from '@core/contracts'

/**
 * The seed policy, after Arbio's rules (data/arbio-pack/HOW_WE_WORK.md, "Rules that hold for most cases").
 *
 * HOW_WE_WORK leaves out money amounts on purpose. EVERY AMOUNT BELOW IS AN ASSUMPTION to confirm with the
 * Arbio mentors; the comment next to each says what it stands for. The structure is Arbio's: Guest
 * Communication decides compensation within limits (here: the agent), Guest Experience approves above them,
 * very large cases need senior people and Finance, fix first and compensate second, owners' consent above an
 * agreed repair budget, Property Management approves contractor costs.
 */

const eur = (whole: number): Money => ({ amountMinor: whole * 100, currency: 'EUR' })

export const seedPolicyRules: PolicyRules = {
  version: 1,
  money: {
    // Assumption: what Guest Communication may grant alone per case.
    autoApproveMaxPerCase: eur(50),
    // Assumption: what Guest Communication may grant alone, summed over all cases of one reservation.
    autoApproveMaxPerReservation: eur(100),
    // Assumption: no single compensation above 30 % of the reservation total.
    maxShareOfReservationTotal: 0.3,
    // No per-category limits yet; every category uses autoApproveMaxPerCase.
    perCategory: {},
    // Assumption: above 300 EUR an approver confirms with a second factor.
    staffSecondFactorAbove: eur(300),
    // HOW_WE_WORK: "Above them Guest Experience approves."
    approvalTeam: 'guest_experience',
    // Assumption: "very large cases" start above 300 EUR; then senior people and Finance decide.
    seniorApprovalAbove: eur(300),
    seniorApprovalTeam: 'finance',
    // HOW_WE_WORK: "Fix first, compensate second." A threat of a bad review never changes the amount.
    fixFirst: true,
    serviceRecoveryVoucher: eur(5),
  },
  systemActions: {
    // A door code goes only to the person on the booking: one-time code first.
    resend_access_code: { verification: 'reveal_access_secret', staffApproval: false },
    // HOW_WE_WORK #8, step 1: Guest Communication simply sends the wifi name and password again.
    share_wifi_credentials: { staffApproval: false },
    // The playbook precondition checks the gap to the next arrival; the cleaning partner is told by the ticket.
    grant_late_checkout: { staffApproval: false },
    grant_early_checkin: { staffApproval: false },
    send_unit_info: { staffApproval: false },
  },
  // Safety first: a person always takes over a gas smell, smoke or fire.
  alwaysHumanCategories: ['gas_or_fire'],
  // The confidence is the chosen move against its strongest alternative, p1 / (p1 + p2): 0.5 is a tie, 1 means
  // nothing else had weight (src/core/decision/step.ts). 0.6: a consequential move needs at least 1.5 times
  // the weight of the runner-up. 0.35: only a model that states its own probability gets below 0.5; under
  // 0.35 the engine hands the case to a person. Obvious moves are taken without a model (obvious.ts).
  confidence: {
    actAbove: 0.6,
    handoverBelow: 0.35,
  },
  selfHelp: { maxAttemptsPerCase: 3 },
  verification: {
    validForMinutes: 15,
    maxAttempts: 3,
    // Letting someone in while the guest is away and accepting money both need the person on the booking.
    requiredFor: ['entry_consent', 'accept_compensation'],
  },
  media: {
    maxVideoSeconds: 45,
    maxUploadBytes: 60 * 1024 * 1024,
    // Media-based complaints (e.g. cleanliness) count within 24 hours after check-in unless a playbook says otherwise.
    complaintWindowHoursAfterCheckIn: 24,
  },
  contractor: {
    // Assumption: a technician's estimate above 150 EUR needs Property Management's approval first (e.g. a weekend call-out).
    costApprovalAbove: eur(150),
    reminderAfterMinutes: 20,
    escalateAfterMinutes: 45,
    externalNeedsApproval: true,
    // Assumption: the "agreed budget" above which the owner's written consent is needed.
    ownerConsentAbove: eur(500),
    // HOW_WE_WORK: owners talk only to Property Management; it approves contractor costs.
    approvalTeam: 'local_ops',
  },
  signals: {
    repeatContactOffer: 3,
    repeatContactHandover: 5,
    longWaitMinutes: 10,
  },
  // HOW_WE_WORK "How fast": urgent at once, high within 2 hours, medium the same working day, low within 24 hours.
  responseTargets: {
    emergency: { withinMinutes: 0 },
    high: { withinMinutes: 120 },
    normal: { sameWorkingDay: true },
    low: { withinMinutes: 1440 },
  },
  // people.json, guest_comm_de_at: shifts 07:00 to 23:00 every day, one person on the night phone.
  backOffice: { timezone: 'Europe/Berlin', from: '07:00', to: '23:00', nightPhoneTeam: 'guest_comms' },
}
