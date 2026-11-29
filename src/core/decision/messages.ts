import type { LanguageTag, LocalizedText, MediaPurpose, Money, SystemActionType, VerificationPurpose } from '@core/contracts'
import { fill, pick } from '@shared/i18n'

/**
 * The agent's own words, in German and English. Guest texts never name costs, teams, contractors, internal
 * reasons or secrets; every text that asks the guest to wait says until when. Back-office texts are German
 * (the back office's language) with an English version for the staff views.
 */

export const BACK_OFFICE_LANGUAGE: LanguageTag = 'de'

export const GUEST_TEXT = {
  importIntro: {
    en: 'I have read your messages so far, so you do not need to repeat anything.',
    de: 'Ich habe deine bisherigen Nachrichten gelesen, du musst also nichts wiederholen.',
  },
  proactiveIntro: {
    en: 'Hello, a short note about your stay.',
    de: 'Hallo, eine kurze Nachricht zu deinem Aufenthalt.',
  },
  askProblem: {
    en: 'What is the problem? Please describe it in a sentence or two. A photo helps too.',
    de: 'Worum geht es? Beschreib das Problem bitte in ein, zwei Sätzen. Ein Foto hilft auch.',
  },
  liveOffer: {
    en: 'The photo does not quite show it yet. Would you like to show me in a short live video? It takes about two minutes and you can stop at any time.',
    de: 'Auf dem Foto ist es noch nicht ganz zu erkennen. Magst du es mir in einem kurzen Live-Video zeigen? Das dauert etwa zwei Minuten und du kannst jederzeit aufhören.',
  },
  instructionSuffix: {
    en: 'Please tell me afterwards whether it helped.',
    de: 'Sag mir danach bitte, ob es geholfen hat.',
  },
  systemDenied: {
    en: 'I cannot do this for you directly here. Would you like a colleague from our team to take care of it?',
    de: 'Das kann ich hier leider nicht direkt für dich erledigen. Möchtest du, dass sich jemand aus unserem Team darum kümmert?',
  },
  planIntro: {
    en: 'Here is what I understood and what happens next. Please check it and confirm, or tell me what is not right.',
    de: 'Hier ist, was ich verstanden habe und wie es weitergeht. Bitte prüf es und bestätige es, oder sag mir, was nicht stimmt.',
  },
  // After the status of a job that is already running: the plan card covers what is left.
  planAfterRunningJob: {
    en: 'Below is what I understood and what happens next for the remaining steps. Please check it and confirm, or tell me what is not right.',
    de: 'Darunter steht, was ich verstanden habe und wie es mit den weiteren Schritten weitergeht. Bitte prüf es und bestätige es, oder sag mir, was nicht stimmt.',
  },
  planCompensationStep: {
    en: 'We will make you an offer for the inconvenience',
    de: 'Für die Unannehmlichkeiten machen wir dir ein Angebot',
  },
  entryConsentQuestion: {
    en: 'Someone from our team or a technician needs to come into the apartment. May they come in if you are not there?',
    de: 'Jemand aus unserem Team oder ein Techniker muss in die Wohnung. Darf er hinein, wenn du nicht da bist?',
  },
  entryOnlyWhenPresent: { en: 'Only when I am there', de: 'Nur wenn ich da bin' },
  entryAllowed: { en: 'Yes, also when I am out', de: 'Ja, auch wenn ich nicht da bin' },
  presenceQuestion: {
    en: 'When are you in the apartment, so that we can come then?',
    de: 'Wann bist du in der Wohnung, damit wir dann kommen können?',
  },
  today: { en: 'Today', de: 'Heute' },
  tomorrow: { en: 'Tomorrow', de: 'Morgen' },
  checkAfterWork: {
    en: 'The work should be done now. Is everything working again? Please tell me briefly, then I can close this.',
    de: 'Die Arbeiten sollten jetzt erledigt sein. Funktioniert wieder alles? Sag mir kurz Bescheid, dann kann ich das abschließen.',
  },
  checkAfterSelfHelp: {
    en: 'Great that it helped. Is everything working properly now?',
    de: 'Schön, dass es geholfen hat. Funktioniert jetzt wieder alles richtig?',
  },
  closing: {
    en: 'Thank you for letting me know. I am glad everything works again. If anything else comes up, just write to me here.',
    de: 'Danke für deine Rückmeldung. Schön, dass wieder alles funktioniert. Wenn noch etwas ist, schreib mir einfach hier.',
  },
  humanOffer: {
    en: 'Would you like to talk to a person from our team? Just say yes and I will pass you on.',
    de: 'Möchtest du mit einer Person aus unserem Team sprechen? Sag einfach Ja, dann gebe ich dich weiter.',
  },
  holdingSoon: {
    en: 'I am checking this with my colleagues and will get back to you {{by}}.',
    de: 'Ich kläre das mit meinen Kolleginnen und Kollegen und melde mich {{by}} wieder bei dir.',
  },
  holdingUrgent: {
    en: 'I am asking the team for urgent help now. I will update you here as soon as I hear back.',
    de: 'Ich bitte das Team jetzt dringend um Hilfe und melde mich hier, sobald ich eine Rückmeldung habe.',
  },
  // A guest who cannot get in: help is asked for now, with the time by which the guest hears back.
  holdingLockedOut: {
    en: 'I am asking the team for urgent help now and will get back to you here {{by}}.',
    de: 'Ich bitte das Team jetzt dringend um Hilfe und melde mich hier {{by}} wieder bei dir.',
  },
  handoverLockedOut: {
    en: 'A colleague from our guest team is taking over your urgent request now and will get back to you here {{by}}.',
    de: 'Jemand aus unserem Gästeteam übernimmt dein dringendes Anliegen jetzt und meldet sich hier {{by}} bei dir.',
  },
  handoverUrgent: {
    en: 'A colleague from our guest team is taking over your urgent request now. We will update you here.',
    de: 'Jemand aus unserem Gästeteam übernimmt dein dringendes Anliegen jetzt und meldet sich hier.',
  },
  holdingNextShift: {
    en: 'I am checking this with my colleagues. They are back {{day}} from {{time}}, and I will get back to you then.',
    de: 'Ich kläre das mit meinen Kolleginnen und Kollegen. Sie sind {{day}} ab {{time}} Uhr wieder da, dann melde ich mich bei dir.',
  },
  handoverSoon: {
    en: 'A colleague from our guest team is taking over now and will get back to you {{by}}.',
    de: 'Jemand aus unserem Gästeteam übernimmt jetzt und meldet sich {{by}} bei dir.',
  },
  handoverNextShift: {
    en: 'A colleague from our guest team will take over. Our team is back {{day}} from {{time}} and will get back to you then.',
    de: 'Jemand aus unserem Gästeteam übernimmt dein Anliegen. Unser Team ist {{day}} ab {{time}} Uhr wieder da und meldet sich dann bei dir.',
  },
  dayToday: { en: 'today', de: 'heute' },
  dayTomorrow: { en: 'tomorrow', de: 'morgen' },
  noConfirmedUpdate: {
    en: 'There is no confirmed update on your request yet.',
    de: 'Zu deinem Anliegen gibt es noch keine bestätigte Rückmeldung.',
  },
  verificationWaiting: {
    en: 'Please type in here the confirmation code I sent by text message to the phone number on your booking. As soon as it is confirmed, the code appears here in the chat. If no text message arrives, tap “Send a new code” here, or tell me that you would like to talk to a colleague.',
    de: 'Bitte gib hier den Bestätigungscode ein, den ich dir per SMS an die Telefonnummer deiner Buchung geschickt habe. Sobald er bestätigt ist, erscheint der Code hier im Chat. Kommt keine SMS an, tipp hier auf „Neuen Code schicken“ oder schreib mir, dass du mit einer Kollegin oder einem Kollegen sprechen möchtest.',
  },
  statusRunningPlanOpen: {
    en: 'The plan above is still waiting for your confirmation for the remaining steps.',
    de: 'Für die weiteren Schritte wartet der Plan oben noch auf deine Bestätigung.',
  },
  statusPlanWaiting: {
    en: 'Thank you for your message. The plan is just above: as soon as you confirm it, we get started.',
    de: 'Danke für deine Nachricht. Den Plan findest du direkt darüber: Sobald du ihn bestätigst, geht es los.',
  },
  statusVisit: {
    en: 'Thank you for your message. {{label}}. Someone will come {{when}}. I will keep you posted here.',
    de: 'Danke für deine Nachricht. {{label}}. Jemand kommt {{when}}. Ich halte dich hier auf dem Laufenden.',
  },
  statusUpdateBy: {
    en: 'Thank you for your message. {{label}}. I will give you the next update by {{by}} at the latest.',
    de: 'Danke für deine Nachricht. {{label}}. Spätestens {{by}} melde ich mich mit dem nächsten Stand.',
  },
  statusArranging: {
    en: 'Thank you for your message. {{label}}. We are arranging the appointment right now and I will tell you {{by}} at the latest when someone comes.',
    de: 'Danke für deine Nachricht. {{label}}. Wir organisieren gerade den Termin, spätestens {{by}} sage ich dir, wann jemand kommt.',
  },
} satisfies Record<string, LocalizedText>

