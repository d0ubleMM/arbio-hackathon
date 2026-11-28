/**
 * HTTP layer (manifest '@server/http'): createApp(deps) builds the Hono app with every route of ROUTES.
 * guestLinks is shared with the composition root, which prints the demo links at start.
 */
export { createApp } from './app'
export { guestLinks, reservationsWithOpenCases, GUEST_PATH, STAFF_PATH } from './dev'
export { LIVE_PAGE_PATH, LIVE_SOCKET_PATH } from './guest'
export { STAFF_COOKIE } from './guards'
export type { AppOptions } from './types'
