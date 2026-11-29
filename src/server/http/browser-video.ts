import { createHash, randomUUID } from 'node:crypto'
import type { CaseId, GuestId, HttpDeps, ReservationId } from '@core/contracts'
import { liveCaseAccessible } from '@core/live-access'
import { handedToTeam } from '@core/visibility/shared'
import { guestVideoStart, type VideoTeamAudio } from '../whatsapp/guest-video'
import { openVideoInvites, type VideoInviteBinding } from '../whatsapp/video-invites'

type LookupGuest = (digest: string) => { reservationId: ReservationId; guestId: GuestId } | undefined

/** A browser camera invitation belongs to the same booking link and case that requested it. */
export function openBrowserVideo(deps: HttpDeps, path: string, lookup: LookupGuest, team?: VideoTeamAudio, now = Date.now) {
  const invites = openVideoInvites(path, deps.config.secrets.app, now, 'browser')
  function valid(binding: VideoInviteBinding) {
    const [digest, expiry] = binding.outboxRef.split('.')
    const guest = digest && lookup(digest)
    const cs = deps.engine.world().cases[binding.caseId]
    const stay = deps.directory.getReservation(binding.reservationId)
    return !!cs && !!guest && now() < Number(expiry) && guest.reservationId === binding.reservationId &&
      guest.guestId === binding.guestId && stay?.guestId === binding.guestId &&
      cs.reservationId === binding.reservationId && cs.unitId === binding.unitId &&
      liveCaseAccessible(cs, deps.directory, deps.clock.now())
  }
  return {
    app: guestVideoStart(deps, invites, valid, team, '/api/guest-video/browser', binding => {
      const cs = deps.engine.world().cases[binding.caseId]
      return !!cs && !handedToTeam(cs)
    }),
    issue(token: string, caseId: CaseId) {
      const grant = deps.tokens.verifyGuestToken(token)
      const cs = deps.engine.world().cases[caseId]
      if (!grant || !cs || handedToTeam(cs) || cs.reservationId !== grant.reservationId ||
          !liveCaseAccessible(cs, deps.directory, deps.clock.now())) return
      const digest = createHash('sha256').update(token).digest('hex')
      const guest = lookup(digest)
      const stay = deps.directory.getReservation(grant.reservationId)
      if (!stay || guest?.reservationId !== stay.id || guest.guestId !== stay.guestId) return
      const invite = invites.issue({ caseId, reservationId: grant.reservationId, guestId: stay.guestId,
        unitId: cs.unitId, guestLinkHash: digest, outboxRef: [digest, Date.parse(grant.expiresAt), randomUUID()].join('.') })
      if (!invite) return
      const lang = cs.language.startsWith('de') ? 'de' : 'en'
      return { step: 'browser' as const, url: '/live/?lang=' + lang + '&source=browser#invite=' + invite }
    },
    close: invites.close,
  }
}
