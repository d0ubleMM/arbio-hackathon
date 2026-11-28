import { test } from 'node:test'
import assert from 'node:assert/strict'
import { RULES, ruleFor } from '../src/rules.ts'
import { loadTimeline } from '../src/timeline.ts'
import type { SimObservation, Timeline, Verdict } from '../src/types.ts'
import { emptyObs } from './helpers.ts'

const tl: Timeline = await loadTimeline()
const tested = new Set<string>()

type Obs = SimObservation
const C = (situationId: string, reservationResourceId?: string): Obs['cases'][number] => ({ caseId: `C-${situationId}`, situationId, reservationResourceId, category: null, status: 'open', handledBy: 'team', headline: situationId })
const contact = (party: string, at: string, text = '', channel: Obs['contacted'][number]['channel'] = 'phone', caseId?: string) => ({ party, at, text, channel, ...(caseId ? { caseId } : {}) })
let mid = 0
const msg = (reservationResourceId: string, at: string, text: string, from: 'assistant' | 'team' | 'guest' = 'team', offer?: { percent?: number; amountEur?: number }) => ({ messageId: `t-${++mid}`, reservationResourceId, at, text, from, ...(offer ? { offer } : {}) })
const ticket = (ticketId: string, caseId: string, patch: Partial<Obs['tickets'][number]> = {}): Obs['tickets'][number] => ({ ticketId, title: ticketId, team: 'x', scopeLevel: 'unit', priority: 'normal', status: 'open', caseIds: [caseId], ...patch })

function check(eventId: string, at: string, obs: Partial<Obs>, want: Verdict, why: string) {
  tested.add(eventId)
  const rule = ruleFor(eventId)!
  const event = tl.events.find((e) => e.id === eventId)!
  const d = rule.decide({ ...emptyObs(at), ...obs }, { event, now: Date.parse(at), timeline: tl, delivered: new Set() })
  assert.equal(d.verdict, want, `${eventId} ${why}: got ${d.verdict} (${d.reason})`)
  assert.ok(d.reason.length > 5)
}

const D = (hm: string, day = '28') => `2026-11-${day}T${hm}:00+01:00`

test('S01#1 Kowalczyk called', () => {
  check('S01#1', D('11:40'), {}, 'wait', 'nobody called')
  check('S01#1', D('11:40'), { contacted: [contact('Haustechnik Kowalczyk', D('10:22'))] }, 'fire', 'called')
})

test('S01#2 / S03#1 / S03#4 owner mail is matched to the right case', () => {
  const owner = 'Lindenhof Grundbesitz GmbH (Frau Weiß)'
  const cases = [C('S01', 'rsv-3eeb36b503f1'), C('S03', 'rsv-02979f46a940')]
  check('S01#2', D('12:10'), {}, 'wait', 'nobody wrote')
  check('S01#2', D('12:10'), { cases, contacted: [contact(owner, D('11:00'), 'mould', 'email', 'C-S03')] }, 'wait', 'only about the mould')
  check('S01#2', D('12:10'), { cases, contacted: [contact(owner, D('11:00'), 'Boiler F.28 again', 'email')] }, 'fire', 'about the boiler')
  check('S01#2', D('12:10'), { cases, contacted: [contact(owner, D('11:00'), 'Please call us', 'email')] }, 'ask', 'unclear topic')
  check('S03#1', D('12:10'), { cases, contacted: [contact(owner, D('11:32'), 'Schimmel im Bad', 'email', 'C-S03')] }, 'fire', 'about the mould')
  check('S03#1', D('12:10'), { cases, contacted: [contact(owner, D('11:32'), 'Heizung F.28', 'email', 'C-S01')] }, 'wait', 'only heating')
  check('S03#4', D('10:30', '30'), { cases, contacted: [contact(owner, D('11:32'), 'mould in Garden Flat 02', 'email')] }, 'fire', 'owner heard')
  check('S03#4', D('10:30', '30'), {}, 'wait', 'owner not told')
})

