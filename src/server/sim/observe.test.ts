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
import { asksForCall, buildObservation, ticketKind } from './observe'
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

// ---------------------------------------------------------------------------------------------------
// Requests to call an outside party (S04#3: "If someone calls the building management")
// ---------------------------------------------------------------------------------------------------

/** Balcony 21 (S04): heating and hot water come from the building's central system. */
const S04 = { reservation: 'rsv-03585cf0370c', unit: asId<UnitId>('unt-6afae923ccc8') }
const BUILDING_TICKET = asId<TicketId>('tkt-building')

function buildingTicket(rig: SimTestRig, caseId: CaseId): NewEvent {
  const unit = rig.directory.getUnit(S04.unit)
  if (unit === undefined) throw new Error('no unit for S04')
  return {
    actor: system,
    payload: {
      type: 'ticket.created',
      ticketId: BUILDING_TICKET,
      caseIds: [caseId],
      scope: { level: 'building', buildingId: unit.buildingId },
      team: 'local_ops',
      skill: 'building_management',
      category: 'heating',
      title: 'Central heating and hot water are out',
      guestLabel: 'We are in contact with the building management',
      priority: 'high',
      needsAccess: false,
      brief,
      derivedFrom: { playbookId: 'heating', playbookVersion: 1, workRuleId: 'building_system' },
      dedupeKey: `building:${unit.buildingId}|heating|building_system`,
    },
  }
}

function exceptionQuestion(caseId: CaseId, text: string, ticketId?: TicketId): NewEvent {
  return {
    actor: system,
    payload: {
      type: 'question.asked',
      questionId: asId<QuestionId>('q-call'),
      caseIds: [caseId],
      ...(ticketId === undefined ? {} : { ticketId }),
      kind: 'exception',
      subject: { kind: 'free' },
      team: 'guest_comms',
      urgency: 'now',
      text,
      why: 'Only the building management can repair the building\u2019s own systems.',
      bundleKey: 'b-call',
      scopeHint: { level: 'global' },
    },
  }
}

async function contactsAfter(events: (rig: SimTestRig, caseId: CaseId) => NewEvent[]): Promise<{ rig: SimTestRig; caseId: CaseId; contacted: ReturnType<typeof buildObservation>['contacted'] }> {
  const rig = createSimTestRig()
  await importSnapshot(rig.deps)
  const caseId = caseOf(rig, S04.reservation)
  rig.engine.append(events(rig, caseId))
  return { rig, caseId, contacted: buildObservation({ deps: rig.deps, situations: rig.situations }).contacted }
}

const BRANDL = { party: 'Petra Brandl', partyRole: 'building_management', channel: 'phone' } as const

