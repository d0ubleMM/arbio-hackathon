import type { EventEnvelope } from '@core/contracts'

export const MAX_GUEST_MEDIA_PER_CASE = 120
// Store at most the equivalent of twelve full-size recordings for one case.
export function withinGuestMediaBudget(events: readonly EventEnvelope[], bytes: number, maxUploadBytes: number): boolean {
  let count = 0, total = bytes
  for (const {payload} of events) {
    if (payload.type !== 'guest.media_received' || payload.origin !== 'guest') continue
    count++
    total += payload.bytes
  }
  return count < MAX_GUEST_MEDIA_PER_CASE && total <= maxUploadBytes * 12
}
