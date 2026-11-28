import type { CaseState, Directory, EffectState, SecretRef, WorldState } from '@core/contracts'

/** A receipt refers to a code. Resolving its value is a separate, authenticated HTTP operation. */
export function guestRelease(effect: EffectState, c: CaseState, directory: Directory, now: Date): SecretRef | undefined {
  const {content, to, relatesTo, channel} = effect.request
  if (channel !== 'web' || effect.status !== 'delivered' || effect.providerMessageId !== 'page:' + effect.id ||
      relatesTo.caseId !== c.id || to.kind !== 'guest' || to.reservationId !== c.reservationId || content.kind !== 'secret') return
  const stay = directory.getReservation(c.reservationId)
  if (!stay || stay.status === 'cancelled' || stay.unitId !== c.unitId || +now < Date.parse(stay.checkIn) - 48 * 3_600_000 ||
      +now >= Date.parse(stay.checkOut)) return
  const ref = content.secret
  if (ref.unitId !== stay.unitId || ref.reservationId !== stay.id) return
  if (content.template === 'wifi' ? ref.name !== 'wifi_password' : !['door_code', 'building_code', 'lockbox_code'].includes(ref.name)) return
  return ref
}

export function caseReleases(world: WorldState, c: CaseState, directory: Directory, now: Date) {
  const releases = new Map<SecretRef['name'], {id:string; name:SecretRef['name']}>()
  for (const effect of Object.values(world.effects)) {
    const ref = guestRelease(effect, c, directory, now)
    if (ref) releases.set(ref.name, {id:effect.id, name:ref.name})
  }
  return [...releases.values()]
}
