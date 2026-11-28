import type { CaseState, Clock, Logger, MediaId, MediaStore, WorldState } from '@core/contracts'

/**
 * Deletes what a guest showed us once the case has been resolved for a while: the stills, clips, photos and
 * videos of a case (its media list and the media of its transcript), retentionDays after the case was resolved.
 * The same number is shown to the guest in the live consent text, so the promise and the deletion stay one.
 * Media of a case that is open again (reopened) is kept. Events keep the media ids; the files are gone.
 */
/** 0 = no automatic deletion (and the consent text names no period). */
export const DEFAULT_RETENTION_DAYS = 0

const DAY_MS = 24 * 60 * 60_000

export function caseMediaIds(caseState: CaseState): MediaId[] {
  const ids = new Set<MediaId>()
  for (const media of caseState.media) ids.add(media.mediaId)
  for (const entry of caseState.transcript) for (const id of entry.mediaIds) ids.add(id)
  return [...ids]
}

/** The media ids whose case was resolved at least retentionDays before now. Pure. */
export function mediaDueForDeletion(world: WorldState, nowMs: number, retentionDays: number): MediaId[] {
  const cutoff = nowMs - retentionDays * DAY_MS
  const due: MediaId[] = []
  for (const caseState of Object.values(world.cases)) {
    const resolvedAt = caseState.resolution.resolvedAt
    if (caseState.status !== 'resolved' || resolvedAt === undefined) continue
    if (Date.parse(resolvedAt) > cutoff) continue
    due.push(...caseMediaIds(caseState))
  }
  return due
}

export interface RetentionSweep {
  /** Deletes the files that are due and not deleted yet; returns how many were deleted in this run. */
  run(world: WorldState): Promise<number>
}

export function createRetentionSweep(deps: { media: MediaStore; clock: Clock; logger: Logger; retentionDays: number }): RetentionSweep {
  const retentionDays = Number.isFinite(deps.retentionDays) ? Math.floor(deps.retentionDays) : 0
  const deleted = new Set<MediaId>()
  return {
    async run(world) {
      // Switched off unless a period is configured: the consent text then promises no deletion either.
      if (retentionDays <= 0) return 0
      let count = 0
      for (const id of mediaDueForDeletion(world, deps.clock.now().getTime(), retentionDays)) {
        if (deleted.has(id)) continue
        try {
          await deps.media.delete(id)
          deleted.add(id)
          count += 1
        } catch (error) {
          deps.logger.warn('retention.delete_failed', { error: error instanceof Error ? error.name : 'unknown' })
        }
      }
      if (count > 0) deps.logger.info('retention.deleted', { count, retentionDays })
      return count
    },
  }
}
