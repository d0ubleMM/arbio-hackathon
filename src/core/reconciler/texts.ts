import type { LanguageTag, LocalizedText, Team, TicketPriority } from '@core/contracts'
import { fill, pick } from '@shared/i18n'

/**
 * Every text this module writes for people, in German and English. Craftsmen read the building's operating
 * language, guests their own. Back-office questions and the reasons on tickets are written in the
 * back-office language, German, as the decision module writes its questions, so that the inbox reads as one.
 *
 * One form of address in German: du, for guests, for colleagues in the back office and for craftsmen (their
 * jobs page says du as well). No text here says Sie.
 */

export const BACK_OFFICE_LANGUAGE: LanguageTag = 'de'

const TEXTS = {
  // Job card for craftsmen (WhatsApp).
  jobHeader: { en: 'New job from Arbio ({{priority}})', de: 'Neuer Auftrag von Arbio ({{priority}})' },
  jobPlace: { en: 'Flat: {{unit}}, {{address}}', de: 'Wohnung: {{unit}}, {{address}}' },
  jobFloor: { en: 'Floor: {{floor}}', de: 'Etage: {{floor}}' },
  jobDue: { en: 'Needed by: {{due}}', de: 'Bitte bis: {{due}}' },
  jobWindow: { en: 'Visit: {{window}}', de: 'Termin: {{window}}' },
  jobProblem: { en: 'What is wrong:', de: 'Was ist los:' },
  jobTried: { en: 'Already tried:', de: 'Schon versucht:' },
  jobEquipment: { en: 'Installed:', de: 'Eingebaut:' },
  jobMissing: { en: 'Not yet known: {{keys}}', de: 'Noch unbekannt: {{keys}}' },
  jobPictures: { en: 'Pictures: {{count}} attached', de: 'Bilder: {{count}} anbei' },
  jobConfirmedSpots: { en: 'Marked and confirmed by the guest: {{spots}}', de: 'Markiert und vom Gast bestätigt: {{spots}}' },
  jobAccess: { en: 'Access: {{access}}', de: 'Zugang: {{access}}' },
  jobParts: { en: 'Please bring if possible: {{parts}}', de: 'Wenn möglich mitbringen: {{parts}}' },
  jobCallOutApproved: { en: 'Call-out fee approved: {{fee}}', de: 'Anfahrtspauschale freigegeben: {{fee}}' },
  jobReply: {
    en: 'Open the job to accept or decline it. Add your visit time and report on the same page.',
    de: 'Öffne den Auftrag, um ihn anzunehmen oder abzulehnen. Dort kannst du auch den Besuch eintragen und berichten.',
  },
  jobNoPromises: {
    en: 'Please do not promise the guest any dates or money; our team takes care of that.',
    de: 'Bitte sag dem Gast keine Termine und kein Geld zu; das übernimmt unser Team.',
  },
  accept: { en: 'Accept', de: 'Annehmen' },
  decline: { en: 'Decline', de: 'Ablehnen' },
  accessGuestPresent: { en: 'the guest is at home', de: 'der Gast ist zu Hause' },
  accessEntryConsented: { en: 'the guest agreed that you may enter', de: 'der Gast ist einverstanden, dass du hineingehst' },
  accessUnknown: { en: 'please arrange it with our team before you go', de: 'bitte vorher mit unserem Team abstimmen' },
  accessWindow: { en: '{{access}}, {{window}}', de: '{{access}}, {{window}}' },
  outcomeWorked: { en: 'helped', de: 'hat geholfen' },
  outcomeDidNotWork: { en: 'did not help', de: 'hat nicht geholfen' },
  outcomeUnclear: { en: 'unclear', de: 'unklar' },
  yes: { en: 'yes', de: 'ja' },
  no: { en: 'no', de: 'nein' },
  referredTitle: { en: 'Passed on by {{name}}: {{title}}', de: 'Weitergegeben von {{name}}: {{title}}' },
  /** Appended to the label of a marked spot that the guest confirmed ("Ist es das?", yes). */
  confirmedMark: { en: ' (confirmed by the guest)', de: ' (vom Gast bestätigt)' },
  /** Stands where a number that looks like an access code was removed from free text (brief.ts, cleanerFor). */
  removedNumber: { en: '[digits removed]', de: '[Ziffern entfernt]' },

  // Reminders and other notes for craftsmen.
  reminderAccept: {
    en: 'Reminder: can you take the job "{{title}}" in {{unit}}? Please accept or decline it on your jobs page.',
    de: 'Erinnerung: Kannst du den Auftrag „{{title}}“ in {{unit}} übernehmen? Bitte auf der Auftragsseite annehmen oder ablehnen.',
  },
  reminderReport: {
    en: 'How did the visit in {{unit}} go ({{window}})? Please add a report to the job.',
    de: 'Wie ist der Termin in {{unit}} gelaufen ({{window}})? Bitte trage einen Bericht auf der Auftragsseite ein.',
  },
  jobCancelled: {
    en: 'The job "{{title}}" in {{unit}} is no longer needed. Thank you!',
    de: 'Der Auftrag „{{title}}“ in {{unit}} wird nicht mehr gebraucht. Vielen Dank!',
  },
  jobMerged: {
    en: 'The job "{{title}}" in {{unit}} is now part of a job for the whole building. We will send you the new job if it is yours.',
    de: 'Der Auftrag „{{title}}“ in {{unit}} ist jetzt Teil eines Auftrags für das ganze Haus. Falls er bei dir bleibt, schicken wir dir den neuen Auftrag.',
  },
  entryWithdrawn: {
    en: 'Please note for "{{title}}" in {{unit}}: the guest no longer agrees that you go in alone. Please do not enter the flat without the guest; our team will arrange the time with you.',
    de: 'Bitte beachten zu „{{title}}“ in {{unit}}: Der Gast ist nicht mehr einverstanden, dass du allein hineingehst. Bitte betritt die Wohnung nicht ohne den Gast; unser Team stimmt die Zeit mit dir ab.',
  },
  costApproved: {
    en: 'Your estimate for "{{title}}" is approved. Please go ahead.',
    de: 'Dein Kostenvoranschlag für „{{title}}“ ist freigegeben. Bitte mach weiter.',
  },
  costRejected: {
    en: 'Please do not continue with "{{title}}" for now; our team will get in touch with you.',
    de: 'Bitte mach mit „{{title}}“ vorerst nicht weiter; unser Team meldet sich bei dir.',
  },

  // Guests: building emergencies (HOW_WE_WORK #11: an update at least every 30 minutes). German with du.
  guestStatus: { en: 'An update from us: {{label}}. {{known}} {{next}}', de: 'Ein kurzer Zwischenstand: {{label}}. {{known}} {{next}}' },
  guestNextBy: { en: 'We will write to you again by {{clock}} at the latest.', de: 'Wir melden uns spätestens um {{clock}} wieder bei dir.' },
  /** The promise for the night: no regular updates between 22:00 and 07:00 (tick.ts, promiseAfter). */
  guestNextMorning: {
    en: 'During the night we only write when something changes; otherwise you will hear from us again by {{clock}} {{day}} at the latest.',
    de: 'In der Nacht melden wir uns nur, wenn sich etwas ändert; sonst hörst du spätestens {{day}} um {{clock}} wieder von uns.',
  },
  morningTomorrow: { en: 'tomorrow morning', de: 'morgen früh' },
  morningToday: { en: 'this morning', de: 'heute früh' },
  guestKnownWindow: { en: 'A visit is planned for {{window}}.', de: 'Ein Termin ist für {{window}} geplant.' },
  guestKnownAccepted: {
    en: 'Someone from our team has taken this on; a time is not fixed yet.',
    de: 'Jemand aus unserem Team hat das übernommen, eine Uhrzeit steht noch nicht fest.',
  },
  guestKnownFollowUp: {
    en: 'The work is not finished yet; the next visit is being arranged.',
    de: 'Die Arbeit ist noch nicht abgeschlossen, der nächste Termin wird gerade abgestimmt.',
  },
  guestKnownNothingYet: {
    en: 'There is no confirmed time for the repair yet, and we keep pushing.',
    de: 'Eine bestätigte Uhrzeit für die Reparatur gibt es noch nicht, wir bleiben dran.',
  },

  // Why a ticket changed (ticket.updated, ticket.merged, ticket.reopened), for the back office's timeline.
  reasonPriority: {
    en: 'priority now {{to}} instead of {{from}}, because the situation changed',
    de: 'Priorität jetzt {{to}} statt {{from}}, weil sich die Lage geändert hat',
  },
  reasonDueSet: { en: 'due by {{due}}', de: 'fällig bis {{due}}' },
  reasonDueMoved: {
    en: 'now due by {{due}} instead of {{before}} (bookings or the work changed)',
    de: 'jetzt fällig bis {{due}} statt {{before}} (Buchungen oder die Arbeit haben sich geändert)',
  },
  reasonWork: { en: 'the situation changed and with it the work to do', de: 'die Lage hat sich geändert und damit die Arbeit' },
  reasonProblem: { en: 'the guest or the craftsman told us more about the problem', de: 'Gast oder Handwerker haben mehr zum Problem gesagt' },
  reasonTried: { en: 'new results of what the guest already tried', de: 'neue Ergebnisse dazu, was der Gast schon versucht hat' },
  reasonEquipmentKnown: { en: 'now known what is installed ({{keys}})', de: 'jetzt bekannt, was eingebaut ist ({{keys}})' },
  reasonEquipmentChanged: { en: 'the equipment on record changed', de: 'die hinterlegte Ausstattung hat sich geändert' },
  reasonMissingChanged: { en: 'the list of unknown equipment changed', de: 'die Liste der fehlenden Angaben zur Ausstattung hat sich geändert' },
  reasonEvidence: { en: 'the pictures or video findings for the craftsman changed', de: 'die Bilder oder Videostellen für den Handwerker haben sich geändert' },
  reasonSpotConfirmed: { en: 'the guest confirmed the marked spot', de: 'Gast hat die markierte Stelle bestätigt' },
  reasonSpotRejected: {
    en: 'the guest said the marked spot is not it, so it is no longer on the job',
    de: 'Gast hat die markierte Stelle verneint, sie ist nicht mehr auf dem Auftrag',
  },
  reasonAccess: { en: 'the guest told us how the craftsman gets in', de: 'der Gast hat gesagt, wie der Handwerker hineinkommt' },
  reasonParts: { en: 'the parts to bring changed', de: 'die mitzubringenden Teile haben sich geändert' },
  reasonWindowChosen: { en: 'Visit window chosen by the back office.', de: 'Termin vom Backoffice gewählt.' },
  reasonNoAccess: {
    en: 'The craftsman could not get in; a new visit window is needed.',
    de: 'Der Handwerker kam nicht hinein; ein neuer Termin ist nötig.',
  },
  reasonExternalRejected: {
    en: 'The back office did not approve the external firm: {{said}}',
    de: 'Das Backoffice hat die externe Firma nicht freigegeben: {{said}}',
  },
  reasonNoContractorAnswer: { en: 'Back office on the missing contractor: {{said}}', de: 'Backoffice zum fehlenden Handwerker: {{said}}' },
  reasonBuildingCall: { en: 'Building management called: {{said}}', de: 'Hausverwaltung angerufen: {{said}}' },
  reasonCallOutNobody: {
    en: 'Call-out answered, but nobody is available any more: {{said}}',
    de: 'Anfahrt beantwortet, aber niemand ist mehr verfügbar: {{said}}',
  },
  reasonNextSlotChosen: {
    en: 'The back office chose the next working slot at the normal rate: {{said}}',
    de: 'Das Backoffice hat den nächsten regulären Termin zum normalen Tarif gewählt: {{said}}',
  },
  reasonNextSlotGone: {
    en: 'The back office chose the next working slot at the normal rate, but {{name}} has no regular slot any more. Nobody is sent with the call-out fee on this answer; the back office is asked again: {{said}}',
    de: 'Das Backoffice hat den nächsten regulären Termin zum normalen Tarif gewählt, aber {{name}} hat keinen regulären Termin mehr. Auf diese Antwort wird niemand mit Anfahrtspauschale geschickt; das Backoffice wird neu gefragt: {{said}}',
  },
  reasonCallOutRejected: {
    en: 'The back office did not approve the call-out fee: {{said}}',
    de: 'Das Backoffice hat die Anfahrtspauschale nicht freigegeben: {{said}}',
  },
  reasonEstimateApproved: { en: 'Cost estimate approved: {{said}}', de: 'Kostenvoranschlag freigegeben: {{said}}' },
  reasonEstimateRejected: { en: 'Cost estimate not approved: {{said}}', de: 'Kostenvoranschlag nicht freigegeben: {{said}}' },
  reasonEarliestChanged: {
    en: 'The office approved {{approved}}. The earliest offer is now {{latest}}. A new approval is needed before booking.',
    de: 'Das Backoffice war mit dem vorgeschlagenen Termin einverstanden ({{approved}}). Der früheste Termin ist inzwischen {{latest}}: darauf wird niemand gebucht, das Backoffice wird neu gefragt.',
  },
  reasonEarliestUnbound: {
    en: 'Please confirm the contractor and their current window of {{latest}} before booking.',
    de: 'Bitte bestätige den Handwerker und den aktuellen Termin {{latest}} vor der Buchung.',
  },
  reasonEarliestAgreed: { en: 'The back office agreed to the earliest slot.', de: 'Das Backoffice ist mit dem frühesten Termin einverstanden.' },
  reasonReopened: {
    en: 'The guest says the problem is still there after the work was reported done.',
    de: 'Der Gast sagt, das Problem besteht noch, obwohl die Arbeit als erledigt gemeldet wurde.',
  },
  reasonApprovalLapsed: {
    en: 'The approval was for {{approved}}, which no longer applies ({{why}}): nobody else is sent on it, the back office is asked again.',
    de: 'Die Freigabe galt für {{approved}}, das trifft nicht mehr zu ({{why}}): niemand anderes wird darauf geschickt, das Backoffice wird neu gefragt.',
  },
  lapsedUnavailable: { en: 'not available or declined', de: 'nicht verfügbar oder abgelehnt' },
  lapsedFee: { en: 'the call-out fee is now {{fee}}', de: 'die Anfahrtspauschale beträgt jetzt {{fee}}' },
  lapsedNoCallOut: { en: 'no after-hours service any more', de: 'kein Notdienst mehr' },
  lapsedOther: { en: 'someone else can come in time', de: 'jemand anderes kann rechtzeitig kommen' },
  reasonNewOccurrence: {
    en: 'Reported again and confirmed after the work was reported done: the done work is not reused, new ticket {{ticket}}.',
    de: 'Nach der Erledigt-Meldung erneut gemeldet und bestätigt: die erledigte Arbeit wird nicht wiederverwendet, neuer Auftrag {{ticket}}.',
  },
  reasonBuildingBrief: {
    en: 'The job now covers the whole building: the access, the pictures and the equipment of single flats are no longer on it.',
    de: 'Der Auftrag gilt jetzt für das ganze Haus: Zugang, Bilder und Ausstattung einzelner Wohnungen sind nicht mehr darauf.',
  },
  reasonMerged: {
    en: 'The same problem was reported from {{count}} flats of {{building}} ({{flats}}): one incident for the building.',
    de: 'Dasselbe Problem wurde aus {{count}} Wohnungen in {{building}} gemeldet ({{flats}}): ein Vorfall für das ganze Haus.',
  },

  // Back-office questions.
  optApprove: { en: 'Approve', de: 'Freigeben' },
  optReject: { en: 'Reject', de: 'Ablehnen' },
  ownerConsent: {
    en: ' The owner has to agree in writing first (Property Management asks the owner).',
    de: ' Vorher muss der Eigentümer schriftlich zustimmen (Property Management fragt ihn).',
  },
  dueNote: { en: ' It is due by {{due}}.', de: ' Fällig bis {{due}}.' },
  overLimit: { en: ' (above the approval limit of {{limit}})', de: ' (über der Freigabegrenze von {{limit}})' },
  qExternalText: {
    en: 'May we send {{name}} (external firm) to {{place}} for: {{work}}?',
    de: 'Dürfen wir {{name}} (externe Firma) nach {{place}} schicken für: {{work}}?',
  },
  qExternalWhy: { en: 'Engaging an external firm needs the back office’s approval{{rules}}.', de: 'Eine externe Firma braucht die Freigabe des Backoffice{{rules}}.' },
  qExternalAnswer: { en: 'Yes, send {{name}}{{when}}.', de: 'Ja, {{name}} schicken{{when}}.' },
  qExternalWhen: { en: ', available {{window}}', de: ', verfügbar {{window}}' },
  qExternalBasis: {
    en: '{{name}} serves this building, has the skill and is available in time.',
    de: '{{name}} betreut dieses Haus, hat die nötige Fachrichtung und ist rechtzeitig verfügbar.',
  },
  availabilityEnquiry: {
    en: 'Could you offer the earliest emergency visit and the next regular appointment? Please include the call-out fee, hourly rate and any surcharges. Please wait for a separate booking before travelling.',
    de: 'Welche Termine kannst du im Notdienst und zum regulären Tarif anbieten? Bitte nenne Anfahrt, Stundensatz und Zuschläge. Bitte warte vor der Anfahrt auf einen gesonderten Auftrag.',
  },
  qAfterHoursTwo: {
    en: 'For {{work}} in {{place}}, the directory lists an after-hours fee of {{fee}} for {{name}} and the next regular shift on {{slot}}. Availability is unconfirmed. Which option may we book?',
    de: 'Für „{{work}}“ in {{place}} sind bei {{name}} {{fee}} Anfahrtspauschale im Notdienst hinterlegt. Der nächste reguläre Dienst beginnt am {{slot}}. Die Verfügbarkeit ist unbestätigt. Welche Variante dürfen wir beauftragen?',
  },
  qAfterHoursOne: {
    en: 'For {{work}} in {{place}}, the directory lists an after-hours fee of {{fee}} for {{name}}. Availability is unconfirmed. Approve this fee?',
    de: 'Für „{{work}}“ in {{place}} sind bei {{name}} {{fee}} Anfahrtspauschale im Notdienst hinterlegt. Die Verfügbarkeit ist unbestätigt. Pauschale freigeben?',
  },
  qAfterHoursWhy: {
    en: 'It is outside {{name}}’s working hours and the call-out fee needs approval{{rules}}.',
    de: 'Es ist außerhalb der Arbeitszeit von {{name}}, und die Anfahrtspauschale braucht eine Freigabe{{rules}}.',
  },
  qAlsoExternal: { en: ' Approving also engages {{name}} as an external firm.', de: ' Mit der Freigabe wird {{name}} auch als externe Firma beauftragt.' },
  optNow: { en: 'Now, with {{name}}’s call-out fee of {{fee}}', de: 'Jetzt, mit {{fee}} Anfahrtspauschale von {{name}}' },
  optNext: { en: '{{slot}}, the next working slot at the normal rate', de: '{{slot}}, nächster regulärer Termin zum normalen Tarif' },
  basisUrgent: {
    en: 'Priority {{priority}}: the guest should not wait until the next working slot.',
    de: 'Priorität {{priority}}: Der Gast soll nicht bis zum nächsten regulären Termin warten.',
  },
  basisNotUrgent: {
    en: 'Priority {{priority}}: the next working slot is still in time and costs no surcharge.',
    de: 'Priorität {{priority}}: Der nächste reguläre Termin ist noch rechtzeitig und kostet keinen Zuschlag.',
  },
  qEstimateText: { en: '{{name}} estimates {{amount}} for: {{work}} in {{place}}. Approve?', de: '{{name}} schätzt {{amount}} für: {{work}} in {{place}}. Freigeben?' },
  qEstimateWhy: {
    en: 'The estimate is above what the agent may approve{{rules}}.',
    de: 'Der Kostenvoranschlag liegt über dem, was der Assistent selbst freigeben darf{{rules}}.',
  },
  qEstimateReport: { en: ' Report: {{note}}', de: ' Bericht: {{note}}' },
  theCraftsman: { en: 'The craftsman', de: 'Der Handwerker' },
  qNobodyText: {
    en: 'Nobody on the roster can take "{{work}}" in {{place}}{{due}}. Who should do it?',
    de: 'Niemand aus dem Team kann „{{work}}“ in {{place}} übernehmen{{due}}. Wer soll es machen?',
  },
  qNobodyDue: { en: ' before {{due}}', de: ' (fällig bis {{due}})' },
  qNobodyAnswer: { en: 'Book {{contractor}} for {{window}}.', de: '{{contractor}} für {{window}} buchen.' },
  qNobodyBasis: { en: 'The earliest working hours of the contractors for this work.', de: 'Die frühesten Arbeitszeiten der Handwerker für diese Arbeit.' },
  whyNoneForTeam: {
    en: 'None of the {{team}} with the skill "{{skill}}" serves this building.',
    de: 'Keiner der {{team}} mit der Fachrichtung „{{skill}}“ betreut dieses Haus.',
  },
  whyNoneForTeamAnySkill: { en: 'None of the {{team}} serves this building.', de: 'Keiner der {{team}} betreut dieses Haus.' },
  whyAllDeclined: { en: 'Everyone who could do it has declined.', de: 'Alle, die es machen könnten, haben abgelehnt.' },
  whyNoneInTime: { en: 'Nobody works before the due time{{earliest}}.', de: 'Niemand arbeitet vor der Fälligkeit{{earliest}}.' },
  whyEarliest: { en: '; the earliest is {{window}}', de: '; frühestens {{window}}' },
  whyPolicyDenied: { en: 'The rules do not allow sending {{name}}{{rules}}.', de: 'Die Regeln erlauben nicht, {{name}} zu schicken{{rules}}.' },
  whyFeeDenied: { en: 'The call-out fee is not allowed{{rules}}.', de: 'Die Anfahrtspauschale ist nicht erlaubt{{rules}}.' },
  qSilentText: { en: '{{name}} has not accepted the job in {{place}}. Who should take it?', de: '{{name}} hat den Auftrag in {{place}} nicht angenommen. Wer soll ihn übernehmen?' },
  qSilentWhy: {
    en: '{{name}} has not answered the job sent at {{sent}} ({{minutes}} minutes ago, reminder sent). Please call them or give the job to someone else.',
    de: '{{name}} hat auf den Auftrag von {{sent}} nicht reagiert (vor {{minutes}} Minuten, Erinnerung ist raus). Bitte anrufen oder den Auftrag jemand anderem geben.',
  },
  theContractor: { en: 'The contractor', de: 'Der Handwerker' },
  qReferralText: {
    en: 'Which team should take the job in {{place}} that {{name}} passed back?',
    de: 'Welches Team soll den Auftrag in {{place}} übernehmen, den {{name}} zurückgegeben hat?',
  },
  qReferralWhy: { en: '{{name}} says this is work for another team but did not say which.', de: '{{name}} sagt, das ist Arbeit für ein anderes Team, aber nicht für welches.' },
  qKnowledgeText: {
    en: '{{unit}} is missing a detail the craftsman needs: {{label}} ({{key}}). What should we note down?',
    de: 'Für {{unit}} fehlt eine Angabe, die der Handwerker braucht: {{label}} ({{key}}). Was sollen wir eintragen?',
  },
  qKnowledgeWhy: {
    en: 'Needed for: {{work}}. The answer is stored for the flat, so nobody has to ask again.',
    de: 'Gebraucht für: {{work}}. Die Antwort wird für die Wohnung gespeichert, damit niemand noch einmal fragen muss.',
  },
  qBuildingText: {
    en: 'Please call the building management’s emergency line{{who}} about "{{work}}" in {{place}} and note the answer here.',
    de: 'Bitte ruf den Notdienst der Hausverwaltung{{who}} wegen „{{work}}“ in {{place}} an und notiere die Antwort hier.',
  },
  // The on-call alert (questions.ts, onCallAlertPhase): urgent work of Property Management is also phoned through.
  qOnCallText: {
    en: '{{night}}Please call {{who}} now and note the answer here: "{{work}}" in {{place}}.',
    de: '{{night}}Bitte ruf sofort {{who}} an und notiere die Antwort hier: „{{work}}“ in {{place}}.',
  },
  qOnCallNight: { en: 'Night phone{{name}}: ', de: 'Nachtdienst{{name}}: ' },
  onCallPerson: { en: '{{name}} (on call for Property Management)', de: '{{name}} (Rufbereitschaft Property Management)' },
  onCallNobodyNamed: { en: 'the Property Management colleague on call', de: 'die Rufbereitschaft von Property Management' },
  qOnCallWhy: {
    en: 'Urgent means at once, and a message alone may not be read in time.{{night}}{{sent}}{{situation}}',
    de: 'Dringend heißt sofort, und eine Nachricht allein wird vielleicht nicht rechtzeitig gelesen.{{night}}{{sent}}{{situation}}',
  },
  qOnCallNightWhy: {
    en: ' It is outside office hours ({{from}} to {{to}}): until then only the night phone is staffed.',
    de: ' Es ist außerhalb der Bürozeiten ({{from}} bis {{to}}): bis dahin ist nur der Nachtdienst besetzt.',
  },
  qOnCallSent: { en: ' The job went to {{name}} as a message.', de: ' Der Auftrag ist als Nachricht an {{name}} gegangen.' },
  qOnCallNotSent: { en: ' Nobody has the job yet.', de: ' Den Auftrag hat noch niemand.' },
  qOnCallSituation: { en: ' Situation: {{lines}}', de: ' Lage: {{lines}}' },
  stayArrivalDay: { en: 'the guest’s arrival day (check-in from {{clock}}), {{party}}', de: 'Anreisetag des Gastes (Check-in ab {{clock}}), {{party}}' },
  stayInHouse: { en: 'the guest has been in the flat since {{date}}, {{party}}', de: 'Gast ist seit {{date}} in der Wohnung, {{party}}' },
  stayArrives: { en: 'the guest arrives on {{date}}, {{party}}', de: 'Gast reist am {{date}} an, {{party}}' },
  partyOne: { en: '1 person', de: '1 Person' },
  partyMany: { en: '{{count}} people', de: '{{count}} Personen' },
  partyChildren: { en: '{{party}}, {{children}} of them children', de: '{{party}}, davon {{children}} Kinder' },
  reasonOnCallCalled: { en: 'On-call colleague phoned: {{said}}', de: 'Rufbereitschaft angerufen: {{said}}' },
  qBuildingWhy: {
    en: 'Only the building management can repair the building’s own systems and say when they work again; nobody from Arbio touches them (HOW_WE_WORK #11). Call again after 15 minutes without a plan; the guests get an update every 30 minutes.',
    de: 'Nur die Hausverwaltung kann die Anlagen des Hauses reparieren und sagen, wann sie wieder laufen; niemand von Arbio fasst sie an (HOW_WE_WORK #11). Ohne Plan nach 15 Minuten erneut anrufen; die Gäste bekommen alle 30 Minuten ein Update.',
  },

  // The not-accepted question (tick.ts, silentContractor): who is next, as tap options, and what the answer did.
  optGiveTo: { en: 'Give it to {{name}}{{when}}', de: 'An {{name}} geben{{when}}' },
  optGiveWhen: { en: ' ({{window}})', de: ' ({{window}})' },
  optKeepWaiting: { en: 'Leave it with {{name}}, I will call', de: 'Bei {{name}} lassen, ich rufe an' },
  qSilentBasisNow: {
    en: '{{name}} is next for this work in this building and can come in time.',
    de: '{{name}} ist als Nächstes für diese Arbeit in diesem Haus eingeteilt und kann rechtzeitig kommen.',
  },
  qSilentBasisLater: {
    en: '{{name}} is next for this work in this building; the earliest regular slot is {{window}}.',
    de: '{{name}} ist als Nächstes für diese Arbeit in diesem Haus eingeteilt; der früheste reguläre Termin ist {{window}}.',
  },
  qSilentBasisNobody: {
    en: 'Nobody else on the roster can take this work in this building.',
    de: 'Sonst kann niemand aus dem Team diese Arbeit in diesem Haus übernehmen.',
  },
  reasonReassigned: {
    en: 'The back office gave the job to {{to}} because {{from}} did not answer: {{said}}',
    de: 'Das Backoffice hat den Auftrag an {{to}} gegeben, weil {{from}} nicht reagiert hat: {{said}}',
  },
  reasonKeptWaiting: {
    en: 'The back office leaves the job with {{name}} and calls: {{said}}',
    de: 'Das Backoffice lässt den Auftrag bei {{name}} und ruft an: {{said}}',
  },
  reasonReassignNobody: {
    en: 'The answer names nobody who can take the job now, so it stays with {{name}}: {{said}}',
    de: 'Die Antwort nennt niemanden, der den Auftrag jetzt übernehmen kann; er bleibt bei {{name}}: {{said}}',
  },
  declineWithdrawn: {
    en: 'Withdrawn by the back office: no answer to the job.',
    de: 'Vom Backoffice zurückgezogen: keine Reaktion auf den Auftrag.',
  },
  jobReassigned: {
    en: 'The job "{{title}}" in {{unit}} has been given to someone else. There is nothing more for you to do. Thank you!',
    de: 'Der Auftrag „{{title}}“ in {{unit}} wurde anders vergeben. Du musst nichts mehr tun. Vielen Dank!',
  },

  // Tap options of the other exception questions, from fixed terms.
  optTakeMyself: { en: 'I take this on myself', de: 'Ich übernehme das selbst' },
  optEngageExternal: { en: 'I engage an external firm', de: 'Ich beauftrage eine externe Firma' },
  optBuildingRepair: { en: 'Reached, the repair is ordered', de: 'Erreicht, Reparatur ist beauftragt' },
  optBuildingNoDate: { en: 'Reached, no date yet', de: 'Erreicht, noch kein Termin' },
  optNobodyReached: { en: 'Nobody reached', de: 'Niemand erreicht' },
  optOnCallTakes: { en: 'Reached, takes it on', de: 'Erreicht, übernimmt' },
  optOnCallCannot: { en: 'Reached, cannot take it on', de: 'Erreicht, kann nicht übernehmen' },
  optClarifyWithFirm: { en: 'I clarify this with the firm', de: 'Ich kläre das mit dem Betrieb' },
  optTakeApproval: { en: 'I take over the approval', de: 'Ich übernehme die Freigabe' },
  optDropOffer: { en: 'Do not pursue this offer', de: 'Angebot nicht weiterverfolgen' },
  reasonOfficeAnswer: { en: 'Answer from the back office: {{said}}', de: 'Antwort aus dem Backoffice: {{said}}' },
  reasonTakenByOffice: { en: 'The back office takes this on itself: {{said}}', de: 'Das Backoffice übernimmt das selbst: {{said}}' },
  reasonReferredByOffice: {
    en: 'The back office gave the job to {{team}}: {{said}}',
    de: 'Das Backoffice hat den Auftrag an {{team}} gegeben: {{said}}',
  },

  // A cost that no rule could approve (react.ts, onCostEstimate).
  qEstimateNoCaseWhy: {
    en: 'This job has no guest case, so the cost rules cannot be checked: a person decides.',
    de: 'Zu diesem Auftrag gibt es keinen Gastfall, an dem die Kostenregeln geprüft werden können: Eine Person entscheidet.',
  },
  qEstimateRefusedText: {
    en: '{{name}} names {{amount}} for: {{work}} in {{place}}. The rules do not allow it. What happens with the estimate?',
    de: '{{name}} nennt {{amount}} für: {{work}} in {{place}}. Die Regeln erlauben das nicht. Was passiert mit dem Kostenvoranschlag?',
  },
  qEstimateRefusedWhy: {
    en: 'The rules refuse this cost{{rules}}, so the assistant cannot approve it.',
    de: 'Die Regeln lehnen diese Kosten ab{{rules}}; der Assistent kann sie nicht freigeben.',
  },

  // Contractor offers (contractor-quotes.ts): labels from fixed terms, never the firm's own wording.
  quoteNoPrice: { en: 'no price quoted', de: 'ohne bezifferten Preis' },
  termSurcharge: { en: 'emergency surcharge', de: 'Notdienstzuschlag' },
  termCallOut: { en: 'call-out fee', de: 'Anfahrtspauschale' },
  termPlusHours: { en: 'plus working time', de: 'zzgl. Arbeitszeit' },
  termNormalRate: { en: 'normal rate', de: 'Normaltarif' },
  termWeekend: { en: 'weekend', de: 'Wochenende' },
  termPlusMaterial: { en: 'plus material', de: 'zzgl. Material' },
  qQuoteChoose: { en: 'Which offer from {{name}} should be booked?', de: 'Welches Angebot von {{name}} soll verbindlich beauftragt werden?' },
  qQuoteMissing: {
    en: '{{name}} has not named a bookable offer. Who gets a current offer?',
    de: '{{name}} hat kein buchbares Angebot genannt. Wer holt ein aktuelles Angebot ein?',
  },
  optOtherFirm: { en: 'I engage another firm', de: 'Ich beauftrage einen anderen Betrieb' },
  optFetchOffer: { en: 'I get a current offer by phone', de: 'Ich hole telefonisch ein aktuelles Angebot ein' },
  qQuoteMissingBasis: {
    en: 'Only a person can agree a date and a price with the firm.',
    de: 'Einen Termin und einen Preis kann nur eine Person mit dem Betrieb vereinbaren.',
  },
  theFirm: { en: 'The firm', de: 'Der Betrieb' },
} satisfies Record<string, LocalizedText>

