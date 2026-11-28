import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { CaseId, ContractorId, MessageId, Scope, StaffId, TicketCreated, TicketId } from '@core/contracts'
import { Harness, S01, S05, S06, S09, fact, messagesOf, openCase, win } from './test-support'

const ANNA = asId<CaseId>('case_s01')
const BOILER = asId<TicketId>('ticket_boiler')
const KOWALCZYK = asId<ContractorId>('ctr-kowalczyk')

function ticket(input: {
  ticketId: TicketId
  caseIds: CaseId[]
  scope: Scope
  playbookId: string
  workRuleId: string
  guestLabel: string
  needsAccess?: boolean
  priority?: TicketCreated['priority']
}): TicketCreated {
  return {
    type: 'ticket.created',
    ticketId: input.ticketId,
    caseIds: input.caseIds,
    scope: input.scope,
    team: 'maintenance',
    category: input.playbookId,
    title: 'internal title',
    guestLabel: input.guestLabel,
    priority: input.priority ?? 'emergency',
    needsAccess: input.needsAccess ?? true,
    brief: { problem: [], tried: [], equipment: [], missingEquipment: [], evidence: [], access: { mode: 'unknown' }, likelyParts: [] },
    derivedFrom: { playbookId: input.playbookId, playbookVersion: 1, workRuleId: input.workRuleId },
    dedupeKey: `${input.scope.level}|${input.workRuleId}`,
  }
}

/** S01 at 10:00: the boiler ticket for Loft 31 exists and went to the technician. */
function s01WithTicket(): Harness {
  return new Harness().given(
    ...openCase({ caseId: ANNA, ...S01, language: 'en', playbookId: 'heating' }, [fact('heating.status', 'all_cold')]),
    ticket({
      ticketId: BOILER,
      caseIds: [ANNA],
      scope: { level: 'unit', unitId: S01.unitId, buildingId: S01.buildingId },
      playbookId: 'heating',
      workRuleId: 'repair_boiler_urgent',
      guestLabel: 'Wir schicken vorrangig einen Heizungstechniker',
    }),
    { type: 'ticket.dispatched', ticketId: BOILER, contractorId: KOWALCZYK, channelMessageId: 'wa-1' },
  )
}

const TODAY_16_18 = win('2026-11-28T15:00:00.000Z', '2026-11-28T17:00:00.000Z')
const MONDAY_8_10 = win('2026-11-30T07:00:00.000Z', '2026-11-30T09:00:00.000Z')

