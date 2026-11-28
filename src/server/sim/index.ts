/**
 * Demo only: the day replayer's endpoints (SIM_ROUTES in src/core/contracts/sim.ts) and the takeover of
 * Arbio's open conversations at the snapshot. Mount createSimRoutes only when demo mode is on.
 */
export { createSimRoutes } from './routes'
export type { SimRouteOptions } from './routes'
export { importSnapshot, shouldImport } from './import'
export { buildObservation, ticketKind } from './observe'
export { createSituationIndex, loadSituationIndex, parseSituations, DEFAULT_SITUATIONS_PATH } from './situations'
export type { SituationIndex, SituationRefs } from './situations'
