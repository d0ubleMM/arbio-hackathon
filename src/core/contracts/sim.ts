/**
 * Day replayer contract.
 *
 * Arbio's data pack (data/arbio-pack) describes 14 situations. Each has a state at the snapshot time
 * (Saturday 28 November 2026, 10:00 Europe/Berlin) and timed follow-up events ("what can still happen"):
 * guest messages, phone calls, e-mails, technician notes, device events, partner updates, new bookings.
 * Events whose text starts with "If" only happen if the system did, or did not do, something.
 *
 * The replayer (directory /sim) plays those events against the running server on a simulated clock, so a
 * whole day can be shown in minutes and the reaction of the system to change becomes visible. It talks to
 * the server only through the endpoints below, which exist only in demo mode.
 *
 * Self-contained (no imports) so that both sides can depend on it.
 */

export const SIM_ROUTES = {
  /** SimClockRequest -> SimClockResponse. Moves the server's simulated time forward and runs time-based work. */
  clock: { method: 'POST', path: '/api/dev/sim/clock' },
  /** SimWorldEvent -> SimWorldEventResponse. Delivers one event from the outside world. */
  event: { method: 'POST', path: '/api/dev/sim/event' },
  /** -> SimObservation. What the system has done so far: input for conditions and for the replay screen. */
  observe: { method: 'GET', path: '/api/dev/sim/observe' },
  /** SimResetRequest -> SimClockResponse. Clears the event log and loads the pack again. */
  reset: { method: 'POST', path: '/api/dev/sim/reset' },
} as const

export type SimEventKind =
  | 'guest_message'
  | 'phone_call'
  | 'email'
  | 'technician_note'
  | 'device_event'
  | 'arrival'
  | 'cleaning'
  | 'checkout'
  | 'partner_update'
  | 'new_booking'
  | 'automation'
  | 'outside_world'
  | 'review'

/** One event from the outside world, as in data/arbio-pack/data/situations.json (whatCanStillHappen). */
export interface SimWorldEvent {
  /** Stable id "<situation id>#<index>", e.g. "S01#2". Delivering the same id twice has no effect. */
  id: string
  situationId: string
  /**
   * Simulated instant, ISO-8601 with offset. Usually the time in the pack; for a conditional event that was
   * delivered only once its condition became true, the instant of delivery (so it may be later).
   */
  at: string
  kind: SimEventKind
  /** "guest", "System", or the name of a person or company from the pack. */
  by: string
  /** The text as in the pack. For conditional events, without the leading "If ...:" clause. */
  text: string
  refs: {
    reservationResourceId?: string
    unitResourceId?: string
    smartLockResourceId?: string
    attachments?: string[]
  }
}

export interface SimClockRequest {
  /** The server's clock jumps to this instant. Never backwards, except through reset. */
  now: string
}

export interface SimClockResponse {
  ok: boolean
  now: string
}

export interface SimWorldEventResponse {
  ok: boolean
  reason?: string
  /** Cases the event touched or opened. */
  caseIds: string[]
}

export interface SimResetRequest {
  /** Instant to start from. Default: the snapshot time of the pack. */
  now?: string
}

/** What the system has done so far. No secrets and no access codes. */
export interface SimObservation {
  now: string
  /** Outside parties the system contacted: who, how, about what. Decides conditions like "if someone calls ...". */
  contacted: {
    at: string
    party: string
    /** What kind of party this is, so that conditions do not have to match names. */
    partyRole?: 'owner' | 'technician' | 'cleaner' | 'building_management' | 'staff' | 'guest' | 'other'
    /** The id of the party in the pack's people.json, where it has one. */
    partyId?: string
    channel: 'whatsapp' | 'sms' | 'email' | 'phone' | 'web'
    caseId?: string
    ticketId?: string
    text: string
  }[]
  cases: {
    caseId: string
    situationId?: string
    reservationResourceId?: string
    unitResourceId?: string
    category: string | null
    status: string
    handledBy: 'assistant' | 'team'
    headline: string
  }[]
  tickets: {
    ticketId: string
    title: string
    /** What kind of work it is, so that conditions do not have to read titles. */
    kind?: 'repair' | 'cleaning' | 'relocation' | 'pest_control' | 'access' | 'item_delivery' | 'compensation' | 'information' | 'other'
    team: string
    scopeLevel: 'reservation' | 'unit' | 'building'
    priority: string
    status: string
    assignee?: string
    dueBy?: string
    caseIds: string[]
    /** The most recent change and why it happened. */
    lastChange?: { at: string; reason: string }
  }[]
  questions: { questionId: string; text: string; waitingGuests: number; status: string }[]
  guestMessages: {
    /** Stable id of the message. */
    messageId: string
    at: string
    reservationResourceId: string
    from: 'guest' | 'assistant' | 'team'
    text: string
    /** Set when the message offers compensation. */
    offer?: { percent?: number; amountEur?: number }
  }[]
}
