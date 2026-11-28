import type { CaseCategory, ExternalIntent, ExternalInterpretation, PartyRole } from '@core/contracts'
import { analyze } from './analysis'
import { describeOffers, readOffers, type Offer } from './offers'
import { looksLikeInjection } from './signals'
import { fold } from './text'

/**
 * Reads e-mails, noted phone calls and status messages from owners, building managements, partners and
 * status pages. The summary is built from templates: the sender's own words never reach an event.
 */

const OUT_OF_OFFICE = /\b(abwesenheitsnotiz|automatische antwort|automatic reply|auto[ -]?reply|autoreply|out of (the )?office|ooo|im urlaub|on (holiday|vacation|leave)|nicht im buero|abwesend|weekend recording|bandansage|anrufbeantworter|answering machine|voicemail|mailbox)\b/
const AWAY_UNTIL = /\b(bis|until|till|ab|from)\b.{0,20}\b(montag|dienstag|mittwoch|donnerstag|freitag|samstag|sonntag|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d{1,2}\.\s?\d{1,2}\.|\d{1,2}\.? (november|dezember|januar|november|december|january))/
const AWAY_CUE = /\b(wieder erreichbar|zurueck|back (in|on|at)|nicht erreichbar|not available|away|unavailable|abwesend)\b/
const REFUSAL = /\b(wird nicht bezahlt|nicht (be)?zahlen|zahle (ich )?nicht|zahlen wir nicht|uebernehme[n]? (ich |wir )?(keine|nicht die) kosten|keine kosten|will not pay|won.?t pay|refuses? to pay|not going to pay|do(es)? not pay|lehne\w* ab|nicht einverstanden|kommt nicht in frage|nicht genehmig\w*|not approve|do(es)? not agree|refuses?|declines?|nobody enters|no one enters|niemand betritt|niemand darf)\b/
const COMPLAINT = /\b(beschwerde\w*|beschwer\w*|laerm\w*|laut\w*|ruhestoerung|polizei|police|noise|noisy|loud|complain\w*|complaint|stellungnahme)\b/
const STATUS = /\b(stoerung|ausfall|outage|status ?page|statusseite|wartungsarbeiten|wartung|maintenance|expected fix|voraussichtlich|behoben|restored|kein warmwasser|keine heizung|neue[rn]? (tuer)?code|new (door |building |house )?code|instead of|statt|verschoben|postponed|delayed|verspaet\w*|only at|erst (um|ab)|reports?|meldet|berichtet|code (aendert|changes)|gilt .{0,40}code|aushang|notice)\b/
const OFFER = /\b(angebot|quote|kostenvoranschlag|offer|koennen .{0,30}kommen|kann .{0,30}kommen|can come|could come|possible|moeglich|termin|visit|available)\b/
const REQUEST = /\b(bitte|please|wants? to (know|talk|speak)|moechte (wissen|sprechen|telefonieren)|asks?|fragt|bitten um|request\w*|could you|koennen sie)\b|\?/
const INFORMATION = /\b(invoice|rechnung|fyi|zur info|zur kenntnis|available in|liegt vor|informieren)\b/
const ASKS_FOR_RESPONSE = /\b(stellungnahme|bitten um (antwort|rueckmeldung)|statement|please respond|respond by|reply by|rueckmeldung bis|bis montag)\b/

const CATEGORY_WORDS: [CaseCategory, RegExp][] = [
  ['gas_or_fire', /\b(gasgeruch|gas leak|smell of gas|feuer|fire|rauch(?!melder)|smoke(?! detector))\b/],
  ['smoke_detector', /\b(rauchmelder|smoke detector|smoke alarm)\b/],
  ['heating', /\b(heizung|zentralheizung|heizkoerper|therme|gastherme|boiler|heating|radiator|umwaelzpumpe)\b/],
  ['hot_water', /\b(warmwasser|warmes wasser|hot water|durchlauferhitzer)\b/],
  ['water_leak', /\b(wasserschaden|rohrbruch|leck|undicht|leak|flood\w*)\b/],
  ['electricity', /\b(strom\w*|power|electricity|sicherung|fuse)\b/],
  ['wifi', /\b(internet|wlan|wifi|wi-fi|glasfaser|fiber|fibre|router|dsl|provider)\b/],
  ['access', /\b(tuercode|code|schluessel|key|lock|schloss|smart ?lock|haustuer|zugang|access|keypad)\b/],
  ['noise', /\b(laerm|laut\w*|noise|loud|musik|music|party|polizei|police|ruhestoerung)\b/],
  ['mould', /\b(schimmel\w*|mould|mold)\b/],
  ['pests', /\b(bettwanzen|ungeziefer|schaedling\w*|pest\w*|bed ?bugs|kakerlak\w*)\b/],
  ['pets', /\b(hund\w*|katze\w*|haustier\w*|dog|cat|pet|pets)\b/],
  ['cleanliness', /\b(reinigung|schmutz\w*|dreck\w*|cleaning|dirty)\b/],
  ['appliance', /\b(waschmaschine|trockner|geschirrspueler|kuehlschrank|washing machine|dryer|dishwasher|fridge)\b/],
  ['double_booking', /\b(doppelbuchung|double booking|someone is living|jemand wohnt)\b/],
  ['compensation_claim', /\b(erstattung|entschaedigung|refund|compensation|money back|geld zurueck|move|umzug)\b/],
  ['payment', /\b(rechnung|invoice|zahlung|payment|kaution|deposit)\b/],
  ['parking', /\b(garage|parkplatz|parking|stellplatz)\b/],
]

