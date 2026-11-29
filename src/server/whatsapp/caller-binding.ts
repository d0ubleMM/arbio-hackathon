import type { CaseId, HttpDeps } from '@core/contracts'
import { guestOwnsCase } from '@core/guest-access'
import type { WhatsAppStore } from './store'

/** Only the chat on this transport may supply the AI with its current guest case. */
export function incomingGuestCase(deps: HttpDeps, db: WhatsAppStore, phone: string) {
  const peer = db.peer(phone)
  if (!peer) return
  const stay = deps.directory.getReservation(peer.stay)
  if (
    !stay ||
    stay.guestId !== peer.guest ||
    !['upcoming', 'in_house'].includes(stay.status) ||
    !(Date.parse(stay.checkOut) > +deps.clock.now())
  )
    return
  const matches = Object.values(deps.engine.world().cases).filter(
    (c) =>
      c.channel === 'whatsapp' &&
      c.status !== 'resolved' &&
      guestOwnsCase(c, stay) &&
      c.unitId === stay.unitId &&
      db.destination(c.id, Number.MAX_SAFE_INTEGER)?.phone === phone,
  )
  return matches.length === 1 ? matches[0] : undefined
}

export function guestSender(
  deps: HttpDeps,
  db: WhatsAppStore,
  id: CaseId,
  valid: (id: Parameters<WhatsAppStore['invite']>[0], guest: string) => boolean,
) {
  const p = db.destination(id, Number.MAX_SAFE_INTEGER)
  return p &&
    valid(p.stay, p.guest) &&
    guestOwnsCase(deps.engine.world().cases[id], deps.directory.getReservation(p.stay))
    ? p.phone
    : undefined
}
