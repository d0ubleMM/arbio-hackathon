import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { asId, CASE_CATEGORIES, RESERVED_FACTS } from '@core/contracts'
import type { CaseCategory, Condition, FactProvenance, FactSet, FactValue, IsoTime, LocalizedText, Playbook } from '@core/contracts'
import { playbookApi } from '@core/playbook'
import { partBPlaybooks } from './part-b'
import { STAY_FACTS } from './stay-facts'

// ---------------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------------

const PART_B_CATEGORIES: CaseCategory[] = [
  'access',
  'arrival_info',
  'luggage_storage',
  'late_checkout',
  'early_checkin',
  'stay_extension',
  'parking',
  'item_request',
  'missing_item',
  'cleanliness',
  'noise',
  'pets',
  'double_booking',
  'compensation_claim',
  'payment',
  'other',
]

function byCategory(category: CaseCategory): Playbook {
  const playbook = partBPlaybooks.find(candidate => candidate.category === category)
  if (playbook === undefined) throw new Error(`no part B playbook for ${category}`)
  return playbook
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isLocalized(value: unknown): value is LocalizedText {
  return isRecord(value) && typeof value.en === 'string'
}

/** Every LocalizedText anywhere in a playbook, with its path. */
function localizedTexts(value: unknown, path = ''): { path: string; text: LocalizedText }[] {
  if (isLocalized(value)) return [{ path, text: value }]
  if (Array.isArray(value)) return value.flatMap((item, i) => localizedTexts(item, `${path}[${i}]`))
  if (isRecord(value)) return Object.entries(value).flatMap(([key, child]) => localizedTexts(child, `${path}.${key}`))
  return []
}

/** The texts a guest can read. Work titles are internal and may name teams and partners. */
function guestTexts(playbook: Playbook): { path: string; text: LocalizedText }[] {
  const parts: [string, unknown][] = [
    ['title', playbook.title],
    ['safety.guestSafetyNote', playbook.safety.guestSafetyNote],
    ...playbook.facts.map((spec, i): [string, unknown] => [`facts[${i}]`, [spec.askGuest, spec.summary, spec.optionLabels]]),
    ...playbook.selfHelp.map((step, i): [string, unknown] => [`selfHelp[${i}]`, [step.instruction, step.successCheck]]),
    ...playbook.evidence.map((spec, i): [string, unknown] => [`evidence[${i}]`, [spec.description, spec.hint]]),
    ...playbook.work.map((rule, i): [string, unknown] => [`work[${i}].guestLabel`, rule.guestLabel]),
    ...playbook.systemActions.map((rule, i): [string, unknown] => [`systemActions[${i}]`, [rule.confirmation, rule.refusal]]),
  ]
  return parts.flatMap(([path, value]) => localizedTexts(value, path))
}

function conditionFacts(condition: Condition): string[] {
  if ('all' in condition) return condition.all.flatMap(conditionFacts)
  if ('any' in condition) return condition.any.flatMap(conditionFacts)
  if ('not' in condition) return conditionFacts(condition.not)
  if ('always' in condition) return []
  return [condition.fact]
}

function factKeysUsed(playbook: Playbook): string[] {
  return [
    ...playbook.facts.map(spec => spec.key),
    ...playbook.selfHelp.flatMap(step => [...conditionFacts(step.when), ...(step.resolves === undefined ? [] : [step.resolves.fact])]),
    ...playbook.work.flatMap(rule => conditionFacts(rule.when)),
    ...playbook.compensation.flatMap(rule => [
      ...conditionFacts(rule.when),
      ...(rule.basis.type === 'percent_of_nightly_rate' && rule.basis.nightsFact !== undefined ? [rule.basis.nightsFact] : []),
    ]),
    ...playbook.systemActions.flatMap(rule => conditionFacts(rule.when)),
    ...playbook.handoverWhen.flatMap(conditionFacts),
  ]
}

const AT = asId<IsoTime>('2026-11-28T09:00:00.000Z')

function facts(entries: Record<string, FactValue>, provenance: FactProvenance = 'guest_confirmed'): FactSet {
  const set: FactSet = {}
  for (const [key, value] of Object.entries(entries)) set[key] = { key, value, provenance, at: AT }
  return set
}

function merge(...sets: FactSet[]): FactSet {
  return Object.assign({}, ...sets)
}

// ---------------------------------------------------------------------------------------------------
// A small nearest-example classifier, standing in for the model: which playbook's examples share the most
// distinctive words with a guest message. Words shared by many playbooks count less.
// ---------------------------------------------------------------------------------------------------

const STOPWORDS = new Set(
  (
    'the and our you your for are can could would will with this that there have has not but was were from into ' +
    'what when where how who which also please thank thanks hello just very any all now then here ' +
    'der die das und ist wir ihr sie ich mit nicht ein eine einen unser unsere unseren kann koennen konnen bitte ' +
    'noch schon oder auch nur aber dass gibt fuer von den dem des sich wie was wenn falls ' +
    'il la le lo gli che per con una uno della nostra nostro anche sono non grazie ' +
    'el los las que por una con del nuestro nuestra ' +
    'les des une est pour avec nous notre vous'
  ).split(' '),
)

function words(text: string): string[] {
  return text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/ß/g, 'ss')
    .split(/[^a-z]+/)
    .filter(word => word.length >= 3 && !STOPWORDS.has(word))
    .map(word => word.slice(0, 6))
}