const PARTY: Record<PartyRole, string> = {
  team: 'A team',
  staff: 'A colleague',
  technician: 'The technician',
  cleaning_partner: 'The cleaning partner',
  cleaner: 'The cleaner',
  owner: 'The owner',
  building_management: 'The building management',
  guest: 'A guest',
  system: 'A system notice',
  other: 'An outside party',
}

export interface ExternalInput {
  text: string
  partyRole: PartyRole
  nowLocal: string
  timezone: string
  openCategories: CaseCategory[]
}

function intentOf(folded: string, offers: Offer[]): ExternalIntent {
  if (OUT_OF_OFFICE.test(folded)) return 'out_of_office'
  if (REFUSAL.test(folded)) return 'refusal'
  if (COMPLAINT.test(folded)) return 'complaint'
  if (STATUS.test(folded)) return 'status_update'
  if (offers.length > 0 && OFFER.test(folded)) return 'availability_offer'
  if (AWAY_UNTIL.test(folded) && AWAY_CUE.test(folded)) return 'out_of_office'
  if (REQUEST.test(folded)) return 'request'
  if (INFORMATION.test(folded)) return 'information'
  return 'other'
}

/** The category the message is about: preferably one of the open cases, otherwise the first that matches. */
function categoryOf(folded: string, open: CaseCategory[]): { category?: CaseCategory; certain: boolean } {
  const named = CATEGORY_WORDS.filter(([, pattern]) => pattern.test(folded)).map(([category]) => category)
  const openNamed = named.find(category => open.includes(category))
  if (openNamed !== undefined) return { category: openNamed, certain: true }
  if (named.length > 0) return { category: named[0], certain: true }
  if (open.length === 1) return { category: open[0], certain: false }
  return { certain: false }
}

function summaryOf(intent: ExternalIntent, party: string, category: CaseCategory | undefined, offers: Offer[]): string {
  const about = category === undefined ? '' : ` about ${category.replace(/_/g, ' ')}`
  switch (intent) {
    case 'out_of_office':
      return `${party} sent an automatic out-of-office reply. Nobody there will act on it before they are back.`
    case 'availability_offer':
      return `${party} offers${about}: ${describeOffers(offers)}. Someone has to choose.`
    case 'refusal':
      return `${party} refuses${about}. A person has to decide how to go on.`
    case 'complaint':
      return `${party} complains${about}.`
    case 'status_update':
      return `${party} reports a status change${about}.`
    case 'request':
      return `${party} asks for something${about}.`
    case 'information':
      return `${party} sends information${about}.`
    default:
      return `${party} sent a message${about} that the system could not read with confidence.`
  }
}

function confidenceOf(intent: ExternalIntent, certainCategory: boolean): number {
  const base = intent === 'other' ? 0.3 : intent === 'request' || intent === 'information' ? 0.6 : 0.8
  return certainCategory ? base : Math.max(0.3, base - 0.15)
}

export function interpretExternalText(input: ExternalInput): ExternalInterpretation {
  const folded = fold(input.text)
  const english = analyze(input.text).language === 'en'
  const allOffers = readOffers(input.text, input.nowLocal, input.timezone, english)
  const intent = intentOf(folded, allOffers)
  const options = intent === 'availability_offer' || intent === 'status_update' ? allOffers : []
  const { category, certain } = categoryOf(folded, input.openCategories)
  const requiresDecision =
    intent === 'availability_offer' || intent === 'refusal' || (intent === 'complaint' && ASKS_FOR_RESPONSE.test(folded))
  return {
    intent,
    ...(category === undefined ? {} : { category }),
    summary: summaryOf(intent, PARTY[input.partyRole], category, options),
    options,
    requiresDecision,
    confidence: confidenceOf(intent, certain),
    suspectedInjection: looksLikeInjection(input.text),
  }
}