export type TextKey = keyof typeof TEXTS

export function say(key: TextKey, language: LanguageTag, params: Record<string, string | number> = {}): string {
  return fill(pick(TEXTS[key], language), params)
}

/** Several reason parts as one sentence: "Priorität jetzt dringend statt hoch; fällig bis ...". */
export function sentence(parts: readonly string[]): string {
  const text = parts.join('; ')
  return text === '' ? '' : `${text.charAt(0).toUpperCase()}${text.slice(1)}.`
}

const PRIORITY_WORDS: Record<TicketPriority, LocalizedText> = {
  emergency: { en: 'urgent', de: 'dringend' },
  high: { en: 'high', de: 'hoch' },
  normal: { en: 'medium', de: 'mittel' },
  low: { en: 'low', de: 'niedrig' },
}

/** Arbio's own words for the priorities (HOW_WE_WORK, "How fast"). */
export function priorityWord(priority: TicketPriority, language: LanguageTag): string {
  return pick(PRIORITY_WORDS[priority], language)
}

/** Who a team's crew is, for sentences such as "none of the technicians". */
const TEAM_WORDS: Record<Team, LocalizedText> = {
  maintenance: { en: 'technicians', de: 'Techniker' },
  cleaning: { en: 'cleaning partners', de: 'Reinigungspartner' },
  local_ops: { en: 'Property Management staff', de: 'Leute von Property Management' },
  guest_comms: { en: 'Guest Communication staff', de: 'Leute von Guest Communication' },
  guest_experience: { en: 'Guest Experience staff', de: 'Leute von Guest Experience' },
  central_ops: { en: 'Central Ops staff', de: 'Leute von Central Ops' },
  finance: { en: 'FinOps staff', de: 'Leute von FinOps' },
}