describe('ticket status messages', () => {
  it('S01: a scheduled visit tells the guest when someone comes, in her language, once', () => {
    const h = s01WithTicket()
    const produced = h.submit({ type: 'ticket.scheduled', ticketId: BOILER, window: TODAY_16_18, source: 'contractor' })
    expect(messagesOf(produced)).toMatchObject([
      {
        caseId: ANNA,
        kind: 'status',
        text: 'We send a heating technician as a priority. Someone will come today between 16:00 and 18:00. If that time does not suit you, just tell me.',
        relatesTo: { ticketId: BOILER },
      },
    ])
    // The same window again (accepted after scheduled): nothing new to say.
    expect(h.submit({ type: 'ticket.accepted', ticketId: BOILER, contractorId: KOWALCZYK })).toEqual([])
    expect(h.submit({ type: 'ticket.scheduled', ticketId: BOILER, window: TODAY_16_18, source: 'contractor' })).toEqual([])
  })

  it('S01: an acceptance without a window says nothing; the system holds no time yet', () => {
    expect(s01WithTicket().submit({ type: 'ticket.accepted', ticketId: BOILER, contractorId: KOWALCZYK })).toEqual([])
  })

  it('S01: a part on order with a follow-up visit names that visit', () => {
    const h = s01WithTicket().given({ type: 'ticket.scheduled', ticketId: BOILER, window: TODAY_16_18, source: 'contractor' })
    h.at('2026-11-28T15:45:00.000Z')
    const produced = h.submit({
      type: 'ticket.work_reported',
      ticketId: BOILER,
      contractorId: KOWALCZYK,
      outcome: 'needs_part',
      details: { partNeeded: 'ignition electrode', followUpWindow: MONDAY_8_10, costEstimate: { amountMinor: 18000, currency: 'EUR' } },
      sourceMessageId: asId<MessageId>('wa-2'),
      confidence: 0.9,
    })
    const [message] = messagesOf(produced)
    expect(message?.text).toBe(
      'We send a heating technician as a priority. The visit showed that a part is needed. The next visit is on Monday 30 November between 08:00 and 10:00.',
    )
    // Technicians never promise money or names to guests.
    expect(message?.text).not.toMatch(/180|EUR|€|Kowalczyk|electrode/)
  })

  it('S01: without a new window the guest hears by when she gets the time', () => {
    const h = s01WithTicket().given({ type: 'ticket.scheduled', ticketId: BOILER, window: TODAY_16_18, source: 'contractor' })
    h.at('2026-11-28T15:45:00.000Z')
    const [partial] = messagesOf(
      h.submit({ type: 'ticket.work_reported', ticketId: BOILER, contractorId: KOWALCZYK, outcome: 'partial', details: {}, sourceMessageId: asId<MessageId>('wa-3'), confidence: 0.8 }),
    )
    // 16:45 in Berlin, emergency ticket: within 30 minutes.
    expect(partial?.text).toMatch(/second visit is needed\. I will tell you its time by 17:15 at the latest\.$/)

    const [noAccess] = messagesOf(
      h.submit({ type: 'ticket.work_reported', ticketId: BOILER, contractorId: KOWALCZYK, outcome: 'no_access', details: {}, sourceMessageId: asId<MessageId>('wa-4'), confidence: 0.8 }),
    )
    expect(noAccess?.text).toMatch(/nobody could get into the apartment\. We are arranging a new time/)
  })

  it('S01: done and wrong-team reports are left to the resolution check and the reconciler', () => {
    const h = s01WithTicket()
    for (const outcome of ['done', 'wrong_team', 'not_done'] as const) {
      expect(h.submit({ type: 'ticket.work_reported', ticketId: BOILER, contractorId: KOWALCZYK, outcome, details: {}, sourceMessageId: asId<MessageId>(`wa-${outcome}`), confidence: 0.9 })).toEqual([])
    }
  })

  it('S01: a failed dispatch says we arrange someone else and by when, without the reason or a name', () => {
    const produced = s01WithTicket().submit({ type: 'ticket.dispatch_failed', ticketId: BOILER, contractorId: KOWALCZYK, reason: 'whatsapp_undeliverable' })
    const text = messagesOf(produced)[0]?.text ?? ''
    expect(text).toMatch(/we are arranging someone else\. I will tell you by 10:30 at the latest when someone can come\.$/)
    expect(text).not.toMatch(/whatsapp|Kowalczyk/i)
  })

  it('S01: a case a colleague has taken over gets no automatic status', () => {
    const h = s01WithTicket().given({ type: 'case.taken_over', caseId: ANNA, staffId: asId<StaffId>('80204b2637f39f058f9823c3') })
    expect(h.submit({ type: 'ticket.scheduled', ticketId: BOILER, window: TODAY_16_18, source: 'staff' })).toEqual([])
  })

  it('S06: the Berger family in Hofgarten Top 7 hears it in German', () => {
    const EMMA = asId<CaseId>('case_s06_berger')
    const DETECTOR = asId<TicketId>('ticket_detector')
    const h = new Harness().given(
      ...openCase({ caseId: EMMA, reservationId: S06.earlyReservationId, unitId: S06.unitId, buildingId: S06.buildingId, language: 'de', playbookId: 'smoke_detector' }),
      ticket({
        ticketId: DETECTOR,
        caseIds: [EMMA],
        scope: { level: 'unit', unitId: S06.unitId, buildingId: S06.buildingId },
        playbookId: 'unknown_playbook',
        workRuleId: 'unknown_rule',
        guestLabel: 'Wir tauschen den Rauchmelder im Kinderzimmer',
      }),
    )
    const [message] = messagesOf(h.submit({ type: 'ticket.scheduled', ticketId: DETECTOR, window: win('2026-11-28T12:00:00.000Z', '2026-11-28T13:00:00.000Z'), source: 'staff' }))
    expect(message?.text).toBe(
      'Wir tauschen den Rauchmelder im Kinderzimmer. Jemand kommt heute zwischen 13:00 und 14:00 Uhr. Wenn die Zeit für Sie nicht passt, sagen Sie mir einfach Bescheid.',
    )
  })

  it('S09: merged into one building ticket, each flat hears once that one team handles all of them', () => {
    const OLIVER = asId<CaseId>('case_s09_12')
    const LOFT = asId<CaseId>('case_s09_loft')
    const T12 = asId<TicketId>('ticket_wifi_12')
    const TLOFT = asId<TicketId>('ticket_wifi_loft')
    const h = new Harness().given(
      ...openCase({ caseId: OLIVER, ...S09, language: 'en', playbookId: 'wifi' }),
      ...openCase({ caseId: LOFT, ...S05, language: 'de', playbookId: 'wifi' }),
      ticket({ ticketId: T12, caseIds: [OLIVER], scope: { level: 'unit', unitId: S09.unitId, buildingId: S09.buildingId }, playbookId: 'wifi', workRuleId: 'repair_wifi', guestLabel: 'x', priority: 'normal' }),
      ticket({ ticketId: TLOFT, caseIds: [LOFT], scope: { level: 'unit', unitId: S05.unitId, buildingId: S05.buildingId }, playbookId: 'wifi', workRuleId: 'repair_wifi', guestLabel: 'x', priority: 'normal' }),
    )
    const produced = h.submit({ type: 'ticket.merged', survivorTicketId: T12, mergedTicketIds: [TLOFT], scope: { level: 'building', buildingId: S09.buildingId }, reason: 'same outage' })
    const messages = messagesOf(produced)
    expect(messages.map((m) => m.caseId).sort()).toEqual([LOFT, OLIVER].sort())
    expect(messages.find((m) => m.caseId === OLIVER)?.text).toMatch(/^We have the internet connection repaired\. Several apartments in the building are affected/)
    expect(messages.find((m) => m.caseId === LOFT)?.text).toMatch(/^Wir lassen die Internetverbindung reparieren\. Mehrere Wohnungen im Haus sind betroffen/)
    expect(h.submit({ type: 'ticket.merged', survivorTicketId: T12, mergedTicketIds: [TLOFT], scope: { level: 'building', buildingId: S09.buildingId }, reason: 'again' })).toEqual([])
  })

  it('S01: merging two tickets of the same flat is no news for the guest', () => {
    const SECOND = asId<TicketId>('ticket_boiler_2')
    const h = s01WithTicket().given(
      ticket({ ticketId: SECOND, caseIds: [ANNA], scope: { level: 'unit', unitId: S01.unitId, buildingId: S01.buildingId }, playbookId: 'heating', workRuleId: 'repair_boiler', guestLabel: 'x' }),
    )
    expect(h.submit({ type: 'ticket.merged', survivorTicketId: BOILER, mergedTicketIds: [SECOND], scope: { level: 'unit', unitId: S01.unitId, buildingId: S01.buildingId }, reason: 'dup' })).toEqual([])
  })
})
