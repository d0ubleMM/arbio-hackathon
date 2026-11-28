import type { Playbook } from '@core/contracts'
import { fact, is, isOneOf, NEVER_SAY_STAY, stayStatusFact } from './stay-facts'

/**
 * Money matters of a booking that are not compensation: an invoice (often to a company), a payment link
 * that does not work or did not arrive, a deposit, a charge the guest does not understand, the status of a
 * refund. FinOps handles them; Guest Communication stays with the guest. Card or bank details never go
 * through the chat.
 */

const TOPIC = fact('payment.topic')
const COMPANY = fact('payment.company_invoice')
const DISPUTE = fact('payment.disputes_charge')

export const paymentPlaybook: Playbook = {
  id: 'payment',
  version: 1,
  category: 'payment',
  title: { en: 'Invoice and payment', de: 'Rechnung und Zahlung' },
  description:
    'Questions about paying for the stay: an invoice or a company invoice, a payment link, a deposit and when it comes back, a charge the guest does not recognise, or when a refund arrives.',
  examples: [
    'Could you send the invoice to my company again like last time?',
    'I need an invoice with my company’s address.',
    'The payment link does not work.',
    'When do I get my deposit back?',
    'I was charged twice for my booking.',
    'When will the refund arrive on my card?',
    'Können Sie mir eine Rechnung auf meine Firma ausstellen?',
    'Der Zahlungslink funktioniert nicht.',
    'Wann bekomme ich die Kaution zurück?',
    'Potete mandarmi la fattura?',
    '¿Me pueden enviar la factura?',
    'Pouvez-vous m’envoyer une facture ?',
  ],
  safety: { emergency: false, alwaysHuman: false },

  facts: [
    {
      key: TOPIC,
      type: 'enum',
      options: ['invoice', 'payment_link', 'deposit', 'charge_question', 'refund_status'],
      description:
        'What the guest needs. invoice: an invoice or a corrected invoice. payment_link: a payment link that is missing or does not work. deposit: the security deposit. charge_question: a charge the guest does not recognise or thinks is wrong. refund_status: when an agreed refund arrives.',
      source: 'guest',
      askGuest: { en: 'Is it about an invoice, a payment, the deposit or a refund?', de: 'Geht es um eine Rechnung, eine Zahlung, die Kaution oder eine Erstattung?' },
      summary: { en: 'About: {{value}}', de: 'Es geht um: {{value}}' },
      optionLabels: {
        invoice: { en: 'an invoice', de: 'eine Rechnung' },
        payment_link: { en: 'a payment link', de: 'einen Zahlungslink' },
        deposit: { en: 'the deposit', de: 'die Kaution' },
        charge_question: { en: 'a charge', de: 'eine Abbuchung' },
        refund_status: { en: 'a refund', de: 'eine Erstattung' },
      },
      requiredFor: ['plan'],
    },
    {
      key: COMPANY,
      type: 'boolean',
      description: 'true if the invoice should be addressed to a company. Do not copy company names or tax numbers into the fact.',
      source: 'guest',
      summary: { en: 'Invoice to a company: {{value}}', de: 'Rechnung an eine Firma: {{value}}' },
      requiredFor: [],
    },
    {
      key: DISPUTE,
      type: 'boolean',
      description: 'true if the guest says a charge is wrong, double or unknown to them.',
      source: 'guest',
      summary: { en: 'You think a charge is wrong: {{value}}', de: 'Sie halten eine Abbuchung für falsch: {{value}}' },
      requiredFor: [],
    },
    stayStatusFact,
  ],

  selfHelp: [],
  evidence: [],

  work: [
    {
      id: 'send_invoice',
      when: is(TOPIC, 'invoice'),
      team: 'finance',
      skill: 'invoicing',
      scopeLevel: 'reservation',
      title: {
        en: 'Guest asks for an invoice (to a company if marked) – issue it with the billing details on the booking, or ask the guest for them by secure form; never by chat.',
        de: 'Gast bittet um eine Rechnung (an eine Firma, falls markiert) – mit den Rechnungsdaten der Buchung ausstellen oder per sicherem Formular beim Gast anfragen; nie per Chat.',
      },
      guestLabel: { en: 'Our finance team sends you the invoice', de: 'Unser Finanzteam schickt Ihnen die Rechnung' },
      priority: 'low',
      due: { kind: 'within_hours', hours: 24 },
      needsAccess: false,
      actFirst: false,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      id: 'fix_payment_link',
      when: is(TOPIC, 'payment_link'),
      team: 'finance',
      skill: 'payments',
      scopeLevel: 'reservation',
      title: {
        en: 'Payment link missing or not working – check the link and send a new one; if it pays for a hold (parking, late check-out, pet), extend the hold until the guest could pay.',
        de: 'Zahlungslink fehlt oder funktioniert nicht – Link prüfen und neu schicken; wenn er eine Reservierung bezahlt (Parken, später Check-out, Haustier), die Reservierung verlängern, bis der Gast zahlen konnte.',
      },
      guestLabel: { en: 'We send you a new payment link', de: 'Wir schicken Ihnen einen neuen Zahlungslink' },
      priority: 'normal',
      due: { kind: 'within_hours', hours: 8 },
      needsAccess: false,
      actFirst: false,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      id: 'deposit_or_refund_status',
      when: isOneOf(TOPIC, ['deposit', 'refund_status']),
      team: 'finance',
      skill: 'payments',
      scopeLevel: 'reservation',
      title: {
        en: 'Guest asks about the deposit or an agreed refund – check its status and the expected date, and tell Guest Communication.',
        de: 'Gast fragt nach der Kaution oder einer vereinbarten Erstattung – Status und voraussichtliches Datum prüfen und Guest Communication mitteilen.',
      },
      guestLabel: { en: 'Our finance team checks the status for you', de: 'Unser Finanzteam prüft den Stand für Sie' },
      priority: 'low',
      due: { kind: 'within_hours', hours: 24 },
      needsAccess: false,
      actFirst: false,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      id: 'check_charge',
      when: is(TOPIC, 'charge_question'),
      team: 'finance',
      skill: 'payments',
      scopeLevel: 'reservation',
      title: {
        en: 'Guest does not recognise a charge or thinks it is wrong – compare with the booking, the fees and the payment links; correct or explain.',
        de: 'Gast erkennt eine Abbuchung nicht oder hält sie für falsch – mit Buchung, Gebühren und Zahlungslinks abgleichen; korrigieren oder erklären.',
      },
      guestLabel: { en: 'Our finance team checks the charge', de: 'Unser Finanzteam prüft die Abbuchung' },
      priority: 'normal',
      due: { kind: 'within_hours', hours: 24 },
      needsAccess: false,
      actFirst: false,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: [],
    },
  ],

  compensation: [],
  systemActions: [],

  media: { purpose: 'general', request: 'never', offerLiveSessionWhenUnclear: false },

  guestMessaging: {
    neverSay: [
      ...NEVER_SAY_STAY,
      'a request for card numbers, bank details or tax numbers in the chat',
      'a date a refund or deposit arrives before FinOps has confirmed it',
      'that a charge is correct or wrong before FinOps has checked it',
    ],
    tone: 'precise and calm',
  },

  handoverWhen: [is(DISPUTE, true)],
}
