import type { CaseState, HttpDeps, WorldState } from '@core/contracts'
import { isCrewReviewRoom } from '../../core/contracts/crew-evidence'
import type { ApprovedBeforeWorkPhoto } from '../engine/live-cleaning-reference'
import { crewVisitForGuestReview, listCrewVisitEvidence } from './visit-evidence'

/** Read the assigned visit's released before photo. A group job or multiple matching views needs human selection. */
export function guestReviewPhoto(deps: Pick<HttpDeps, 'engine' | 'directory' | 'clock'>, c: CaseState,
  area: 'kitchen' | 'bathroom' | 'bedding' | undefined, world: WorldState): ApprovedBeforeWorkPhoto | undefined {
  const candidates: ApprovedBeforeWorkPhoto[] = []
  const expectedRoom = area === 'bedding' ? 'bedroom' : area
  for (const id of c.ticketIds) {
    const job = world.tickets[id]
    if (!job || job.caseIds.length !== 1 || job.caseIds[0] !== c.id || !job.contractorId ||
        job.scope.level === 'building' || job.scope.unitId !== c.unitId || !['cleaning', 'maintenance'].includes(job.team)) continue
    const scope = crewVisitForGuestReview(deps, job.contractorId, id, c.id, world)
    if (!scope) continue
    for (const evidence of listCrewVisitEvidence(deps, scope)) {
      const room = evidence.guestReviewRoom
      if (!isCrewReviewRoom(room) || (expectedRoom && room !== expectedRoom) || evidence.phase !== 'before' || evidence.kind !== 'photo') continue
      candidates.push({ ...scope, unitId: c.unitId, room, subject: evidence.subject,
        mediaId: evidence.mediaId, mime: evidence.mime, sha256: evidence.sha256 })
      if (candidates.length > 1) return
    }
  }
  return candidates[0]
}