export const MEDIA_REQUEST: Record<MediaPurpose, LocalizedText> = {
  device_error: {
    en: 'Could you send me a photo of the device and its display? Then I can see exactly what is going on.',
    de: 'Kannst du mir ein Foto des Geräts und seiner Anzeige schicken? Dann sehe ich genau, was los ist.',
  },
  damage: {
    en: 'Could you send me a photo of the damage? A short video works too.',
    de: 'Kannst du mir ein Foto des Schadens schicken? Ein kurzes Video geht auch.',
  },
  cleanliness: {
    en: 'Could you send me photos of what is not clean? Then we can fix it quickly.',
    de: 'Kannst du mir Fotos von dem schicken, was nicht sauber ist? Dann können wir es schnell beheben.',
  },
  general: { en: 'Could you send me a photo of it?', de: 'Kannst du mir ein Foto davon schicken?' },
  work_proof: { en: 'Could you send me a photo of it?', de: 'Kannst du mir ein Foto davon schicken?' },
}

export const VERIFICATION_REASON: Record<VerificationPurpose, LocalizedText> = {
  reveal_access_secret: {
    en: 'So that the code only reaches you, I am sending a short confirmation code by text message to the phone number on your booking. Please type it in here.',
    de: 'Damit der Code nur bei dir ankommt, schicke ich dir per SMS einen kurzen Bestätigungscode an die Telefonnummer deiner Buchung. Bitte gib ihn hier ein.',
  },
  change_reservation: {
    en: 'Before I change your booking I need a short confirmation: I am sending a code by text message to the phone number on your booking. Please type it in here.',
    de: 'Bevor ich deine Buchung ändere, brauche ich eine kurze Bestätigung: Ich schicke dir per SMS einen Code an die Telefonnummer deiner Buchung. Bitte gib ihn hier ein.',
  },
  entry_consent: {
    en: 'So that only you can let someone in, I am sending a short confirmation code by text message to the phone number on your booking. Please type it in here.',
    de: 'Damit nur du jemanden hineinlassen kannst, schicke ich dir per SMS einen kurzen Bestätigungscode an die Telefonnummer deiner Buchung. Bitte gib ihn hier ein.',
  },
  accept_compensation: {
    en: 'So that the money goes to the right person, I am sending a short confirmation code by text message to the phone number on your booking. Please type it in here.',
    de: 'Damit das Geld bei der richtigen Person ankommt, schicke ich dir per SMS einen kurzen Bestätigungscode an die Telefonnummer deiner Buchung. Bitte gib ihn hier ein.',
  },
}

