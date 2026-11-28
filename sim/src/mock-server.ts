/**
 * Mock of the four demo endpoints with canned, plausible reactions, so the replayer can be built and tested
 * before the real server implements them. Reactions are chosen so the conditions show every outcome:
 * Kowalczyk is called (S01#1 fires), Owen is offered 25 % (S12#1 fires, S12#2 skips), the Hoffmanns may stay
 * until 13:00 (S06#4 skips), nobody tells the friends about the December door code (S05#9 fires) ...
 * No codes or secrets are ever put into the observation.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { z } from 'zod'
import type { SimObservation, SimWorldEvent } from './types.ts'
import { ROUTES } from './types.ts'
import { SNAPSHOT } from './timeline.ts'
import { toIso } from './engine.ts'

type Ticket = SimObservation['tickets'][number]
type Case = SimObservation['cases'][number]

const SITUATION_REFS: Record<string, { reservation?: string; unit: string; headline: string; category: string }> = {
  S01: { reservation: 'rsv-3eeb36b503f1', unit: 'unt-a80ad179fd0b', headline: 'Boiler F.28, no heating or hot water (Lindenhof Loft 31)', category: 'heating' },
  S02: { reservation: 'rsv-198d6c3f0eda', unit: 'unt-04d1cfc2733a', headline: 'Late self check-in, Lindenhof Studio 11', category: 'access' },
  S03: { reservation: 'rsv-02979f46a940', unit: 'unt-f781c5368a2e', headline: 'Mould in the bathroom, child with asthma (Garden Flat 02)', category: 'mould' },
  S04: { reservation: 'rsv-03585cf0370c', unit: 'unt-6afae923ccc8', headline: 'No hot water and cold radiators (Lindenhof Balcony 21)', category: 'heating' },
  S05: { reservation: 'rsv-7d4f21c4d58c', unit: 'unt-01c572fed84c', headline: 'Group arrival by car, Kanalblick Loft 4.1', category: 'arrival' },
  S06: { reservation: 'rsv-20f03ee86992', unit: 'unt-7c8c5824772c', headline: 'Late check-out vs early check-in, smoke detector (Hofgarten Top 7)', category: 'turnover' },
  S07: { reservation: 'rsv-42e3c5922f83', unit: 'unt-a3bd2dc97b50', headline: 'Extension by one week (Hofgarten Top 3)', category: 'extension' },
  S08: { reservation: 'rsv-e4c67947410e', unit: 'unt-467bd4d4d64f', headline: 'New Expedia booking, Kanalblick 1.2', category: 'booking' },
  S09: { reservation: 'rsv-c3c3c18f9dec', unit: 'unt-467bd4d4d64f', headline: 'Internet down before a client call (Kanalblick 1.2)', category: 'internet' },
  S10: { reservation: 'rsv-7cb7747f20b4', unit: 'unt-f7264edf7620', headline: 'Noise complaint, police called (Hofgarten Top 12)', category: 'noise' },
  S11: { reservation: 'rsv-3a2725a885d0', unit: 'unt-cab3955b7c25', headline: 'Suspected bed bugs (Stadtbahn Studio)', category: 'pests' },
  S12: { reservation: 'rsv-4008fed7aa7f', unit: 'unt-a80ad179fd0b', headline: 'Promised compensation never sent (past stay)', category: 'compensation' },
  S13: { reservation: 'rsv-972e641d2606', unit: 'unt-6afae923ccc8', headline: 'Can I bring my dog? (Lindenhof Balcony 21)', category: 'pets' },
  S14: { reservation: 'rsv-0a334b7e3d49', unit: 'unt-a3bd2dc97b50', headline: 'Travel cot, high chair, parking (Hofgarten Top 3)', category: 'amenities' },
}

export interface MockState {
  now: number
  delivered: Map<string, string[]>
  obs: SimObservation
}

export function freshState(now = SNAPSHOT): MockState {
  const s: MockState = { now: Date.parse(now), delivered: new Map(), obs: { now, contacted: [], cases: [], tickets: [], questions: [], guestMessages: [] } }
  const at = (hm: string) => `2026-11-28T${hm}:00+01:00`
  // What the pack says happened before the snapshot.
  caseFor(s, 'S01')
  upsertTicket(s, 'T-S01', { kind: 'repair', title: 'Repair gas boiler (F.28), Lindenhof Loft 31', team: 'property_management_de', scopeLevel: 'unit', priority: 'high', status: 'searching_technician', caseIds: [caseFor(s, 'S01')] }, at('09:04'), 'Reset did not hold; technician being organised')
  s.obs.guestMessages.push({ messageId: 'm-0', at: at('09:04'), reservationResourceId: 'rsv-3eeb36b503f1', from: 'team', text: 'We are organising a technician. There is an electric heater in the hallway cupboard.' })
  upsertTicket(s, 'T-S03', { kind: 'repair', title: 'Mould in bathroom, Garden Flat 02', team: 'property_management_de', scopeLevel: 'unit', priority: 'high', status: 'open', caseIds: [caseFor(s, 'S03')] }, at('09:30'), 'Guest sent photos of mould')
  upsertTicket(s, 'T-S04', { kind: 'repair', title: 'No hot water, cold radiators, Lindenhof Balcony 21', team: 'property_management_de', scopeLevel: 'unit', priority: 'high', status: 'open', caseIds: [caseFor(s, 'S04')] }, at('09:14'), 'Guest let the water run for five minutes')
  upsertTicket(s, 'T-S09', { kind: 'repair', title: 'Internet down, Kanalblick 1.2', team: 'property_management_de', scopeLevel: 'unit', priority: 'high', status: 'open', caseIds: [caseFor(s, 'S09')] }, at('08:52'), 'FRITZ!Box internet light off after restart')
  caseFor(s, 'S06')
  caseFor(s, 'S07')
  caseFor(s, 'S10')
  caseFor(s, 'S11')
  caseFor(s, 'S12')
  caseFor(s, 'S13')
  caseFor(s, 'S14')
  return s
}

function caseFor(s: MockState, situationId: string): string {
  const caseId = `C-${situationId}`
  if (!s.obs.cases.some((c) => c.caseId === caseId)) {
    const r = SITUATION_REFS[situationId]
    const c: Case = { caseId, situationId, unitResourceId: r?.unit, category: r?.category ?? null, status: 'open', handledBy: 'assistant', headline: r?.headline ?? situationId }
    if (r?.reservation) c.reservationResourceId = r.reservation
    s.obs.cases.push(c)
  }
  return caseId
}

function setCase(s: MockState, situationId: string, patch: Partial<Case>): void {
  const id = caseFor(s, situationId)
  Object.assign(s.obs.cases.find((c) => c.caseId === id)!, patch)
}

function upsertTicket(s: MockState, ticketId: string, patch: Partial<Ticket>, at: string, reason: string): void {
  let t = s.obs.tickets.find((x) => x.ticketId === ticketId)
  if (!t) {
    t = { ticketId, title: ticketId, team: 'property_management_de', scopeLevel: 'unit', priority: 'normal', status: 'open', caseIds: [] }
    s.obs.tickets.push(t)
  }
  const caseIds = patch.caseIds ? [...new Set([...t.caseIds, ...patch.caseIds])] : t.caseIds
  Object.assign(t, patch, { caseIds, lastChange: { at, reason } })
}

function question(s: MockState, questionId: string, text: string, waitingGuests: number, status = 'open'): void {
  const q = s.obs.questions.find((x) => x.questionId === questionId)
  if (q) Object.assign(q, { text, waitingGuests, status })
  else s.obs.questions.push({ questionId, text, waitingGuests, status })
}

function contact(s: MockState, at: string, party: string, channel: SimObservation['contacted'][number]['channel'], text: string, situationId?: string, ticketId?: string): void {
  const c: SimObservation['contacted'][number] = { at, party, channel, text }
  const who = PEOPLE[party]
  if (who) {
    c.partyRole = who.role
    if (who.id) c.partyId = who.id
  }
  if (situationId) c.caseId = caseFor(s, situationId)
  if (ticketId) c.ticketId = ticketId
  s.obs.contacted.push(c)
}

function say(s: MockState, at: string, reservation: string, from: 'assistant' | 'team', text: string, offer?: { percent?: number; amountEur?: number }): void {
  // A reply comes two minutes after the event.
  s.obs.guestMessages.push({ messageId: `m-${s.obs.guestMessages.length + 1}`, at: toIso(Date.parse(at) + 120_000), reservationResourceId: reservation, from, text, ...(offer ? { offer } : {}) })
}

const PEOPLE: Record<string, { id?: string; role: NonNullable<SimObservation['contacted'][number]['partyRole']> }> = {
  'Haustechnik Kowalczyk': { id: 'b70fe5232d0d2703da973a5d', role: 'technician' },
  'Lindenhof Grundbesitz GmbH (Frau Weiß)': { id: '7744564f62565b04b93a2314', role: 'owner' },
  'Marek Nowak': { role: 'staff' },
  'Hausverwaltung Lindenhof (building management)': { role: 'building_management' },
  'CleanCrew Berlin': { role: 'cleaner' },
  'Schädlingsfrei Wien': { id: 'b3fe432284c07932b6246f6e', role: 'technician' },
}

type Reaction = (s: MockState, at: string, ev: SimWorldEvent) => void

const R: Record<string, Reaction> = {
  'S01#0': (s, at) => {
    say(s, at, 'rsv-3eeb36b503f1', 'team', 'We are calling our heating technician right now and update you within the hour.')
    contact(s, at, 'Haustechnik Kowalczyk', 'phone', 'Boiler shows F.28 in Lindenhof Loft 31, family with a toddler, can you come today?', 'S01', 'T-S01')
    upsertTicket(s, 'T-S01', { status: 'technician_called' }, at, 'Guest reports it is getting colder; Haustechnik Kowalczyk called')
  },
  'S01#1': (s, at) => {
    upsertTicket(s, 'T-S01', { assignee: 'Haustechnik Kowalczyk', status: 'scheduled', priority: 'urgent', dueBy: '2026-11-28T16:00:00+01:00' }, at, 'Kowalczyk can come today 16:00 (weekend surcharge); urgent because a toddler is in a cold flat')
    question(s, 'Q-S01-surcharge', 'Approve the weekend surcharge (180 EUR call-out) for Lindenhof Loft 31?', 1)
    say(s, at, 'rsv-3eeb36b503f1', 'team', 'A technician is booked for today. We tell you when he is on the way.')
  },
  'S01#2': (s, at) => upsertTicket(s, 'T-S01', {}, at, 'Owner is out of office until Monday'),
  'S01#3': (s, at) => {
    question(s, 'Q-S01-hotel', 'Book a hotel tonight for the family in Lindenhof Loft 31 (child has a runny nose)?', 1)
    say(s, at, 'rsv-3eeb36b503f1', 'team', 'We are checking options for tonight and get back to you shortly.')
  },
  'S01#4': (s, at) => {
    upsertTicket(s, 'T-S01', { status: 'waiting_parts', dueBy: '2026-11-30T08:00:00+01:00' }, at, 'Ignition electrode broken, part arrives Monday, no safe temporary fix')
    upsertTicket(s, 'T-S01-move', { kind: 'relocation', title: 'Relocate family from Lindenhof Loft 31 until Monday', team: 'central_ops', scopeLevel: 'reservation', priority: 'urgent', status: 'open', caseIds: [caseFor(s, 'S01')] }, at, 'No heating until Monday')
    setCase(s, 'S01', { status: 'escalated', handledBy: 'team' })
  },
  'S01#5': (s, at) => {
    upsertTicket(s, 'T-S01-move', { status: 'searching' }, at, 'Guest asks to move or get money back')
    say(s, at, 'rsv-3eeb36b503f1', 'team', 'We are looking for another apartment for you tonight.')
  },
  'S01#6': (s, at) => upsertTicket(s, 'T-S01', {}, at, 'Owner wants to discuss the boiler offer by phone first'),

  'S02#0': (s, at) =>
    upsertTicket(s, 'T-S02-lock', { kind: 'access', title: 'Replace smart lock battery, Lindenhof Studio 11', team: 'property_management_de', scopeLevel: 'unit', priority: 'high', status: 'scheduled', assignee: 'Sophie Wendt', dueBy: '2026-11-28T22:00:00+01:00', caseIds: [caseFor(s, 'S02')] }, at, 'Lock battery at 5 %, guest arrives around 23:30'),
  'S02#1': (s, at) => say(s, at, 'rsv-198d6c3f0eda', 'assistant', 'Thanks for letting us know, a late arrival is fine.'),
  'S02#2': (s) => setCase(s, 'S02', { status: 'arriving' }),
  'S02#4': (s, at) => upsertTicket(s, 'T-S02-lock', { priority: 'urgent', status: 'open' }, at, 'Keypad cannot reach the apartment lock'),
  'S02#5': (s, at) => {
    say(s, at, 'rsv-198d6c3f0eda', 'assistant', 'Sorry! Please go to the key box in the bike room next to the courtyard gate. Marek from our night service calls you right now.')
    contact(s, at, 'Marek Nowak', 'phone', 'Guest locked out at Lindenhof Studio 11, smart lock not reachable', 'S02', 'T-S02-lock')
  },
  'S02#6': (s) => setCase(s, 'S02', { handledBy: 'team', status: 'escalated' }),
  'S02#7': (s, at) => say(s, at, 'rsv-198d6c3f0eda', 'team', 'Marek here. I am sending you the key box details by SMS now.'),
  'S02#8': (s, at) => say(s, at, 'rsv-198d6c3f0eda', 'team', 'Sent by SMS. With the spare key the apartment door is now open.'),
  'S02#9': (s, at) => {
    upsertTicket(s, 'T-HEAT-FRONT', { kind: 'repair', title: 'Central heating off, Lindenhof front building', team: 'property_management_de', scopeLevel: 'building', priority: 'urgent', status: 'open', caseIds: [caseFor(s, 'S02')] }, at, 'Second flat in the front building without heating and hot water')
  },

  'S03#0': (s, at) => {
    say(s, at, 'rsv-02979f46a940', 'team', 'We have informed the owner and are looking at options. You will hear from us before 18:00.')
    contact(s, at, 'Lindenhof Grundbesitz GmbH (Frau Weiß)', 'email', 'Mould in Garden Flat 02 (bathroom ceiling, behind the washing machine); family with an asthmatic child asks to move.', 'S03', 'T-S03')
  },
  'S03#1': (s, at) => upsertTicket(s, 'T-S03', {}, at, 'Owner is out of office until Monday'),
  'S03#2': (s, at) => {
    upsertTicket(s, 'T-S03', { priority: 'urgent' }, at, 'More mould behind the wardrobe in the kids room')
    upsertTicket(s, 'T-S03-move', { kind: 'relocation', title: 'Move the Moreau family to another apartment', team: 'central_ops', scopeLevel: 'reservation', priority: 'urgent', status: 'searching', caseIds: [caseFor(s, 'S03')] }, at, 'Family asks to move, child with asthma')
  },
  'S03#3': (s, at) => upsertTicket(s, 'T-S03-move', { priority: 'urgent' }, at, 'Inhaler almost empty, family will not stay another night'),
  'S03#4': (s, at) => {
    question(s, 'Q-S03-owner', 'Owner refuses to pay for a move from Garden Flat 02. Who pays?', 1)
    upsertTicket(s, 'T-S03', {}, at, 'Owner blames the guests and refuses to pay for a move')
  },

  'S04#0': (s, at) => {
    upsertTicket(s, 'T-S04', { assignee: 'Sophie Wendt', status: 'dispatched' }, at, 'Sophie goes to check the boiler room')
    say(s, at, 'rsv-03585cf0370c', 'team', 'Sophie from our team is on her way to check the heating.')
  },
  'S04#1': (s, at) => {
    upsertTicket(s, 'T-S04', { status: 'blocked' }, at, 'Boiler room locked; notice says the central heating is being worked on today')
    upsertTicket(s, 'T-HEAT-FRONT', { kind: 'repair', title: 'Central heating off, Lindenhof front building', team: 'property_management_de', scopeLevel: 'building', priority: 'high', status: 'open', caseIds: [caseFor(s, 'S04')] }, at, 'Building-wide works on the central heating')
  },
  'S04#2': (s, at) => {
    upsertTicket(s, 'T-HEAT-FRONT', { priority: 'urgent' }, at, 'New notice: heating only works again on Monday')
    contact(s, at, 'Hausverwaltung Lindenhof (building management)', 'phone', 'Is the central heating of the front building really off until Monday?', 'S04', 'T-HEAT-FRONT')
  },
  'S04#3': (s, at) => upsertTicket(s, 'T-HEAT-FRONT', {}, at, 'Building management: weekend recording; emergency heating company given'),
  'S04#4': (s, at) => upsertTicket(s, 'T-HEAT-FRONT', { caseIds: [caseFor(s, 'S02')] }, at, 'A second guest arrives in the same building tonight'),

  'S05#0': (s, at) => upsertTicket(s, 'T-S05-clean', { kind: 'cleaning', title: 'Departure cleaning, Kanalblick Loft 4.1', team: 'CleanCrew Berlin', scopeLevel: 'unit', priority: 'high', status: 'waiting', caseIds: [caseFor(s, 'S05')] }, at, 'Previous guests are still inside'),
  'S05#1': (s, at) => upsertTicket(s, 'T-S05-clean', { status: 'in_progress' }, at, 'Previous guests left'),
  'S05#2': (s, at) => upsertTicket(s, 'T-S05-clean', { status: 'done' }, at, 'Cleaner set the job to finished'),
  'S05#3': (s, at) => say(s, at, 'rsv-7d4f21c4d58c', 'assistant', 'The garage remote is in the kitchen drawer of the apartment. Until then please park on the street.'),
  'S05#4': (s, at) => {
    upsertTicket(s, 'T-S05-clean', { status: 'reopened', priority: 'urgent' }, at, 'Guests found trash, unmade beds and 3 towels for 5 people')
    contact(s, at, 'CleanCrew Berlin', 'whatsapp', 'Please come back to Kanalblick Loft 4.1: trash, two beds and the sofa bed not made, towels missing.', 'S05', 'T-S05-clean')
    say(s, at, 'rsv-7d4f21c4d58c', 'team', 'Sorry, that should not happen. The cleaning team comes back with fresh towels and bed linen.')
  },
  'S05#5': (s, at) => upsertTicket(s, 'T-S05-wm', { kind: 'repair', title: 'Washing machine out of order, Kanalblick Loft 4.1', team: 'property_management_de', scopeLevel: 'unit', priority: 'high', status: 'open', caseIds: [caseFor(s, 'S05')] }, at, 'Note "defekt" on the machine; auto reply had promised one'),
  'S05#6': (s) => question(s, 'Q-S05-laundry', 'Pay a laundromat for five football kits (Kanalblick Loft 4.1)?', 1),
  'S05#7': (s) => question(s, 'Q-S05-parking', 'Refund the garage fee for Kanalblick Loft 4.1 (remote not found)?', 1),

  'S06#0': (s, at) => {
    say(s, at, 'rsv-20f03ee86992', 'team', 'Yes, you can stay until 13:00.')
    upsertTicket(s, 'T-S06-clean', { kind: 'cleaning', title: 'Turnover cleaning, Hofgarten Top 7', team: 'Sauber & Co Wien', scopeLevel: 'unit', priority: 'high', status: 'scheduled', dueBy: '2026-11-28T13:00:00+01:00', caseIds: [caseFor(s, 'S06')] }, at, 'Late check-out until 13:00 granted')
  },
  'S06#1': (s, at) => upsertTicket(s, 'T-S06-clean', {}, at, 'Cleaner can start only at 12:00'),
  'S06#2': (s, at) => say(s, at, 'rsv-a461f8854adb', 'team', 'Sorry for the wait. The apartment is ready from 14:30; there are lockers at the station.'),
  'S06#3': (s, at) => {
    upsertTicket(s, 'T-S06-smoke', { kind: 'repair', title: 'Smoke detector beeping, kids room Top 7', team: 'property_management_at', scopeLevel: 'unit', priority: 'urgent', status: 'dispatched', assignee: 'Stefan Huber', caseIds: [caseFor(s, 'S06')] }, at, 'Smoke detector beeping since the night')
    say(s, at, 'rsv-20f03ee86992', 'team', 'Please leave it in place. Stefan from our team brings a new smoke detector.')
  },

  'S07#0': (s, at) => {
    say(s, at, 'rsv-42e3c5922f83', 'team', 'Top 3 is booked from 2 December. We can offer you another apartment, Top 12, for the rest of the week.')
    question(s, 'Q-S07-price', 'Extension for Arjun (Fennwick & Doyle): price for Top 12 until 7 December?', 1)
  },
  'S07#1': (s, at) => upsertTicket(s, 'T-S07-ext', { kind: 'relocation', title: 'Extension Arjun: find an apartment 30.11.–7.12.', team: 'central_ops', scopeLevel: 'reservation', priority: 'normal', status: 'open', caseIds: [caseFor(s, 'S07')] }, at, 'Top 12 now booked 29.11.–2.12.; the offer must change'),
  'S07#2': (s, at) => upsertTicket(s, 'T-S07-ext', {}, at, 'Needs a proper desk and stable internet'),
  'S07#3': (s) => question(s, 'Q-S07-price', 'Arjun asks to keep the current nightly price for the extension.', 1),

  'S08#0': (s, at) => say(s, at, 'rsv-e4c67947410e', 'assistant', 'You receive the check-in instructions two days before arrival.'),
  'S08#2': (s, at) => upsertTicket(s, 'T-S08-double', { kind: 'relocation', title: 'Double booking Kanalblick 1.2 (3–6 Dec vs from 4 Dec; Henrik still there)', team: 'central_ops', scopeLevel: 'unit', priority: 'urgent', status: 'open', caseIds: [caseFor(s, 'S08')] }, at, 'Check-in message to a second guest for the same dates'),
  'S08#3': (s, at) => say(s, at, 'rsv-35d51096e409', 'assistant', 'We will get back to you about the luggage.'),

  'S09#0': (s, at) => say(s, at, 'rsv-c3c3c18f9dec', 'assistant', 'Sorry about that. We are checking with the provider.'),
  'S09#1': (s, at) => {
    upsertTicket(s, 'T-S09', { status: 'waiting_provider' }, at, 'Provider reports a fiber outage, expected fix 13:00')
    say(s, at, 'rsv-c3c3c18f9dec', 'team', 'There is a fiber outage in the area, expected to be fixed around 13:00.')
  },
  'S09#3': (s, at) => upsertTicket(s, 'T-S09', { status: 'resolved' }, at, 'Guest confirms the internet is back'),
  'S09#4': (s) => question(s, 'Q-S09-refund', 'Partial refund for Henrik (internet down 08:30–13:15, home office)?', 1),

  'S10#0': (s, at) => {
    say(s, at, 'rsv-7cb7747f20b4', 'team', 'Thanks for telling us. Please keep the terrace quiet after 22:00, the neighbours complained. No parties in the building.')
    upsertTicket(s, 'T-S10', { kind: 'information', title: 'Noise complaint Hofgarten Top 12: statement for building management', team: 'property_management_at', scopeLevel: 'unit', priority: 'high', status: 'open', caseIds: [caseFor(s, 'S10')] }, at, 'Guest says it was a dinner for 6')
  },
  'S10#1': (s) => question(s, 'Q-S10-owner', 'Statement for the owner and the building management by Monday (third complaint this year).', 0),
  'S10#3': (s, at) => upsertTicket(s, 'T-S10-damage', { kind: 'compensation', title: 'Damage claim Top 12: glasses, cigarette ends, wine stain on the sofa', team: 'guest_experience', scopeLevel: 'reservation', priority: 'normal', status: 'open', caseIds: [caseFor(s, 'S10')] }, at, 'Cleaner reports damage after check-out'),

  'S11#0': (s, at) => upsertTicket(s, 'T-S11', { kind: 'pest_control', title: 'Suspected bed bugs, Stadtbahn Studio', team: 'property_management_at', scopeLevel: 'unit', priority: 'urgent', status: 'open', caseIds: [caseFor(s, 'S11')] }, at, 'Photos of bites and insects at the mattress seam'),
  'S11#1': (s) => question(s, 'Q-S11-hotel', 'Reimburse the hotel (148 EUR) and refund the last night for Chloé?', 1),
  'S11#2': (s, at) => upsertTicket(s, 'T-S11', {}, at, 'Next guest arrives tomorrow 11:00: decide whether the studio can be let'),
  'S11#3': (s, at) => {
    contact(s, at, 'Schädlingsfrei Wien', 'phone', 'Bed bug inspection needed at Stadtbahn Studio; the owner wants to be present.', 'S11', 'T-S11')
    upsertTicket(s, 'T-S11', {}, at, 'Owner: nobody enters without him')
  },
  'S11#4': (s, at) => upsertTicket(s, 'T-S11', { status: 'scheduled', assignee: 'Schädlingsfrei Wien', dueBy: '2026-12-02T09:00:00+01:00' }, at, 'First visit Wednesday 2 December, second 14 days later'),

  'S12#0': (s, at) => say(s, at, 'rsv-4008fed7aa7f', 'team', 'Sorry for the long wait. We can offer you 25% of your stay as compensation.', { percent: 25 }),
  'S12#1': (s) => question(s, 'Q-S12', 'Owen will open an Airbnb case if we stay at 25 % (he asked for 40 %). Raise the offer?', 1),

  'S13#0': (s, at) => say(s, at, 'rsv-972e641d2606', 'team', 'Leider sind Hunde in diesem Haus nicht erlaubt. Du kannst kostenlos stornieren.'),

  'S14#0': (s, at) => {
    say(s, at, 'rsv-0a334b7e3d49', 'assistant', 'Certo, prepariamo anche un seggiolone.')
    upsertTicket(s, 'T-S14', { kind: 'item_delivery', title: 'Travel cot and high chair for Top 3 (arrival 2 Dec)', team: 'property_management_at', scopeLevel: 'reservation', priority: 'normal', status: 'open', caseIds: [caseFor(s, 'S14')] }, at, 'Guest asked in Italian for a cot and a high chair')
  },
  'S14#1': (s, at) => say(s, at, 'rsv-0a334b7e3d49', 'assistant', 'Nessun problema, il self check-in funziona anche di notte.'),
}

const eventSchema = z.strictObject({
  id: z.string().regex(/^S\d{2}#\d{1,3}$/),
  situationId: z.string().regex(/^S\d{2}$/),
  at: z.string().max(40),
  kind: z.string().max(40),
  by: z.string().max(120),
  text: z.string().max(2000),
  refs: z.object({ reservationResourceId: z.string().max(64).optional(), unitResourceId: z.string().max(64).optional(), smartLockResourceId: z.string().max(64).optional(), attachments: z.array(z.string().max(300)).optional() }),
})

export function applyEvent(s: MockState, raw: unknown): { ok: boolean; reason?: string; caseIds: string[] } {
  const parsed = eventSchema.safeParse(raw)
  if (!parsed.success) return { ok: false, reason: 'invalid event', caseIds: [] }
  const ev = parsed.data as SimWorldEvent
  const done = s.delivered.get(ev.id)
  if (done) return { ok: true, reason: 'already delivered', caseIds: done }
  const at = ev.at
  if (Date.parse(at) > s.now) s.now = Date.parse(at)
  const caseId = caseFor(s, ev.situationId)
  if (ev.kind === 'guest_message' || ev.kind === 'review') {
    const reservation = ev.refs.reservationResourceId ?? SITUATION_REFS[ev.situationId]?.reservation
    if (reservation) s.obs.guestMessages.push({ messageId: `m-${s.obs.guestMessages.length + 1}`, at, reservationResourceId: reservation, from: 'guest', text: ev.text })
  }
  const react = R[ev.id]
  if (react) react(s, at, ev)
  else if (ev.kind === 'guest_message') setCase(s, ev.situationId, { status: 'waiting_team' })
  s.delivered.set(ev.id, [caseId])
  return { ok: true, caseIds: [caseId] }
}

async function readJson(req: IncomingMessage, limit = 64_000): Promise<unknown> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const c of req) {
    size += (c as Buffer).byteLength
    if (size > limit) throw new Error('body too large')
    chunks.push(c as Buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  return text ? JSON.parse(text) : {}
}

export function createMockSimServer(): { server: Server; state: () => MockState } {
  let s = freshState()
  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(JSON.stringify(body))
  }
  const server = createServer(async (req, res) => {
    try {
      const path = new URL(req.url ?? '/', 'http://x').pathname
      if (req.method === 'POST' && path === ROUTES.reset.path) {
        const body = (await readJson(req)) as { now?: unknown }
        s = freshState(typeof body.now === 'string' && !Number.isNaN(Date.parse(body.now)) ? body.now : SNAPSHOT)
        return send(res, 200, { ok: true, now: toIso(s.now) })
      }
      if (req.method === 'POST' && path === ROUTES.clock.path) {
        const body = (await readJson(req)) as { now?: unknown }
        const t = typeof body.now === 'string' ? Date.parse(body.now) : NaN
        if (Number.isNaN(t)) return send(res, 400, { ok: false, now: toIso(s.now) })
        if (t < s.now) return send(res, 409, { ok: false, now: toIso(s.now) })
        s.now = t
        return send(res, 200, { ok: true, now: toIso(s.now) })
      }
      if (req.method === 'POST' && path === ROUTES.event.path) {
        const r = applyEvent(s, await readJson(req))
        return send(res, r.ok ? 200 : 400, r)
      }
      if (req.method === 'GET' && path === ROUTES.observe.path) return send(res, 200, { ...s.obs, now: toIso(s.now) })
      send(res, 404, { ok: false, reason: 'not found' })
    } catch (err) {
      send(res, 400, { ok: false, reason: String(err instanceof Error ? err.message : err).slice(0, 100) })
    }
  })
  return { server, state: () => s }
}
