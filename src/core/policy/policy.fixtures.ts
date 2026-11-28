import {
  asId,
  isoTime,
  type BuildingId,
  type CaseId,
  type CaseState,
  type CompensationState,
  type ContractorId,
  type GuestId,
  type IsoTime,
  type Money,
  type PolicyInput,
  type PolicyRules,
  type PolicySubject,
  type Reservation,
  type ReservationId,
  type RuleEffect,
  type TicketId,
  type TicketState,
  type UnitId,
  type VerificationPurpose,
  type VerificationState,
  type WorldState,
} from '@core/contracts'

/**
 * Test data for the policy tests: one reservation of 1,000.00 EUR over 3 nights, so that the limits of
 * rulesFixture() come out as round numbers: hard cap 300.00 EUR, 50.00 EUR per case, 150.00 EUR per
 * reservation, a second factor above 500.00 EUR and senior approval above 1,000.00 EUR. Pure builders; every
 * call returns fresh objects.
 */

export const T0 = isoTime(new Date('2026-11-28T12:00:00.000Z'))
export const RESERVATION_ID = asId<ReservationId>('res_1')
export const OTHER_RESERVATION_ID = asId<ReservationId>('res_2')
export const CASE_ID = asId<CaseId>('case_1')

export function eur(amountMinor: number): Money {
  return { amountMinor, currency: 'EUR' }
}

export function millisAfter(start: IsoTime, millis: number): IsoTime {
  return isoTime(new Date(Date.parse(start) + millis))
}

/** Whole minutes only; use millisAfter for anything finer. */
export function minutesAfter(start: IsoTime, minutes: number): IsoTime {
  return millisAfter(start, minutes * 60_000)
}

/** Fix first is off here, so that the limits can be tested on their own; the fix-first tests turn it on. */
export function rulesFixture(): PolicyRules {
  return {
    version: 1,
    money: {
      autoApproveMaxPerCase: eur(5_000),
      autoApproveMaxPerReservation: eur(15_000),
      maxShareOfReservationTotal: 0.3,
      perCategory: { cleanliness: { autoApproveMax: eur(8_000) }, wifi: { autoApproveMax: eur(2_000) } },
      staffSecondFactorAbove: eur(50_000),
      approvalTeam: 'guest_experience',
      seniorApprovalAbove: eur(100_000),
      seniorApprovalTeam: 'finance',
      fixFirst: false,
    },
    systemActions: {
      resend_access_code: { verification: 'reveal_access_secret', staffApproval: false },
      share_wifi_credentials: { staffApproval: false },
      grant_late_checkout: { staffApproval: true },
      grant_early_checkin: { verification: 'change_reservation', staffApproval: true },
      send_unit_info: { staffApproval: false },
    },
    alwaysHumanCategories: ['gas_or_fire', 'double_booking'],
    confidence: { actAbove: 0.7, handoverBelow: 0.4 },
    selfHelp: { maxAttemptsPerCase: 3 },
    verification: { validForMinutes: 30, maxAttempts: 3, requiredFor: ['reveal_access_secret', 'entry_consent'] },
    media: { maxVideoSeconds: 60, maxUploadBytes: 50_000_000, complaintWindowHoursAfterCheckIn: 24 },
    contractor: {
      costApprovalAbove: eur(15_000),
      reminderAfterMinutes: 30,
      escalateAfterMinutes: 90,
      externalNeedsApproval: true,
      ownerConsentAbove: eur(50_000),
      approvalTeam: 'local_ops',
    },
    signals: { repeatContactOffer: 3, repeatContactHandover: 5, longWaitMinutes: 20 },
    responseTargets: {
      emergency: { withinMinutes: 15 },
      high: { withinMinutes: 120 },
      normal: { sameWorkingDay: true },
      low: { withinMinutes: 1440 },
    },
    backOffice: { timezone: 'Europe/Berlin', from: '07:00', to: '23:00', nightPhoneTeam: 'guest_comms' },
  }
}

export function reservationFixture(overrides: Partial<Reservation> = {}): Reservation {
  return {
    id: RESERVATION_ID,
    unitId: asId<UnitId>('unit_1'),
    guestId: asId<GuestId>('guest_1'),
    checkIn: isoTime(new Date('2026-11-27T15:00:00.000Z')),
    checkOut: isoTime(new Date('2026-11-30T10:00:00.000Z')),
    channel: 'direct',
    status: 'in_house',
    guestCount: 2,
    nights: 3,
    totalPrice: eur(100_000),
    ...overrides,
  }
}

