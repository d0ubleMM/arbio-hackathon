import type { LanguageTag, LocalizedText, Team, TicketPriority, TicketState, TicketStatus } from '@core/contracts'
import { fill, pick } from '@shared/i18n'

/**
 * Every text this module writes for people, in German and English. Guests read the guest keys, craftsmen the
 * job keys. Staff views are written in STAFF_LANGUAGE.
 */

export const STAFF_LANGUAGE: LanguageTag = 'en'

/** Arbio's own words for priorities and teams (HOW_WE_WORK.md "How fast", README.md "Who is who"). */
export const PEOPLE_LABELS: { priority: Record<TicketPriority, LocalizedText>; team: Record<Team, LocalizedText> } = {
  priority: {
    emergency: { de: 'Dringend', en: 'Urgent' },
    high: { de: 'Hoch', en: 'High' },
    normal: { de: 'Mittel', en: 'Medium' },
    low: { de: 'Niedrig', en: 'Low' },
  },
  team: {
    guest_comms: { de: 'Guest Communication', en: 'Guest Communication' },
    local_ops: { de: 'Property Management', en: 'Property Management' },
    guest_experience: { de: 'Guest Experience', en: 'Guest Experience' },
    central_ops: { de: 'Central Ops', en: 'Central Ops' },
    finance: { de: 'FinOps', en: 'FinOps' },
    maintenance: { de: 'Technik', en: 'Technicians' },
    cleaning: { de: 'Reinigung', en: 'Cleaning' },
  },
}

export function priorityLabel(priority: TicketPriority, language: LanguageTag): string {
  return pick(PEOPLE_LABELS.priority[priority], language)
}

export function teamLabel(team: Team, language: LanguageTag): string {
  return pick(PEOPLE_LABELS.team[team], language)
}

