import type { CaseId, MediaId } from '../../core/contracts/ids'
import type { MediaStore } from '../../core/contracts/ports'
import type { WorldState } from '../../core/contracts/state'
import { caseMediaIds, idleMediaExpired, type InactiveMediaPolicy } from '../engine/retention'
import type { PilotStore } from './store'

const day = 86_400_000
export const defaultMediaRetentionDays = 30

/** A communal proof belongs to every case in its original recording scope, including after later regrouping. */
function dueMedia(world: WorldState, reviews: ReturnType<PilotStore['repairs']['retentionScopes']>, now: number, days: number, idle?: InactiveMediaPolicy) {
  const due = new Set<MediaId>(), protectedIds = new Set<MediaId>()
  const expired = (id: CaseId) => {
    const c = world.cases[id]
    return !!c && ((days > 0 && c.status === 'resolved' && Date.parse(c.resolution.resolvedAt ?? '') <= now - days * day) || idleMediaExpired(world,c,now,idle))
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
export function createMediaRetention(store: PilotStore, media: MediaStore, days = defaultMediaRetentionDays, idleDays = 0) {
  if (!Number.isSafeInteger(days) || days < 0 || days > 36_500) throw Error('Invalid PILOT_MEDIA_RETENTION_DAYS')
  let running: Promise<void> | undefined
  async function sweep() {
    if (days || idleDays) {
      await store.transact(world => {
        const due = dueMedia(world, store.repairs.retentionScopes(), store.clock.now().getTime(), days,
          {days:idleDays, lastEventAt:id=>store.engine.eventsOfCase(id).at(-1)?.at})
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

/** Only the service-generated ID staged by this request may be discarded. A committed guest receipt
 * or repair upload wins even if its caller lost the reply. Failed disk removal stays in the retry queue. */
export async function discardStagedMedia(store: PilotStore, media: MediaStore, caseId: CaseId, id: MediaId) {
  let discard = false
  await store.transact(world => {
    if (store.repairs.isPrepared(id) || world.cases[caseId]?.media.some(item => item.mediaId === id)) return []
    store.repairs.retireMedia(id)
    discard = true
    return []
  })
  if (discard) {
    await media.delete(id)
    store.repairs.markUnlinked(id)
  }
}
