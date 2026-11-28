import type { Playbook } from '@core/contracts'
import { accessPlaybook } from './access'
import { arrivalInfoPlaybook } from './arrival-info'
import { cleanlinessPlaybook } from './cleanliness'
import { compensationClaimPlaybook } from './compensation-claim'
import { doubleBookingPlaybook } from './double-booking'
import { earlyCheckinPlaybook } from './early-checkin'
import { itemRequestPlaybook } from './item-request'
import { lateCheckoutPlaybook } from './late-checkout'
import { luggageStoragePlaybook } from './luggage-storage'
import { missingItemPlaybook } from './missing-item'
import { noisePlaybook } from './noise'
import { otherPlaybook } from './other'
import { parkingPlaybook } from './parking'
import { paymentPlaybook } from './payment'
import { petsPlaybook } from './pets'
import { stayExtensionPlaybook } from './stay-extension'

/** Part B of the seed playbooks: stay, access and money. One playbook per category. */
export const partBPlaybooks: Playbook[] = [
  accessPlaybook,
  arrivalInfoPlaybook,
  luggageStoragePlaybook,
  lateCheckoutPlaybook,
  earlyCheckinPlaybook,
  stayExtensionPlaybook,
  parkingPlaybook,
  itemRequestPlaybook,
  missingItemPlaybook,
  cleanlinessPlaybook,
  noisePlaybook,
  petsPlaybook,
  doubleBookingPlaybook,
  compensationClaimPlaybook,
  paymentPlaybook,
  otherPlaybook,
]

export {
  accessPlaybook,
  arrivalInfoPlaybook,
  cleanlinessPlaybook,
  compensationClaimPlaybook,
  doubleBookingPlaybook,
  earlyCheckinPlaybook,
  itemRequestPlaybook,
  lateCheckoutPlaybook,
  luggageStoragePlaybook,
  missingItemPlaybook,
  noisePlaybook,
  otherPlaybook,
  parkingPlaybook,
  paymentPlaybook,
  petsPlaybook,
  stayExtensionPlaybook,
}
export { STAY_FACTS } from './stay-facts'
export type { StayFactKey } from './stay-facts'
