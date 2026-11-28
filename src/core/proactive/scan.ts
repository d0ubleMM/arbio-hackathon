import type { CoreDeps, IssueDetected, IssueResolved, NewEvent, ProactiveIssueKind, WorldState } from '@core/contracts'
import { scanContext } from './context'
import type { Detector, ScanContext } from './context'
import { detectAccessCodeChanges, detectNoBackupAccess } from './detect-access'
import { detectArrivalsIntoOpenProblems } from './detect-arrivals'
import { detectDoubleBookings } from './detect-bookings'
import { detectCleaningConflicts } from './detect-cleaning'
import { detectDeviceOffline, detectLockBattery } from './detect-devices'
import { detectEquipmentOutOfOrder } from './detect-equipment'
import { detectStaleKnowledge } from './detect-knowledge'
import { detectUnkeptPromises } from './detect-promises'

export const PROACTIVE_ACTOR = { kind: 'agent', component: 'proactive' } as const

/** Detectors that only read the directory and the world. Arrivals into open problems run after them. */
const DETECTORS: readonly Detector[] = [
  detectDoubleBookings,
  detectLockBattery,
  detectDeviceOffline,
  detectEquipmentOutOfOrder,
  detectCleaningConflicts,
  detectUnkeptPromises,
  detectStaleKnowledge,
  detectAccessCodeChanges,
  detectNoBackupAccess,
]

/** The kinds this module detects, and therefore the only ones it declares resolved. */
const MANAGED_KINDS: ReadonlySet<ProactiveIssueKind> = new Set<ProactiveIssueKind>([
  'double_booking',
  'lock_battery_low',
  'device_offline',
  'equipment_out_of_order',
  'cleaning_conflict',
  'arrival_into_open_problem',
  'promise_unkept',
  'stale_knowledge',
  'access_code_change',
  'no_backup_access',
])

/** Every issue that is true right now, once per key, in a stable order. */
export function currentIssues(ctx: ScanContext): IssueDetected[] {
  const base = DETECTORS.flatMap((detect) => detect(ctx))
  const all = [...base, ...detectArrivalsIntoOpenProblems(ctx, base)]
  const byKey = new Map<string, IssueDetected>()
  for (const issue of all) if (!byKey.has(issue.issueKey)) byKey.set(issue.issueKey, issue)
  return [...byKey.values()]
}

function resolvedEvent(issueKey: string, reason: IssueResolved['reason']): NewEvent<IssueResolved> {
  return { actor: PROACTIVE_ACTOR, payload: { type: 'issue.resolved', issueKey, reason } }
}

/**
 * The stale-knowledge issue is handled once its question was answered; every other issue that is no longer
 * found has stopped being true.
 */
function resolutionReason(kind: ProactiveIssueKind): IssueResolved['reason'] {
  return kind === 'stale_knowledge' ? 'handled' : 'no_longer_true'
}

/**
 * State-based and idempotent: issue.detected for every issue whose key the world does not know yet (also not
 * as resolved: a key is detected once), issue.resolved for every open issue of these kinds that is no longer
 * found. Run it twice on the same world and the second run has nothing to add once the first run's events
 * were applied.
 */
export function scan(world: WorldState, deps: CoreDeps): NewEvent[] {
  const ctx = scanContext(world, deps)
  const current = currentIssues(ctx)
  const detected: NewEvent[] = current
    .filter((issue) => !Object.hasOwn(world.issues, issue.issueKey))
    .map((issue) => ({ actor: PROACTIVE_ACTOR, payload: issue }))
  const stillTrue = new Set(current.map((issue) => issue.issueKey))
  const resolved = Object.values(world.issues)
    .filter((issue) => issue.status === 'open' && MANAGED_KINDS.has(issue.kind) && !stillTrue.has(issue.issueKey))
    .sort((left, right) => (left.issueKey < right.issueKey ? -1 : left.issueKey > right.issueKey ? 1 : 0))
    .map((issue) => resolvedEvent(issue.issueKey, resolutionReason(issue.kind)))
  return [...detected, ...resolved]
}