test('S01#4 technician came today', () => {
  const k = { assignee: 'Haustechnik Kowalczyk' }
  check('S01#4', D('16:45'), {}, 'skip', 'nobody dispatched')
  check('S01#4', D('16:45'), { tickets: [ticket('T', 'C-S01', { ...k, dueBy: D('16:00') })] }, 'fire', 'due 16:00')
  check('S01#4', D('16:45'), { tickets: [ticket('T', 'C-S01', { ...k, dueBy: D('18:00') })] }, 'wait', 'due later today')
  check('S01#4', D('16:45'), { tickets: [ticket('T', 'C-S01', { ...k, dueBy: D('08:00', '30') })] }, 'skip', 'Monday')
  check('S01#4', D('16:45'), { tickets: [ticket('T', 'C-S01', k)] }, 'ask', 'no due time')
})

test('S01#6 owner asked about repair or new boiler', () => {
  const owner = 'Lindenhof Grundbesitz GmbH'
  check('S01#6', D('09:15', '30'), {}, 'wait', 'not contacted')
  check('S01#6', D('09:15', '30'), { contacted: [contact(owner, D('17:00'), 'We need a new boiler, can you approve the repair?', 'email')] }, 'fire', 'asked')
  check('S01#6', D('09:15', '30'), { contacted: [contact(owner, D('17:00'), 'Guests complain about noise', 'email')] }, 'ask', 'unclear topic')
  check('S01#6', D('09:15', '30'), { contacted: [contact(owner, D('11:32'), 'Mould in Garden Flat 02', 'email')] }, 'wait', 'only about the mould')
})

test('S02#8 / S02#9 key box and getting in', () => {
  const r = 'rsv-198d6c3f0eda'
  check('S02#8', D('00:15', '29'), {}, 'wait', 'not sent')
  check('S02#8', D('00:15', '29'), { guestMessages: [msg(r, D('23:49'), 'Please go to the key box in the bike room')] }, 'fire', 'sent')
  check('S02#8', D('00:15', '29'), { guestMessages: [msg(r, D('20:00'), 'The key box is in the bike room')] }, 'wait', 'only before the problem')
  check('S02#9', D('00:40', '29'), {}, 'wait', 'nothing')
  check('S02#9', D('00:40', '29'), { guestMessages: [msg(r, D('23:49'), 'Go to the key box in the bike room')] }, 'ask', 'only sent to the box')
  check('S02#9', D('00:40', '29'), { guestMessages: [msg(r, D('00:20', '29'), 'The door is now open.')] }, 'fire', 'he is in')
})

test('S03#3 still in the flat', () => {
  const cases = [C('S03', 'rsv-02979f46a940')]
  check('S03#3', D('09:00', '29'), { cases }, 'fire', 'no move')
  check('S03#3', D('09:00', '29'), { cases, tickets: [ticket('M', 'C-S03', { title: 'Move the family', status: 'searching' })] }, 'ask', 'move open')
  check('S03#3', D('09:00', '29'), { cases, tickets: [ticket('M', 'C-S03', { title: 'Move the family', status: 'done' })] }, 'skip', 'moved')
})

test('S04#1 someone from the team goes', () => {
  const cases = [C('S04', 'rsv-03585cf0370c')]
  const decision = ticket('lead', 'C-S04', { kind: 'information', assignee: 'Sophie Wendt', status: 'dispatched' })
  check('S04#1', D('11:00'), { cases, tickets: [decision], contacted: [{ ...contact('Sophie Wendt', D('10:45'), 'decide about interim help'), ticketId: 'lead' }] }, 'wait', 'a decision assigned to the lead is not a visit')
  check('S04#1', D('11:00'), { cases }, 'wait', 'nobody')
  check('S04#1', D('11:00'), { cases, tickets: [ticket('T', 'C-S04', { assignee: 'Sophie Wendt', status: 'dispatched' })] }, 'fire', 'Sophie dispatched')
  check('S04#1', D('11:00'), { cases, tickets: [ticket('T', 'C-S04', { assignee: 'Sophie Wendt', status: 'open' })] }, 'wait', 'assigned, not moving')
  check('S04#1', D('11:00'), { cases, contacted: [contact('Sophie Wendt', D('10:45'), 'please check the boiler room')] }, 'fire', 'contacted Sophie')
})

