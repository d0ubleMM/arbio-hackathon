import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type {
  CaseId,
  ContractorId,
  CraftsmanBrief,
  MessageId,
  NewEvent,
  QuestionId,
  ReservationId,
  TicketId,
  UnitId,
  BuildingId,
} from '@core/contracts'
import { seedReference } from '@data/seed'
import { importSnapshot } from './import'
import { buildObservation, ticketKind } from './observe'
import { createSimTestRig, type SimTestRig } from './test-support'

const KOWALCZYK = asId<ContractorId>('b70fe5232d0d2703da973a5d')
const brief: CraftsmanBrief = { problem: ['Boiler shows F.28'], tried: [], equipment: [], missingEquipment: [], evidence: [], access: { mode: 'unknown' }, likelyParts: [] }

function caseOf(rig: SimTestRig, reservationId: string): CaseId {
  const [c] = rig.deps.core.state.casesOfReservation(rig.engine.world(), asId<ReservationId>(reservationId))
  if (c === undefined) throw new Error(`no case for ${reservationId}`)
  return c.id
}

const system = { kind: 'system', component: 'test' } as const

function ticketEvents(caseId: CaseId): NewEvent[] {
  const ticketId = asId<TicketId>('tkt-1')
  return [
    {
      actor: system,
      payload: {
        type: 'ticket.created',
        ticketId,
        caseIds: [caseId],
        scope: { level: 'unit', unitId: asId<UnitId>('unt-a80ad179fd0b'), buildingId: asId<BuildingId>('bld-650cdd7b0c00') },
        team: 'maintenance',
        skill: 'heating',
        category: 'heating',
        title: 'Repair the gas boiler (F.28), Lindenhof Loft 31',
        guestLabel: 'Heating repair',
        priority: 'high',
        needsAccess: true,
        brief,
        derivedFrom: { playbookId: 'heating', playbookVersion: 1, workRuleId: 'repair_boiler' },
        dedupeKey: 'unit:unt-a80ad179fd0b|heating|repair_boiler',
      },
    },
    { actor: system, payload: { type: 'ticket.dispatched', ticketId, contractorId: KOWALCZYK, channelMessageId: 'mock-msg-000001' } },
    { actor: system, payload: { type: 'ticket.updated', ticketId, changes: { priority: 'emergency' }, reason: 'A toddler is in a cold flat' } },
  ]
}

function questionEvents(s01: CaseId, s03: CaseId): NewEvent[] {
  const base = { team: 'local_ops', urgency: 'now', why: 'The guest is waiting.', subject: { kind: 'free' }, scopeHint: { level: 'global' } } as const
  return [
    {
      actor: system,
      payload: { ...base, type: 'question.asked', questionId: asId<QuestionId>('q-1'), caseIds: [s01], kind: 'exception', text: 'Please call Haustechnik Kowalczyk: can he come today?', bundleKey: 'b1' },
    },
    {
      actor: system,
      payload: { ...base, type: 'question.asked', questionId: asId<QuestionId>('q-2'), caseIds: [s03], kind: 'ownership', text: 'Please tell the owner about the mould in Garden Flat 02.', bundleKey: 'b2' },
    },
  ]
}

function offerEvents(s12: CaseId): NewEvent[] {
  return [
    {
      actor: { kind: 'agent', component: 'decision' },
      payload: { type: 'agent.message_sent', caseId: s12, messageId: asId<MessageId>('msg-offer'), kind: 'offer', text: 'Sorry for the long wait. We can offer you 146.33 EUR.' },
    },
    { actor: { kind: 'agent', component: 'decision' }, payload: { type: 'compensation.offered', caseId: s12, ruleId: 'cold_night', amount: { amountMinor: 14633, currency: 'EUR' } } },
  ]
}

async function observedRig(): Promise<SimTestRig> {
  const rig = createSimTestRig()
  await importSnapshot(rig.deps)
  const s01 = caseOf(rig, 'rsv-3eeb36b503f1')
  rig.engine.append([...ticketEvents(s01), ...questionEvents(s01, caseOf(rig, 'rsv-02979f46a940')), ...offerEvents(caseOf(rig, 'rsv-4008fed7aa7f'))])
  const kowalczyk = rig.directory.getContractor(KOWALCZYK)
  rig.outbox.push({
    at: '2026-11-28T09:05:00.000Z',
    to: kowalczyk?.contact.addressE164 ?? '',
    kind: 'interactive',
    text: 'Neuer Auftrag Lindenhof Loft 31. Türcode 4471#, Rückfragen an +49 30 1234 5678.',
    quickReplies: ['accept'],
  })
  rig.outbox.push({ at: '2026-11-28T09:06:00.000Z', to: '+447700900890', kind: 'text', text: 'Guest message', quickReplies: [] })
  return rig
}

