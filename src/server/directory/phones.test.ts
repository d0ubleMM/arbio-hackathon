import { describe, expect, it } from 'vitest'
import { seedReference } from '@data/seed/reference'
import { applyDemoPhones, createDirectory, normalizeE164, summarizeDemoPhones } from './index'
import { buildTinyReference, ids } from './test-support'

const GUEST_PHONE = '+4915112345678'
const PLUMBER_PHONE = '+4915187654321'

const phoneOf = (reference: ReturnType<typeof buildTinyReference>, guestId: string): string | undefined =>
  reference.guests.find((guest) => guest.id === guestId)?.phoneE164

const addressOf = (reference: ReturnType<typeof buildTinyReference>, contractorId: string): string | undefined =>
  reference.contractors.find((contractor) => contractor.id === contractorId)?.contact.addressE164

describe('normalizeE164', () => {
  it('returns the canonical form for the ways a number is commonly written', () => {
    expect(normalizeE164('+491555550151')).toBe('+491555550151')
    expect(normalizeE164('+49 155 5550 151')).toBe('+491555550151')
    expect(normalizeE164('0049 155 5550 151')).toBe('+491555550151')
    expect(normalizeE164('491555550151')).toBe('+491555550151')
    expect(normalizeE164('  +49-155-5550-151\n')).toBe('+491555550151')
    expect(normalizeE164('+49 155 5550 151')).toBe('+491555550151')
    expect(normalizeE164('+1 (303) 555-0142')).toBe('+13035550142')
  })

  it('rejects national numbers, fragments and anything that is not a number', () => {
    expect(normalizeE164('0155 5550 151')).toBeUndefined()
    expect(normalizeE164('+0491555550151')).toBeUndefined()
    expect(normalizeE164('+49')).toBeUndefined()
    expect(normalizeE164('+4915555501511234567')).toBeUndefined()
    expect(normalizeE164('++491555550151')).toBeUndefined()
    expect(normalizeE164('+49155555o151')).toBeUndefined()
    expect(normalizeE164('whatsapp:+491555550151')).toBeUndefined()
    expect(normalizeE164('')).toBeUndefined()
  })
})