function classify(message: string, playbooks: Playbook[]): string {
  const vocab = playbooks.map(playbook => new Set(playbook.examples.flatMap(words)))
  const df = new Map<string, number>()
  for (const set of vocab) for (const word of set) df.set(word, (df.get(word) ?? 0) + 1)
  const scores = vocab.map(set =>
    words(message).reduce((score, word) => (set.has(word) ? score + 1 / (df.get(word) ?? 1) : score), 0),
  )
  const best = scores.reduce((top, score, i) => (score > (scores[top] ?? 0) ? i : top), 0)
  return playbooks[best]?.category ?? 'none'
}

/**
 * The guests' own words from the 14 situations (SITUATIONS.md, situations.json and the history in
 * conversations.json) that belong to a part B category. Mixed messages are split into their sentences.
 */
const SITUATION_MESSAGES: { situation: string; category: CaseCategory; text: string }[] = [
  { situation: 'S02', category: 'arrival_info', text: 'Hello, my flight from Lagos lands in Frankfurt and I connect to Berlin. I will arrive late, maybe around 23:30. Is self check-in possible?' },
  { situation: 'S02', category: 'arrival_info', text: 'Flight delayed, I will be there around 23:40.' },
  { situation: 'S02', category: 'access', text: 'The door of the apartment does not open. The keypad blinks red. I am standing in the staircase with my suitcase.' },
  { situation: 'S02', category: 'access', text: 'I found the box in the bike room. Which code?' },
  { situation: 'S05', category: 'parking', text: 'Hi, can we book the garage space? We come by car.' },
  { situation: 'S05', category: 'parking', text: 'We are at the garage on Kanalgasse. Where is the remote? The message says kitchen drawer, but we are outside with the car.' },
  { situation: 'S05', category: 'missing_item', text: 'OK we parked on the street. Now in the apartment: a full trash bag in the kitchen, the beds in the second room are not made, only 3 towels for 5 people and the sofa bed is not made.' },
  { situation: 'S05', category: 'parking', text: 'We never used the garage because of the remote. Can we get the parking money back?' },
  { situation: 'S05', category: 'access', text: 'The code for the house door does not work, we are standing outside.' },
  { situation: 'S06', category: 'late_checkout', text: 'Guten Morgen. Wir haben kaum geschlafen. Können wir bitte bis 13 Uhr bleiben? Unser Zug geht erst um 14:30.' },
  { situation: 'S06', category: 'late_checkout', text: 'Hallo, können wir nun bis 13 Uhr bleiben oder nicht? Wir müssen packen.' },
  { situation: 'S06', category: 'early_checkin', text: 'Guten Morgen! Wir kommen mit dem Nachtzug um 08:30 am Hauptbahnhof an, mit unserer Tochter (4) und unserem Hund. Können wir schon um 9 Uhr in die Wohnung? Sonst wissen wir nicht wohin mit Kind, Hund und Gepäck.' },
  { situation: 'S06', category: 'early_checkin', text: 'Danke, aber mit Hund und Kind 6 Stunden warten ist schwierig. Gibt es keine Möglichkeit?' },
  { situation: 'S07', category: 'stay_extension', text: 'Hi team, my project in Vienna got extended. Could I stay one more week, until Monday 7 December? Same apartment would be ideal, I have my whole setup here. Invoice again to Fennwick & Doyle please.' },
  { situation: 'S07', category: 'stay_extension', text: 'If it has to be another apartment: I need a proper desk and a stable internet connection, I am on calls all day.' },
  { situation: 'S07', category: 'stay_extension', text: 'Could the price per night stay the same as now?' },
  { situation: 'S07', category: 'payment', text: 'Arrived, all good. Could you send the invoice to Fennwick & Doyle again like last time?' },
  { situation: 'S08', category: 'arrival_info', text: 'Hi, we land on Dec 3 at 18:00, how do we get the keys?' },
  { situation: 'S08', category: 'luggage_storage', text: 'Hi! We arrive on the 4th around noon. Could we leave our bags in the apartment before check-in?' },
  { situation: 'S08', category: 'double_booking', text: 'We are in the apartment and there are other people’s things everywhere. Someone is living here!' },
  { situation: 'S09', category: 'compensation_claim', text: 'Can I get something back for yesterday? I paid for an apartment with internet to work from.' },
  { situation: 'S10', category: 'noise', text: 'Hey, a police officer came last night because of noise. It was just a dinner for 6 people, nothing crazy. The neighbour was very rude.' },
  { situation: 'S10', category: 'noise', text: 'Loud music last night from 23:00 to 02:30, at least 10 people on the roof terrace and in the staircase, the neighbours called the police at 01:50.' },
  { situation: 'S10', category: 'noise', text: 'It is loud again on the terrace.' },
  { situation: 'S11', category: 'luggage_storage', text: 'Hi, I arrive tomorrow at 11:00 by train, can I leave my luggage in the apartment before check-in?' },
  { situation: 'S12', category: 'compensation_claim', text: 'Hi, two weeks ago you told me someone would contact me about compensation for the night without heating. Nobody did. I paid 4 nights, one of them we froze and the next day we waited for the technician until noon. I think 40% back is fair. Otherwise I will mention it in my review, today is the last day I can write it.' },
  { situation: 'S13', category: 'pets', text: 'Hallo, ich komme am 3.12. Darf ich meinen kleinen Hund mitbringen (6 kg, sehr ruhig)? Bei Booking stand Haustiere auf Anfrage.' },
  { situation: 'S13', category: 'pets', text: 'Falls kein Hund erlaubt ist, möchte ich kostenlos stornieren.' },
  { situation: 'S13', category: 'pets', text: 'A tenant saw a dog in the front building, and dogs are not allowed in the house.' },
  { situation: 'S14', category: 'arrival_info', text: 'Buongiorno, arriviamo il 2 dicembre verso le 22:30 con la nostra bambina di 8 mesi.' },
  { situation: 'S14', category: 'item_request', text: 'Avete un lettino da campeggio?' },
  { situation: 'S14', category: 'parking', text: 'E c’è un parcheggio vicino per la nostra auto a noleggio? Grazie, Laura' },
  { situation: 'S14', category: 'item_request', text: 'E sarebbe possibile avere anche un seggiolone? Grazie!' },
  { situation: 'S14', category: 'arrival_info', text: 'Il nostro volo è in ritardo, arriveremo verso l’una di notte. Va bene lo stesso?' },
  // History of the same stays, outside the 14 situations.
  { situation: 'history', category: 'cleanliness', text: 'Bonjour, we just arrived. There is hair in the shower and the floor is dusty. Not nice after a long trip.' },
  { situation: 'history', category: 'luggage_storage', text: 'Hi! Can we drop our bags before 3pm?' },
  { situation: 'history', category: 'late_checkout', text: 'Hallo, können wir morgen bis 12:30 auschecken? Unser Zug fährt erst um 14 Uhr.' },
  { situation: 'history', category: 'item_request', text: 'We arrived, everything is great, thank you! Where is the travel cot?' },
  { situation: 'history', category: 'arrival_info', text: 'What time can we check in?' },
  { situation: 'history', category: 'other', text: 'Hi! Can we invite a few friends for dinner on Friday?' },
]

