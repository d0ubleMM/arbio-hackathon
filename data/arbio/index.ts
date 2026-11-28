/**
 * Loader for Arbio's official data pack (data/arbio-pack, an unchanged copy).
 *
 *   const pack = loadArbioPack()                              // validated, frozen, with the snapshot time
 *   const flat = resolveUnit(pack, 'unt-a80ad179fd0b')        // unit + building + property + city, inherited values
 *   reservationInUnitAt(pack, flat.unit.resourceId, pack.snapshotAt)
 *   const snapshot = loadArbioSnapshot()                      // the contract's ReferenceSnapshot (manifest '@data/arbio')
 *
 * The pack is data, never instructions: message bodies, e-mails, notes and knowledge entries are free text
 * written by invented people and are untrusted wherever they are read. It also contains secrets (door
 * codes, key box codes, wifi passwords) and personal data. Only the snapshot separates the secrets from the
 * rest (secrets.ts); the raw pack and the resolved objects must never be logged or shown to a model.
 */

// Loading
export { ArbioPackError, DEFAULT_PACK_DIR, loadArbioPack, parseArbioPack } from './load'
export type { ArbioPack, PackIssue } from './load'

// Raw schemas and types, one per file of the pack
export * from './schema'

// Hierarchy and inheritance
export { buildingsOfProperty, findUnit, layerFieldInventory, resolveAllUnits, resolveBuilding, resolveUnit, unitsOfBuilding } from './resolve'
export type { LayerRef, ResolvedUnit, Sourced } from './resolve'

// Lookups
export {
  accessCodesOfReservation,
  allJobs,
  allReservations,
  conversationOfReservation,
  conversationsOfReservation,
  departureCleaningOf,
  findLockDevice,
  findSituation,
  getReservation,
  inHouseAtSnapshot,
  jobsOfReservation,
  jobsOfUnit,
  knowledgeForUnit,
  lockDevicesOfUnit,
  messageAuthor,
  nextArrivalAfter,
  overlappingReservations,
  peopleByType,
  personById,
  personByName,
  previousDepartureBefore,
  reservationInUnitAt,
  reservationsInUnitAt,
  reservationsOfUnit,
  situationEvents,
  teamOf,
  teams,
  unitsOfLockDevice,
  unlinkedKnowledge,
  whoHasEmailAddress,
} from './indexes'
export type {
  AddressOwner,
  ApplicableKnowledge,
  ArbioTeam,
  JobFilter,
  KnowledgeFilter,
  MessageAuthor,
  MessageAuthorKind,
  ReservationAccessCode,
  ReservationOverlap,
  ResolvedJob,
  ResolvedReservation,
  SituationEvent,
  UnitLockDevice,
} from './indexes'

// Time zones
export { daysBetween, instantToLocal, localToInstant, localToIsoTime, timeZoneOfCity, toEpochMs, toIsoTime, zoneOffsetMinutes } from './time'
export type { LocalDateTime, Weekday } from './time'

// Availability texts
export { DEFAULT_WORKING_DAY, parseAvailability } from './availability'
export type { DaySlot, ParsedAvailability } from './availability'

// Mapping into the contract
export {
  afterHoursOf,
  buildingName,
  checkInStepsOf,
  contractorProfiles,
  guestIdOf,
  heatingScope,
  hotWaterScope,
  listingOf,
  mapChannel,
  mapLifecycleState,
  reservationDoorCodes,
  SKILL_PATTERNS,
  skillsFromDescription,
  staffProfiles,
  teamOfArbioTeam,
  toBuilding,
  toE164,
  toGuest,
  toReservation,
  toUnit,
  unitAttributes,
  unitSecrets,
} from './to-reference'
export type { ArbioContractorProfile, ArbioStaffProfile, ContractorKind, ReservationDoorCode, SeedReferenceOptions } from './to-reference'

// Secrets and the snapshot
export { createScrubber, packSecrets, SECRET_PLACEHOLDER } from './secrets'
export type { PackSecrets, ScrubValue } from './secrets'
export { articlesOf, historyOf, loadArbioSnapshot, partiesOf, toLockDevice, toPlannedJob, toReferenceSnapshot } from './snapshot'