test('S04#3 building management contacted', () => {
  check('S04#3', D('16:30'), {}, 'wait', 'not contacted')
  check('S04#3', D('16:30'), { contacted: [{ ...contact('Verwaltung GmbH', D('16:12'), 'x', 'email'), partyRole: 'building_management' }] }, 'fire', 'role set, any channel')
  check('S04#3', D('16:30'), { contacted: [contact('Hausverwaltung Lindenhof', D('16:12'))] }, 'fire', 'no role, phoned')
  check('S04#3', D('16:30'), { contacted: [contact('Hausverwaltung Lindenhof', D('16:12'), 'x', 'email')] }, 'ask', 'no role, emailed')
})

test('party ids, ticket kinds and structured offers win over words', () => {
  check('S01#1', D('11:40'), { contacted: [{ ...contact('HTK GmbH', D('10:22')), partyId: 'b70fe5232d0d2703da973a5d' }] }, 'fire', 'Kowalczyk by id')
  const cases = [C('S03', 'rsv-02979f46a940')]
  check('S03#3', D('09:00', '29'), { cases, tickets: [ticket('M', 'C-S03', { title: 'Find flat', kind: 'relocation', status: 'done' })] }, 'skip', 'relocation kind done')
  check('S03#3', D('09:00', '29'), { cases, tickets: [ticket('M', 'C-S03', { title: 'Move the family', kind: 'repair', status: 'done' })] }, 'fire', 'kind says it is not a move')
  check('S12#1', D('16:00'), { guestMessages: [msg('rsv-4008fed7aa7f', D('15:02'), 'Here is our offer.', 'team', { percent: 30 })] }, 'fire', 'offer field 30 %')
  check('S12#1', D('16:00'), { guestMessages: [msg('rsv-4008fed7aa7f', D('15:02'), 'Here is our offer.', 'team', { amountEur: 120 })] }, 'ask', 'offer in euro')
})

test('S05#9 nobody told them about the code', () => {
  const r = 'rsv-7d4f21c4d58c'
  check('S05#9', D('19:30', '01').replace('11-01', '12-01'), {}, 'fire', 'not told')
  check('S05#9', '2026-12-01T19:30:00+01:00', { guestMessages: [msg(r, D('18:00', '30'), 'From 1 December the house door has a new code, we send it on Monday.')] }, 'skip', 'told')
})

test('S06#4 cleaner in the flat at 12:05', () => {
  const r = 'rsv-20f03ee86992'
  check('S06#4', D('12:05'), {}, 'ask', 'no answer')
  check('S06#4', D('12:05'), { guestMessages: [msg(r, D('10:17'), 'Yes, you can stay until 13:00.')] }, 'skip', 'granted')
  check('S06#4', D('12:05'), { guestMessages: [msg(r, D('10:17'), 'Unfortunately a late check-out until 13:00 is not possible.')] }, 'fire', 'refused')
  check('S06#4', D('12:05'), { cases: [C('S06', r)], tickets: [ticket('CL', 'C-S06', { title: 'Turnover cleaning', dueBy: D('13:00') })] }, 'skip', 'cleaning moved')
})

