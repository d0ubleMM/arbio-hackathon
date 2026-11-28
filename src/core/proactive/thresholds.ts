/**
 * Every threshold of the proactive layer, in one place, with where it comes from. Change a number here and
 * nowhere else.
 */
export const PROACTIVE_THRESHOLDS = {
  /** A lock battery at or below this percent is low (task rule; S02: 9 % at 10:00, critical 5 % at 18:30). */
  lockBatteryLowPercent: 20,
  /** A low lock battery matters for arrivals within this many hours (task rule; S02: the arrival is tonight). */
  lockBatteryArrivalHours: 24,
  /** An arrival today at or after this local hour turns a low lock battery into an emergency (task rule). */
  eveningArrivalLocalHour: 18,
  /** An offline or unreachable device matters for arrivals within this many hours (task rule). */
  deviceOfflineArrivalHours: 6,
  /** Out-of-order equipment matters for arrivals within this many days (task rule; S05: arrival today). */
  equipmentArrivalDays: 7,
  /** A double booking is an emergency when the later guest arrives within this many hours (task rule). */
  doubleBookingEmergencyHours: 24,
  /** An open building or unit problem matters for arrivals within this many hours (task rule; S04 and S02). */
  arrivalIntoProblemHours: 24,
  /** A promise of contact is overdue after this many hours without a later staff message (task rule; S12). */
  promiseOverdueHours: 48,
  /** An arrival at or after this local hour is late (STAY_FACTS stay.late_arrival: "after 22:00"). */
  lateArrivalLocalHour: 22,
  /** A stated arrival time before this local hour means after midnight, i.e. even later (S14: "l'una di notte"). */
  afterMidnightUntilLocalHour: 6,
  /** Building door codes are looked at this many days ahead (Kanalblick: the code changes every month). */
  codeChangeHorizonDays: 31,
  /**
   * Stays for which a washing machine or dryer is obviously needed without being mentioned: this many nights,
   * or a family with children for familyStayNights (our reading of "the party makes it obvious").
   */
  longStayNights: 7,
  familyStayNights: 4,
  /** A group of this size for a few nights needs the dishwasher (our reading, as above). */
  groupSize: 4,
  groupStayNights: 3,
} as const

export const HOUR_MS = 60 * 60 * 1000
export const DAY_MS = 24 * HOUR_MS