describe('observe: requests to call an outside party', () => {
  // The reconciler's own sentences (src/core/reconciler/texts.ts, qBuildingText) with their placeholders filled.
  const reconcilerDe = 'Bitte rufen Sie den Notdienst der Hausverwaltung (Petra Brandl) wegen \u201eZentralheizung und Warmwasser ausgefallen\u201c in Lindenhof Balcony 21 an und notieren Sie die Antwort hier.'
  const reconcilerEn = 'Please call the building management\u2019s emergency line (Petra Brandl) about "Central heating and hot water are out" in Lindenhof Balcony 21 and note the answer here.'

  it.each([
    ['German', reconcilerDe],
    ['English', reconcilerEn],
  ])('S04: the question about the building management ticket is a call to the building management (%s)', async (_language, text) => {
    const { rig, caseId, contacted } = await contactsAfter((r, c) => [buildingTicket(r, c), exceptionQuestion(c, text, BUILDING_TICKET)])
    const calls = contacted.filter((contact) => contact.partyRole === 'building_management')
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ ...BRANDL, caseId, ticketId: BUILDING_TICKET })
    const brandl = rig.directory.findPartyByName('Petra Brandl')
    expect(brandl?.role).toBe('building_management')
    expect(calls[0]?.partyId).toBe(brandl?.id)
  })

  it('reads the call from the ticket of the question, whatever the wording says', async () => {
    const { contacted } = await contactsAfter((rig, c) => [buildingTicket(rig, c), exceptionQuestion(c, 'Zentralheizung, Lindenhof Balcony 21: Notdienst, Antwort hier notieren.', BUILDING_TICKET)])
    expect(contacted.filter((contact) => contact.partyRole === 'building_management')).toMatchObject([BRANDL])
  })

  it('a withdrawn question and a question of another kind about the same ticket are no call', async () => {
    const withdrawn = await contactsAfter((rig, c) => [
      buildingTicket(rig, c),
      exceptionQuestion(c, reconcilerDe, BUILDING_TICKET),
      { actor: system, payload: { type: 'question.withdrawn', questionId: asId<QuestionId>('q-call'), reason: 'no_longer_needed' } },
    ])
    expect(withdrawn.contacted.some((contact) => contact.partyRole === 'building_management')).toBe(false)
    const approval = await contactsAfter((rig, c) => {
      const asked = exceptionQuestion(c, 'May we buy two fan heaters for Balcony 21 (80 EUR)?', BUILDING_TICKET)
      return [buildingTicket(rig, c), asked.payload.type === 'question.asked' ? { ...asked, payload: { ...asked.payload, kind: 'approval' } } : asked]
    })
    expect(approval.contacted.some((contact) => contact.partyRole === 'building_management')).toBe(false)
  })

  it.each([
    ['German, separable verb', 'Bitte rufen Sie den Notdienst der Hausverwaltung wegen der Heizung an und notieren Sie die Antwort hier.'],
    ['German, du form', 'Ruf bitte die Hausverwaltung an: die Heizung ist seit heute Morgen aus.'],
    ['German, infinitive', 'Bitte die Hausverwaltung anrufen: wann l\u00e4uft die Heizung wieder?'],
    ['German, participle', 'Die Hausverwaltung muss angerufen werden, die Heizung ist aus.'],
    ['German, noun', 'Anruf bei der Hausverwaltung n\u00f6tig: Heizung aus.'],
    ['German, by phone', 'Bitte telefonisch bei der Hausverwaltung nachfragen, wann die Heizung wieder l\u00e4uft.'],
    ['English', 'Please call the building management about the heating.'],
    ['English, phone', 'Someone has to phone the building management: the heating is off.'],
    ['English, ring', 'Please ring the building management, the heating is off.'],
  ])('falls back to the wording when the question has no ticket (%s)', async (_form, text) => {
    const { caseId, contacted } = await contactsAfter((_rig, c) => [exceptionQuestion(c, text)])
    expect(contacted.filter((contact) => contact.partyRole === 'building_management')).toMatchObject([{ ...BRANDL, caseId }])
  })

  it.each([
    ['a decision, no call', 'Petra Brandl (building_management) needs a decision: the heating works again on Monday.'],
    ['"an" as a preposition', 'Der Gast ruft um Hilfe, die Hausverwaltung hat einen Zettel an der T\u00fcr angebracht.'],
    ['a word that only contains "ring"', 'Die Hausverwaltung soll einen Schl\u00fcsselring bringen.'],
  ])('does not read a call into other wording (%s)', async (_form, text) => {
    const { contacted } = await contactsAfter((_rig, c) => [exceptionQuestion(c, text)])
    expect(contacted.some((contact) => contact.partyRole === 'building_management')).toBe(false)
  })
})