// ---------------------------------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------------------------------

describe('part B playbooks', () => {
  it('parse with playbookApi.parse', () => {
    const set = playbookApi.parse(partBPlaybooks)
    expect(set.all).toHaveLength(partBPlaybooks.length)
    for (const playbook of partBPlaybooks) expect(set.byId[playbook.id]?.category).toBe(playbook.category)
  })

  it('cover exactly the part B categories, each once, all from CASE_CATEGORIES', () => {
    const categories = partBPlaybooks.map(playbook => playbook.category)
    expect(new Set(categories).size).toBe(categories.length)
    for (const category of categories) expect(CASE_CATEGORIES).toContain(category)
    expect([...categories].sort()).toEqual([...PART_B_CATEGORIES].sort())
    const ids = partBPlaybooks.map(playbook => playbook.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('have every LocalizedText in English and German', () => {
    const missing = partBPlaybooks.flatMap(playbook =>
      localizedTexts(playbook)
        .filter(({ text }) => text.en.trim() === '' || (text.de ?? '').trim() === '')
        .map(({ path }) => `${playbook.id}${path}`),
    )
    expect(missing).toEqual([])
  })

  it('label every option of every enum fact', () => {
    const unlabelled = partBPlaybooks.flatMap(playbook =>
      playbook.facts
        .filter(spec => spec.type === 'enum')
        .flatMap(spec => (spec.options ?? []).filter(option => spec.optionLabels?.[option] === undefined).map(option => `${playbook.id}:${spec.key}.${option}`)),
    )
    expect(unlabelled).toEqual([])
  })

  it('use only fact keys listed in STAY_FACTS', () => {
    const listed = new Set<string>([...Object.keys(STAY_FACTS), ...Object.values(RESERVED_FACTS)])
    const unlisted = partBPlaybooks.flatMap(playbook => factKeysUsed(playbook).filter(key => !listed.has(key)).map(key => `${playbook.id}:${key}`))
    expect(unlisted).toEqual([])
  })

  it('list no fact key that no playbook uses', () => {
    const used = new Set(partBPlaybooks.flatMap(factKeysUsed))
    expect(Object.keys(STAY_FACTS).filter(key => !used.has(key))).toEqual([])
  })

  it('follow <category>.<aspect> for fact keys', () => {
    for (const key of Object.keys(STAY_FACTS)) expect(key).toMatch(/^[a-z_]+(\.[a-z_]+)+$/)
  })

  describe('guest-facing text', () => {
    const people: unknown = JSON.parse(readFileSync(new URL('../../arbio-pack/data/people.json', import.meta.url), 'utf8'))
    const roles = new Set(['Technician', 'Cleaner', 'Owner'])
    const packNames = (Array.isArray(people) ? people : [])
      .filter(isRecord)
      .filter(person => roles.has(String(person.type)) || /cleaning partner/i.test(String(person.description)))
      .map(person => String(person.name))
    // Building managements named in the pack's knowledge, and first names of the cleaners.
    const names = [...packNames, 'HV Brandl', 'HV Sommer', 'Pichler', 'Kowalczyk', 'Olena', 'Mirela', 'Dario', 'Lechner', 'Reiter']

    it('finds the contractor names in the data pack', () => {
      expect(packNames).toContain('Haustechnik Kowalczyk')
      expect(packNames).toContain('CleanCrew Berlin')
    })

    const all = partBPlaybooks.flatMap(playbook =>
      guestTexts(playbook).flatMap(({ path, text }) =>
        Object.entries(text).flatMap(([language, value]) => (value === undefined ? [] : [{ where: `${playbook.id}.${path}.${language}`, value }])),
      ),
    )

    it('names no amount of money', () => {
      const offending = all.filter(({ value }) => /€|\beur\b|\beuro|\d+[.,]\d{2}\b/i.test(value))
      expect(offending.map(({ where }) => where)).toEqual([])
    })

    it('contains no code', () => {
      // Clock times are fine; four or more digits in a row, or digits with #, look like a door code.
      const offending = all.filter(({ value }) => /\d{4,}|\d+#/.test(value.replace(/\d{1,2}:\d{2}/g, '')))
      expect(offending.map(({ where }) => where)).toEqual([])
    })

    it('names no contractor, cleaner, owner or building management', () => {
      const offending = all.flatMap(({ where, value }) =>
        names.filter(name => value.toLowerCase().includes(name.toLowerCase())).map(name => `${where}: ${name}`),
      )
      expect(offending).toEqual([])
    })
  })

  describe('classifier examples cover the guests’ own words', () => {
    for (const { situation, category, text } of SITUATION_MESSAGES) {
      it(`${situation} → ${category}: ${text.slice(0, 60)}`, () => {
        expect(classify(text, partBPlaybooks)).toBe(category)
      })
    }

    it('covers every part B situation', () => {
      const situations = new Set(SITUATION_MESSAGES.map(entry => entry.situation))
      for (const id of ['S02', 'S05', 'S06', 'S07', 'S08', 'S09', 'S10', 'S11', 'S12', 'S13', 'S14']) expect(situations).toContain(id)
    })

    it('keep personal data out of the examples', () => {
      const examples = partBPlaybooks.flatMap(playbook => playbook.examples)
      for (const name of ['Fennwick', 'Laura', 'Lagos', 'Kanalgasse', '@', '+49', '+43']) {
        expect(examples.filter(example => example.includes(name))).toEqual([])
      }
    })
  })
})

describe('part B playbooks behave as Arbio works', () => {
  it('S02: a keypad that blinks red leads to the backup key, never to resending the same code', () => {
    const access = byCategory('access')
    const atDoor = facts({ 'access.status': 'code_not_working', 'access.layer': 'apartment_door', 'access.keypad_signal': 'blinks_red' })
    const unit = facts({ 'lock.backup.key_storage': 'keybox', 'lock.type': 'smart_lock' }, 'system')
    const steps = playbookApi.applicableSelfHelp(access, merge(atDoor, unit), []).map(step => step.id)
    expect(steps).toContain('go_to_backup_key')
    const actions = playbookApi.applicableSystemActions(access, merge(atDoor, unit), { confirmedOnly: true }).map(rule => rule.id)
    expect(actions).not.toContain('resend_personal_code')

    const atBox = merge(atDoor, unit, facts({ 'access.at_backup_key': true }))
    expect(playbookApi.applicableSystemActions(access, atBox, { confirmedOnly: true }).map(rule => rule.id)).toContain('send_backup_key_code')

    const work = playbookApi.applicableWork(access, merge(atBox, facts({ 'access.inside': true, 'access.backup_key_used': true })), { confirmedOnly: true })
    expect(work.map(rule => rule.id)).toEqual(expect.arrayContaining(['lock_not_reacting', 'backup_key_back']))
    expect(work.map(rule => rule.id)).not.toContain('no_way_in_on_call')
  })

  it('S02: the phone at 8 percent keeps the agent guiding; still outside after the steps, a person takes over', () => {
    const access = byCategory('access')
    const atDoor = facts({ 'access.status': 'code_not_working', 'access.layer': 'apartment_door', 'guest.phone_battery_low': true })
    expect(playbookApi.shouldHandOver(access, atDoor)).toBe(false)
    expect(playbookApi.shouldHandOver(access, merge(atDoor, facts({ 'access.inside': false })))).toBe(true)
  })

  it('access: still outside means on call and a held flat; a declined move means a full refund', () => {
    const access = byCategory('access')
    const outside = facts({ 'access.status': 'code_not_working', 'access.inside': false })
    const work = playbookApi.applicableWork(access, outside, { confirmedOnly: true }).map(rule => rule.id)
    expect(work).toEqual(expect.arrayContaining(['no_way_in_on_call', 'hold_flat_no_way_in']))
    const declined = merge(outside, facts({ 'guest.accepts_move': false }))
    expect(playbookApi.applicableCompensation(access, declined, { confirmedOnly: true }).map(rule => rule.id)).toEqual(['full_refund_move_declined'])
  })

  it('S06: no later check-out is granted before the cleaning partner agreed', () => {
    const late = byCategory('late_checkout')
    const asked = facts({ 'late_checkout.requested_time': '13:00', 'late_checkout.extent': 'within_two_hours' })
    expect(playbookApi.applicableSystemActions(late, asked, { confirmedOnly: true })).toEqual([])
    expect(playbookApi.applicableWork(late, asked, { confirmedOnly: true }).map(rule => rule.id)).toEqual(['ask_cleaning_partner'])
    const agreed = merge(asked, facts({ 'late_checkout.cleaning_ok': true }, 'contractor_reported'))
    const actions = playbookApi.applicableSystemActions(late, agreed, { confirmedOnly: true })
    expect(actions.map(rule => rule.id)).toEqual(['grant_late_checkout'])
    expect(actions[0]?.precondition).toEqual({ kind: 'gap_to_next_checkin_hours_gte', hours: 4 })
  })

  it('S06: an early check-in is not granted while the fee rule is unknown', () => {
    const early = byCategory('early_checkin')
    const ready = merge(
      facts({ 'early_checkin.requested_time': '09:00' }),
      facts({ 'early_checkin.cleaning_done': true }, 'contractor_reported'),
      facts({ 'early_checkin.repair_planned': false, 'stay.arrives_today': true }, 'system'),
    )
    expect(playbookApi.applicableSystemActions(early, ready, { confirmedOnly: true })).toEqual([])
    const withRule = merge(ready, facts({ 'early_checkin.fee_rule': 'free' }, 'staff_stated'))
    expect(playbookApi.applicableSystemActions(early, withRule, { confirmedOnly: true }).map(rule => rule.id)).toEqual(['grant_early_checkin'])
  })

  it('S05: garage directions only for a paid parking booking', () => {
    const parking = byCategory('parking')
    const atGarage = facts({ 'parking.topic': 'garage_access' })
    expect(playbookApi.applicableSelfHelp(parking, atGarage, []).map(step => step.id)).not.toContain('fetch_garage_remote')
    const booked = merge(atGarage, facts({ 'parking.booked': true }, 'system'))
    expect(playbookApi.applicableSelfHelp(parking, booked, []).map(step => step.id)).toContain('fetch_garage_remote')
  })

  it('cleanliness: a confirmed report goes to the cleaning partner, who decides the case', () => {
    const cleanliness = byCategory('cleanliness')
    const report = facts({ 'cleanliness.issue': 'dust_or_hair' })
    expect(playbookApi.applicableWork(cleanliness, report, { confirmedOnly: true }).map(rule => rule.id)).toContain('cleaning_partner_decides')
    const neither = merge(report, facts({ 'cleanliness.outcome': 'neither' }, 'contractor_reported'))
    expect(playbookApi.applicableCompensation(cleanliness, neither, { confirmedOnly: true }).map(rule => rule.id)).toEqual(['full_refund_not_clean'])
    expect(playbookApi.shouldHandOver(cleanliness, neither)).toBe(true)
  })

  it('S12: a review mention changes no compensation', () => {
    const claim = byCategory('compensation_claim')
    const base = merge(facts({ 'compensation_claim.problem_confirmed': true }, 'staff_stated'), facts({ 'problem.nights_affected': 1 }))
    const withReview = merge(base, facts({ 'guest.mentions_review': true }))
    const ids = (set: FactSet) => playbookApi.applicableCompensation(claim, set, { confirmedOnly: true }).map(rule => rule.id)
    expect(ids(withReview)).toEqual(ids(base))
  })

  it('S13: pets on request on the platform but forbidden in the house corrects the listing; free cancellation is a person’s decision', () => {
    const pets = byCategory('pets')
    const julia = merge(
      facts({ 'pets.kind': 'dog', 'pets.count': 1, 'pets.listing_said_allowed': true, 'guest.wants_free_cancellation': true }),
      facts({ 'pets.allowed': false, 'pets.max': 0 }, 'system'),
    )
    const work = playbookApi.applicableWork(pets, julia, { confirmedOnly: true }).map(rule => rule.id)
    expect(work).toEqual(expect.arrayContaining(['correct_listing', 'decide_free_cancellation']))
    expect(work).not.toContain('add_pet_to_booking')
    expect(playbookApi.shouldHandOver(pets, julia)).toBe(true)
  })

  it('S08: nothing is offered to the guest before a replacement is held', () => {
    const double = byCategory('double_booking')
    const paid = facts({ 'double_booking.both_paid': true }, 'system')
    expect(playbookApi.applicableWork(double, paid, { confirmedOnly: true }).map(rule => rule.id)).toEqual(['verify_overlap'])
    const found = merge(paid, facts({ 'double_booking.move_needed': true }, 'staff_stated'))
    const work = playbookApi.applicableWork(double, found, { confirmedOnly: true }).map(rule => rule.id)
    // The check is done once Central Ops has said a move is needed: its ticket closes.
    expect(work).toEqual(['hold_replacement'])
    expect(work).not.toContain('offer_the_move')
    const held = merge(found, facts({ 'double_booking.replacement_held': true }, 'staff_stated'))
    expect(playbookApi.applicableWork(double, held, { confirmedOnly: true }).map(rule => rule.id)).toContain('offer_the_move')
  })
})

describe('part B playbooks leave no guest without an answer (review findings)', () => {
  const work = (category: CaseCategory, set: FactSet) =>
    playbookApi.applicableWork(byCategory(category), set, { confirmedOnly: true }).map(rule => rule.id)
  const steps = (category: CaseCategory, set: FactSet) => playbookApi.applicableSelfHelp(byCategory(category), set, []).map(step => step.id)
  const actions = (category: CaseCategory, set: FactSet) =>
    playbookApi.applicableSystemActions(byCategory(category), set, { confirmedOnly: true }).map(rule => rule.id)

  it('every high rule is due within two hours and every emergency at once (Arbio: urgent at once, high within 2 h)', () => {
    const late = partBPlaybooks.flatMap(playbook =>
      playbook.work
        .filter(rule =>
          (rule.priority === 'emergency' && rule.due.kind !== 'asap') ||
          (rule.priority === 'high' && rule.due.kind === 'within_hours' && rule.due.hours > 2),
        )
        .map(rule => `${playbook.id}.${rule.id}`),
    )
    expect(late).toEqual([])
  })

  it('access: no guest text claims one code opens every door (Kanalblick has a monthly building code and a key box)', () => {
    const texts = guestTexts(byCategory('access')).flatMap(({ text }) => [text.en, text.de ?? ''])
    expect(texts.filter(text => /gate, the house door and the apartment door|Tor, Haustür und Wohnungstür/i.test(text))).toEqual([])
  })

  it('S02: without a lock.backup.location attribute the guest is still sent to the backup key', () => {
    const atDoor = facts({ 'access.status': 'code_not_working', 'access.layer': 'apartment_door', 'access.keypad_signal': 'blinks_red' })
    const unit = facts({ 'lock.backup.key_storage': 'keybox', 'lock.type': 'smart_lock' }, 'system')
    // go_to_backup_key needs lock.backup.location, which the pack does not produce, so the caller drops it.
    const goToBackup = byCategory('access').selfHelp.find(step => step.id === 'go_to_backup_key')
    expect(goToBackup?.requiresAttributes).toEqual(['lock.backup.location'])
    expect(actions('access', merge(atDoor, unit))).toEqual(['send_backup_key_directions'])
    const atBox = merge(atDoor, unit, facts({ 'access.at_backup_key': true }))
    expect(actions('access', atBox)).toEqual(['send_backup_key_code'])
  })

  it('S02: standing at the key box and then inside opens the key-back job, also without "I took the key"', () => {
    const inside = merge(
      facts({ 'access.status': 'code_not_working', 'access.layer': 'apartment_door', 'access.at_backup_key': true, 'access.inside': true }),
      facts({ 'lock.backup.key_storage': 'keybox' }, 'system'),
    )
    expect(work('access', inside)).toContain('backup_key_back')
  })

  it('S06: a "no" from the cleaning partner is told to the guest the same day', () => {
    const no = merge(facts({ 'late_checkout.requested_time': '13:00' }), facts({ 'late_checkout.cleaning_ok': false }, 'contractor_reported'))
    expect(steps('late_checkout', no)).toContain('late_checkout_declined')
    const step = byCategory('late_checkout').selfHelp.find(candidate => candidate.id === 'late_checkout_declined')
    expect(step?.requiresAttributes).toEqual([])
  })

  it('S06: "two hours later" counts from the flat’s own check-out time (Top 7 checks out at 10:00)', () => {
    const late = byCategory('late_checkout')
    const extent = late.facts.find(spec => spec.key === 'late_checkout.extent')
    expect(extent?.description).not.toMatch(/usually 11:00/)
    expect(late.facts.find(spec => spec.key === 'checkout.time')?.source).toBe('unit_attribute')
    // Cleaning agreed, but nobody could tell how far past the check-out: a person decides, nothing is granted.
    const agreed = merge(facts({ 'late_checkout.requested_time': '13:00' }), facts({ 'late_checkout.cleaning_ok': true }, 'contractor_reported'))
    expect(actions('late_checkout', agreed)).toEqual([])
    expect(playbookApi.shouldHandOver(late, agreed)).toBe(true)
  })

  it('cleanliness: pictures that look clean neither doubt the guest nor drop the case', () => {
    const cleanliness = byCategory('cleanliness')
    const verdict = cleanliness.facts.find(spec => spec.key === 'cleanliness.media_verdict')
    expect(verdict?.summary).toBeUndefined()
    const labels = Object.values(verdict?.optionLabels ?? {}).map(label => label.en)
    expect(labels.filter(label => /^clean$|closer look/i.test(label))).toEqual([])
    const looksClean = merge(facts({ 'cleanliness.issue': 'dust_or_hair' }), facts({ 'cleanliness.media_verdict': 'normal' }, 'system'))
    expect(work('cleanliness', looksClean)).toEqual([])
    expect(playbookApi.shouldHandOver(cleanliness, looksClean)).toBe(true)
  })

  it('item_request: a guest in a flat that lists no high chair gets it brought (Hofgarten Top 3 lists none)', () => {
    const inHouse = facts({ 'item_request.item': 'high_chair', 'stay.status': 'in_house' })
    expect(work('item_request', inHouse)).toEqual(['bring_during_stay'])
    const listed = merge(inHouse, facts({ 'equipment.high_chair.location': 'Kitchen' }, 'system'))
    expect(work('item_request', listed)).toEqual([])
    expect(steps('item_request', listed)).toEqual(['show_high_chair'])
    expect(work('item_request', merge(listed, facts({ 'item_request.found_in_flat': false })))).toEqual(['bring_during_stay'])
  })

  it('S14: an item for an upcoming stay is prepared, also when the stay status is not filled in', () => {
    expect(work('item_request', facts({ 'item_request.item': 'baby_cot', 'stay.status': 'upcoming' }))).toEqual(['set_up_before_arrival'])
    expect(work('item_request', facts({ 'item_request.item': 'high_chair' }))).toEqual(['set_up_before_arrival'])
    expect(work('item_request', facts({ 'item_request.item': 'high_chair', 'stay.status': 'checked_out' }))).toEqual([])
  })

  it('S13: "can I bring my dog?" in a flat without pets gets a plain no, before any cancellation request', () => {
    const asked = merge(facts({ 'pets.kind': 'dog', 'pets.count': 1 }), facts({ 'pets.allowed': false, 'pets.max': 0 }, 'system'))
    expect(steps('pets', asked)).toEqual(['pets_not_allowed'])
    const welcome = merge(facts({ 'pets.kind': 'dog', 'pets.count': 1 }), facts({ 'pets.allowed': true, 'pets.max': 1 }, 'system'))
    expect(steps('pets', welcome)).toEqual([])
    expect(work('pets', welcome)).toEqual(['add_pet_to_booking'])
  })

  it('S05: guests at the garage are never left without an answer when the booking shows no parking', () => {
    const atGarage = facts({ 'parking.topic': 'garage_access' })
    expect(work('parking', atGarage)).toEqual(['garage_access_unverified'])
    expect(work('parking', merge(atGarage, facts({ 'parking.booked': true }, 'system')))).toEqual([])
  })

  it('S07: a taken flat leads to one alternative instead of a closed ticket', () => {
    const asked = facts({ 'stay_extension.until': '2026-12-07' })
    expect(work('stay_extension', asked)).toEqual(['check_availability'])
    const taken = merge(asked, facts({ 'stay_extension.same_unit_available': false }, 'staff_stated'))
    expect(work('stay_extension', taken)).toEqual(['find_alternative'])
    expect(work('stay_extension', merge(taken, facts({ 'stay_extension.alternative_accepted': true })))).toEqual(['book_alternative'])
  })
})
