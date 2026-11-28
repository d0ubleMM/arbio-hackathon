import type { IssueDetected, Reservation, Unit } from '@core/contracts'
import { activeReservationsOfUnit, allUnits, conversationOf, isInHouse, presentOrArriving } from './context'
import type { ScanContext } from './context'
import { PROACTIVE_THRESHOLDS as T } from './thresholds'
import { BROKEN_WORDS, mentionsAny, OBVIOUSLY_NEEDED, termsOf, UNUSABLE_STATUSES } from './vocabulary'

const STATUS_KEY = /^equipment\.([a-z0-9_]+)\.status$/

/** Equipment items of a unit that are on record as not usable, with their status. */
export function unusableEquipment(unit: Unit): { slug: string; status: string }[] {
  return Object.entries(unit.attributes).flatMap(([key, value]) => {
    const slug = STATUS_KEY.exec(key)?.[1]
    if (slug === undefined || typeof value !== 'string' || !UNUSABLE_STATUSES.includes(value)) return []
    return [{ slug, status: value }]
  })
}

/** Why the guest relies on the item: the conversation mentions it, or the stay makes it obvious. */
export function reliance(ctx: ScanContext, reservation: Reservation, slug: string): 'mentioned' | 'obvious' | undefined {
  const terms = termsOf(slug)
  if (conversationOf(ctx, reservation.id).some((message) => mentionsAny(message.text, terms))) return 'mentioned'
  return OBVIOUSLY_NEEDED[slug]?.(reservation) === true ? 'obvious' : undefined
}

/**
 * Whether the company told the guest the item is there: an automatic reply or a colleague names it without
 * saying it is broken (S05: "Yes, the apartment has a washing machine and a dryer in the bathroom").
 */
export function promisedToGuest(ctx: ScanContext, reservation: Reservation, slug: string): boolean {
  const terms = termsOf(slug)
  return conversationOf(ctx, reservation.id).some(
    (message) => message.from !== 'guest' && mentionsAny(message.text, terms) && !mentionsAny(message.text, BROKEN_WORDS),
  )
}

/**
 * equipment_out_of_order: an equipment item out_of_order, maintenance or not_available in a unit with a guest
 * in house or arriving within 7 days who relies on it (S05: the Kanalblick Loft's washing machine, out of
 * order since 20 November, while the arriving group asked for one and was told yes).
 */
export function detectEquipmentOutOfOrder(ctx: ScanContext): IssueDetected[] {
  return allUnits(ctx.directory).flatMap((unit) =>
    unusableEquipment(unit).flatMap(({ slug, status }) =>
      activeReservationsOfUnit(ctx, unit)
        .filter((reservation) => presentOrArriving(reservation, ctx.nowMs, T.equipmentArrivalDays * 24))
        .flatMap((reservation): IssueDetected[] => {
          const why = reliance(ctx, reservation, slug)
          if (why === undefined) return []
          const name = slug.replace(/_/g, ' ')
          return [
            {
              type: 'issue.detected',
              issueKey: `equipment_out_of_order:${unit.id}:${slug}:${reservation.id}`,
              kind: 'equipment_out_of_order',
              category: 'appliance',
              unitId: unit.id,
              buildingId: unit.buildingId,
              reservationIds: [reservation.id],
              priority: 'normal',
              summary: `The ${name} in ${unit.label} is on record as ${status.replace(/_/g, ' ')}, and a guest ${isInHouse(reservation, ctx.nowMs) ? 'staying there' : 'arriving soon'} relies on it (${why === 'mentioned' ? 'it is mentioned in the conversation' : 'the stay makes it obvious'}).`,
              evidence: [`equipment:${slug}`, `unit:${unit.id}`, `reservation:${reservation.id}`],
              ...(isInHouse(reservation, ctx.nowMs) ? {} : { actBy: reservation.checkIn }),
            },
          ]
        }),
    ),
  )
}
