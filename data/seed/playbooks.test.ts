import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { CASE_CATEGORIES } from '@core/contracts'
import type { FactSet, FactSpec, FactValue, IsoTime, LocalizedText, Playbook, PolicyRules } from '@core/contracts'
import { playbookApi } from '@core/playbook'
import { policyApi } from '@core/policy'
import { partAPlaybooks } from './playbooks/part-a'
import { TECHNICAL_FACTS } from './playbooks/technical-facts'
import { seedPolicyRules } from './policy'

// ---------------------------------------------------------------------------------------------------
// Loading: part B is written by another agent at the same time and may not exist yet.
// ---------------------------------------------------------------------------------------------------

const partBFile = fileURLToPath(new URL('./playbooks/part-b.ts', import.meta.url))

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function loadPartB(): Promise<unknown[]> {
  if (!existsSync(partBFile)) return []
  const module: unknown = await import(/* @vite-ignore */ partBFile)
  if (!isRecord(module) || !Array.isArray(module.partBPlaybooks)) throw new Error('playbooks/part-b.ts exists but exports no partBPlaybooks array')
  return module.partBPlaybooks
}

const partB = await loadPartB()
/** Part B as typed playbooks, once the real parser accepted them. */
const partBParsed: Playbook[] = partB.length === 0 ? [] : playbookApi.parse(partB).all
const allSeed: Playbook[] = [...partAPlaybooks, ...partBParsed]

// ---------------------------------------------------------------------------------------------------
// Walking the playbooks
// ---------------------------------------------------------------------------------------------------

function isLocalized(value: unknown): value is LocalizedText {
  return isRecord(value) && typeof value.en === 'string'
}

/** Every LocalizedText anywhere inside a value, with its path. */
function localizedTexts(value: unknown, path: string): { path: string; text: LocalizedText }[] {
  if (isLocalized(value)) return [{ path, text: value }]
  if (Array.isArray(value)) return value.flatMap((item, i) => localizedTexts(item, `${path}[${i}]`))
  if (!isRecord(value)) return []
  return Object.entries(value).flatMap(([key, child]) => localizedTexts(child, `${path}.${key}`))
}

/** The texts a guest can see: everything except internal ticket titles, parts lists and model descriptions. */
function guestTexts(playbook: Playbook): { path: string; text: LocalizedText }[] {
  const id = playbook.id
  const optional = (path: string, text: LocalizedText | undefined) => (text === undefined ? [] : [{ path, text }])
  return [
    { path: `${id}.title`, text: playbook.title },
    ...optional(`${id}.safety.guestSafetyNote`, playbook.safety.guestSafetyNote),
    ...playbook.facts.flatMap(fact => [
      ...optional(`${id}.facts.${fact.key}.askGuest`, fact.askGuest),
      ...optional(`${id}.facts.${fact.key}.summary`, fact.summary),
      ...Object.entries(fact.optionLabels ?? {}).map(([option, text]) => ({ path: `${id}.facts.${fact.key}.${option}`, text })),
    ]),
    ...playbook.selfHelp.flatMap(step => [
      { path: `${id}.selfHelp.${step.id}.instruction`, text: step.instruction },
      ...optional(`${id}.selfHelp.${step.id}.successCheck`, step.successCheck),
    ]),
    ...playbook.evidence.flatMap(spec => [
      { path: `${id}.evidence.${spec.id}.description`, text: spec.description },
      ...optional(`${id}.evidence.${spec.id}.hint`, spec.hint),
    ]),
    ...playbook.work.map(rule => ({ path: `${id}.work.${rule.id}.guestLabel`, text: rule.guestLabel })),
    ...playbook.systemActions.flatMap(rule => [
      { path: `${id}.systemActions.${rule.id}.confirmation`, text: rule.confirmation },
      ...optional(`${id}.systemActions.${rule.id}.refusal`, rule.refusal),
    ]),
  ]
}

function textsOf(text: LocalizedText): string[] {
  return Object.values(text).filter((value): value is string => typeof value === 'string')
}

