import type { IsoTime, ReferenceSnapshot } from '@core/contracts'
import { loadArbioSnapshot } from '@data/arbio'

/**
 * The reference data the system starts with: Arbio's data pack (data/arbio-pack), validated and mapped
 * (manifest '@data/seed' seedReference). Loaded once when this module is first imported; a broken pack
 * fails loudly here with an ArbioPackError that names file and path.
 *
 * Contains secret values (seedReference.secrets) and personal data of invented guests: hand it only to
 * createDirectory, createSecretResolver and the redactor, never to a log, a model or the analytics store.
 */
export const seedReference: ReferenceSnapshot = loadArbioSnapshot()

/** The moment the pack was taken: Saturday 28 November 2026, 10:00 Europe/Berlin (09:00 UTC). */
export const SNAPSHOT_AT: IsoTime = seedReference.snapshotAt
