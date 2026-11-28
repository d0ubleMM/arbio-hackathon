import type { EventEnvelope, StaffInboxView, ViewDeps, VisibilityApi, WorldState } from '@core/contracts'
import { toAnalyticsEvent } from './analytics'
import { contractorJob } from './contractor'
import { guestCase, guestHome, guestMayReadMedia } from './guest'
import { staffCase } from './staff-case'
import { staffInbox } from './staff-inbox'

/**
 * The audience views: the only way state reaches a client. Guests see their own case in their language,
 * the back office sees everything, craftsmen see one job without guest contact data or money, analytics gets
 * closed-vocabulary rows with pseudonyms.
 */
export interface VisibilityApiWithLog extends VisibilityApi {
  /** As in VisibilityApi; recent events add the notices the world does not hold (security flags, conflicts). */
  staffInbox(world: WorldState, deps: ViewDeps, events?: readonly EventEnvelope[]): StaffInboxView
}

export const visibilityApi: VisibilityApiWithLog = {
  guestCase,
  guestHome,
  staffInbox,
  staffCase,
  contractorJob,
  guestMayReadMedia,
  toAnalyticsEvent,
}

export type { VisibilityApi }
export { PEOPLE_LABELS, STAFF_LANGUAGE, priorityLabel, teamLabel } from './labels'
