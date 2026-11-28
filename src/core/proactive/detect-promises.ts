import type { IssueDetected, Reservation } from '@core/contracts'
import { conversationOf } from './context'
import type { ConversationMessage, ScanContext } from './context'
import { HOUR_MS, PROACTIVE_THRESHOLDS as T } from './thresholds'
import { ms } from './time'
import { CONTACT_PROMISES, mentionsAny } from './vocabulary'

/** A message that keeps the conversation going from our side: a colleague, or the agent saying more than "wait". */
function answersGuest(message: ConversationMessage): boolean {
  if (message.from === 'staff') return true
  return message.from === 'agent' && message.kind !== 'holding'
}

/** The last staff message of the conversation, if it promises a contact and nobody from us wrote since. */
export function unkeptPromise(ctx: ScanContext, reservation: Reservation): ConversationMessage | undefined {
  const ours = conversationOf(ctx, reservation.id).filter(answersGuest)
  const last = ours.at(-1)
  if (last === undefined || last.from !== 'staff' || !mentionsAny(last.text, CONTACT_PROMISES)) return undefined
  return ctx.nowMs - ms(last.at) > T.promiseOverdueHours * HOUR_MS ? last : undefined
}

/**
 * promise_unkept: a colleague promised contact or compensation more than 48 hours ago and nobody from us wrote
 * since (S12: on 12 November Owen was told Guest Experience would get in touch about a gesture; nobody did).
 */
export function detectUnkeptPromises(ctx: ScanContext): IssueDetected[] {
  return ctx.directory.listReservations().flatMap((reservation): IssueDetected[] => {
    if (reservation.status === 'cancelled') return []
    const promise = unkeptPromise(ctx, reservation)
    const unit = ctx.directory.getUnit(reservation.unitId)
    if (promise === undefined || unit === undefined) return []
    const days = Math.floor((ctx.nowMs - ms(promise.at)) / (24 * HOUR_MS))
    return [
      {
        type: 'issue.detected',
        issueKey: `promise_unkept:${reservation.id}:${promise.at}`,
        kind: 'promise_unkept',
        category: 'compensation_claim',
        unitId: unit.id,
        buildingId: unit.buildingId,
        reservationIds: [reservation.id],
        priority: 'high',
        summary: `A colleague promised on ${promise.at.slice(0, 10)} to get back to the guest of ${unit.label}; nobody from us has written since (${days} days).`,
        evidence: [`reservation:${reservation.id}`, `message:${promise.at}`],
      },
    ]
  })
}
