import type { CaseId, MediaId } from '../../core/contracts/ids'
import type { MediaStore } from '../../core/contracts/ports'
import type { WorldState } from '../../core/contracts/state'
import { caseMediaIds } from '../engine/retention'
import type { PilotStore } from './store'

const day = 86_400_000
export const defaultMediaRetentionDays = 30

/** A communal proof belongs to every case in its original recording scope, including after later regrouping. */
function dueMedia(world: WorldState, reviews: ReturnType<PilotStore['repairs']['retentionScopes']>, cutoff: number) {
  const due = new Set<MediaId>(), protectedIds = new Set<MediaId>()
  const expired = (id: CaseId) => {
    const c = world.cases[id]
    return c?.status === 'resolved' && Date.parse(c.resolution.resolvedAt ?? '') <= cutoff
  }
  for (const c of Object.values(world.cases)) {
    if (expired(c.id)) {
      for (const item of c.media) if (item.origin === 'guest') due.add(item.mediaId)
    } else {
      // A transcript can reference media owned by a different participating case.
      for (const id of caseMediaIds(c)) protectedIds.add(id)
    }
  }
  for (const review of reviews) {
    let audience: unknown = [review.caseId]
    if (review.groupKey) {
      try { audience = JSON.parse(review.groupKey) }
      catch { audience = undefined }
    }
    const eligible = Array.isArray(audience) && audience.includes(review.caseId) && audience.every(expired)
    const target = eligible ? due : protectedIds
    target.add(review.mediaId)
  }
  for (const id of protectedIds) due.delete(id)
  return due
}

/** Commit loss of access under the same writer lock as reopen/confirm, then unlink. Crashes resume at unlink. */
export function createMediaRetention(store: PilotStore, media: MediaStore, days = defaultMediaRetentionDays) {
  if (!Number.isSafeInteger(days) || days < 0 || days > 36_500) throw Error('Invalid PILOT_MEDIA_RETENTION_DAYS')
  let running: Promise<void> | undefined
  async function sweep() {
    if (days) {
      await store.transact(world => {
        const due = dueMedia(world, store.repairs.retentionScopes(), store.clock.now().getTime() - days * day)
        for (const id of due) store.repairs.retireMedia(id)
        return []
      })
    }
    let failed = false
    for (const id of store.repairs.unlinkedPending()) {
      try {
        await media.delete(id)
        store.repairs.markUnlinked(id)
      } catch { failed = true }
    }
    if (failed) throw Error('Media deletion will retry')
  }
  return () => running ??= sweep().finally(() => { running = undefined })
}