describe('applyDemoPhones', () => {
  it('replaces the phone of every in-house guest and of nobody else', () => {
    const result = applyDemoPhones(buildTinyReference(), { DEMO_GUEST_PHONE: GUEST_PHONE })
    // g_1 and g_3 are in house; g_3 had no phone before.
    expect(phoneOf(result, 'g_1')).toBe(GUEST_PHONE)
    expect(phoneOf(result, 'g_3')).toBe(GUEST_PHONE)
    expect(phoneOf(result, 'g_2')).toBe('+491555550102')
    expect(phoneOf(result, 'g_4')).toBe('+491555550104')
    expect(result.contractors).toEqual(buildTinyReference().contractors)
  })

  it('replaces the addresses of the named contractors and keeps the rest of their contact', () => {
    const result = applyDemoPhones(buildTinyReference(), { DEMO_CONTRACTOR_PHONES: JSON.stringify({ [ids.plumber]: PLUMBER_PHONE, [ids.cleanersSouth]: '+4915100000001' }) })
    expect(addressOf(result, ids.plumber)).toBe(PLUMBER_PHONE)
    expect(addressOf(result, ids.cleanersSouth)).toBe('+4915100000001')
    expect(addressOf(result, ids.electrician)).toBe('+491555550152')
    expect(result.contractors[0]?.contact).toEqual({ channel: 'whatsapp', addressE164: PLUMBER_PHONE, verified: true })
    expect(result.guests).toEqual(buildTinyReference().guests)
  })

  it('stores numbers in canonical form however they are written in the environment', () => {
    const result = applyDemoPhones(buildTinyReference(), {
      DEMO_GUEST_PHONE: ' 0049 151 1234 5678 ',
      DEMO_CONTRACTOR_PHONES: ` {"${ids.plumber}": "49 151 8765 4321"} `,
    })
    expect(phoneOf(result, 'g_1')).toBe(GUEST_PHONE)
    expect(addressOf(result, ids.plumber)).toBe(PLUMBER_PHONE)
  })

  it('returns an independent copy and leaves its input untouched', () => {
    const reference = buildTinyReference()
    const result = applyDemoPhones(reference, { DEMO_GUEST_PHONE: GUEST_PHONE, DEMO_CONTRACTOR_PHONES: JSON.stringify({ [ids.plumber]: PLUMBER_PHONE }) })
    expect(reference).toEqual(buildTinyReference())
    expect(result).not.toBe(reference)

    const unit = result.units[0]
    const contractor = result.contractors[1]
    if (!unit || !contractor) throw new Error('fixture entries are missing')
    unit.attributes['router.location'] = 'changed'
    contractor.skills.push('changed')
    result.reservations.length = 0
    expect(reference).toEqual(buildTinyReference())
  })

  it('returns an unchanged copy when the variables are missing or empty', () => {
    const reference = buildTinyReference()
    for (const env of [{}, { DEMO_GUEST_PHONE: '', DEMO_CONTRACTOR_PHONES: '' }, { DEMO_GUEST_PHONE: '   ', DEMO_CONTRACTOR_PHONES: undefined }]) {
      const result = applyDemoPhones(reference, env)
      expect(result).toEqual(reference)
      expect(result).not.toBe(reference)
      expect(result.guests[0]).not.toBe(reference.guests[0])
    }
  })

  it('ignores a guest phone that is not a full international number', () => {
    for (const value of ['0151 12345678', 'my phone', '+49', '+49151123456789012345', '{"a":1}']) {
      expect(applyDemoPhones(buildTinyReference(), { DEMO_GUEST_PHONE: value })).toEqual(buildTinyReference())
    }
  })

  it('ignores contractor phones that are not a JSON object', () => {
    for (const value of ['not json', '{"c_plumber": ', '["+4915187654321"]', '"+4915187654321"', '42', 'null', 'true']) {
      expect(applyDemoPhones(buildTinyReference(), { DEMO_CONTRACTOR_PHONES: value })).toEqual(buildTinyReference())
    }
  })

  it('ignores unknown contractor ids and invalid numbers but applies the valid entries next to them', () => {
    const result = applyDemoPhones(buildTinyReference(), {
      DEMO_CONTRACTOR_PHONES: JSON.stringify({
        c_unknown: '+4915100000009',
        ['__proto__']: '+4915100000008',
        [ids.electrician]: '0151 000 000',
        [ids.cleanersNorth]: 4915100000007,
        [ids.emergency]: null,
        [ids.plumber]: PLUMBER_PHONE,
      }),
    })
    expect(addressOf(result, ids.plumber)).toBe(PLUMBER_PHONE)
    expect(addressOf(result, ids.electrician)).toBe('+491555550152')
    expect(addressOf(result, ids.cleanersNorth)).toBe('+491555550153')
    expect(addressOf(result, ids.emergency)).toBe('+491555550155')
    expect(result.contractors).toHaveLength(5)
  })

  it('makes the directory resolve the demo numbers instead of the seeded ones', () => {
    const directory = createDirectory(applyDemoPhones(buildTinyReference(), { DEMO_CONTRACTOR_PHONES: JSON.stringify({ [ids.plumber]: PLUMBER_PHONE }) }))
    expect(directory.findContractorByAddress('0049 151 8765 4321')?.id).toBe(ids.plumber)
    expect(directory.findContractorByAddress('+491555550151')).toBeUndefined()
    expect(directory.getContractor(ids.plumber)?.contact.addressE164).toBe(PLUMBER_PHONE)
  })

  it('moves every in-house guest of Arbio\'s pack and the named contractors to the demo numbers', () => {
    const kowalczyk = 'b70fe5232d0d2703da973a5d'
    const result = applyDemoPhones(seedReference, { DEMO_GUEST_PHONE: GUEST_PHONE, DEMO_CONTRACTOR_PHONES: `{"${kowalczyk}":"${PLUMBER_PHONE}"}` })
    const inHouse = new Set(seedReference.reservations.filter((reservation) => reservation.status === 'in_house').map((reservation) => reservation.guestId))
    expect(inHouse.size).toBeGreaterThan(1)
    for (const guest of result.guests) {
      const original = seedReference.guests.find((candidate) => candidate.id === guest.id)
      expect(guest.phoneE164).toBe(inHouse.has(guest.id) ? GUEST_PHONE : original?.phoneE164)
    }
    for (const contractor of result.contractors) {
      const original = seedReference.contractors.find((candidate) => candidate.id === contractor.id)
      expect(contractor.contact.addressE164).toBe(contractor.id === kowalczyk ? PLUMBER_PHONE : original?.contact.addressE164)
    }
    expect(result.secrets).toEqual(seedReference.secrets)
    expect(result.snapshotAt).toBe(seedReference.snapshotAt)
    expect(result.history).toEqual(seedReference.history)
    expect(createDirectory(result).findContractorByAddress(PLUMBER_PHONE)?.name).toBe('Haustechnik Kowalczyk')
  })
})