export function teamWord(team: Team, language: LanguageTag): string {
  return pick(TEAM_WORDS[team], language)
}

/** The teams by the names the back office uses, for tap options ("Reinigung", "Property Management"). */
const TEAM_NAMES: Record<Team, LocalizedText> = {
  maintenance: { en: 'Maintenance', de: 'Technik' },
  cleaning: { en: 'Cleaning', de: 'Reinigung' },
  local_ops: { en: 'Property Management', de: 'Property Management' },
  guest_comms: { en: 'Guest Communication', de: 'Guest Communication' },
  guest_experience: { en: 'Guest Experience', de: 'Guest Experience' },
  central_ops: { en: 'Central Ops', de: 'Central Ops' },
  finance: { en: 'FinOps', de: 'FinOps' },
}

export function teamName(team: Team, language: LanguageTag): string {
  return pick(TEAM_NAMES[team], language)
}

/** A dash between words (spaced hyphen, en or em dash), or an en or em dash on its own. */
const DASH = /\s+[-\u2013\u2014]\s+|\s*[\u2013\u2014]\s*/

/**
 * The text without dashes used as punctuation: people read texts without them. Titles and labels of the
 * playbooks join the problem and the work with a dash ("No heating – check and repair"); the first one becomes
 * a colon, any further one (or the first, where a colon came before) a semicolon. A dash between digits
 * (a range such as "10–12") becomes a plain hyphen.
 */
