export { StaffVoiceDock, StaffVoicePlacement } from './StaffVoiceDock'
export type { StaffVoiceDockProps } from './StaffVoiceDock'
export {
  applyBackofficeEffect,
  buildBackofficeUiContext,
  createBackofficeAdapter,
  itemExistsInInbox,
  parseBackofficeRoute,
  planNavigatorResponse,
  planUiNavAction,
  pushRecentItemKey,
  staffBackofficePath,
  toItemKey,
} from './adapter'
export type {
  BackofficeAdapter,
  BackofficeAdapterDeps,
  BackofficeAdapterState,
  BackofficeContextSnapshot,
  BackofficeDispatchTarget,
  BackofficeEffect,
  BackofficePlanContext,
  BackofficeRouteInfo,
  FocusedBackofficeItem,
} from './adapter'
