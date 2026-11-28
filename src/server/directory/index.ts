/**
 * The directory: the read-only, in-memory view of the reference data (buildings, units, guests,
 * reservations, contractors) that the rest of the system reads through the Directory interface.
 *
 * Usage at the composition root:
 *   const reference = applyDemoPhones(seedReference, process.env)
 *   const directory = createDirectory(reference)
 *
 * Where the reference data changes while the process runs (demo reset, replayed bookings), hand out
 * createReloadableDirectory(reference) instead and call reload() with the new data.
 */
export { createDirectory, createReloadableDirectory } from './directory'
export type { ReloadableDirectory } from './directory'
export { applyDemoPhones, normalizeE164, summarizeDemoPhones } from './phones'
export type { DemoPhoneSummary } from './phones'
export { findReferenceIssues } from './integrity'
export type { ReferenceIssue } from './integrity'
