import { compensationRequest } from '../../core/compensation-request'
import type { CaseState } from '../../core/contracts/state'
import type { RedactedText } from '../../core/contracts/security'
import { bookingConflict, lookupRecords, type DeskDirectory, type DeskRecord, type RecordGroup } from './desk-records'

type LanguagePair = readonly [string, string]
interface Guidance {
  match: RegExp
  title: LanguagePair
  say: LanguagePair
  tip: LanguagePair
  group: RecordGroup
  field?: RegExp
  italian?: string
}

// Cues describe the current request. The apartment, booking and operational evidence are resolved at read time.
const rules = {
  occupied: {
    match: /someone is living here|other people.s things|someone (?:else )?is (?:in|inside) (?:my|the) (?:flat|apartment)|fremde sachen/i, title: ['Apartment appears occupied', 'Wohnung offenbar belegt'],
    say: ['Please step out of the apartment and leave the belongings where they are. I’ll check your booking and find a safe place for you to wait.', 'Bitte verlassen Sie die Wohnung und lassen Sie die Sachen liegen. Ich prüfe Ihre Buchung und kläre, wo Sie sicher warten können.'],
    tip: ['Verify both bookings privately and hold a replacement before directing the guest to another door.', 'Beide Buchungen intern prüfen und eine Ersatzwohnung reservieren, bevor du eine andere Adresse nennst.'], group: 'calendar',
  },
  luggage: {
    match: /leave.{0,24}(?:bags|luggage)|(?:drop|store).{0,16}(?:bags|luggage)|gepäck.{0,18}(?:abstellen|lagern)/i, title: ['Luggage before arrival', 'Gepäck vor der Anreise'],
    say: ['I’ll check a storage option for your bags and confirm where you can leave them before check-in.', 'Ich prüfe eine Gepäckaufbewahrung und bestätige, wo Sie Ihre Taschen vor dem Check-in abstellen können.'],
    tip: ['Check access and readiness with housekeeping before directing anyone into the apartment.', 'Zutritt und Freigabe mit der Reinigung prüfen, bevor jemand in die Wohnung geschickt wird.'], group: 'calendar',
  },
  restored: {
    match: /(?:internet|wi.?fi|wlan).{0,20}(?:back online|works again|wieder da)/i, title: ['Connection restored', 'Verbindung wiederhergestellt'],
    say: ['I’m glad the connection is back. Is it stable on your device now?', 'Gut, dass die Verbindung wieder da ist. Läuft sie auf Ihrem Gerät inzwischen stabil?'],
    tip: ['Record the guest’s confirmation and the time service returned before closing the repair.', 'Rückmeldung und Zeitpunkt der Wiederherstellung dokumentieren, bevor der Auftrag geschlossen wird.'], group: 'equipment', field: /router/i,
  },
  cleaning: {
    match: /trash bag|beds?.{0,20}not made|only .{0,12}towels|ungemachte betten|müllbeutel/i, title: ['Arrival cleaning incomplete', 'Anreisereinigung unvollständig'],
    say: ['I’ll get the cleaning partner to check what was missed and confirm when they can return with fresh linen and towels.', 'Ich kläre mit der Reinigung, was fehlt und wann sie mit frischer Wäsche und Handtüchern zurückkommen kann.'],
    tip: ['A closed checklist records the cleaner’s status. Compare it with the guest’s report and get a return time.', 'Eine abgeschlossene Checkliste ist der Stand der Reinigung. Mit der Gastmeldung abgleichen und einen Nachreinigungstermin einholen.'], group: 'housekeeping',
  },
  move: {
    match: /book us a hotel|need a hotel|move to another apartment|ersatzwohnung|hotel für uns/i, title: ['Alternative accommodation', 'Ersatzunterkunft'],
    say: ['I’ll check which accommodation we can hold for tonight and get back to you with a confirmed option and its cost.', 'Ich kläre, welche Unterkunft wir für heute reservieren können, und melde mich mit einer bestätigten Option und den Kosten.'],
    tip: ['Check party size, remaining nights and approval before offering a room or promising reimbursement.', 'Personenzahl, verbleibende Nächte und Freigabe prüfen, bevor du ein Zimmer oder eine Erstattung zusagst.'], group: 'calendar',
  },
  detector: {
    match: /smoke (?:alarm|detector)|rauchmelder/i, title: ['Smoke alarm', 'Rauchmelder'],
    say: ['Please leave the alarm in place. Is it beeping intermittently, or can you see or smell smoke?', 'Bitte lassen Sie den Melder montiert. Piept er in Abständen oder sehen oder riechen Sie Rauch?'],
    tip: ['Check for immediate danger first. For a recurring chirp, arrange an on-site check before the next arrival.', 'Zuerst unmittelbare Gefahr klären. Bei wiederholtem Piepen eine Prüfung vor der nächsten Anreise organisieren.'], group: 'calendar',
  },
  mould: {
    match: /mould|\bmold\b|schimmel|moisissure/i, title: ['Mould reported', 'Schimmel gemeldet'],
    say: ['I’ll check which replacement apartment we can hold for your remaining nights. How quickly do you need to move?', 'Ich prüfe, welche Ersatzwohnung wir für Ihre übrigen Nächte reservieren können. Wie dringend benötigen Sie den Wechsel?'],
    tip: ['Review the photos already sent and check a replacement with Guest Experience before offering it.', 'Vorhandene Fotos prüfen und mit Guest Experience eine Ersatzwohnung reservieren, bevor du sie anbietest.'], group: 'calendar',
  },
  pests: {
    match: /bed[ -]?bugs?|bites|bugs.{0,25}mattress|bettwanzen|punaises/i, title: ['Suspected pests', 'Verdacht auf Schädlingsbefall'],
    say: ['I’ll ask our local team to arrange an inspection and check accommodation options with you.', 'Ich bitte unser Team vor Ort um eine Prüfung und kläre mit Ihnen eine Unterkunft für die Nacht.'],
    tip: ['Send the evidence to Property Management for inspection and check the next arrival before releasing the apartment.', 'Belege zur Prüfung an Property Management geben und die nächste Anreise vor der Wohnungsfreigabe prüfen.'], group: 'calendar',
  },
  lock: {
    match: /locked out|keypad|door.{0,28}(?:not open|won.t open|stuck)|door code.{0,50}(?:does not work|not working)|code for the.{0,18}door.{0,18}not work|\b(?:türschloss|haustürschloss|wohnungstürschloss)\b|\bschloss\b.{0,24}(?:klemmt|blockiert|defekt|streikt|reagiert nicht|öffnet nicht|geht nicht auf)|tür.{0,18}(?:öffnet nicht|geht nicht auf)|ausgesperrt|key box|schlüsselbox/i, title: ['Guest cannot get in', 'Gast kommt nicht hinein'],
    say: ['Which door are you standing at now? I’ll check the lock record and whether a backup entry is available for this apartment.', 'Vor welcher Tür stehen Sie gerade? Ich prüfe die Schlossakte und kläre, ob für diese Wohnung ein Ersatzzugang verfügbar ist.'],
    tip: ['Verify the booking before sharing access instructions. Stay on the line until the guest confirms entry.', 'Vor der Weitergabe von Zugangsinformationen die Buchung verifizieren. Am Telefon bleiben, bis der Gast den Zutritt bestätigt.'], group: 'access',
  },
  refund: {
    match: /compensation|refund|reimburs|money back|get something back|gutschrift|erstattung|entschädig/i, title: ['Compensation request', 'Erstattungswunsch'],
    say: ['I’ll check which nights your refund request concerns and what options are available.', 'Ich prüfe, welche Nächte Ihr Erstattungswunsch betrifft und welche Möglichkeiten es gibt.'],
    tip: ['Check the booking and any documented commitment before quoting an amount. Agree when the guest will hear back.', 'Buchung und etwaige dokumentierte Zusagen prüfen, bevor du einen Betrag nennst. Einen Rückmeldetermin vereinbaren.'], group: 'calendar',
  },
  noise: {
    match: /\bnoise\b|lärm|loud music|laute musik|ruhestörung/i, title: ['Noise complaint', 'Lärmbeschwerde'],
    say: ['Thank you for telling me. What happened, and is the noise still going on?', 'Danke für die Rückmeldung. Was ist passiert, und ist der Lärm noch zu hören?'],
    tip: ['Record where and when the noise was heard. Check any separate building report before following up.', 'Ort und Zeitpunkt des Lärms dokumentieren. Etwaige Meldungen der Hausverwaltung getrennt prüfen.'], group: 'calendar',
  },
  extension: {
    match: /stay (?:one more|another|longer)|extend (?:my|our|the) stay|verlängern|eine weitere woche/i, title: ['Stay extension', 'Aufenthalt verlängern'],
    say: ['I’ll check the dates against the next booking and confirm the available options and price with you.', 'Ich prüfe die gewünschten Daten gegen die nächste Buchung und melde mich mit den verfügbaren Optionen und dem Preis.'],
    tip: ['Check an uninterrupted date range and the booking channel before quoting. Update the departure cleaning if the guest accepts.', 'Den gesamten Zeitraum und Buchungskanal prüfen. Bei Zusage die Abreisereinigung verschieben.'], group: 'calendar',
  },
  turnover: {
    match: /late check.?out|early check.?in|bis \d{1,2}(?:[:.]\d\d)? uhr bleiben|schon um .{0,14}in die wohnung|schon um .{0,8}uhr in die wohnung|früh(?:er|en) eincheck/i, title: ['Arrival and departure timing', 'Anreise und Abreise'],
    say: ['I’ll check today’s cleaning slot before I confirm a different time.', 'Ich kläre den heutigen Reinigungstermin, bevor ich Ihnen eine andere Uhrzeit zusage.'],
    tip: ['Compare the cleaning slot with both booking times. Confirm with housekeeping before promising access.', 'Reinigungsplan und Buchungszeiten abgleichen. Eine Änderung erst nach Rücksprache mit der Reinigung zusagen.'], group: 'housekeeping',
  },
  appliance: {
    match: /\b(?:washing machines?|waschmaschine(?:n|ntür)?|washers?)\b/i, title: ['Laundry equipment', 'Wäscheausstattung'],
    say: ['I’ll check the machine’s service record and find out how we can get your laundry done in time.', 'Ich prüfe den Wartungsstand der Waschmaschine und kläre, wie Ihre Wäsche rechtzeitig fertig wird.'],
    tip: ['Check the equipment status and any earlier information the guest received. Check an alternative before sending the guest there.', 'Gerätestatus und mögliche frühere Auskünfte an den Gast prüfen. Eine Alternative vorab prüfen.'], group: 'equipment', field: /washing machine|waschmaschine/i,
  },
  parking: {
    match: /garage|parking space|parkplatz|parcheggio/i, title: ['Parking access', 'Parkplatzzugang'],
    say: ['I’ll check the parking instructions and how you can reach the garage from where you are.', 'Ich prüfe die Parkhinweise und wie Sie von Ihrem Standort in die Garage kommen.'],
    tip: ['Check the parking reservation and whether the guest can reach the remote before directing them to it.', 'Stellplatzbuchung prüfen und klären, ob die Fernbedienung für den Gast erreichbar ist.'], group: 'equipment', field: /parking|parken/i,
    italian: 'Verifico le indicazioni per il parcheggio e come raggiungerlo dal punto in cui vi trovate.',
  },
  childItem: {
    match: /lettino|seggiolone|travel cot|baby cot|high.?chair|kinderbett|hochstuhl/i, title: ['Baby equipment', 'Babyausstattung'],
    say: ['I’ll ask housekeeping which items they can reserve and have ready before you arrive.', 'Ich kläre mit der Reinigung, welche Ausstattung sie für Ihre Anreise bereitlegen kann.'],
    tip: ['Check building stock with housekeeping. Confirm each requested item individually.', 'Bestand mit der Reinigung klären. Jeden gewünschten Gegenstand einzeln bestätigen.'], group: 'calendar',
    italian: 'Verifico con il nostro team la disponibilità degli articoli richiesti e vi confermo quali troverete in appartamento al vostro arrivo.',
  },
  lateArrival: {
    match: /volo.{0,22}ritardo|una di notte|flight.{0,18}delay|verspätete ankunft/i, title: ['Late arrival', 'Späte Anreise'],
    say: ['I’ll check how you can enter at that hour and who is available if you need help.', 'Ich prüfe den Zugang zu dieser Uhrzeit und wer bei der Anreise erreichbar ist.'],
    tip: ['Verify the reservation and overnight entry process before confirming instructions.', 'Buchung und nächtlichen Zugangsweg prüfen, bevor du die Hinweise bestätigst.'], group: 'access',
    italian: 'Verifico come potrete entrare a quell’ora e chi sarà disponibile in caso di difficoltà.',
  },
  pets: {
    match: /\bpets?\b|\bdog\b|\bcats?\b|\bhund(?:e)?\b|\bkatze(?:n)?\b|haustier/i, title: ['Pet permission', 'Haustieranfrage'],
    say: ['I’ll check the listing against the building rules and confirm which pets are allowed for your stay.', 'Ich gleiche das Inserat mit der Hausordnung ab und kläre, welche Haustiere während Ihres Aufenthalts erlaubt sind.'],
    tip: ['Resolve conflicting listing and house rules with Property Management. Route any fee waiver for approval.', 'Widersprüche zwischen Inserat und Hausordnung mit Property Management klären. Einen Gebührenerlass zur Freigabe geben.'], group: 'equipment', field: /pets|tierzahl/i,
  },
  wifiRestart: {
    match: /(?:restart|reboot).{0,100}(?:internet|light|router|fritz)|(?:router|fritz).{0,80}(?:restart|neu gestartet|neustart)/i, title: ['Wi-Fi still offline after restart', 'WLAN nach Neustart weiter offline'],
    say: ['I’ll check the provider status and whether another connection is available.', 'Ich prüfe den Anbieterstatus und kläre, ob eine andere Verbindung verfügbar ist.'],
    tip: ['Use the router the guest actually sees. Verify any outage estimate before quoting a restoration time.', 'Das tatsächlich vorhandene Gerät zugrunde legen. Eine Entstörzeit erst nach Bestätigung nennen.'], group: 'equipment', field: /router/i,
  },
  heat: {
    match: /F[.]?28|radiators?.{0,18}cold|heater.{0,28}(?:not enough|only warms)|heating.{0,15}(?:out|stopped)|no heating|heizung ausgefallen/i, title: ['Heating outage', 'Heizungsausfall'],
    say: ['I’ll check the heating system and the repair status, then agree a practical option with you for tonight.', 'Ich prüfe Heizungsanlage und Reparaturstand und kläre mit Ihnen, welche Lösung für heute Abend möglich ist.'],
    tip: ['Check whether the system serves the building or this apartment. Verify any visit or alternative accommodation before promising it.', 'Klären, ob Haus oder Wohnung betroffen ist. Technikertermin oder Ersatzunterkunft vor einer Zusage bestätigen lassen.'], group: 'equipment', field: /heating|heizung|warmwasser|hot water/i,
  },
} satisfies Record<string, Guidance>

