import type { CaseState, Clock, Logger, MediaId, MediaStore, TicketId, TicketState, WorldState } from '@core/contracts'

/**
 * Case photos, transcript media and ticket proof expire retentionDays after all associated cases were resolved.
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

/** Merged tickets retain their original reports. The surviving job can serve additional, still-open cases. */
function ticketCasesExpired(ticket: TicketState, world: WorldState, expired: ReadonlySet<CaseState['id']>): boolean {
  const seen = new Set<TicketId>()
  let current: TicketState | undefined = ticket
  while (current) {
    if (current.caseIds.length === 0 || !current.caseIds.every((id) => expired.has(id))) return false
    if (!current.mergedInto) return true
    if (seen.has(current.mergedInto)) return false
    seen.add(current.mergedInto)
    current = world.tickets[current.mergedInto]
  }
  return false
}

export function inactiveRetentionDays(value: string | undefined) {
  const days = Number(value || 0)
  if (!Number.isSafeInteger(days) || days < 0 || days > 36_500) throw Error('Invalid MEDIA_INACTIVE_RETENTION_DAYS')
  return days
}

export interface InactiveMediaPolicy {
  days: number
  lastEventAt(id: CaseState['id']): string | undefined
}

/** Expire abandoned agent/guest intake only. Staff work, unanswered questions and field visits retain their proof. */
export function idleMediaExpired(world: WorldState, c: CaseState, nowMs: number, idle?: InactiveMediaPolicy) {
  if (!idle?.days || !['open', 'waiting_guest'].includes(c.status) || c.owner?.kind !== 'agent') return false
  if (c.liveSession?.status === 'started' || c.wantsHuman ||
      c.ticketIds.some(id => world.tickets[id]?.status !== 'closed') ||
      c.questionIds.some(id => !['answered', 'withdrawn'].includes(world.questions[id]?.status ?? '')) ||
      c.compensation.some(item => ['proposed', 'approved', 'offered'].includes(item.status)) ||
      c.systemActions.some(item => item.status === 'requested') ||
      c.verifications.some(item => item.status === 'requested')) return false
  const last = Date.parse(idle.lastEventAt(c.id) ?? '')
  return Number.isFinite(last) && last <= nowMs - idle.days * DAY_MS
}

/** The media ids whose case was resolved at least retentionDays before now. Pure. */
export function mediaDueForDeletion(world: WorldState, nowMs: number, retentionDays: number, idle?: InactiveMediaPolicy): MediaId[] {
  const cutoff = nowMs - retentionDays * DAY_MS
  const due = new Set<MediaId>()
  const retained = new Set<MediaId>()
  const expired = new Set<CaseState['id']>()
  for (const c of Object.values(world.cases)) {
    const expiredCase = (retentionDays > 0 && c.status === 'resolved' && Date.parse(c.resolution.resolvedAt ?? '') <= cutoff) || idleMediaExpired(world,c,nowMs,idle)
    if (expiredCase) expired.add(c.id)
    const destination = expiredCase ? due : retained
    for (const id of caseMediaIds(c)) destination.add(id)
  }
  for (const ticket of Object.values(world.tickets)) {
    // Proof may concern several stays. Keep the shared attachment until the last one's retention period ends.
    const destination = ticketCasesExpired(ticket, world, expired) ? due : retained
    for (const report of ticket.reports) {
      for (const id of report.details.proofMediaIds ?? []) destination.add(id)
    }
  }
  return [...due].filter(id => !retained.has(id))
}

export interface RetentionSweep {
  /** Deletes the files that are due and not deleted yet; returns how many were deleted in this run. */
  run(world: WorldState): Promise<number>
}

export function createRetentionSweep(deps: { media: MediaStore; clock: Clock; logger: Logger; retentionDays: number; idle?: InactiveMediaPolicy; withWorld?: (work: (world: WorldState) => Promise<void>) => Promise<void> }): RetentionSweep {
  const retentionDays = Number.isFinite(deps.retentionDays) ? Math.floor(deps.retentionDays) : 0
  const deleted = new Set<MediaId>()
  return {
    async run(world) {
      // Switched off unless a period is configured: the consent text then promises no deletion either.
      if (retentionDays <= 0 && !deps.idle?.days) return 0
      let count = 0
      const dueFor = (state: WorldState) => mediaDueForDeletion(state, deps.clock.now().getTime(), retentionDays, deps.idle)
      const candidates = dueFor(world)
      let observedSeq = world.seq
      let stillDue = new Set(candidates)
      for (const id of candidates) {
        const removeIfDue = async (current: WorldState) => {
          if (current.seq !== observedSeq) {
            stillDue = new Set(dueFor(current))
            observedSeq = current.seq
          }
          if (deleted.has(id) || !stillDue.has(id)) return
          await deps.media.delete(id)
          deleted.add(id)
          count++
        }
        try {
          // Reopen and unlink share the engine writer, one file at a time.
          if (deps.withWorld) await deps.withWorld(removeIfDue)
          else await removeIfDue(world)
        } catch (error) {
          deps.logger.warn('retention.delete_failed', { error: error instanceof Error ? error.name : 'unknown' })
        }
      }
      if (count > 0) deps.logger.info('retention.deleted', { count, retentionDays })
      return count
    },
  }
}