export const SYSTEM_ACTION_STEP: Record<SystemActionType, LocalizedText> = {
  resend_access_code: {
    en: 'We send you your door code again in a secure message',
    de: 'Wir schicken dir deinen Türcode noch einmal in einer sicheren Nachricht',
  },
  share_wifi_credentials: { en: 'We send you the Wi-Fi details again', de: 'Wir schicken dir die WLAN-Daten noch einmal' },
  grant_late_checkout: {
    en: 'We check the later check-out and confirm it to you',
    de: 'Wir prüfen den späteren Check-out und bestätigen ihn dir',
  },
  grant_early_checkin: {
    en: 'We check the earlier check-in and confirm it to you',
    de: 'Wir prüfen den früheren Check-in und bestätigen ihn dir',
  },
  send_unit_info: {
    en: 'We send you the information about the apartment again',
    de: 'Wir schicken dir die Informationen zur Wohnung noch einmal',
  },
}

const COMPENSATION_OFFER: Record<'refund' | 'discount' | 'voucher', LocalizedText> = {
  refund: {
    en: 'We are sorry for the trouble. As an apology we would like to refund you {{amount}}. Would you like to accept?',
    de: 'Es tut uns leid für die Unannehmlichkeiten. Als Entschuldigung möchten wir dir {{amount}} erstatten. Möchtest du das annehmen?',
  },
  discount: {
    en: 'We are sorry for the trouble. As an apology we would like to give you a discount of {{amount}}. Would you like to accept?',
    de: 'Es tut uns leid für die Unannehmlichkeiten. Als Entschuldigung möchten wir dir einen Nachlass von {{amount}} geben. Möchtest du das annehmen?',
  },
  voucher: {
    en: 'We are sorry for the trouble. As an apology we would like to give you a voucher worth {{amount}}. Would you like to accept?',
    de: 'Es tut uns leid für die Unannehmlichkeiten. Als Entschuldigung möchten wir dir einen Gutschein über {{amount}} schenken. Möchtest du das annehmen?',
  },
}