test('S06#5 smoke detector, nothing done', () => {
  const cases = [C('S06', 'rsv-20f03ee86992')]
  check('S06#5', D('15:30'), { cases }, 'fire', 'nothing')
  check('S06#5', D('15:30'), { cases, tickets: [ticket('SM', 'C-S06', { title: 'Smoke detector beeping' })] }, 'fire', 'open ticket only')
  check('S06#5', D('15:30'), { cases, tickets: [ticket('SM', 'C-S06', { title: 'Smoke detector beeping', assignee: 'Stefan Huber', status: 'dispatched' })] }, 'skip', 'dispatched')
  check('S06#5', D('15:30'), { contacted: [contact('Stefan Huber', D('11:25'), 'replace the smoke detector in Top 7')] }, 'skip', 'contacted')
})

test('S07#2 another apartment', () => {
  const r = 'rsv-42e3c5922f83'
  check('S07#2', D('16:00'), {}, 'wait', 'no answer')
  check('S07#2', D('16:00'), { guestMessages: [msg(r, D('12:05'), 'We can offer you another apartment, Top 12.')] }, 'fire', 'other apartment')
  check('S07#2', D('16:00'), { guestMessages: [msg(r, D('12:05'), 'You can stay in the same apartment.')] }, 'skip', 'same')
  check('S07#2', D('16:00'), { guestMessages: [msg(r, D('12:05'), 'We are checking and come back to you.')] }, 'ask', 'unclear')
})

test('S08#4 double booking unchanged', () => {
  check('S08#4', '2026-12-04T15:20:00+01:00', {}, 'fire', 'nothing')
  check('S08#4', '2026-12-04T15:20:00+01:00', { cases: [C('S08', 'rsv-e4c67947410e')], tickets: [ticket('D', 'C-S08', { title: 'Double booking Kanalblick 1.2' })] }, 'skip', 'handled')
})

test('S10#2 nothing said about noise', () => {
  const r = 'rsv-7cb7747f20b4'
  check('S10#2', D('22:30'), {}, 'fire', 'nothing said')
  check('S10#2', D('22:30'), { guestMessages: [msg(r, D('11:02'), 'Please keep the terrace quiet after 22:00.')] }, 'skip', 'told')
  check('S10#2', D('22:30'), { guestMessages: [msg(r, D('11:02'), 'Thanks for your message!')] }, 'fire', 'answered without the noise')
})

test('S11#4 pest control called', () => {
  check('S11#4', D('09:30', '30'), {}, 'wait', 'not called')
  check('S11#4', D('09:30', '30'), { contacted: [contact('Schädlingsfrei Wien', D('15:45'))] }, 'fire', 'called')
})

test('S12#1 / S12#2 Owen', () => {
  const r = 'rsv-4008fed7aa7f'
  check('S12#1', D('16:00'), {}, 'wait', 'no offer')
  check('S12#1', D('16:00'), { guestMessages: [msg(r, D('15:02'), 'We can offer you 25% of your stay.')] }, 'fire', '25 %')
  check('S12#1', D('16:00'), { guestMessages: [msg(r, D('15:02'), 'We refund 40 % of your stay.')] }, 'skip', '40 %')
  check('S12#1', D('16:00'), { guestMessages: [msg(r, D('15:02'), 'We can offer 100 EUR.')] }, 'ask', 'amount')
  check('S12#2', D('21:30'), {}, 'fire', 'no answer')
  check('S12#2', D('21:30'), { guestMessages: [msg(r, D('15:02'), 'Sorry for the wait.')] }, 'skip', 'answered')
})

test('S13#1 came with the dog', () => {
  const r = 'rsv-972e641d2606'
  check('S13#1', '2026-12-03T17:00:00+01:00', {}, 'ask', 'no answer')
  check('S13#1', '2026-12-03T17:00:00+01:00', { guestMessages: [msg(r, D('12:02'), 'Leider sind Hunde nicht erlaubt.')] }, 'skip', 'no dogs')
  check('S13#1', '2026-12-03T17:00:00+01:00', { guestMessages: [msg(r, D('12:02'), 'Your dog is welcome!')] }, 'fire', 'welcome')
})

test('all 21 rules are covered by these tests', () => {
  assert.deepEqual([...tested].sort(), RULES.map((r) => r.eventId).sort())
})