export type DeskIntent = keyof typeof rules | 'overlap'
export function deskIntent(text: string): DeskIntent | undefined {
  if (/mould|schimmel|\bmold\b/i.test(text)) return 'mould'
  if (/lettino|seggiolone/i.test(text)) return 'childItem'
  // An appliance door can be stuck even when the guest has access to the apartment.
  const normalized = text.replace(/\bdish[ -]+washers?\b/gi, 'dishwasher')
  const entrance = normalized
    .replace(/\b(?:dishwasher|washer|washing machine|dryer|oven|fridge)(?:'s)? door\b/gi, '')
    .replace(/\bdoor (?:of|on) (?:my |the |our )?(?:dishwasher|washer|washing machine|dryer|oven|fridge)\b/gi, '')
    .replace(/\b(?:waschmaschinen|spülmaschinen|backofen|kühlschrank)tür\b/gi, '')
  return (Object.keys(rules) as (keyof typeof rules)[]).find(id => id === 'refund' ? compensationRequest(text) === true : rules[id].match.test(id === 'lock' ? entrance : normalized))
}

export function guestGuidance(intent: DeskIntent, c: CaseState, directory: DeskDirectory,
  redact: (s: string) => RedactedText, asOf: string, evidence: string, italian: boolean) {
  const de = c.language.toLowerCase().startsWith('de') ? 1 : 0
  if (intent === 'overlap') {
    if (!bookingConflict(c, directory)) return
    const sources = lookupRecords(c, directory, 'calendar', redact, asOf)
    return { title: ['Overlapping paid bookings', 'Überschneidende bezahlte Buchungen'][de], sources,
      suggestion: ['I need to verify the apartment assignment before giving you arrival instructions. I’ll check it with our reservations team now.', 'Vor den Anreisehinweisen kläre ich Ihre Wohnungszuordnung mit unserem Buchungsteam.'][de],
      tip: ['Hold a suitable replacement before offering a move. Keep the other booking private.', 'Vor einem Umzugsangebot eine passende Ersatzwohnung reservieren. Die andere Buchung bleibt vertraulich.'][de] }
  }
  const rule: Guidance = rules[intent]
  const sources: DeskRecord[] = lookupRecords(c, directory, rule.group, redact, asOf)
    .filter(row => !rule.field || rule.field.test(row.label))
  let suggestion = italian && rule.italian ? rule.italian : rule.say[de]
  if (intent === 'lock' && /apartment door|door of the apartment|wohnungstür|standing in the staircase/i.test(evidence)) {
    suggestion = ['I understand you’re at the apartment door. I’ll check the available entry options and stay with you until you’re inside.', 'Sie stehen vor der Wohnungstür. Ich prüfe die verfügbaren Zugangswege und bleibe dran, bis Sie drinnen sind.'][de]
  }
  if (intent === 'lock' && /phone.{0,20}(?:battery|%)|handy.{0,20}(?:akku|%)/i.test(evidence)) {
    suggestion = ['Let’s use the remaining phone battery to verify the backup entry now. Where can we reach you if the call drops?', 'Nutzen wir den restlichen Akku, um jetzt den Ersatzzugang zu klären. Wie erreichen wir Sie, falls das Gespräch abbricht?'][de]
  }
  if (intent === 'lock' && /key box|schlüsselbox|found the box|which code|welcher code/i.test(evidence)) {
    suggestion = ['I’ll verify your reservation and check the current backup key instructions with our team before giving you access details.', 'Ich verifiziere Ihre Buchung und prüfe die aktuellen Ersatzschlüsselhinweise mit dem Team, bevor ich Zugangsdaten weitergebe.'][de]
  }
  if (intent === 'wifiRestart') {
    const report = c.notes.findLast(note => note.kind === 'external' && note.partyName === 'Status page' &&
      note.partyRole === 'other' && /^web: /i.test(note.text) &&
      note.at <= asOf && Date.parse(asOf) - Date.parse(note.at) < 4 * 3600_000)
    if (report) {
      // The external channel supplies its own display name. It authenticates neither provider nor service area.
      sources.push({label: ['Unverified web note', 'Ungeprüfte Webmeldung'][de],
        value: [`Received ${report.at}. Verify the source and service area.`, `Eingegangen ${report.at}. Quelle und Versorgungsgebiet prüfen.`][de]})
    }
  }
  if (intent === 'appliance' && directory.getUnit(c.unitId)?.attributes['equipment.washing_machine.status'] === 'out_of_order') {
    suggestion = ['Our equipment record shows the washing machine is out of order. I’ll check a laundry alternative for you.', 'Laut Geräteakte ist die Waschmaschine defekt. Ich kläre eine Alternative für Ihre Wäsche.'][de]
  }
  if (intent === 'heat' && directory.getUnit(c.unitId)?.attributes['heating.scope'] === 'building') {
    suggestion = ['The apartment uses the building’s heating system. I’ll check the repair status with building management and update you.', 'Die Wohnung hängt an der Gebäudeheizung. Ich kläre den Reparaturstand mit der Hausverwaltung und melde mich bei Ihnen.'][de]
  }
  if (intent === 'childItem' && italian && /parcheggio/i.test(evidence)) suggestion =
    'Verifico la disponibilità del lettino con il nostro team e le indicazioni per il parcheggio. Vi confermo entrambi prima del vostro arrivo.'
  if (intent === 'childItem' && italian && /seggiolone/i.test(evidence)) suggestion =
    'Verifico con il team se possiamo preparare anche un seggiolone e vi confermo la disponibilità prima del vostro arrivo.'
  return {title: rule.title[de], suggestion, tip: rule.tip[de], sources}
}
