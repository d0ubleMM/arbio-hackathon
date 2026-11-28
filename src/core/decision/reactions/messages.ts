import type { LanguageTag, LocalizedText, Money } from '@core/contracts'
import { fill, pick } from '@shared/i18n'

/**
 * Everything the reactions tell a guest, in German and English (other languages fall back to English).
 * Short and concrete. Never: secrets, internal reasons, costs, team or contractor names, a time nobody holds.
 * Placeholders: {{when}} and {{by}} are filled from time.ts, {{label}} from a playbook's guest label.
 */
export const MESSAGES = {
  // Handover (holding messages always say until when)
  handoverRequested: {
    en: 'Of course. A colleague from our team is taking over your request and will reply here {{by}}.',
    de: 'Sehr gern. Eine Kollegin oder ein Kollege aus unserem Team übernimmt Ihr Anliegen und antwortet Ihnen hier {{by}}.',
  },
  handoverDistress: {
    en: 'I am sorry this is so stressful. A colleague from our team is taking over personally and will reply here {{by}}.',
    de: 'Es tut mir leid, dass das so belastend ist. Eine Kollegin oder ein Kollege aus unserem Team kümmert sich jetzt persönlich darum und antwortet Ihnen hier {{by}}.',
  },
  handoverRepeat: {
    en: 'I am sorry this is taking so long. A colleague from our team is taking over personally and will reply here {{by}}.',
    de: 'Es tut mir leid, dass es so lange dauert. Eine Kollegin oder ein Kollege aus unserem Team kümmert sich jetzt persönlich darum und antwortet Ihnen hier {{by}}.',
  },
  handoverReview: {
    en: 'Thank you. A colleague from our team will look at your request personally and reply here {{by}}.',
    de: 'Vielen Dank. Eine Kollegin oder ein Kollege aus unserem Team sieht sich Ihr Anliegen persönlich an und antwortet Ihnen hier {{by}}.',
  },

  // Plan
  correctionAck: {
    en: 'Thank you for the correction. I will adjust the plan and show it to you again in a moment.',
    de: 'Danke für die Korrektur. Ich passe den Plan an und zeige ihn Ihnen gleich noch einmal.',
  },
  verificationSent: {
    en: 'To protect your apartment, please confirm this step with the code I have just sent to the phone number of your booking.',
    de: 'Zum Schutz Ihrer Wohnung bestätigen Sie diesen Schritt bitte mit dem Code, den ich gerade an die Telefonnummer Ihrer Buchung geschickt habe.',
  },

  // Verification
  verificationFailed: {
    en: 'I could not confirm the code, so I cannot continue with this step here. A colleague from our team can help you personally. Would you like that?',
    de: 'Ich konnte den Code nicht bestätigen und kann diesen Schritt deshalb hier nicht fortsetzen. Eine Kollegin oder ein Kollege aus unserem Team kann Ihnen persönlich helfen. Möchten Sie das?',
  },
  entryVerificationFailed: {
    en: 'I could not confirm the code, so nobody will enter the apartment while you are away. We can come while you are at home, or a colleague from our team can help you personally. Would you like that?',
    de: 'Ich konnte den Code nicht bestätigen, deshalb betritt niemand die Wohnung, während Sie nicht da sind. Wir können kommen, wenn Sie zu Hause sind, oder eine Kollegin oder ein Kollege aus unserem Team hilft Ihnen persönlich. Möchten Sie das?',
  },

  // Resolution
  stillNotWorking: {
    en: 'I am sorry that it still does not work. Thank you for telling me. I am arranging the next step right away.',
    de: 'Es tut mir leid, dass es immer noch nicht funktioniert. Danke, dass Sie mir Bescheid geben. Ich kümmere mich sofort um den nächsten Schritt.',
  },

  // Tickets ({{label}} is a full sentence of the playbook, e.g. "We send a plumber for the bathroom tap")
  visitScheduled: {
    en: '{{label}}. Someone will come {{when}}. If that time does not suit you, just tell me.',
    de: '{{label}}. Jemand kommt {{when}}. Wenn die Zeit für Sie nicht passt, sagen Sie mir einfach Bescheid.',
  },
  workScheduled: {
    en: '{{label}}. This is scheduled {{when}}.',
    de: '{{label}}. Das ist {{when}} geplant.',
  },
  partNeededWindow: {
    en: '{{label}}. The visit showed that a part is needed. The next visit is {{when}}.',
    de: '{{label}}. Beim Besuch hat sich gezeigt, dass ein Ersatzteil nötig ist. Der nächste Besuch ist {{when}}.',
  },
  partNeededOpen: {
    en: '{{label}}. The visit showed that a part is needed. I will tell you the time of the next visit {{by}} at the latest.',
    de: '{{label}}. Beim Besuch hat sich gezeigt, dass ein Ersatzteil nötig ist. Den Termin für den nächsten Besuch sage ich Ihnen spätestens {{by}}.',
  },
  partialWindow: {
    en: '{{label}}. Part of the work is done and a second visit is needed: {{when}}.',
    de: '{{label}}. Ein Teil der Arbeit ist erledigt, ein zweiter Besuch ist nötig: {{when}}.',
  },
  partialOpen: {
    en: '{{label}}. Part of the work is done and a second visit is needed. I will tell you its time {{by}} at the latest.',
    de: '{{label}}. Ein Teil der Arbeit ist erledigt, ein zweiter Besuch ist nötig. Den Termin sage ich Ihnen spätestens {{by}}.',
  },
  noAccessWindow: {
    en: '{{label}}. Unfortunately nobody could get into the apartment. The new visit is {{when}}. Please tell me if you will not be at home then.',
    de: '{{label}}. Leider konnte niemand in die Wohnung. Der neue Besuch ist {{when}}. Bitte sagen Sie mir Bescheid, falls Sie dann nicht zu Hause sind.',
  },
  noAccessOpen: {
    en: '{{label}}. Unfortunately nobody could get into the apartment. We are arranging a new time and I will tell you {{by}} at the latest.',
    de: '{{label}}. Leider konnte niemand in die Wohnung. Wir vereinbaren einen neuen Termin, den ich Ihnen spätestens {{by}} sage.',
  },
  // {{together}} is mergedTogether; it also marks a case that was already told about the merge.
  mergedTogether: {
    en: 'Several apartments in the building are affected, so one team takes care of all of them together.',
    de: 'Mehrere Wohnungen im Haus sind betroffen, deshalb kümmert sich ein Team um alle zusammen.',
  },
  mergedWindow: {
    en: '{{label}}. {{together}} This is planned {{when}}.',
    de: '{{label}}. {{together}} Das ist {{when}} geplant.',
  },
  mergedOpen: {
    en: '{{label}}. {{together}} I will give you an update {{by}} at the latest.',
    de: '{{label}}. {{together}} Spätestens {{by}} melde ich mich mit Neuigkeiten.',
  },
  dispatchFailed: {
    en: '{{label}}. We could not confirm anyone yet, so we are arranging someone else. I will tell you {{by}} at the latest when someone can come.',
    de: '{{label}}. Wir konnten noch niemanden fest zusagen lassen und organisieren deshalb jemand anderen. Spätestens {{by}} sage ich Ihnen, wann jemand kommen kann.',
  },
  ticketFallbackLabel: {
    en: 'About your request',
    de: 'Zu Ihrem Anliegen',
  },

  // Back office
  staffAnswered: {
    en: 'Thank you for waiting. I have the answer from our team and will continue with your request now.',
    de: 'Danke fürs Warten. Ich habe die Antwort aus unserem Team und mache jetzt mit Ihrem Anliegen weiter.',
  },
  compensationOffer: {
    en: 'We are sorry for the trouble. We would like to offer you {{amount}} as a {{kind}}. Would you like to accept it?',
    de: 'Es tut uns leid für die Umstände. Wir möchten Ihnen {{amount}} als {{kind}} anbieten. Möchten Sie das annehmen?',
  },
  kindRefund: { en: 'refund', de: 'Erstattung' },
  kindDiscount: { en: 'discount', de: 'Rabatt' },
  kindVoucher: { en: 'voucher', de: 'Gutschein' },
  actionDeclined: {
    en: 'I am sorry, that is not possible this time. If you have any questions, a colleague from our team is happy to help.',
    de: 'Das ist dieses Mal leider nicht möglich, es tut mir leid. Bei Fragen hilft Ihnen gern eine Kollegin oder ein Kollege aus unserem Team.',
  },

  // System actions
  actionFailed: {
    en: 'That did not work automatically just now. A colleague from our team can take care of it personally. Would you like that?',
    de: 'Das hat eben nicht automatisch geklappt. Eine Kollegin oder ein Kollege aus unserem Team kann sich persönlich darum kümmern. Möchten Sie das?',
  },
} as const satisfies Record<string, LocalizedText>

export type MessageKey = keyof typeof MESSAGES

export function say(key: MessageKey, language: LanguageTag, params: Record<string, string | number> = {}): string {
  return fill(pick(MESSAGES[key], language), params)
}

/** A playbook text in the guest's language. */
export function local(text: LocalizedText, language: LanguageTag): string {
  return pick(text, language)
}

export function formatMoney(money: Money, language: LanguageTag): string {
  const locale = language.toLowerCase().startsWith('de') ? 'de-DE' : 'en-GB'
  return new Intl.NumberFormat(locale, { style: 'currency', currency: money.currency }).format(money.amountMinor / 100)
}

const KIND_KEYS: Record<'refund' | 'discount' | 'voucher', MessageKey> = {
  refund: 'kindRefund',
  discount: 'kindDiscount',
  voucher: 'kindVoucher',
}

export function compensationKind(kind: 'refund' | 'discount' | 'voucher', language: LanguageTag): string {
  return say(KIND_KEYS[kind], language)
}

/** A playbook label as the start of a sentence: without a trailing full stop (the catalogue adds one). */
export function asLead(label: string): string {
  return label.trim().replace(/[.!]+$/, '')
}