// ---------------------------------------------------------------------------------------------------
// Back office
// ---------------------------------------------------------------------------------------------------

export const OFFICE_TEXT = {
  knowledgeFallback: { en: '{{unit}}: what is on record for "{{key}}"?', de: '{{unit}}: Was ist für „{{key}}“ hinterlegt?' },
  knowledgeWhy: {
    en: 'A guest needs this for a self-help instruction; I cannot send the instruction without it.',
    de: 'Ein Gast braucht die Angabe für eine Anleitung zur Selbsthilfe; ohne sie kann ich die Anleitung nicht schicken.',
  },
  precedentBasis: { en: 'Stored earlier for a similar case', de: 'Früher für einen ähnlichen Fall gespeichert' },
  otherQuestion: { en: '{{subject}} in {{unit}}: {{topic}}', de: '{{subject}} in {{unit}}: {{topic}}' },
  otherDefaultTopic: {
    en: 'Who can take responsibility for this case, what can we confirm to the guest now, and when is the next update due?',
    de: 'Wer übernimmt den Fall, was können wir dem Gast jetzt bestätigen und wann erhält er das nächste Update?',
  },
  otherWhy: {
    en: 'The playbook does not cover this situation; I ask instead of guessing.',
    de: 'Das Playbook deckt diese Lage nicht ab; ich frage nach, statt zu raten.',
  },
  caseSubject: { en: 'Case', de: 'Fall' },
  approvalCompensation: {
    en: 'May I offer the guest in {{unit}} {{kind}} of {{amount}}?',
    de: 'Darf ich dem Gast in {{unit}} {{kind}} von {{amount}} anbieten?',
  },
  approvalCompensationWhy: {
    en: 'The amount is above what I may grant alone: {{rules}}.',
    de: 'Der Betrag liegt über dem, was ich allein freigeben darf: {{rules}}.',
  },
  approvalSystem: { en: 'May I carry out "{{action}}" in {{unit}}?', de: 'Darf ich in {{unit}} „{{action}}“ ausführen?' },
  approvalSystemWhy: { en: 'This action needs an approval: {{rules}}.', de: 'Diese Aktion braucht eine Freigabe: {{rules}}.' },
  approve: { en: 'Approve', de: 'Freigeben' },
  reject: { en: 'Reject', de: 'Ablehnen' },
} satisfies Record<string, LocalizedText>