describe('summarizeDemoPhones', () => {
  it('reports what is applied', () => {
    const summary = summarizeDemoPhones(buildTinyReference(), { DEMO_GUEST_PHONE: GUEST_PHONE, DEMO_CONTRACTOR_PHONES: JSON.stringify({ [ids.plumber]: PLUMBER_PHONE }) })
    expect(summary).toEqual({ guestPhoneApplied: true, inHouseGuests: 2, contractorIds: [ids.plumber], shadowedContractorIds: [], ignored: [] })
  })

  it('reports nothing applied and nothing ignored for an empty environment', () => {
    expect(summarizeDemoPhones(buildTinyReference(), {})).toEqual({ guestPhoneApplied: false, inHouseGuests: 2, contractorIds: [], shadowedContractorIds: [], ignored: [] })
  })

  it('says what was ignored without repeating any value from the environment', () => {
    const env = {
      DEMO_GUEST_PHONE: '0151 5550 0001',
      DEMO_CONTRACTOR_PHONES: JSON.stringify({ '+4915100000009': ids.plumber, c_typo: '+4915100000008', [ids.electrician]: '0151 5550 0002' }),
    }
    const summary = summarizeDemoPhones(buildTinyReference(), env)
    expect(summary.guestPhoneApplied).toBe(false)
    expect(summary.contractorIds).toEqual([])
    expect(summary.ignored).toEqual([
      'DEMO_GUEST_PHONE is not an E.164 number',
      `DEMO_CONTRACTOR_PHONES.${ids.electrician} is not an E.164 number`,
      'DEMO_CONTRACTOR_PHONES names 2 unknown contractor id(s)',
    ])
    const text = JSON.stringify(summary)
    for (const leaked of ['0151', '5550 0001', '4915100000009', '4915100000008', 'c_typo']) expect(text).not.toContain(leaked)
  })

  it('names the contractors that one phone playing several roles would hide', () => {
    const onePhone = JSON.stringify({ [ids.plumber]: PLUMBER_PHONE, [ids.cleanersNorth]: '0049 151 8765 4321', [ids.emergency]: PLUMBER_PHONE })
    const summary = summarizeDemoPhones(buildTinyReference(), { DEMO_CONTRACTOR_PHONES: onePhone })
    expect(summary.contractorIds).toEqual([ids.plumber, ids.cleanersNorth, ids.emergency])
    expect(summary.shadowedContractorIds).toEqual([ids.cleanersNorth, ids.emergency])
    expect(summary.ignored).toEqual([])
    // The directory then attributes every message from that phone to the first of them.
    const directory = createDirectory(applyDemoPhones(buildTinyReference(), { DEMO_CONTRACTOR_PHONES: onePhone }))
    expect(directory.findContractorByAddress(PLUMBER_PHONE)?.id).toBe(ids.plumber)
  })

  it('also notices a demo number that collides with a seeded address', () => {
    const summary = summarizeDemoPhones(buildTinyReference(), { DEMO_CONTRACTOR_PHONES: JSON.stringify({ [ids.emergency]: '+491555550151' }) })
    expect(summary.shadowedContractorIds).toEqual([ids.emergency])
  })

  it('reports malformed JSON as one ignored variable', () => {
    expect(summarizeDemoPhones(buildTinyReference(), { DEMO_CONTRACTOR_PHONES: '{oops' }).ignored).toEqual(['DEMO_CONTRACTOR_PHONES is not a JSON object'])
  })

  it('does not claim the guest phone is applied when nobody is in house', () => {
    const reference = buildTinyReference()
    for (const reservation of reference.reservations) reservation.status = 'checked_out'
    expect(summarizeDemoPhones(reference, { DEMO_GUEST_PHONE: GUEST_PHONE })).toMatchObject({ guestPhoneApplied: false, inHouseGuests: 0 })
    expect(applyDemoPhones(reference, { DEMO_GUEST_PHONE: GUEST_PHONE })).toEqual(reference)
  })
})