// ---------------------------------------------------------------------------------------------------
// Names a guest must never see: technicians, cleaners, cleaning partners, owners, staff and building
// managements from Arbio's data pack.
// ---------------------------------------------------------------------------------------------------

function namesFromPeople(): string[] {
  const raw: unknown = JSON.parse(readFileSync(fileURLToPath(new URL('../arbio-pack/data/people.json', import.meta.url)), 'utf8'))
  const people = Array.isArray(raw) ? raw : []
  const hidden = new Set(['Technician', 'Cleaner', 'Owner', 'Employee'])
  return people.flatMap(person => {
    if (!isRecord(person) || typeof person.name !== 'string' || typeof person.type !== 'string') return []
    const cleaningPartner = person.type === 'Team' && typeof person.description === 'string' && person.description.startsWith('Cleaning partner')
    return hidden.has(person.type) || cleaningPartner ? [person.name] : []
  })
}

/** Distinctive parts of company and building management names, also as written in knowledge.json. */
const NAME_PARTS = ['Kowalczyk', 'ElektroBlitz', 'Installateur Wagner', 'Schädlingsfrei', 'CleanCrew', 'Sauber & Co', 'HV Brandl', 'Pichler', 'Malermeister', 'Kunz', 'Lechner', 'Aksoy', 'Frau Weiß', 'Frau Reiter', 'Hr Sommer']
const FORBIDDEN_NAMES = [...namesFromPeople(), ...NAME_PARTS]
const MONEY = /(\d[\d.,]*\s*(€|eur\b|euro))|(€\s*\d)|\bEUR\b/i

// ---------------------------------------------------------------------------------------------------
// Facts for scenario checks
// ---------------------------------------------------------------------------------------------------

const AT = '2026-11-28T10:00:00+01:00' as IsoTime

function factsOf(values: Record<string, FactValue>, provenance: 'guest_confirmed' | 'inferred' = 'guest_confirmed'): FactSet {
  const set: FactSet = {}
  for (const [key, value] of Object.entries(values)) set[key] = { key, value, provenance, at: AT }
  return set
}

function playbook(id: string): Playbook {
  const found = partAPlaybooks.find(candidate => candidate.id === id)
  if (found === undefined) throw new Error(`no part A playbook ${id}`)
  return found
}

const workIds = (id: string, values: Record<string, FactValue>): string[] =>
  playbookApi.applicableWork(playbook(id), factsOf(values), { confirmedOnly: true }).map(rule => rule.id)

const stepIds = (id: string, values: Record<string, FactValue>): string[] =>
  playbookApi.applicableSelfHelp(playbook(id), factsOf(values, 'inferred'), []).map(step => step.id)

// ---------------------------------------------------------------------------------------------------