const CATALOGUE = {
  // Headlines -----------------------------------------------------------------------------------------
  'headline.resolved': { de: 'Erledigt. Schön, dass wieder alles funktioniert.', en: 'All done. We are glad everything works again.' },
  'headline.working': {
    de: 'Wir sehen uns das gerade an und antworten {{day}}bis spätestens {{time}}.',
    en: 'We are looking into this and will reply {{day}}by {{time}} at the latest.',
  },
  'headline.teamReplyBy': {
    de: 'Unser Team kümmert sich persönlich darum. Antwort {{day}}bis spätestens {{time}}.',
    en: 'Our team is taking care of this personally. You will hear from us {{day}}by {{time}} at the latest.',
  },
  'headline.teamFromShift': {
    de: 'Gerade ist niemand im Büro. Das Team meldet sich {{day}}ab {{time}}.',
    en: 'Nobody is in the office right now. The team will get back to you {{day}}from {{time}}.',
  },
  'headline.teamNextShift': {
    de: 'Unser Team kümmert sich persönlich darum und meldet sich {{day}}ab {{time}}.',
    en: 'Our team is taking care of this personally and will get back to you {{day}}from {{time}}.',
  },
  'headline.handoverReplyBy': {
    de: 'Wir haben dein Anliegen an unser Team übergeben. Antwort {{day}}bis spätestens {{time}}.',
    en: 'We have passed this on to our team. You will hear from us {{day}}by {{time}} at the latest.',
  },
  'headline.handoverNextShift': {
    de: 'Wir haben dein Anliegen an unser Team übergeben. Es meldet sich {{day}}ab {{time}}.',
    en: 'We have passed this on to our team. They will get back to you {{day}}from {{time}}.',
  },
  'headline.window': {
    de: '{{role}} kommt {{day}}zwischen {{from}} und {{to}}.',
    en: '{{role}} is coming {{day}}between {{from}} and {{to}}.',
  },
  'headline.arranging': {
    de: 'Wir organisieren {{role}}. Du hörst {{day}}bis spätestens {{time}} von uns.',
    en: 'We are arranging {{role}}. You will hear from us {{day}}by {{time}} at the latest.',
  },
  // A job the back office does itself (no craftsman, nobody comes): nothing is "arranged" (audit wlan-8).
  'headline.officeJob': {
    de: 'Unser Team kümmert sich darum. Du hörst {{day}}bis spätestens {{time}} von uns.',
    en: 'Our team is taking care of this. You will hear from us {{day}}by {{time}} at the latest.',
  },
  'headline.remoteCheck': {
    de: 'Unser Team prüft die Verbindung aus der Ferne, du musst dafür nichts tun. Du hörst {{day}}bis spätestens {{time}} von uns.',
    en: 'Our team is checking the connection remotely; there is nothing you need to do. You will hear from us {{day}}by {{time}} at the latest.',
  },
  'headline.followUp': {
    de: 'Es ist noch ein Termin nötig. Du hörst {{day}}bis spätestens {{time}} von uns.',
    en: 'One more visit is needed. You will hear from us {{day}}by {{time}} at the latest.',
  },
  'headline.workDone': {
    de: 'Die Arbeit ist erledigt. Sag uns bitte, ob jetzt alles funktioniert.',
    en: 'The work is done. Please tell us whether everything works now.',
  },
  'headline.waitingGuest': { de: 'Wir warten auf deine Antwort.', en: 'We are waiting for your reply.' },
  'headline.ask.plan': { de: 'Bitte prüf den Plan und bestätige ihn.', en: 'Please check the plan and confirm it.' },
  'headline.ask.answer': { de: 'Wir brauchen noch eine kurze Antwort von dir.', en: 'We need one short answer from you.' },
  'headline.ask.media': { de: 'Schick uns bitte ein Foto oder ein kurzes Video.', en: 'Please send us a photo or a short video.' },
  'headline.ask.live_session': { de: 'Wir können es uns gemeinsam per Video ansehen.', en: 'We can look at it together by video.' },
  'headline.ask.self_help_result': { de: 'Hat es geklappt? Sag uns kurz Bescheid.', en: 'Did it work? Please let us know.' },
  'headline.ask.resolution': { de: 'Funktioniert jetzt alles wieder?', en: 'Does everything work again?' },
  'headline.ask.human_offer': {
    de: 'Möchtest du mit einer Person aus unserem Team sprechen?',
    en: 'Would you like to talk to a person from our team?',
  },
  'headline.ask.compensation': { de: 'Wir haben dir eine Entschädigung angeboten.', en: 'We have offered you compensation.' },
  'headline.ask.verification': {
    de: 'Bitte bestätige kurz mit dem Code, den wir dir geschickt haben.',
    en: 'Please confirm with the code we sent you.',
  },

  // Who comes ------------------------------------------------------------------------------------------
  'role.maintenance': { de: 'Der Techniker', en: 'The technician' },
  'role.cleaning': { de: 'Die Reinigung', en: 'The cleaning team' },
  'role.local': { de: 'Unser Team vor Ort', en: 'Our local team' },
  'role.other': { de: 'Unser Team', en: 'Our team' },
  'roleObject.maintenance': { de: 'einen Techniker', en: 'a technician' },
  'roleObject.cleaning': { de: 'die Reinigung', en: 'the cleaning' },
  'roleObject.local': { de: 'jemanden aus unserem Team vor Ort', en: 'someone from our local team' },
  'roleObject.other': { de: 'Hilfe', en: 'help' },

  // Who is physically on it -------------------------------------------------------------------------
  'onIt.technician': { de: 'Der Techniker ist unterwegs und kommt bis spätestens {{to}}.', en: 'The technician is on the way and will be there by {{to}}.' },
  'onIt.cleaning': { de: 'Die Reinigung ist unterwegs und kommt bis spätestens {{to}}.', en: 'The cleaning team is on the way and will be there by {{to}}.' },

  // Days ----------------------------------------------------------------------------------------------
  'day.tonight': { de: 'heute Nacht ', en: 'tonight ' },
  'day.tomorrow': { de: 'morgen ', en: 'tomorrow ' },
  'day.other': { de: 'am {{weekday}}, {{date}}, ', en: 'on {{weekday}} {{date}} ' },
  'window.between': { de: '{{day}}zwischen {{from}} und {{to}}', en: '{{day}}between {{from}} and {{to}}' },

  // Steps ---------------------------------------------------------------------------------------------
  'step.reported': { de: 'Gemeldet', en: 'Reported' },
  'step.noticed': { de: 'Von uns bemerkt', en: 'Noticed by us' },
  'step.understood': { de: 'Problem verstanden', en: 'Problem understood' },
  'step.solved': { de: 'Gelöst', en: 'Solved' },
  'ticket.open': { de: 'Wird organisiert', en: 'Being arranged' },
  'ticket.office.queued': { de: 'Liegt bei unserem Team', en: 'With our team' },
  'ticket.office.working': { de: 'Unser Team arbeitet daran', en: 'Our team is working on it' },
  'ticket.office.blocked': { de: 'Unser Team wartet auf eine Rückmeldung', en: 'Our team is waiting for a reply' },
  'ticket.dispatching': { de: 'Wird angefragt', en: 'Being requested' },
  'ticket.dispatched': { de: 'Angefragt', en: 'Requested' },
  'ticket.accepted': { de: 'Zugesagt', en: 'Confirmed' },
  'ticket.scheduled': { de: 'Termin steht', en: 'Time agreed' },
  'ticket.awaiting_follow_up': { de: 'Ein weiterer Termin ist nötig', en: 'Another visit is needed' },
  'ticket.done_unconfirmed': { de: 'Erledigt – bitte kurz bestätigen', en: 'Done – please confirm' },
  'ticket.declined': { de: 'Wird neu organisiert', en: 'Being rearranged' },
  'ticket.closed': { de: 'Erledigt', en: 'Done' },
  'ticket.closed.not_needed': { de: 'Nicht mehr nötig', en: 'No longer needed' },
  'ticket.closed.superseded': { de: 'Ersetzt durch einen neuen Schritt', en: 'Replaced by a new step' },

  // What we wait for --------------------------------------------------------------------------------
  'ask.verification.reveal_access_secret': {
    de: 'Damit wir dir den Zugangscode schicken dürfen, gib bitte den Code ein, den wir an deine Telefonnummer gesendet haben.',
    en: 'So that we may send you the access code, please enter the code we sent to your phone number.',
  },
  'ask.verification.accept_compensation': {
    de: 'Bitte bestätige die Entschädigung mit dem Code, den wir an deine Telefonnummer gesendet haben.',
    en: 'Please confirm the compensation with the code we sent to your phone number.',
  },
  'ask.verification.entry_consent': {
    de: 'Bitte bestätige mit dem Code, den wir an deine Telefonnummer gesendet haben, dass jemand in deiner Abwesenheit hinein darf.',
    en: 'Please confirm with the code we sent to your phone number that someone may enter while you are away.',
  },
  'ask.verification.change_reservation': {
    de: 'Bitte bestätige die Änderung deiner Buchung mit dem Code, den wir an deine Telefonnummer gesendet haben.',
    en: 'Please confirm the change to your booking with the code we sent to your phone number.',
  },
  'ask.compensation': {
    de: 'Als Entschuldigung bieten wir dir {{amount}} an. Möchtest du das annehmen?',
    en: 'As an apology we offer you {{amount}}. Would you like to accept?',
  },
  'ask.human': { de: 'Möchtest du mit einer Person aus unserem Team sprechen?', en: 'Would you like to talk to a person from our team?' },
  'ask.live': {
    de: 'Möchtest du es uns kurz per Live-Video zeigen? Das dauert nur ein paar Minuten.',
    en: 'Would you like to show us by live video? It only takes a few minutes.',
  },
  'ask.selfHelp': { de: 'Hat es geklappt?', en: 'Did it work?' },
  'ask.selfHelpCheck': { de: 'Hat es geklappt? Daran erkennst du es: {{check}}', en: 'Did it work? This is how you can tell: {{check}}' },
  'ask.resolution': { de: 'Funktioniert jetzt alles wieder?', en: 'Does everything work again?' },
  'ask.media': { de: 'Schick uns bitte ein Foto oder ein kurzes Video.', en: 'Please send us a photo or a short video.' },
  'answer.yes': { de: 'Ja', en: 'Yes' },
  'answer.no': { de: 'Nein', en: 'No' },

  // Craftsman job --------------------------------------------------------------------------------------
  'job.header': { de: 'Neuer Auftrag · {{priority}}', en: 'New job · {{priority}}' },
  'job.where': { de: 'Wo: {{address}} · {{unit}}', en: 'Where: {{address}} · {{unit}}' },
  'job.floor': { de: 'Etage {{floor}}', en: 'floor {{floor}}' },
  'job.problem': { de: 'Was ist los:', en: 'What is wrong:' },
  'job.tried': { de: 'Schon versucht:', en: 'Already tried:' },
  'job.equipment': { de: 'Eingebaut:', en: 'Installed:' },
  'job.missingEquipment': { de: 'Noch unbekannt: {{keys}}', en: 'Still unknown: {{keys}}' },
  'job.parts': { de: 'Bitte mitbringen: {{parts}}', en: 'Please bring: {{parts}}' },
  'job.evidence': { de: 'Fotos/Videos: {{count}}', en: 'Photos/videos: {{count}}' },
  'job.way': { de: 'Weg hinein: {{steps}}', en: 'Way in: {{steps}}' },
  'job.access.guest_present': { de: 'Zugang: Gast ist da {{window}}', en: 'Access: the guest is at home {{window}}' },
  'job.access.entry_consented': { de: 'Zugang: Eintritt erlaubt {{window}}', en: 'Access: entry allowed {{window}}' },
  'job.access.unknown': { de: 'Zugang: wird noch geklärt, bitte vorher melden', en: 'Access: still being arranged, please get in touch first' },
  'job.window': { de: 'Termin: {{window}}', en: 'Appointment: {{window}}' },
  'job.due': { de: 'Bis spätestens: {{day}}{{time}}', en: 'By: {{day}}{{time}}' },
  'job.reply': {
    de: 'Öffne den Auftrag, um ihn anzunehmen, abzulehnen oder einen Termin einzutragen.',
    en: 'Open the job to accept, decline or enter a visit time.',
  },
  'job.outcome.worked': { de: 'hat geholfen', en: 'worked' },
  'job.outcome.did_not_work': { de: 'hat nicht geholfen', en: 'did not work' },
  'job.outcome.unclear': { de: 'unklar', en: 'unclear' },
  'job.reply.accept': { de: 'Annehmen', en: 'Accept' },
  'job.reply.decline': { de: 'Ablehnen', en: 'Decline' },
  'job.reply.done': { de: 'Erledigt', en: 'Done' },
  'job.guest': { de: 'der Gast', en: 'the guest' },

  // Staff scope labels -----------------------------------------------------------------------------
  'scope.global': { de: 'Alle Wohnungen', en: 'All apartments' },
  'scope.reservation': { de: '{{unit}} (dieser Aufenthalt)', en: '{{unit}} (this stay)' },
} satisfies Record<string, LocalizedText>

export type TextKey = keyof typeof CATALOGUE

export function text(key: TextKey, language: LanguageTag, params: Record<string, string | number> = {}): string {
  return fill(pick(CATALOGUE[key], language), params)
}

export function ticketStatusText(status: TicketStatus, language: LanguageTag): string {
  return text(`ticket.${status}`, language)
}

/** Teams that do their work themselves in the back office: no craftsman is found, nobody comes to the flat. */
const OFFICE_TEAMS: readonly Team[] = ['guest_comms', 'guest_experience', 'central_ops', 'finance']

/** An open job of an office team that needs nobody in the flat, e.g. the remote Wi-Fi check. */
export function isOfficeJob(ticket: Pick<TicketState, 'team' | 'status' | 'needsAccess'>): boolean {
  return ticket.status === 'open' && !ticket.needsAccess && OFFICE_TEAMS.includes(ticket.team)
}

/** What the guest reads under the step of an office job: who has it, never "being arranged". */
export function officeJobText(ticket: Pick<TicketState, 'deskProgress'>, language: LanguageTag): string {
  return text(`ticket.office.${ticket.deskProgress ?? 'queued'}`, language)
}
