import type { Playbook } from '@core/contracts'
import { fact, is, known, NEVER_SAY_STAY, stayStatusFact } from './stay-facts'

/**
 * The fallback for everything no other playbook covers: a house-rules question, a local tip, a visitor, a
 * request nobody has written down yet. Understand it, gather the facts, and where the answer is not in the
 * unit data or the knowledge, ask the back office ONE precise question instead of guessing. Hand over when
 * someone is in danger, the guest cannot stay, or a person has to decide.
 */

const REQUEST = fact('other.request')
const URGENT = fact('other.urgent')
const NEEDS_PERSON = fact('other.needs_person')

export const otherPlaybook: Playbook = {
  id: 'other',
  version: 1,
  category: 'other',
  title: { en: 'Other request', de: 'Sonstiges Anliegen' },
  description:
    'Anything that fits no other category: questions about house rules and visitors, the neighbourhood, shops and opening hours, the apartment or the building, or a request that needs a person.',
  examples: [
    'Can we invite a few friends for dinner on Friday?',
    'Which supermarkets are open on Sunday?',
    'Is there a pharmacy nearby?',
    'Can I speak to a person, please?',
    'Dürfen wir Besuch mitbringen?',
    'Wo ist die nächste Apotheke?',
    'Ci sono negozi aperti la domenica?',
    '¿Dónde está el supermercado más cercano?',
    'Où se trouve la pharmacie la plus proche ?',
  ],
  safety: { emergency: false, alwaysHuman: false },

  facts: [
    {
      key: REQUEST,
      type: 'text',
      description: 'What the guest wants, as one short neutral sentence without names, phone numbers or codes.',
      source: 'guest',
      askGuest: { en: 'How can I help you?', de: 'Wie kann ich Ihnen helfen?' },
      summary: { en: 'Your request: {{value}}', de: 'Ihr Anliegen: {{value}}' },
      requiredFor: ['plan'],
    },
    {
      key: URGENT,
      type: 'boolean',
      description: 'true if someone is in danger, hurt or ill, or the guest says they cannot stay in the apartment. Leave unset otherwise.',
      source: 'guest',
      summary: { en: 'Urgent: {{value}}', de: 'Dringend: {{value}}' },
      requiredFor: [],
    },
    {
      key: NEEDS_PERSON,
      type: 'boolean',
      description: 'true if the guest asks for a person, or the request needs a decision by staff (an exception to the rules, a complaint about staff).',
      source: 'guest',
      summary: { en: 'Would like to speak to a person: {{value}}', de: 'Möchte mit einer Person sprechen: {{value}}' },
      requiredFor: [],
    },
    stayStatusFact,
  ],

  selfHelp: [],
  evidence: [],

  work: [
    {
      id: 'follow_up_request',
      when: known(REQUEST),
      team: 'guest_comms',
      skill: 'triage',
      scopeLevel: 'reservation',
      title: {
        en: 'Request outside the written playbooks – answer it, or hand it to the right team; if the answer should be known next time, store it as knowledge with its scope.',
        de: 'Anliegen außerhalb der geschriebenen Playbooks – beantworten oder an das richtige Team geben; wenn die Antwort beim nächsten Mal bekannt sein sollte, als Wissen mit Geltungsbereich speichern.',
      },
      guestLabel: { en: 'A colleague looks at your request today', de: 'Eine Kollegin oder ein Kollege schaut sich Ihr Anliegen heute an' },
      priority: 'normal',
      due: { kind: 'within_hours', hours: 8 },
      needsAccess: false,
      actFirst: false,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: [],
    },
  ],

  compensation: [],
  systemActions: [],

  media: { purpose: 'general', request: 'when_unclear', offerLiveSessionWhenUnclear: false },

  guestMessaging: {
    neverSay: [...NEVER_SAY_STAY, 'an answer that is not in the unit data, the knowledge or a staff answer', 'a guess presented as a fact'],
    tone: 'friendly; if unsure, say that a colleague checks and until when the guest will hear back',
  },

  handoverWhen: [is(URGENT, true), is(NEEDS_PERSON, true)],
}