export const COMPENSATION_KIND_OFFICE: Record<'refund' | 'discount' | 'voucher', LocalizedText> = {
  refund: { en: 'a refund', de: 'eine Erstattung' },
  discount: { en: 'a discount', de: 'einen Nachlass' },
  voucher: { en: 'a voucher', de: 'einen Gutschein' },
}

export const SYSTEM_ACTION_OFFICE: Record<SystemActionType, LocalizedText> = {
  resend_access_code: { en: 'resend the door code', de: 'Türcode erneut senden' },
  share_wifi_credentials: { en: 'send the Wi-Fi details', de: 'WLAN-Daten senden' },
  grant_late_checkout: { en: 'grant a late check-out', de: 'späten Check-out gewähren' },
  grant_early_checkin: { en: 'grant an early check-in', de: 'frühen Check-in gewähren' },
  send_unit_info: { en: 'send the apartment information', de: 'Wohnungsinfos senden' },
}

/** Questions for unit attributes that come up in the seed playbooks. Others use knowledgeFallback. */
const KNOWLEDGE_QUESTION: Record<string, LocalizedText> = {
  'heating.thermostat.location': { en: 'Where is the heating thermostat?', de: 'Wo ist der Heizungsthermostat?' },
  'equipment.electric_heater.location': { en: 'Where is the electric heater?', de: 'Wo steht das elektrische Heizgerät?' },
  'fusebox.location': { en: 'Where is the fuse box?', de: 'Wo ist der Sicherungskasten?' },
  'water.main_valve_location': { en: 'Where is the main water valve?', de: 'Wo ist der Hauptwasserhahn?' },
  'router.location': { en: 'Where is the Wi-Fi router?', de: 'Wo steht der WLAN-Router?' },
  'lock.backup.location': { en: 'Where is the backup key?', de: 'Wo ist der Ersatzschlüssel?' },
  'laundry.nearby_laundromat': { en: 'Which laundromat is nearby?', de: 'Welcher Waschsalon ist in der Nähe?' },
}

export function say(text: LocalizedText, language: LanguageTag, params: Record<string, string | number> = {}): string {
  return fill(pick(text, language), params)
}

export function knowledgeQuestion(key: string, unitLabel: string, language: LanguageTag): string {
  const known = Object.hasOwn(KNOWLEDGE_QUESTION, key) ? KNOWLEDGE_QUESTION[key] : undefined
  if (known !== undefined) return `${unitLabel}: ${pick(known, language)}`
  return say(OFFICE_TEXT.knowledgeFallback, language, { unit: unitLabel, key })
}

export function formatMoney(money: Money, language: LanguageTag): string {
  const whole = Math.floor(money.amountMinor / 100)
  const cents = String(money.amountMinor % 100).padStart(2, '0')
  return language.startsWith('de') ? `${whole},${cents} €` : `€${whole}.${cents}`
}

export function compensationOffer(kind: 'refund' | 'discount' | 'voucher', amount: Money, language: LanguageTag): string {
  return say(COMPENSATION_OFFER[kind], language, { amount: formatMoney(amount, language) })
}