describe('observe: who a request to the back office reaches', () => {
  it('names the building management by its role when the directory knows none for the building', async () => {
    const rig = createSimTestRig({ reference: { ...seedReference, parties: seedReference.parties.filter((party) => party.role !== 'building_management') } })
    await importSnapshot(rig.deps)
    const caseId = caseOf(rig, S04.reservation)
    rig.engine.append([buildingTicket(rig, caseId), exceptionQuestion(caseId, 'Bitte rufen Sie den Notdienst der Hausverwaltung an.', BUILDING_TICKET)])
    const calls = buildObservation({ deps: rig.deps, situations: rig.situations }).contacted.filter((contact) => contact.partyRole === 'building_management')
    expect(calls).toMatchObject([{ party: 'Building management', channel: 'phone', caseId, ticketId: BUILDING_TICKET }])
    expect(calls[0]).not.toHaveProperty('partyId')
  })

  it('an ownership question reaches the owner, also when it names a technician and its ticket is with him', async () => {
    const rig = createSimTestRig()
    await importSnapshot(rig.deps)
    const s01 = caseOf(rig, 'rsv-3eeb36b503f1')
    const [created] = ticketEvents(s01)
    const ticketId = created?.payload.type === 'ticket.created' ? created.payload.ticketId : undefined
    if (ticketId === undefined) throw new Error('no ticket')
    rig.engine.append([
      ...ticketEvents(s01),
      {
        actor: system,
        payload: {
          type: 'question.asked',
          questionId: asId<QuestionId>('q-owner'),
          caseIds: [s01],
          ticketId,
          kind: 'ownership',
          subject: { kind: 'free' },
          team: 'local_ops',
          urgency: 'next_shift',
          text: 'Haustechnik Kowalczyk meldet: Die Therme ist 14 Jahre alt. Reparatur oder Austausch?',
          why: 'Owners talk only to Property Management.',
          bundleKey: 'b-owner',
          scopeHint: { level: 'global' },
        },
      },
    ])
    const asked = buildObservation({ deps: rig.deps, situations: rig.situations }).contacted.filter((contact) => contact.text.includes('Therme'))
    expect(asked).toMatchObject([{ party: 'Lindenhof Grundbesitz GmbH', partyRole: 'owner', channel: 'email', caseId: s01, ticketId }])
  })
})

describe('asksForCall', () => {
  it.each([
    'Please call Haustechnik Kowalczyk: can he come today?',
    'Someone should phone the owner.',
    'Bitte rufen Sie den Notdienst der Hausverwaltung (Petra Brandl) wegen \u201eHeizung\u201c in Kanalblick 1.2 an und notieren Sie die Antwort hier.',
    'Ruf den Techniker an!',
    'Rufen Sie bitte an, sobald Sie Zeit haben.',
    'Bitte den Eigent\u00fcmer anrufen.',
    'Der Techniker bittet um R\u00fcckruf.',
    'Bitte Herrn Kowalczyk zur\u00fcckrufen.',
    'Wir bitten, den Notdienst anzurufen.',
    'Kl\u00e4rung per Telefon mit der Hausverwaltung.',
  ])('yes: %s', (text) => {
    expect(asksForCall(text)).toBe(true)
  })

  it.each([
    'May we send Haustechnik Kowalczyk? The weekend call-out is 180 EUR.',
    'The call out fee is 180 EUR, approve?',
    'The guest has no phone number on file.',
    'Die Telefonnummer des Gastes fehlt.',
    'Der Gast ruft um Hilfe. Bitte melden Sie sich an der Rezeption.',
    'Der Notruf wurde gew\u00e4hlt, der Techniker kommt an Tag zwei.',
    'Bitte schreiben Sie dem Eigent\u00fcmer.',
    '',
  ])('no: %s', (text) => {
    expect(asksForCall(text)).toBe(false)
  })
})

describe('ticketKind', () => {
  const base = { team: 'maintenance', category: 'heating', derivedFrom: { playbookId: 'p', playbookVersion: 1, workRuleId: 'r' } } as const
  it('reads the kind from skill, category and team', () => {
    expect(ticketKind(base)).toBe('repair')
    expect(ticketKind({ ...base, team: 'cleaning', category: 'cleanliness' })).toBe('cleaning')
    expect(ticketKind({ ...base, team: 'central_ops', category: 'double_booking' })).toBe('relocation')
    expect(ticketKind({ ...base, team: 'local_ops', category: 'heating', skill: 'relocation' })).toBe('relocation')
    expect(ticketKind({ ...base, team: 'local_ops', category: 'hot_water', skill: 'on_call_lead' })).toBe('information')
    expect(ticketKind({ ...base, team: 'guest_comms', category: 'hot_water', skill: 'building_management' })).toBe('information')
    expect(ticketKind({ ...base, category: 'pests' })).toBe('pest_control')
    expect(ticketKind({ ...base, team: 'local_ops', category: 'access', skill: 'smart_lock' })).toBe('access')
    expect(ticketKind({ ...base, team: 'local_ops', category: 'item_request', skill: 'supplies' })).toBe('item_delivery')
    expect(ticketKind({ ...base, team: 'guest_experience', category: 'compensation_claim' })).toBe('compensation')
    expect(ticketKind({ ...base, team: 'guest_comms', category: 'arrival_info' })).toBe('information')
  })
})