describe('observe', () => {
  it('names the situation of each case', async () => {
    const rig = await observedRig()
    const observation = buildObservation({ deps: rig.deps, situations: rig.situations })
    const s01 = observation.cases.find((c) => c.reservationResourceId === 'rsv-3eeb36b503f1')
    expect(s01).toMatchObject({ situationId: 'S01', unitResourceId: 'unt-a80ad179fd0b', handledBy: 'assistant', status: 'waiting_staff' })
    expect(s01?.headline).toContain('Lindenhof Loft 31')
    expect(observation.cases.find((c) => c.reservationResourceId === 'rsv-4008fed7aa7f')?.situationId).toBe('S12')
    expect(observation.now).toBe('2026-11-28T09:00:00.000Z')
  })

  it('shows tickets with kind, assignee and the reason of the last change', async () => {
    const rig = await observedRig()
    const [ticket] = buildObservation({ deps: rig.deps, situations: rig.situations }).tickets
    expect(ticket).toMatchObject({
      ticketId: 'tkt-1',
      kind: 'repair',
      team: 'maintenance',
      scopeLevel: 'unit',
      priority: 'emergency',
      status: 'dispatched',
      assignee: 'Haustechnik Kowalczyk',
      lastChange: { reason: 'A toddler is in a cold flat' },
    })
  })

  it('lists contacted parties from the outbox and from requests to call or write', async () => {
    const rig = await observedRig()
    const { contacted } = buildObservation({ deps: rig.deps, situations: rig.situations })
    const byWhatsapp = contacted.filter((c) => c.channel === 'whatsapp')
    expect(byWhatsapp).toHaveLength(1)
    expect(byWhatsapp[0]).toMatchObject({ party: 'Haustechnik Kowalczyk', partyRole: 'technician', partyId: 'b70fe5232d0d2703da973a5d', ticketId: 'tkt-1' })
    expect(contacted.find((c) => c.channel === 'phone')).toMatchObject({ party: 'Haustechnik Kowalczyk', partyRole: 'technician' })
    expect(contacted.find((c) => c.partyRole === 'owner')).toMatchObject({ party: 'Lindenhof Grundbesitz GmbH', partyId: '7744564f62565b04b93a2314', channel: 'email' })
    expect(contacted.some((c) => c.party === 'guest' || c.text === 'Guest message')).toBe(false)
  })

  it('counts waiting guests per question and reads offers in percent and euros', async () => {
    const rig = await observedRig()
    const observation = buildObservation({ deps: rig.deps, situations: rig.situations })
    expect(observation.questions.map((q) => [q.questionId, q.waitingGuests, q.status])).toEqual([
      ['q-1', 1, 'open'],
      ['q-2', 1, 'open'],
    ])
    expect(observation.guestMessages.find((m) => m.messageId === 'msg-offer')).toMatchObject({ from: 'assistant', reservationResourceId: 'rsv-4008fed7aa7f', offer: { percent: 25, amountEur: 146.33 } })
    expect(observation.guestMessages.some((m) => m.from === 'guest' && m.reservationResourceId === 'rsv-3eeb36b503f1')).toBe(true)
  })

  it('contains no codes, secrets, phone numbers or e-mail addresses', async () => {
    const rig = await observedRig()
    const json = JSON.stringify(buildObservation({ deps: rig.deps, situations: rig.situations }))
    expect(json).not.toContain('4471')
    expect(json).not.toMatch(/\+\d{6,}/)
    for (const secret of seedReference.secrets) {
      if (secret.value.length >= 4) expect(json, secret.name).not.toContain(secret.value)
    }
    for (const guest of seedReference.guests) {
      if (guest.phoneE164 !== undefined) expect(json).not.toContain(guest.phoneE164)
      if (guest.email !== undefined) expect(json).not.toContain(guest.email)
    }
    for (const contractor of seedReference.contractors) {
      if (contractor.contact.addressE164 !== '') expect(json).not.toContain(contractor.contact.addressE164)
    }
  })
})

describe('ticketKind', () => {
  const base = { team: 'maintenance', category: 'heating', derivedFrom: { playbookId: 'p', playbookVersion: 1, workRuleId: 'r' } } as const
  it('reads the kind from skill, category and team', () => {
    expect(ticketKind(base)).toBe('repair')
    expect(ticketKind({ ...base, team: 'cleaning', category: 'cleanliness' })).toBe('cleaning')
    expect(ticketKind({ ...base, team: 'central_ops', category: 'double_booking' })).toBe('relocation')
    expect(ticketKind({ ...base, team: 'local_ops', category: 'heating', skill: 'relocation' })).toBe('relocation')
    expect(ticketKind({ ...base, category: 'pests' })).toBe('pest_control')
    expect(ticketKind({ ...base, team: 'local_ops', category: 'access', skill: 'smart_lock' })).toBe('access')
    expect(ticketKind({ ...base, team: 'local_ops', category: 'item_request', skill: 'supplies' })).toBe('item_delivery')
    expect(ticketKind({ ...base, team: 'guest_experience', category: 'compensation_claim' })).toBe('compensation')
    expect(ticketKind({ ...base, team: 'guest_comms', category: 'arrival_info' })).toBe('information')
  })
})
