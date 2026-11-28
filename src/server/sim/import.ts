import { randomBytes } from 'node:crypto'
import { asId } from '@core/contracts'
import type { CaseHistoryImported, CaseId, CaseOpened, HistoryMessage, NewEvent, Reservation, SimDeps } from '@core/contracts'

const HOUR_MS = 3_600_000
const RECENT_GUEST_MS = 72 * HOUR_MS
const ARRIVAL_WINDOW_MS = 7 * 24 * HOUR_MS

/**
 * Whether a reservation's conversation is still open at the snapshot and is taken over:
 * - the guest is in house or arrives within 7 days, and the guest wrote in the last 72 hours or the
 *   conversation ends with the guest;
 * - after the stay, only if the guest wrote again after check-out in the last 72 hours (S12: a promised
 *   compensation that never came).
 */
export function shouldImport(reservation: Reservation, history: readonly HistoryMessage[], snapshotMs: number): boolean {
  if (reservation.status === 'cancelled' || history.length === 0) return false
  const guestTimes = history.filter((message) => message.from === 'guest').map((message) => Date.parse(message.at))
  const lastGuest = guestTimes.length === 0 ? undefined : Math.max(...guestTimes)
  const recentGuest = lastGuest !== undefined && lastGuest <= snapshotMs && snapshotMs - lastGuest <= RECENT_GUEST_MS
  const checkIn = Date.parse(reservation.checkIn)
  const checkOut = Date.parse(reservation.checkOut)
  const inHouse = reservation.status === 'in_house' || (checkIn <= snapshotMs && snapshotMs < checkOut)
  const arriving = checkIn > snapshotMs && checkIn - snapshotMs <= ARRIVAL_WINDOW_MS
  if (inHouse || arriving) return recentGuest || history.at(-1)?.from === 'guest'
  return checkOut <= snapshotMs && recentGuest && lastGuest !== undefined && lastGuest > checkOut
}

function toImported(history: readonly HistoryMessage[]): CaseHistoryImported['messages'] {
  return history.map((message) => {
    const imported: CaseHistoryImported['messages'][number] = { at: message.at, from: message.from, text: message.text, attachments: [...message.attachments] }
    if (message.sentBy !== undefined) imported.sentBy = message.sentBy
    return imported
  })
}

const IMPORT_ACTOR = { kind: 'agent', component: 'import' } as const

/** Same shape as the engine's ids (kind prefix plus 16 random bytes). */
function newCaseId(): CaseId {
  return asId<CaseId>(`case_${randomBytes(16).toString('base64url')}`)
}

/**
 * Takes over the open conversations at the snapshot: one case (channel channel_manager, source import) with
 * its history for every reservation that qualifies and has no imported case yet, then one tick so that the
 * proactive scan runs. All imported cases go in as one batch, so that the proactive scan sees every
 * conversation at once: an issue of a reservation whose conversation is still being classified waits for
 * that classification and joins the case when the topic matches (S12: one case for Owen, not two), and a
 * proactive case opened for another reservation never stops its own conversation from being taken over
 * (S02, S05, S08, S09). Idempotent.
 */
export async function importSnapshot(deps: SimDeps): Promise<{ casesOpened: number; issuesDetected: number }> {
  const { engine, directory } = deps
  const snapshotMs = Date.parse(directory.snapshotAt())
  const issuesBefore = new Set(Object.keys(engine.world().issues))
  const events: NewEvent[] = []
  let casesOpened = 0
  for (const reservation of directory.listReservations()) {
    const history = directory.conversationHistory(reservation.id)
    if (!shouldImport(reservation, history, snapshotMs)) continue
    const existing = deps.core.state.casesOfReservation(engine.world(), reservation.id)
    if (existing.some((caseState) => caseState.source === 'import')) continue
    const unit = directory.getUnit(reservation.unitId)
    if (unit === undefined) continue
    const caseId = newCaseId()
    const opened: CaseOpened = {
      type: 'case.opened',
      caseId,
      reservationId: reservation.id,
      guestId: reservation.guestId,
      unitId: unit.id,
      buildingId: unit.buildingId,
      channel: 'channel_manager',
      language: directory.getGuest(reservation.guestId)?.language ?? 'en',
      source: 'import',
    }
    const imported: CaseHistoryImported = { type: 'case.history_imported', caseId, messages: toImported(history), source: 'channel_manager' }
    events.push({ actor: IMPORT_ACTOR, payload: opened }, { actor: IMPORT_ACTOR, payload: imported })
    casesOpened += 1
  }
  if (events.length > 0) await engine.submit(events)
  await engine.tick()
  const issuesDetected = Object.keys(engine.world().issues).filter((key) => !issuesBefore.has(key)).length
  deps.logger.info('sim: snapshot imported', { casesOpened, issuesDetected })
  return { casesOpened, issuesDetected }
}
