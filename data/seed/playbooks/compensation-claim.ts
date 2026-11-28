import type { Playbook } from '@core/contracts'
import { allOf, always, fact, is, NEVER_SAY_STAY, stayStatusFact } from './stay-facts'

/**
 * A guest asks for money back, often after the problem itself is over (situation S12: told two weeks ago
 * that someone would get in touch about a night without heating, nobody did, now asks for 40 percent with
 * a review deadline today; S09: something back for a day without internet).
 *
 * Own up to what went wrong, including a promise that was not kept. Amounts come only from the policy,
 * from what went wrong and for how long: a threat of a bad review never changes them, which is why no
 * compensation rule here looks at guest.mentions_review. Within its limits Guest Communication decides;
 * above them Guest Experience approves (the policy names the approver).
 */

const REASON = fact('compensation_claim.reason')
const PROMISE = fact('compensation_claim.earlier_promise')
const CONFIRMED = fact('compensation_claim.problem_confirmed')
const PERCENT = fact('compensation_claim.requested_percent')
const PLATFORM = fact('compensation_claim.platform_dispute')
const NIGHTS = fact('problem.nights_affected')

export const compensationClaimPlaybook: Playbook = {
  id: 'compensation_claim',
  version: 1,
  category: 'compensation_claim',
  title: { en: 'Request for compensation', de: 'Wunsch nach Entschädigung' },
  description:
    'The guest asks for money back, a refund, a discount or a voucher for something that went wrong during the stay, also after check-out, also when an earlier promise to get back to them was not kept.',
  examples: [
    'Two weeks ago you told me someone would contact me about compensation for the night without heating. Nobody did. I think 40% back is fair.',
    'Can I get something back for yesterday? I paid for an apartment with internet to work from.',
    'I would like a partial refund for the problems during our stay.',
    'Nobody got back to me about the refund you promised.',
    'I want my money back.',
    'Ich möchte eine Entschädigung für die Nacht ohne Heizung.',
    'Bekomme ich einen Teil des Geldes zurück?',
    'Vorrei un rimborso parziale per il soggiorno.',
    'Quiero que me devuelvan parte del dinero.',
    'Je voudrais un remboursement partiel.',
  ],
  safety: { emergency: false, alwaysHuman: false },

  facts: [
    {
      key: REASON,
      type: 'text',
      description: 'What went wrong in the guest’s words, as one short neutral sentence without names (for example "one night without heating, waited all morning for the technician").',
      source: 'guest',
      askGuest: { en: 'Could you tell me briefly what went wrong?', de: 'Könnten Sie mir kurz sagen, was nicht in Ordnung war?' },
      summary: { en: 'What went wrong: {{value}}', de: 'Was nicht in Ordnung war: {{value}}' },
      requiredFor: ['plan'],
    },
    {
      key: PROMISE,
      type: 'boolean',
      description: 'true if the guest says someone from the company promised to get back to them or to compensate, and it did not happen.',
      source: 'guest',
      summary: { en: 'A promise to get back to you was not kept: {{value}}', de: 'Ein Versprechen, sich zu melden, wurde nicht gehalten: {{value}}' },
      requiredFor: [],
    },
    {
      key: CONFIRMED,
      type: 'boolean',
      description: 'Set by staff after looking at the records: true if the problem is on record for this stay (an earlier case, a ticket, a technician note); false if nothing is on record.',
      source: 'reservation',
      summary: { en: 'The problem is on record: {{value}}', de: 'Das Problem ist dokumentiert: {{value}}' },
      requiredFor: [],
    },
    {
      key: PERCENT,
      type: 'number',
      description: 'Share of the stay price the guest asks back, in percent (40% -> 40). Leave unset if the guest names no share.',
      source: 'guest',
      summary: { en: 'You ask for {{value}} % back', de: 'Sie wünschen {{value}} % zurück' },
      requiredFor: [],
    },
    {
      key: NIGHTS,
      type: 'number',
      description: 'Number of nights the problem affected, as the guest says or the records show.',
      source: 'guest',
      askGuest: { en: 'How many nights were affected?', de: 'Wie viele Nächte waren betroffen?' },
      summary: { en: 'Nights affected: {{value}}', de: 'Betroffene Nächte: {{value}}' },
      requiredFor: [],
    },
    {
      key: fact('guest.mentions_review'),
      type: 'boolean',
      description: 'true if the guest mentions writing a review or a review deadline. Recorded for the staff; it never changes an amount.',
      source: 'guest',
      requiredFor: [],
    },
    {
      key: PLATFORM,
      type: 'boolean',
      description: 'true if the guest opens or announces a case or dispute with the booking platform.',
      source: 'guest',
      requiredFor: [],
    },
    stayStatusFact,
  ],

  selfHelp: [],
  evidence: [],

  work: [
    {
      id: 'review_claim',
      when: always,
      team: 'guest_comms',
      skill: 'compensation',
      scopeLevel: 'reservation',
      title: {
        en: 'Compensation request – look up the stay and any earlier case (what happened, for how long, what was promised), own up to anything not kept, and decide within the limits; above them Guest Experience approves. Answer the guest today. A review deadline does not change the amount.',
        de: 'Entschädigungswunsch – Aufenthalt und frühere Fälle nachsehen (was passiert ist, wie lange, was versprochen wurde), nicht Gehaltenes offen zugeben und im Rahmen der Grenzen entscheiden; darüber gibt Guest Experience frei. Dem Gast heute antworten. Eine Bewertungsfrist ändert den Betrag nicht.',
      },
      guestLabel: { en: 'We look at your stay and answer you today', de: 'Wir sehen uns Ihren Aufenthalt an und antworten Ihnen heute' },
      priority: 'high',
      due: { kind: 'within_hours', hours: 2 },
      needsAccess: false,
      actFirst: false,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      id: 'broken_promise_review',
      when: is(PROMISE, true),
      team: 'guest_experience',
      skill: 'process',
      scopeLevel: 'reservation',
      title: {
        en: 'A promise to contact the guest about compensation was not kept – find out where the follow-up got lost and close the gap.',
        de: 'Ein Versprechen, sich wegen einer Entschädigung zu melden, wurde nicht gehalten – herausfinden, wo die Nachverfolgung verloren ging, und die Lücke schließen.',
      },
      guestLabel: { en: 'We find out why nobody got back to you', de: 'Wir klären, warum sich niemand bei Ihnen gemeldet hat' },
      priority: 'low',
      due: { kind: 'within_hours', hours: 24 },
      needsAccess: false,
      actFirst: false,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      id: 'platform_dispute',
      when: is(PLATFORM, true),
      team: 'guest_experience',
      skill: 'platform_disputes',
      scopeLevel: 'reservation',
      title: {
        en: 'Guest opens or announces a dispute with the booking platform – take over the case and answer the platform with the records.',
        de: 'Gast eröffnet oder kündigt einen Fall bei der Buchungsplattform an – Fall übernehmen und der Plattform mit den Unterlagen antworten.',
      },
      guestLabel: { en: 'Our guest experience team takes over your request', de: 'Unser Guest-Experience-Team übernimmt Ihr Anliegen' },
      priority: 'high',
      due: { kind: 'within_hours', hours: 2 },
      needsAccess: false,
      actFirst: false,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: [],
    },
  ],

  compensation: [
    {
      id: 'confirmed_problem_nights',
      when: is(CONFIRMED, true),
      kind: 'refund',
      basis: { type: 'percent_of_nightly_rate', percent: 25, nightsFact: NIGHTS },
      offer: 'on_request',
    },
    {
      id: 'broken_promise_goodwill',
      when: allOf(is(CONFIRMED, true), is(PROMISE, true)),
      kind: 'voucher',
      basis: { type: 'fixed', amount: { amountMinor: 2000, currency: 'EUR' } },
      offer: 'proactive',
    },
  ],

  systemActions: [],

  media: { purpose: 'general', request: 'never', offerLiveSessionWhenUnclear: false },

  guestMessaging: {
    neverSay: [
      ...NEVER_SAY_STAY,
      'that the amount depends on the review, or any request about the review',
      'that a colleague is to blame for the broken promise',
      'an amount the guest asked for as if it were agreed',
    ],
    tone: 'own up plainly, no excuses; one clear answer with what we offer and why',
  },

  handoverWhen: [is(PLATFORM, true), { fact: PERCENT, op: 'gte', value: 50 }],
}