describe('seed playbooks', () => {
  it('part A has exactly the technical categories', () => {
    expect(partAPlaybooks.map(p => p.category).sort()).toEqual(
      ['appliance', 'electricity', 'gas_or_fire', 'heating', 'hot_water', 'mould', 'pests', 'smoke_detector', 'tap', 'water_leak', 'wifi'].sort(),
    )
  })

  it('part A parses with playbookApi.parse', () => {
    expect(() => playbookApi.parse(partAPlaybooks)).not.toThrow()
  })

  it('all seed playbooks (whatever parts exist) parse together with playbookApi.parse', () => {
    const set = playbookApi.parse([...partAPlaybooks, ...partB])
    expect(set.all).toHaveLength(partAPlaybooks.length + partB.length)
  })

  it('categories are unique and from CASE_CATEGORIES, and ids are unique', () => {
    const categories = allSeed.map(p => p.category)
    expect(new Set(categories).size).toBe(categories.length)
    for (const category of categories) expect(CASE_CATEGORIES).toContain(category)
    expect(new Set(allSeed.map(p => p.id)).size).toBe(allSeed.length)
  })

  it('every LocalizedText has non-blank en and de', () => {
    const missing = allSeed
      .flatMap(p => localizedTexts(p, p.id))
      .filter(({ text }) => text.en.trim() === '' || typeof text.de !== 'string' || text.de.trim() === '')
      .map(({ path }) => path)
    expect(missing).toEqual([])
  })

  it('every enum fact has a guest label for each option', () => {
    const unlabelled = allSeed.flatMap(p =>
      p.facts
        .filter(fact => fact.type === 'enum')
        .flatMap(fact => (fact.options ?? []).filter(option => fact.optionLabels?.[option] === undefined).map(option => `${p.id}.${fact.key}.${option}`)),
    )
    expect(unlabelled).toEqual([])
  })

  it('a fact key means the same in every playbook of both parts (same type, same options)', () => {
    const seen = new Map<string, { spec: FactSpec; playbookId: string }>()
    const conflicts: string[] = []
    for (const p of allSeed) {
      for (const spec of p.facts) {
        const first = seen.get(spec.key)
        if (first === undefined) {
          seen.set(spec.key, { spec, playbookId: p.id })
          continue
        }
        const sameType = first.spec.type === spec.type
        const sameOptions = JSON.stringify([...(first.spec.options ?? [])].sort()) === JSON.stringify([...(spec.options ?? [])].sort())
        const sameSource = first.spec.attributeKey === spec.attributeKey
        if (!sameType || !sameOptions || !sameSource) conflicts.push(`${spec.key}: ${first.playbookId} vs ${p.id}`)
      }
    }
    expect(conflicts).toEqual([])
  })

  it('every fact key of part A is listed in TECHNICAL_FACTS with its type, and the list has no stale keys', () => {
    const catalogue: Record<string, { type: string }> = TECHNICAL_FACTS
    const declared = partAPlaybooks.flatMap(p => p.facts)
    const wrong = declared.filter(spec => catalogue[spec.key]?.type !== spec.type).map(spec => spec.key)
    expect(wrong).toEqual([])
    const used = new Set([...declared.map(spec => spec.key), 'problem.nights_affected'])
    expect(Object.keys(catalogue).filter(key => !used.has(key))).toEqual([])
  })

  it('fact keys follow <category>.<aspect>', () => {
    const bad = partAPlaybooks.flatMap(p => p.facts.map(f => f.key)).filter(key => !/^[a-z_]+\.[a-z0-9_]+$/.test(key))
    expect(bad).toEqual([])
  })

  it('the guest-text checks recognise what they look for', () => {
    expect(['25 EUR', '15 €', '€15', '180 Euro'].every(text => MONEY.test(text))).toBe(true)
    expect(MONEY.test('call 112 from outside')).toBe(false)
    expect(FORBIDDEN_NAMES).toEqual(expect.arrayContaining(['Haustechnik Kowalczyk', 'Sauber & Co Wien', 'Herbert Lechner', 'Olena Shevchenko']))
  })

  it('no guest text contains an amount of money', () => {
    const offending = allSeed.flatMap(guestTexts).filter(({ text }) => textsOf(text).some(t => MONEY.test(t)))
    expect(offending.map(({ path }) => path)).toEqual([])
  })

  it('no guest text names a contractor, cleaner, owner, staff member or building management', () => {
    expect(FORBIDDEN_NAMES.length).toBeGreaterThan(10)
    const offending = allSeed.flatMap(guestTexts).flatMap(({ path, text }) =>
      FORBIDDEN_NAMES.filter(name => textsOf(text).some(t => t.includes(name))).map(name => `${path}: ${name}`),
    )
    expect(offending).toEqual([])
  })

  it('emergencies act first, and gas or fire always goes to a person with a safety note', () => {
    const gas = playbook('gas_or_fire')
    expect(gas.safety).toMatchObject({ emergency: true, alwaysHuman: true })
    expect(gas.safety.guestSafetyNote?.de).toContain('112')
    expect(playbook('water_leak').safety.emergency).toBe(true)
    expect(playbook('water_leak').work.find(rule => rule.id === 'stop_leak_in_flat')?.actFirst).toBe(true)
    expect(playbook('tap').safety.emergency).toBe(false)
  })

  it('no compensation depends on a review threat', () => {
    const texts = JSON.stringify(allSeed.map(p => p.compensation))
    expect(texts).not.toMatch(/review|threat/i)
  })
})

