/**
 * The live directory: the reference data (buildings, units, guests, reservations, contractors, parties,
 * knowledge, conversation history, the job plan and lock devices) as the engine reads it through the
 * LiveDirectory interface, overlaid with what events changed.
 *
 * Usage at the composition root:
 *   const reference = applyDemoPhones(seedReference, process.env)
 *   const directory = createDirectory(reference)
 *   // the engine calls directory.applyEvent(event) for every stored event, directory.reset() on demo reset
 */
export { createDirectory, FALLBACK_SNAPSHOT_AT } from './directory'
export { applyDemoPhones, normalizeE164, summarizeDemoPhones } from './phones'
export type { DemoPhoneSummary } from './phones'
export { findReferenceIssues } from './integrity'
export type { ReferenceIssue } from './integrity'