export function caseFixture(overrides: Partial<CaseState> = {}): CaseState {
  return {
    id: CASE_ID,
    reservationId: RESERVATION_ID,
    unitId: asId<UnitId>('unit_1'),
    buildingId: asId<BuildingId>('building_1'),
    channel: 'web',
    source: 'guest',
    language: 'en',
    status: 'open',
    owner: { kind: 'agent' },
    playbookId: 'hot_water',
    category: 'hot_water',
    facts: {},
    factHistory: [],
    guestSummary: [],
    tone: 'calm',
    wantsHuman: false,
    transcript: [{ id: asId('message_claim'), from: 'guest', text: 'I would like a refund.', at: T0, mediaIds: [] }],
    notes: [],
    issueKeys: [],
    media: [],
    selfHelp: [],
    ticketIds: [],
    questionIds: [],
    compensation: [],
    systemActions: [],
    verifications: [],
    signals: [],
    resolution: { reopenCount: 0 },
    guestContactCount: 1,
    openedAt: T0,
    lastGuestActivityAt: T0,
    lastSeq: 1,
    ...overrides,
  }
}

/** A compensation entry as the state fold leaves it once decided. */
export function compensationEntry(amountMinor: number, status: CompensationState['status'] = 'accepted', ruleId = 'comp_rule'): CompensationState {
  return { ruleId, kind: 'refund', requestReference: 'message_claim', requested: eur(amountMinor), amount: eur(amountMinor), status, decidedBy: 'policy', at: T0 }
}

export function verificationEntry(purpose: VerificationPurpose, status: VerificationState['status'], at: IsoTime, attempts = 1): VerificationState {
  return { purpose, status, attempts, at }
}

/** A ticket of the default case in the given state. */
export function ticketFixture(status: TicketState['status'], overrides: Partial<TicketState> = {}): TicketState {
  return {
    id: asId<TicketId>('ticket_1'),
    caseIds: [CASE_ID],
    scope: { level: 'unit', unitId: asId<UnitId>('unit_1'), buildingId: asId<BuildingId>('building_1') },
    team: 'maintenance',
    category: 'hot_water',
    title: 'Boiler',
    guestLabel: 'A technician looks at the boiler',
    priority: 'high',
    needsAccess: true,
    brief: { problem: [], tried: [], equipment: [], missingEquipment: [], evidence: [], access: { mode: 'unknown' }, likelyParts: [] },
    derivedFrom: { playbookId: 'hot_water', playbookVersion: 1, workRuleId: 'repair_boiler' },
    dedupeKey: 'unit:unit_1|hot_water|repair_boiler',
    status,
    declinedBy: [],
    channelMessageIds: [],
    reports: [],
    remindersSent: 0,
    changes: [],
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  }
}

/** A work report as the state fold records it on a ticket. */
export function workReport(outcome: TicketState['reports'][number]['outcome'] = 'done'): TicketState['reports'][number] {
  return { at: T0, contractorId: asId<ContractorId>('contractor_1'), outcome, details: {} }
}

export function worldFixture(cases: CaseState[] = [], approvedRules: RuleEffect[] = [], tickets: TicketState[] = []): WorldState {
  const byId: Record<CaseId, CaseState> = {}
  for (const caseState of cases) byId[caseState.id] = caseState
  const ticketsById: Record<TicketId, TicketState> = {}
  for (const ticket of tickets) ticketsById[ticket.id] = ticket
  return { seq: cases.length, cases: byId, tickets: ticketsById, questions: {}, knowledge: {}, ruleProposals: {}, effects: {}, approvedRules, issues: {}, devices: {} }
}

export interface InputOptions {
  case?: CaseState
  /** Further cases in the world besides the one under evaluation. */
  otherCases?: CaseState[]
  approvedRules?: RuleEffect[]
  tickets?: TicketState[]
  reservation?: Reservation
  rules?: PolicyRules
  now?: IsoTime
}

/** A complete policy input in which the world contains the case under evaluation. */
export function inputFixture(subject: PolicySubject, options: InputOptions = {}): PolicyInput {
  const caseState = options.case ?? caseFixture()
  return {
    subject,
    case: caseState,
    reservation: options.reservation ?? reservationFixture(),
    world: worldFixture([caseState, ...(options.otherCases ?? [])], options.approvedRules ?? [], options.tickets ?? []),
    rules: options.rules ?? rulesFixture(),
    now: options.now ?? T0,
  }
}

/** Freezes a value and everything reachable from it, so that a test fails if policy code mutates its input. */
export function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) deepFreeze(child)
  }
  return value
}
