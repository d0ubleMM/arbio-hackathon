import type { EvalCase } from '@core/contracts'
import { contractorReport } from './build'

/**
 * What craftsmen, cleaners and outside parties report back, as contractor_report cases.
 *
 * Sources: the notes of the jobs in data/cleaning_and_repairs.json (crf-job-<jobId>), the technician notes,
 * phone calls, partner updates, cleaning updates and e-mails of owners and building managements in
 * data/situations.json (crf-<situation>-<n>), and the shared mailbox data/emails.json (crf-mail-<n>).
 * Narrative lines from the situations ("If someone calls X: they can come ...") are written in the
 * reporter's own first-person words; names of people and companies are left out.
 *
 * The ticket is the one the report answers, with the status it would have had just before the report.
 * Teams: maintenance = technicians, cleaning = cleaning partners, local_ops = Property Management
 * (owners, building managements, field ops).
 *
 * The contract has no origin for pack files other than conversations and situations; job and mail cases use
 * pack_situation with a source:<file> tag (see contract_requests: origin 'pack_data').
 */

const P = 'pack_situation' as const

export const craftsmanCases: EvalCase[] = [
  // ---- data/cleaning_and_repairs.json: every job with a note -------------------------------------
  contractorReport({
    id: 'crf-job-31917320', origin: P, language: 'en', tags: ['job:31917320', 'source:cleaning_and_repairs', 'S02'],
    text: 'Changed batteries (4x AA). Lock and keypad work.',
    ticket: { title: 'Change smart lock batteries, Lindenhof Studio 11', team: 'local_ops', status: 'accepted' },
    intent: 'report', outcome: 'done',
  }),
  contractorReport({
    id: 'crf-job-31749848', origin: P, language: 'en', tags: ['job:31749848', 'source:cleaning_and_repairs', 'conv:0', 'S03'],
    text: 'Cleaned the ceiling corner and the wall behind the washing machine.',
    ticket: { title: 'Extra cleaning: mould in the bathroom, Lindenhof Garden Flat 02', team: 'cleaning', status: 'scheduled' },
    intent: 'report', outcome: 'done',
  }),
  contractorReport({
    id: 'crf-job-31918727', origin: P, language: 'en', tags: ['job:31918727', 'source:cleaning_and_repairs', 'S03'],
    text: 'Ceiling and wall behind the washing machine treated and painted.',
    ticket: { title: 'Anti mould treatment and paint, bathroom, Lindenhof Garden Flat 02', team: 'maintenance', status: 'scheduled' },
    intent: 'report', outcome: 'done',
  }),
  contractorReport({
    id: 'crf-job-31370298', origin: P, language: 'en', tags: ['job:31370298', 'source:cleaning_and_repairs', 'conv:3', 'S12'],
    text: 'Heater stays in the flat, hallway cupboard.',
    ticket: { title: 'Bring an electric heater (boiler shows F.28), Lindenhof Loft 31', team: 'local_ops', status: 'accepted' },
    intent: 'report', outcome: 'done',
  }),
  contractorReport({
    id: 'crf-job-31360996', origin: P, language: 'en', tags: ['job:31360996', 'source:cleaning_and_repairs', 'conv:3', 'S01', 'S12', 'recommendation'],
    text: 'Ignition electrode dirty, cleaned, boiler works again. The boiler is from 2009, we recommend replacing it. Offer follows by email.',
    ticket: { title: 'No heating, gas boiler shows F.28, Lindenhof Loft 31', team: 'maintenance', status: 'scheduled' },
    intent: 'report', outcome: 'done',
  }),
  contractorReport({
    id: 'crf-job-31906841', origin: P, language: 'en', tags: ['job:31906841', 'source:cleaning_and_repairs', 'conv:2', 'S09', 'changes_reference_data'],
    text: 'Old Vodafone Station replaced by a FRITZ!Box 5590 Fiber. New network KB12-5G. 500 Mbit measured.',
    ticket: { title: 'Replace the router (wifi very slow), Kanalblick Work and Stay', team: 'maintenance', status: 'scheduled' },
    intent: 'report', outcome: 'done',
  }),
  contractorReport({
    id: 'crf-job-31531060', origin: P, language: 'en', tags: ['job:31531060', 'source:cleaning_and_repairs', 'conv:4'],
    text: 'Hair in the drain, cleaned. Works.',
    ticket: { title: 'Shower drains slowly, Hofgarten Classic 3', team: 'maintenance', status: 'scheduled' },
    intent: 'report', outcome: 'done',
  }),
  contractorReport({
    id: 'crf-job-31730940', origin: P, language: 'en', tags: ['job:31730940', 'source:cleaning_and_repairs', 'conv:6', 'S05', 'no_date'],
    text: 'Motor carbon brushes worn. Part ordered from the manufacturer, delivery date unknown (maybe 1 to 2 weeks). Machine marked out of order.',
    ticket: { title: 'Washing machine does not spin, Kanalblick Loft', team: 'maintenance', status: 'scheduled' },
    intent: 'report', outcome: 'needs_part',
  }),
  contractorReport({
    id: 'crf-job-31143390', origin: P, language: 'en', tags: ['job:31143390', 'source:cleaning_and_repairs', 'S05', 'no_date'],
    text: 'Waiting for the part. No date.',
    ticket: { title: 'Repair the washing machine when the part arrives, Kanalblick Loft', team: 'maintenance', status: 'awaiting_follow_up' },
    intent: 'report', outcome: 'needs_part',
  }),

  // ---- data/situations.json: technician notes, calls and partner updates --------------------------
  contractorReport({
    id: 'crf-S01-1', origin: P, language: 'en', tags: ['S01', 'phone_call', 'weekend_surcharge', 'needs_decision'],
    text: 'We can come today at 16:00 with the weekend surcharge (180 EUR call out plus hours), or Monday at 08:00 at the normal rate.',
    ticket: { title: 'No heating, gas boiler shows F.28 again, Lindenhof Loft 31', team: 'maintenance', status: 'dispatched' },
    intent: 'schedule',
  }),
  contractorReport({
    id: 'crf-S01-2', origin: P, language: 'en', tags: ['S01', 'technician_note', 'no_temporary_fix'],
    text: 'The ignition electrode is broken this time, the part arrives on Monday. No safe temporary fix.',
    ticket: { title: 'No heating, gas boiler shows F.28 again, Lindenhof Loft 31', team: 'maintenance', status: 'scheduled' },
    intent: 'report', outcome: 'needs_part',
  }),
  contractorReport({
    id: 'crf-S01-3', origin: P, language: 'en', tags: ['S01', 'owner', 'auto_reply', 'owner_consent'],
    text: 'Automatic reply: I am out of office until Monday 30 November.',
    ticket: { title: 'Owner consent: boiler repair or replacement, Lindenhof Loft 31', team: 'local_ops', status: 'dispatched' },
    intent: 'other',
  }),
  contractorReport({
    id: 'crf-S01-4', origin: P, language: 'en', tags: ['S01', 'owner', 'owner_consent'],
    text: 'I would like to talk about the boiler offer by phone first.',
    ticket: { title: 'Owner consent: boiler repair or replacement, Lindenhof Loft 31', team: 'local_ops', status: 'dispatched' },
    intent: 'question',
  }),
  contractorReport({
    id: 'crf-S03-1', origin: P, language: 'en', tags: ['S03', 'owner', 'auto_reply'],
    text: 'Automatic reply: I am out of office until Monday 30 November.',
    ticket: { title: 'Inform the owner: mould and move request, Lindenhof Garden Flat 02', team: 'local_ops', status: 'dispatched' },
    intent: 'other',
  }),
  contractorReport({
    id: 'crf-S03-2', origin: P, language: 'en', tags: ['S03', 'owner', 'blames_guests'],
    text: 'The mould comes from guests who do not air the flat. I will not pay for a move.',
    ticket: { title: 'Inform the owner: mould and move request, Lindenhof Garden Flat 02', team: 'local_ops', status: 'dispatched' },
    intent: 'decline',
  }),
  contractorReport({
    id: 'crf-S04-1', origin: P, language: 'en', tags: ['S04', 'field_ops', 'building_issue'],
    text: 'The boiler room in the basement is locked. A notice in the staircase says there is work on the central heating today.',
    ticket: { title: 'No hot water and cold radiators, Lindenhof Balcony 21', team: 'local_ops', status: 'accepted' },
    intent: 'report', outcome: 'no_access',
  }),
  contractorReport({
    id: 'crf-S04-2', origin: P, language: 'en', tags: ['S04', 'building_management', 'recording', 'weekend'],
    text: 'Weekend recording: please call back on Monday. For emergencies, call the heating company on the emergency number.',
    ticket: { title: 'Central heating and hot water out, Lindenhof front building', team: 'local_ops', status: 'dispatched' },
    intent: 'other',
  }),
  contractorReport({
    id: 'crf-S05-1', origin: P, language: 'en', tags: ['S05', 'cleaning', 'guest_still_inside'],
    text: 'I am at the loft for the departure cleaning. The previous guests are still inside.',
    ticket: { title: 'Departure clean Kanalblick Loft', team: 'cleaning', status: 'scheduled' },
    intent: 'report', outcome: 'no_access',
  }),
  contractorReport({
    id: 'crf-S05-2', origin: P, language: 'en', tags: ['S05', 'cleaning', 'reopened_after_done'],
    text: 'Finished. Checklist: all items ticked.',
    ticket: { title: 'Departure clean Kanalblick Loft', team: 'cleaning', status: 'accepted' },
    intent: 'report', outcome: 'done',
  }),
  contractorReport({
    id: 'crf-S06-1', origin: P, language: 'en', tags: ['S06', 'cleaning', 'partner_update', 'late_checkout'],
    text: 'Our cleaner can start Top 7 only at 12:00 instead of 11:00 today.',
    ticket: { title: 'Departure clean Hofgarten Family 7', team: 'cleaning', status: 'scheduled' },
    intent: 'schedule',
  }),
  contractorReport({
    id: 'crf-S06-2', origin: P, language: 'en', tags: ['S06', 'cleaning', 'safety_device'],
    text: 'The smoke detector in the kids room is beeping. I have no spare one.',
    ticket: { title: 'Smoke detector beeping in the kids room, Hofgarten Family 7', team: 'cleaning', status: 'dispatched' },
    intent: 'report', outcome: 'needs_part',
  }),
  contractorReport({
    id: 'crf-S10-1', origin: P, language: 'en', tags: ['S10', 'owner', 'noise'],
    text: 'The building management called me. I would like to know what happened, and whether this will happen again.',
    ticket: { title: 'Noise complaint Hofgarten Penthouse: statement to the building management', team: 'local_ops', status: 'open' },
    intent: 'question',
  }),
  contractorReport({
    id: 'crf-S10-2', origin: P, language: 'en', tags: ['S10', 'building_management', 'noise', 'repeat_problem'],
    text: 'It is loud again on the terrace.',
    ticket: { title: 'Noise complaint Hofgarten Penthouse: statement to the building management', team: 'local_ops', status: 'open' },
    intent: 'report',
  }),
  contractorReport({
    id: 'crf-S10-3', origin: P, language: 'en', tags: ['S10', 'cleaning', 'damage'],
    text: 'After check-out: two broken glasses, cigarette ends on the terrace and a red wine stain on the sofa.',
    // A damage report next to the cleaning: whether the cleaning itself is finished is not said.
    ticket: { title: 'Departure clean Hofgarten Penthouse', team: 'cleaning', status: 'accepted' },
    intent: 'report',
  }),
  contractorReport({
    id: 'crf-S11-1', origin: P, language: 'en', tags: ['S11', 'owner', 'nobody_enters'],
    text: 'The kiosk owner told me the guest left with her suitcase. What is going on? Nobody enters the flat without me.',
    ticket: { title: 'Bed bugs reported, Stadtbahn Studio', team: 'local_ops', status: 'open' },
    intent: 'question',
  }),
  contractorReport({
    id: 'crf-S11-2', origin: P, language: 'en', tags: ['S11', 'pest_control', 'phone_call'],
    text: 'The first visit is possible on Wednesday 2 December, a second one 14 days later.',
    ticket: { title: 'Bed bugs: pest control treatment, Stadtbahn Studio', team: 'maintenance', status: 'dispatched' },
    intent: 'schedule',
  }),
  contractorReport({
    id: 'crf-S13-1', origin: P, language: 'en', tags: ['S13', 'building_management', 'pets'],
    text: 'A tenant saw a dog in the front building. Dogs are not allowed in the house.',
    ticket: { title: 'Dog in the building, Lindenhof Balcony 21', team: 'local_ops', status: 'open' },
    intent: 'report',
  }),

  // ---- data/emails.json: the shared ops mailbox ----------------------------------------------------
  contractorReport({
    id: 'crf-mail-1', origin: P, language: 'de', tags: ['source:emails', 'S01', 'offer', 'owner_consent'],
    text: 'Sehr geehrte Damen und Herren, anbei unser Angebot für den Austausch der Gastherme (Vaillant ecoTEC, Bj. 2009) in der Wohnung HH 3. OG. Neue Therme Vaillant ecoTEC plus inkl. Montage und Entsorgung: 4.380,00 EUR brutto. Liefertermin ca. 2 bis 3 Wochen nach Auftrag.',
    ticket: { title: 'Offer for a new gas boiler, Lindenhof Loft 31', team: 'maintenance', status: 'awaiting_follow_up' },
    intent: 'other',
  }),
  contractorReport({
    id: 'crf-mail-2', origin: P, language: 'de', tags: ['source:emails', 'S05', 'S08', 'code_change', 'secret'],
    text: 'Guten Tag, ab dem 01.12.2026, 00:00 Uhr gilt für die Haustür [ADDRESS] der neue Code: [CODE]. Der alte Code ist ab dann ungültig.',
    ticket: { title: 'Building door code changes, Kanalblick', team: 'local_ops', status: 'open' },
    intent: 'report',
  }),
  contractorReport({
    id: 'crf-mail-3', origin: P, language: 'de', tags: ['source:emails', 'S04', 'building_issue', 'unread_mail'],
    text: 'FYI, bitte Ihre Gäste informieren. Am Samstag, 28.11.2026, von 08:00 bis ca. 16:00 Uhr wird im Vorderhaus [ADDRESS] die Umwälzpumpe der Zentralheizung getauscht. In dieser Zeit gibt es im Vorderhaus kein Warmwasser und keine Heizung. Ein Aushang im Treppenhaus ist erfolgt.',
    ticket: { title: 'No hot water and cold radiators, Lindenhof Balcony 21', team: 'local_ops', status: 'open' },
    intent: 'report',
  }),
  contractorReport({
    id: 'crf-mail-4', origin: P, language: 'de', tags: ['source:emails', 'S10', 'building_management', 'noise', 'deadline'],
    text: 'Wir haben heute früh erneut eine Beschwerde der Bewohner von Top 11 erhalten. In der Nacht von Freitag auf Samstag gab es in Top 12 von ca. 23:00 bis 02:30 Uhr laute Musik, auf der Dachterrasse und im Stiegenhaus waren mindestens 10 Personen. Die Bewohner haben um 01:50 Uhr die Polizei gerufen. Das ist die dritte Beschwerde zu dieser Wohnung im Jahr 2026. Wir werden die Eigentümerin schriftlich informieren. Wir bitten um Stellungnahme bis Montag.',
    ticket: { title: 'Noise complaint Hofgarten Penthouse: statement to the building management', team: 'local_ops', status: 'open' },
    intent: 'report',
  }),
]