describe('seed policy rules', () => {
  it('policyApi.parseRules accepts seedPolicyRules', () => {
    const parsed: PolicyRules = policyApi.parseRules(seedPolicyRules)
    expect(parsed).toEqual(seedPolicyRules)
  })

  it('holds the agreed defaults', () => {
    const { money, contractor, verification, confidence } = seedPolicyRules
    expect(money.autoApproveMaxPerCase.amountMinor).toBe(5000)
    expect(money.autoApproveMaxPerReservation.amountMinor).toBe(10000)
    expect(money.maxShareOfReservationTotal).toBe(0.3)
    expect(money).toMatchObject({ approvalTeam: 'guest_experience', seniorApprovalTeam: 'finance', fixFirst: true })
    expect(money.seniorApprovalAbove.amountMinor).toBe(30000)
    expect(money.staffSecondFactorAbove.amountMinor).toBe(30000)
    expect(seedPolicyRules.alwaysHumanCategories).toEqual(['gas_or_fire'])
    expect(seedPolicyRules.systemActions.resend_access_code.verification).toBe('reveal_access_secret')
    expect(confidence).toEqual({ actAbove: 0.6, handoverBelow: 0.35 })
    expect(verification).toEqual({ validForMinutes: 15, maxAttempts: 3, requiredFor: ['entry_consent', 'accept_compensation'] })
    expect(contractor).toMatchObject({ reminderAfterMinutes: 20, escalateAfterMinutes: 45, externalNeedsApproval: true, approvalTeam: 'local_ops' })
    expect(contractor.costApprovalAbove.amountMinor).toBe(15000)
    expect(contractor.ownerConsentAbove.amountMinor).toBe(50000)
    expect(seedPolicyRules.media).toEqual({ maxVideoSeconds: 45, maxUploadBytes: 60 * 1024 * 1024, complaintWindowHoursAfterCheckIn: 24 })
    expect(seedPolicyRules.responseTargets).toEqual({
      emergency: { withinMinutes: 0 },
      high: { withinMinutes: 120 },
      normal: { sameWorkingDay: true },
      low: { withinMinutes: 1440 },
    })
    expect(seedPolicyRules.backOffice).toEqual({ timezone: 'Europe/Berlin', from: '07:00', to: '23:00', nightPhoneTeam: 'guest_comms' })
  })
})