export function undash(text: string): string {
  const ranged = text.replace(/(\d)\s*[\u2013\u2014]\s*(\d)/g, '$1-$2')
  const parts = ranged.split(DASH)
  if (parts.length === 1) return ranged
  let result = parts[0] ?? ''
  for (const part of parts.slice(1)) {
    result += `${result.includes(':') ? ';' : ':'} ${part}`
  }
  return result
}

/** A title that opens with its urgency ("DRINGEND: ...", "DRINGEND für den Gast: ...", "URGENT: ..."). */
const URGENCY_MARK = /^(?:dringend|eilt|notfall|urgent|emergency)\b/i

/**
 * The first part of a long internal title, without dashes: "No heating – check and repair ..." and
 * "No heating: check and repair ..." both become "No heating" (the seed playbooks write the detail after a colon).
 * A title that opens with its urgency keeps the words after it: "DRINGEND: keine Heizung mit kleinem Kind: heute
 * prüfen" becomes "DRINGEND: keine Heizung mit kleinem Kind", never "DRINGEND" alone.
 */
export function shortTitle(title: string): string {
  const parts = (title.split(DASH)[0] ?? title).split(/:\s/)
  const first = parts[0] ?? title
  const head = URGENCY_MARK.test(first.trim()) && parts[1] !== undefined && parts[1].trim() !== '' ? `${first}: ${parts[1]}` : first
  const cut = undash(head)
  return cut.length > 120 ? `${cut.slice(0, 117)}...` : cut
}