describe('Arbio situations against the technical playbooks', () => {
  it('S01: F.28 back after the reset, a two-year-old, 15 degrees – urgent boiler repair and an extra heater, no second reset', () => {
    const s01 = {
      'heating.status': 'all_cold',
      'heating.restored': false,
      'heating.scope': 'unit',
      'heating.error_code': 'F.28',
      'heating.reset_tried_today': true,
      'heating.room_temperature_c': 15,
      'heating.interim_heat_enough': false,
      'household.small_child': true,
    }
    expect(workIds('heating', s01)).toEqual(['repair_boiler_urgent', 'bring_extra_heater'])
    expect(stepIds('heating', s01)).not.toContain('reset_boiler_once')
    // Anna already uses the heater and said it is not enough: it is not offered to her again.
    expect(stepIds('heating', s01)).not.toContain('use_electric_heater')
    const { 'heating.interim_heat_enough': _said, ...beforeTheHeater } = s01
    expect(stepIds('heating', beforeTheHeater)).toContain('use_electric_heater')
  })

  it('a flat with its own electric heating is never asked about a gas boiler', () => {
    const step = playbook('heating').selfHelp.find(candidate => candidate.id === 'read_boiler_display')
    expect(step?.instruction.en).not.toMatch(/gas boiler/i)
    expect(step?.instruction.de).not.toMatch(/Gastherme/)
    for (const id of ['repair_boiler', 'repair_boiler_urgent']) {
      const rule = playbook('heating').work.find(candidate => candidate.id === id)
      expect(rule?.guestLabel.en).not.toMatch(/boiler/i)
      expect(rule?.equipment).toContain('heating.description')
    }
  })

  it('a replacement flat is not announced to the guest before it is held (HOW_WE_WORK #10, step 4)', () => {
    const labels = partAPlaybooks.flatMap(p => p.work.filter(rule => rule.id === 'hold_replacement_flat').map(rule => rule.guestLabel))
    expect(labels.length).toBeGreaterThan(0)
    for (const label of labels) expect(textsOf(label).join(' ')).not.toMatch(/apartment|flat|Wohnung/i)
  })

  it('S01 later: the part arrives on Monday and the family wants to move – follow-up visit and a replacement flat', () => {
    const ids = workIds('heating', {
      'heating.status': 'all_cold',
      'heating.restored': false,
      'heating.scope': 'unit',
      'heating.part_on_order': true,
      'repair.expected_fix': 'not_today',
      'household.small_child': true,
      'guest.wants_to_move': true,
    })
    expect(ids).toContain('boiler_follow_up_visit')
    expect(ids).toContain('hold_replacement_flat')
    expect(ids).not.toContain('repair_boiler_urgent')
  })

  it('a first F.28 without a reset today: the guest may reset once', () => {
    expect(stepIds('heating', { 'heating.status': 'all_cold', 'heating.scope': 'unit', 'heating.error_code': 'F.28' })).toContain('reset_boiler_once')
    expect(stepIds('heating', { 'heating.status': 'all_cold', 'heating.scope': 'unit', 'heating.error_code': 'F.22' })).not.toContain('reset_boiler_once')
  })

  it('S04: central system of the front building – Guest Communication calls the building management, no technician', () => {
    const ids = workIds('hot_water', { 'hot_water.status': 'none', 'hot_water.where': 'everywhere', 'hot_water.restored': false, 'hot_water.scope': 'building' })
    expect(ids).toEqual(['call_building_management_hot_water'])
    expect(playbook('hot_water').work.find(rule => rule.id === ids[0])).toMatchObject({ team: 'guest_comms', scopeLevel: 'building' })
    const monday = workIds('heating', { 'heating.status': 'all_cold', 'heating.restored': false, 'heating.scope': 'building', 'repair.expected_fix': 'not_today' })
    expect(monday).toEqual(['call_building_management_heating', 'escalate_building_heating'])
  })

  it('S05: washing machine out of order on record, guests were promised one – chase, correct the listing, laundromat, compensation on request', () => {
    const s05 = { 'appliance.kind': 'washing_machine', 'appliance.symptom': 'marked_defect', 'appliance.washing_machine_status': 'out_of_order', 'appliance.promised_to_guest': true }
    expect(workIds('appliance', s05)).toEqual(['chase_washing_machine_repair', 'correct_listing_washing_machine', 'find_laundry_alternative'])
    expect(stepIds('appliance', s05)).toEqual(['use_laundromat'])
    // The pack maps no laundromat for any unit, so the step alone would never reach the group: a person finds one.
    expect(playbook('appliance').selfHelp.find(step => step.id === 'use_laundromat')?.requiresAttributes).toEqual(['laundry.nearby_laundromat'])
    expect(playbook('appliance').work.find(rule => rule.id === 'find_laundry_alternative')).toMatchObject({ team: 'guest_comms', scopeLevel: 'reservation' })
    const offers = playbookApi.applicableCompensation(playbook('appliance'), factsOf(s05), { confirmedOnly: true })
    expect(offers.map(rule => [rule.id, rule.offer])).toContainEqual(['comp_promised_washing_machine', 'on_request'])
  })

  it('another appliance in the S05 loft still gets its self-help while the washing machine is out of order', () => {
    const loft = { 'appliance.washing_machine_status': 'out_of_order', 'appliance.dishwasher_status': 'operational', 'appliance.dryer_status': 'operational' }
    expect(stepIds('appliance', { ...loft, 'appliance.kind': 'dishwasher', 'appliance.symptom': 'does_not_start' })).toEqual(['check_door_and_programme', 'check_appliance_fuse'])
    expect(stepIds('appliance', { ...loft, 'appliance.kind': 'washing_machine', 'appliance.symptom': 'does_not_start' })).not.toContain('check_door_and_programme')
  })

  it('a broken washing machine not on record gets a technician', () => {
    expect(workIds('appliance', { 'appliance.kind': 'washing_machine', 'appliance.symptom': 'does_not_start', 'appliance.restored': false, 'appliance.washing_machine_status': 'operational' })).toEqual(['repair_washing_machine', 'find_laundry_alternative'])
  })

  it('S09: router named from the unit data; a remote worker gets the urgent repair until the area outage is known', () => {
    const s09 = { 'wifi.status': 'no_internet', 'wifi.restored': false, 'guest.works_from_flat': true, 'reservation.nights': 12, 'wifi.info_mismatch': true }
    expect(workIds('wifi', s09)).toEqual(['repair_wifi_urgent', 'share_neighbour_wifi', 'correct_wifi_knowledge'])
    // A fiber outage in the area takes the neighbouring flats' wifi down too: nothing to share.
    expect(workIds('wifi', { ...s09, 'wifi.area_outage': true })).toEqual(['follow_area_outage', 'correct_wifi_knowledge'])
    expect(stepIds('wifi', { 'wifi.status': 'no_internet', 'wifi.router_model': 'FRITZ!Box 5590 Fiber' })).toEqual(['reconnect_device', 'restart_named_router'])
    // Henrik restarted the router and saw an old network name: he is given the flat's real network.
    expect(stepIds('wifi', { 'wifi.status': 'no_internet', 'wifi.router_restarted': true, 'wifi.info_mismatch': true })).toEqual(['join_network'])
    expect(stepIds('wifi', { 'wifi.status': 'no_internet' })).toEqual(['reconnect_device', 'restart_router'])
    expect(playbookApi.applicableSystemActions(playbook('wifi'), factsOf(s09)).map(rule => rule.action)).toEqual(['share_wifi_credentials'])
  })

  it('S06: beeping smoke detector – replaced by Property Management; the guest is told to keep it in place', () => {
    expect(workIds('smoke_detector', { 'smoke_detector.sound': 'short_beep', 'smoke_detector.room': 'kids_room', 'smoke_detector.spare_on_site': false })).toEqual([
      'replace_smoke_detector',
      'restock_spare_detectors',
    ])
    expect(stepIds('smoke_detector', { 'smoke_detector.sound': 'short_beep' })).toEqual(['keep_detector_in_place'])
    expect(playbookApi.shouldHandOver(playbook('smoke_detector'), factsOf({ 'smoke_detector.sound': 'continuous_alarm' }))).toBe(true)
  })

  it('S03: mould and a child with asthma – priority treatment, a move, the owner question to Property Management', () => {
    const ids = workIds('mould', { 'mould.area': 'medium', 'household.health_risk': true, 'household.small_child': true, 'guest.wants_to_move': true, 'mould.present_at_arrival': true })
    expect(ids).toEqual(['treat_mould_health', 'hold_replacement_flat', 'recurring_mould_owner'])
    expect(playbookApi.shouldHandOver(playbook('mould'), factsOf({ 'household.urgent_medical_need': true }))).toBe(true)
  })

  it('S11: bed bugs – two-visit treatment, blocked calendar, cleaning precautions, owner agreement; own hotel goes to a person', () => {
    const s11 = { 'pests.kind': 'bed_bugs', 'pests.seen': true, 'pests.bites': true, 'guest.wants_to_move': true }
    expect(workIds('pests', s11)).toEqual([
      'bed_bug_treatment',
      'block_unit_for_pests',
      'cleaning_bed_bug_precautions',
      'agree_pest_control_with_owner',
      'hold_replacement_flat',
    ])
    expect(playbookApi.shouldHandOver(playbook('pests'), factsOf({ ...s11, 'guest.booked_own_accommodation': true }))).toBe(true)
  })

  it('tap: close it fully first; a drip that stays brings a plumber before the next arrival; water on the floor hands over', () => {
    expect(stepIds('tap', { 'tap.location': 'bathroom_sink', 'tap.symptom': 'drips' })).toEqual(['close_fully'])
    expect(playbook('tap').selfHelp.find(step => step.id === 'close_fully')?.liveCoachable).toBe(true)
    const repair = playbookApi.applicableWork(playbook('tap'), factsOf({ 'tap.location': 'bathroom_sink', 'tap.symptom': 'drips', 'tap.drips_after_closing': true, 'water.on_floor': false }), { confirmedOnly: true })
    expect(repair.map(rule => rule.id)).toEqual(['repair_tap_bathroom'])
    expect(repair[0]).toMatchObject({ team: 'maintenance', scopeLevel: 'unit', priority: 'normal', due: { kind: 'before_next_checkin', bufferHours: 4 } })
    expect(repair[0]?.equipment).toContain('equipment.bathroom_tap.model')
    expect(repair[0]?.evidence).toEqual(expect.arrayContaining(['tap_closeup', 'connection_below']))
    expect(playbookApi.shouldHandOver(playbook('tap'), factsOf({ 'water.on_floor': true }))).toBe(true)
  })

  it('water from the ceiling goes to the building management at once, a leak in the flat to the plumber at once', () => {
    expect(workIds('water_leak', { 'water.leak_source': 'ceiling', 'water.on_floor': true })).toEqual(['call_building_management_leak', 'assess_water_damage'])
    expect(workIds('water_leak', { 'water.leak_source': 'pipe_or_fitting', 'water.still_running': true })).toEqual(['stop_leak_in_flat'])
    expect(stepIds('water_leak', { 'water.leak_source': 'pipe_or_fitting', 'water.still_running': true, 'water.near_electrics': false })).toContain('close_main_valve')
  })

  it('a running leak gets a main-valve instruction also in flats without a recorded valve location', () => {
    const running = { 'water.leak_source': 'pipe_or_fitting', 'water.still_running': true, 'water.near_electrics': false }
    const steps = playbookApi.applicableSelfHelp(playbook('water_leak'), factsOf(running, 'inferred'), [])
    const withoutAttributes = steps.filter(step => step.requiresAttributes.length === 0).map(step => step.id)
    expect(withoutAttributes).toContain('find_and_close_main_valve')
    // Where the unit data knows the valve (Garden Flat 02), only the precise instruction is offered.
    const known = stepIds('water_leak', { ...running, 'water.main_valve_location': 'under the kitchen sink' })
    expect(known).toContain('close_main_valve')
    expect(known).not.toContain('find_and_close_main_valve')
    expect(stepIds('water_leak', { ...running, 'water.near_electrics': true })).toEqual([])
  })

  it('electricity: the fuse box first; the building’s wiring is the building management’s', () => {
    expect(stepIds('electricity', { 'electricity.extent': 'whole_flat' })).toEqual(['check_fuse_box'])
    expect(workIds('electricity', { 'electricity.extent': 'whole_flat', 'electricity.restored': false })).toEqual(['electrician_whole_flat'])
    expect(workIds('electricity', { 'electricity.extent': 'whole_flat', 'electricity.restored': false, 'building.others_affected': true })).toEqual(['call_building_management_power'])
  })

  it('unconfirmed facts create no tickets', () => {
    const inferred = factsOf({ 'tap.location': 'kitchen', 'tap.symptom': 'drips', 'tap.drips_after_closing': true }, 'inferred')
    expect(playbookApi.applicableWork(playbook('tap'), inferred, { confirmedOnly: true })).toEqual([])
  })
})
