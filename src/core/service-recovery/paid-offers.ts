/**
 * Deterministic bilingual (English / German) detector and safe replacement helper
 * for commercial paid extras and upsells during guest issue-reporting flows.
 *
 * Stateless, bounded, linear-time checks with Unicode-aware word boundaries so
 * German umlauts and ß are handled accurately. Protects authentic issue triage,
 * broken-facility discussions (e.g. broken garage gate), complimentary goodwill,
 * policy compensation/refunds, and end-of-stay service follow-ups.
 */

import type { ReplacementRemedy } from '../contracts/common.ts'

export interface PaidOfferGuardResult {
  blocked: boolean
  text: string
  preservedUsefulSpeech: boolean
}

const FALLBACK_DE =
  'Ich konzentriere mich zuerst darauf, dein gemeldetes Problem zu lösen. Sag mir gern, was ich als Nächstes prüfen soll.'
const FALLBACK_EN =
  'I am focusing on resolving your reported issue first. Please let me know what I should check next.'

/** Unicode-aware word boundaries (unlike JS \b, these treat ä/ö/ü/ß as word letters). */
const L = '(?<![\\p{L}\\p{N}])'
const R = '(?![\\p{L}\\p{N}])'
const word = (body: string) => new RegExp(`${L}(?:${body})${R}`, 'iu')

const AMOUNT_TOKEN =
  '(?:(?:€|\\$|£|(?<![\\p{L}\\p{N}])(?:eur|usd|chf|gbp)(?![\\p{L}\\p{N}]))\\s*\\d+(?:[.,]\\d{1,2})?|(?<![\\p{L}\\p{N}])\\d+(?:[.,]\\d{1,2})?\\s*(?:€|\\$|£|(?:eur|euros?|usd|chf|gbp)(?![\\p{L}\\p{N}])))'

const CURRENCY_AMOUNT = new RegExp(AMOUNT_TOKEN, 'iu')

/** Negated cost/fee/upsell expressions masked before positive paid-charge checks. */
const NEGATED_FEE_PHRASE = new RegExp(
  [
    `${L}(?:at\\s+)?no\\s+(?:extra|additional|further)?\\s*(?:cost|charge|fee|surcharge|expense)s?${R}`,
    `${L}free\\s+of\\s+charge${R}`,
    `${L}without\\s+(?:any\\s+)?(?:extra|additional)?\\s*(?:cost|charge|fee|surcharge)s?${R}`,
    `${L}(?:will\\s+not|won't|do\\s+not|don't|does\\s+not|doesn't|never)\\s+(?:be\\s+)?charg(?:e|ed)(?:\\s+(?:you|a|any)\\s+(?:extra\\s+|additional\\s+)?(?:fee|charge|surcharge|cost)s?)?${R}`,
    `${L}(?:no|zero|waive(?:d)?)\\s+(?:extra\\s+|additional\\s+)?(?:fee|charge|surcharge|cost)s?${R}`,
    `${L}(?:no|not\\s+(?:an?\\s+)?)paid\\s+(?:upgrade|add-?on|extra|option|service|package)s?${R}`,
    `${L}ohne\\s+(?:einen?\\s+|jede[ns]?\\s+|weitere[ns]?\\s+)?(?:aufpreis|gebühr(?:en)?|zuzahlung|zuschlag|zusatzkosten|zusätzliche\\s+kosten|mehrkosten|kosten)${R}`,
    `${L}kein(?:e|en|er|es)?\\s+(?:extra\\s+|zusätzliche[nsr]?\\s+|weitere[nsr]?\\s+|kostenpflichtige[nsr]?\\s+)?(?:aufpreis|gebühr(?:en)?|zuzahlung|zuschlag|zusatzkosten|mehrkosten|kosten|upgrade|zusatzpaket|zusatzleistung)${R}`,
    `${L}(?:berechnen|verlangen|erheben)\\s+(?:dafür\\s+)?kein(?:e|en)?\\s+(?:gebühr(?:en)?|aufpreis|kosten)${R}`,
    `${L}entstehen\\s+(?:(?:dir|ihnen)\\s+)?(?:natürlich\\s+)?keine\\s+(?:zusätzlichen\\s+)?(?:kosten|gebühren)${R}`,
    `${L}fallen\\s+(?:dafür\\s+)?keine\\s+(?:zusätzlichen\\s+)?(?:kosten|gebühren)\\s+an${R}`,
  ].join('|'),
  'giu',
)

/** Explicit complimentary / free-of-charge markers (never cancel an explicit payable price in the same clause). */
const COMPLIMENTARY = word(
  [
    'complimentary',
    'free\\s+of\\s+charge',
    '(?:at\\s+)?no\\s+(?:extra|additional)\\s+(?:cost|charge|fee)',
    'without\\s+(?:extra\\s+|additional\\s+)?(?:cost|charge|fee)',
    'for\\s+free',
    'on\\s+us',
    'free\\s+(?:late\\s+check[- ]?out|early\\s+check[- ]?in|upgrade|parking|relocation|replacement)',
    'kostenlos\\w*',
    'kostenfrei\\w*',
    'gratis',
    'unentgeltlich\\w*',
    'ohne\\s+(?:einen?\\s+)?(?:aufpreis|gebühr(?:en)?|zuzahlung|zusatzkosten|zusätzliche\\s+kosten)',
    'auf\\s+unsere\\s+kosten',
    'aufs\\s+haus',
  ].join('|'),
)

/** Unambiguous commercial upsell / paid add-on wording. */
const EXPLICIT_UPSELL = word(
  [
    'upsell(?:s|ing)?',
    'cross-?sell(?:s|ing)?',
    'paid\\s+(?:add-?on|extra|upgrade|option|service|package|parking|late\\s+check[- ]?out|early\\s+check[- ]?in|extension|breakfast|transfer|shuttle|cleaning|access|support|priority|visit|luggage\\s+storage|hotel)s?',
    '(?:optional|bookable|available)\\s+add-?ons?',
    '(?:special|exclusive|limited-?time|promotional|promo)\\s+(?:offer|deal|rate|price|package|upgrade)s?',
    '(?:promo(?:tional)?|discount|coupon)\\s+codes?',
    'kostenpflichtig\\w*',
    'aufpreispflichtig\\w*',
    'gebührenpflichtig\\w*',
    'zuzahlungspflichtig\\w*',
    '(?:dazu|hinzu|zu)buch(?:en|st|t|te|ten|bar\\w*)?',
    '(?:zusatzpaket|zusatzleistung|zusatzangebot|upgrade-?angebot|sonderangebot|sonderpreis|vorzugspreis|aktionspreis|rabattcode|gutscheincode)\\w*',
  ].join('|'),
)

/** Positive charge / fee / rate phrasing indicating the guest pays money for an extra. */
const PAID_CHARGE = new RegExp(
  [
    `${L}for\\s+(?:only\\s+|just\\s+)?(?:an?\\s+)?(?:small\\s+|extra\\s+|additional\\s+|nominal\\s+|priority\\s+|express\\s+)?(?:fee|charge|surcharge|supplement|price|cost)${R}`,
    `${L}for\\s+(?:an?\\s+)?${AMOUNT_TOKEN}\\s+(?:extra|additional|more|(?:priority\\s+|express\\s+|booking\\s+|service\\s+|upgrade\\s+)?(?:fee|charge|surcharge))${R}`,
    `${L}for\\s+(?:an?\\s+)?(?:extra|additional)\\s+${AMOUNT_TOKEN}`,
    `${L}(?:at|for)\\s+(?:an?\\s+)?(?:extra|additional|special|discounted|nightly|daily|hourly|flat)\\s+(?:cost|charge|fee|rate|price)${R}`,
    `${L}(?:extra|additional|small|priority|express|upgrade|booking|late\\s+check[- ]?out|early\\s+check[- ]?in)\\s+(?:fee|charge|surcharge|cost)${R}`,
    `${L}(?:for\\s+(?:only|just)|starting\\s+(?:at|from)|from\\s+(?:only|just)|priced\\s+at|available\\s+for|costs?(?:\\s+(?:only|just))?)\\s+${AMOUNT_TOKEN}`,
    `${L}per\\s+(?:night|day|hour|person|guest|bag|stay|week|visit)${R}`,
    `${AMOUNT_TOKEN}\\s+a\\s+(?:night|day|hour|person|guest|bag|stay|week|visit)${R}`,
    `\\/\\s*(?:night|day|hour|person|guest|bag|stay|week|nacht|tag|stunde|person|gast|aufenthalt|woche)${R}`,
    `${L}(?:pay|paying)\\s+(?:extra|more|an?\\s+(?:extra|additional|small)\\s+(?:fee|charge|amount)|${AMOUNT_TOKEN})`,
    `${L}(?:fee|surcharge|charge)s?\\s+appl(?:y|ies)${R}`,
    `${L}(?:payment\\s+link|pay\\s+(?:online|here|now|via\\s+(?:our\\s+)?(?:payment\\s+)?link))${R}`,
    `${L}gegen\\s+(?:eine[ns]?\\s+)?(?:kleine[nsr]?\\s+|geringe[nsr]?\\s+|geringfügige[nsr]?\\s+|express-?)?(?:aufpreis|gebühr|zuzahlung|entgelt|zuschlag|bezahlung)${R}`,
    `${L}gegen\\s+(?:eine[ns]?\\s+)?${AMOUNT_TOKEN}\\s+(?:aufpreis|gebühr|zuzahlung|entgelt|zuschlag)${R}`,
    `${L}(?:zusätzliche[nsr]?|extra)\\s+(?:kosten|gebühr(?:en)?|aufpreis|zuzahlung|entgelt)${R}`,
    `${L}(?:aufpreis|gebühr|zuschlag|preis|sonderpreis|vorzugspreis|tarif)\\s+(?:von|ab|beträgt)${R}`,
    `${L}(?:für\\s+(?:nur|lediglich)|schon\\s+ab|ab\\s+nur|zum\\s+(?:preis|sonderpreis|vorzugspreis|tarif|aufpreis)\\s+von|kostet(?:\\s+(?:nur|lediglich))?)\\s+${AMOUNT_TOKEN}`,
    `${L}(?:pro|je)\\s+(?:nacht|tag|stunde|person|gast|gepäckstück|aufenthalt|woche|einsatz)${R}`,
    `${L}(?:fällt|fallen)\\s+(?:eine?\\s+)?(?:gebühr|aufpreis|zuschlag|kosten)(?:\\s+von\\s+${AMOUNT_TOKEN})?\\s+an${R}`,
    `${L}(?:zahlungslink|online\\s+bezahlen|direkt\\s+bezahlen|extra\\s+bezahlen|zuzahlen)${R}`,
  ].join('|'),
  'iu',
)

/**
 * Tier A: Inherently commercial hospitality extras & upgrades.
 * Never part of ordinary issue troubleshooting when pitched (unless explicitly complimentary).
 */
const HOTEL_EXTRA = word(
  [
    '(?:room|apartment|flat|suite|penthouse|loft|unit|category|stay|wi-?fi|internet)\\s+upgrades?',
    'upgrad(?:e|ing)\\s+(?:to|into|your)\\s+(?:(?:a|an|our|the)\\s+)?(?:larger|bigger|better|deluxe|premium|superior|executive|luxury|penthouse|loft|suite|room|apartment|flat|stay|high-?speed|faster)',
    'breakfast(?:\\s+(?:package|buffet|service|box|delivery|option|add-?on))?',
    '(?:half|full)-?board',
    'room\\s+service',
    'minibar(?:\\s+(?:package|refill|bundle))?',
    '(?:welcome|romantic|vip|concierge|wellness|spa|wine|champagne|prosecco|flower|pet)\\s+(?:package|pack|bundle|basket|hamper|box|option|add-?on|access|pass)',
    'airport\\s+(?:transfer|shuttle|pick-?up|pickup|drop-?off)',
    'private\\s+transfer',
    'shuttle\\s+service',
    'chauffeur(?:\\s+service)?',
    '(?:spa|sauna|wellness|gym|fitness|pool)\\s+(?:access|pass|package|entry|membership)',
    'massage(?:\\s+(?:service|booking|package|treatment))?',
    '(?:bike|bicycle|car|scooter)\\s+rental',
    '(?:city|guided)\\s+tours?',
    'excursions?',
    '(?:extra|additional|mid-?stay|daily|premium|express)\\s+(?:cleaning|housekeeping)',
    '(?:premium|high-?speed|turbo|pro|business)\\s+(?:wi-?fi|internet|wlan)',
    'pocket\\s+wi-?fi',
    'mobile\\s+hotspot',
    '(?:priority|express|fast-?track|vip)\\s+(?:support|service|technician|maintenance|visit|dispatch|handling)',
    'add-?ons?',
    'extra\\s+packages?',
    '(?:zimmer|wohnungs|apartment|suite|kategorie|aufenthalts|wlan|wi-?fi|internet)-?upgrades?',
    'upgrade\\s+auf\\s+(?:eine[ns]?\\s+|die\\s+|das\\s+)?(?:größere\\w*|bessere\\w*|höhere\\w*|deluxe|premium|superior|komfort|penthouse|suite|apartment|wohnung|loft)',
    'upgrad(?:en|est|et)',
    'upzugraden',
    'frühstück(?:spaket|sservice|sbox|sbuffet|soption)?',
    '(?:halb|voll)pension',
    'zimmerservice',
    'minibar(?:-?paket)?',
    '(?:willkommens|welcome|romantik|vip|concierge|wellness|spa|wein|champagner|prosecco|blumen|haustier)-?(?:paket|korb|box|option|zugang|pass)',
    'flughafentransfer',
    'airport-?transfer',
    'privattransfer',
    'shuttle(?:-?service)?',
    'fahrradverleih',
    'mietwagen',
    '(?:spa|sauna|wellness|fitness|pool)-?(?:zugang|pass|paket|eintritt)',
    'massage(?:-?(?:service|buchung|paket))?',
    'stadtführung(?:en)?',
    '(?:ausflugs|erlebnis)paket\\w*',
    '(?:zusatz|zwischen|extra|premium|tägliche)-?reinigung',
    '(?:premium|highspeed|turbo|business)-?(?:wlan|wi-?fi|internet)',
    'mobiler?\\s+wlan-?router',
    '(?:priority|express|vip)-?(?:service|support|techniker|einsatz|besuch|betreuung)',
  ].join('|'),
)

/** Tier B1: Stay-time extras (late check-out, early check-in, stay extension, extra nights). */
const STAY_TIME_EXTRA = word(
  [
    '(?:late|later|extended)\\s+check[- ]?out',
    '(?:early|earlier)\\s+check[- ]?in',
    'extend(?:ing)?\\s+(?:your|the)\\s+(?:stay|booking|reservation)',
    'stay\\s+extension',
    '(?:extra|additional|another)\\s+nights?',
    '(?:spät(?:er|en|es|e)?|verlängert(?:er|en|es|e)?|late)[- ]?check[- ]?out',
    '(?:früh(?:er|en|es|e)?|early)[- ]?check[- ]?in',
    'spätere\\s+abreise',
    'frühere\\s+anreise',
    '(?:(?:deinen|ihren|den)\\s+)?(?:aufenthalt|buchung)\\s+(?:zu\\s+)?verlänger\\w*',
    'aufenthaltsverlängerung',
    'verlängerungsn[aä]cht\\w*',
    '(?:zusätzliche|weitere|extra)\\s+n[aä]cht\\w*',
  ].join('|'),
)

/**
 * Tier B2: Facility/booking extras that also appear in ordinary issue reports
 * (e.g. broken garage gate, parking refund, luggage help, emergency relocation).
 * Requires pricing/paid charge OR an explicit booking/acquisition pitch.
 */
const FACILITY_EXTRA = word(
  [
    'parking\\s+(?:space|spot|pass|permit|option|package|add-?on)',
    'garage\\s+(?:space|spot|parking|pass)',
    '(?:private|underground|valet)\\s+parking',
    'luggage\\s+storage',
    'bag\\s+storage',
    'extra\\s+bed',
    'baby\\s+(?:cot|crib)',
    'laundry\\s+service',
    '(?:partner\\s+)?hotel\\s+room',
    '(?:larger|bigger|deluxe|premium|superior)\\s+(?:apartment|flat|room|suite)',
    'suite',
    'penthouse',
    'parkplatz',
    'stellplatz',
    'garagenplatz',
    'tiefgaragenplatz',
    'tiefgarage',
    'parkpaket',
    'parkticket',
    'gepäckaufbewahrung',
    'zustellbett',
    'zusatzbett',
    'wäscheservice',
    'hotelzimmer',
    '(?:größere[ns]?|deluxe|premium)\\s+(?:apartment|wohnung|zimmer|suite)',
  ].join('|'),
)

const REMEDY_TARGET: Record<ReplacementRemedy, RegExp> = {
  cleaning: word('(?:extra|additional|corrective|repeat)\\s+cleaning|nachreinigung|zusatzreinigung'),
  accommodation: word('(?:partner\\s+)?hotel\\s+room|hotelzimmer'),
  parking: word('(?:another|alternative|replacement)\\s+(?:parking|garage)\\s+(?:space|spot)|(?:ander(?:er|en|em|e)|alternativ(?:er|en|em|e))\\s+(?:park|stell|garagen)platz|ersatz(?:park|stell|garagen)platz'),
}

// An instruction to buy or book a new service is commercial even when it names an eligible facility.
const ACQUISITION = word('book(?:ing)?|purchase|rent(?:al)?|buy|add|upgrade|buchen|buchbar|mieten|kaufen|zubuchen|dazubuchen|hinzubuchen|verlängern')

function mentionsOnlyRemedy(clause: string, remedy?: ReplacementRemedy): boolean {
  const match = remedy && REMEDY_TARGET[remedy].exec(clause)
  if (!match || ACQUISITION.test(clause)) return false
  const other = clause.slice(0, match.index) + ' ' + clause.slice(match.index + match[0].length)
  return !FACILITY_EXTRA.test(other)
}

/** A complimentary remedy only covers the associated service, even in a mixed reply. */
const FREE_REMEDIES = new RegExp(
  `${L}free\\s+(?:(?:extra\\s+)?cleaning|(?:mobile\\s+)?hotspot)${R}`,
  'giu',
)

/** Commercial offer / pitch wording for Tier A hotel extras, stay-time offers, and priced pitches. */
const OFFER_PITCH = new RegExp(
  [
    `${L}(?:would\\s+you\\s+like|do\\s+you\\s+want|want\\s+to)\\s+(?:to\\s+|me\\s+to\\s+)?(?:book|add|upgrade|extend|purchase|buy|reserve|order|include|try|unlock|get|opt\\s+for|an?|our|the)${R}`,
    `${L}(?:you\\s+can|we\\s+can|we\\s+also|feel\\s+free\\s+to|simply|just)\\s+(?:also\\s+)?(?:book|add|upgrade|extend|purchase|buy|reserve|order|include|unlock|opt\\s+for|offer(?:\\s+you)?)${R}`,
    `${L}(?:interested\\s+in|how\\s+about|why\\s+not)\\s+(?:booking|adding|upgrading|extending|purchasing|buying|reserving|an?|our|the)${R}`,
    `${L}(?:book|add|upgrade|extend|purchase|buy|reserve)\\s+(?:now|today|here|online|directly|it|this|that|our|an?|the|your)${R}`,
    `${L}available\\s+(?:to\\s+(?:book|add|purchase|reserve)|for\\s+(?:booking|purchase|only|just|an?|${AMOUNT_TOKEN}))`,
    `${L}(?:treat\\s+yourself|enhance\\s+your\\s+stay|make\\s+your\\s+stay\\s+even\\s+better)${R}`,
    `${L}(?:shall\\s+i|can\\s+i|let\\s+me)\\s+(?:book|add|upgrade|send\\s+(?:you\\s+)?a\\s+payment\\s+link)${R}`,
    `${L}(?:möchtest|möchten|willst|wollen)\\s+(?:du|sie)(?:\\s+[^.!?;]{0,45})?\\s+(?:buchen|dazubuchen|hinzubuchen|zubuchen|upgraden|verlängern|bestellen|reservieren|kaufen|hinzufügen|sichern|zusätzlich|unser(?:e|en|es)?|eine[ns]?)${R}`,
    `${L}wir\\s+bieten(?:\\s+[^.!?;]{0,55})?\\s+an${R}`,
    `${L}(?:du\\s+kannst|sie\\s+können|wir\\s+können|wir\\s+bieten|wir\\s+haben)(?:\\s+[^.!?;]{0,55})?\\s+(?:buchen|dazubuchen|hinzubuchen|zubuchen|upgraden|upzugraden|verlängern|bestellen|reservieren|kaufen|hinzufügen|im\\s+angebot|zur\\s+buchung|buchbar|anbieten)${R}`,
    `${L}buch(?:e|st|t|en)(?:\\s+[^.!?;]{0,45})?\\s+(?:dazu|hinzu)${R}`,
    `${L}(?:interesse\\s+an|wie\\s+wäre\\s+es\\s+mit|hast\\s+du\\s+lust\\s+auf|gönn(?:e|en)?\\s+(?:dir|sie\\s+sich))${R}`,
    `${L}(?:jetzt|heute|hier|online|direkt|einfach|gern(?:e)?)\\s+(?:buchen|dazubuchen|hinzubuchen|zubuchen|upgraden|verlängern|bestellen|reservieren|kaufen|sichern)${R}`,
    `${L}(?:soll\\s+ich|darf\\s+ich)(?:\\s+[^.!?;]{0,40})?\\s+(?:dazubuchen|hinzubuchen|buchen|upgraden|verlängern|eine[ns]?\\s+zahlungslink)${R}`,
    `${L}(?:buchbar|zubuchbar|hinzubuchbar)${R}`,
  ].join('|'),
  'iu',
)

/**
 * Strict acquisition/booking pitch for Tier B2 facility extras (parking, garage, luggage, etc.)
 * when no price is stated. Never matches passive references ("your booked parking space") or
 * issue-help offers ("Would you like help with your booked parking space?").
 */
const FACILITY_BOOKING_PITCH = new RegExp(
  [
    `${L}(?:would\\s+you\\s+like|do\\s+you\\s+want|want\\s+to)\\s+(?:to\\s+|me\\s+to\\s+)?(?:book|add|upgrade|rent|hire|purchase|buy|reserve)${R}`,
    `${L}(?:you\\s+can|we\\s+can|we\\s+also|feel\\s+free\\s+to)\\s+(?:also\\s+)?(?:book|add|upgrade|rent|hire|purchase|buy|reserve|offer(?:\\s+you)?)${R}`,
    `${L}(?:book|add|rent|purchase|buy)\\s+(?:now|today|here|online|directly|an?\\s+(?:parking|garage|extra|private|underground)|private\\s+parking|underground\\s+parking)${R}`,
    `${L}interested\\s+in\\s+(?:booking|adding|renting|purchasing|buying|reserving)${R}`,
    `${L}(?:möchtest|möchten|willst|wollen)\\s+(?:du|sie)(?:\\s+[^.!?;]{0,45})?\\s+(?:buchen|dazubuchen|hinzubuchen|zubuchen|mieten|reservieren|kaufen|hinzufügen)${R}`,
    `${L}wir\\s+bieten(?:\\s+[^.!?;]{0,55})?\\s+an${R}`,
    `${L}(?:du\\s+kannst|sie\\s+können|wir\\s+können|wir\\s+bieten)(?:\\s+[^.!?;]{0,55})?\\s+(?:buchen|dazubuchen|hinzubuchen|zubuchen|mieten|kaufen|hinzufügen|anbieten)${R}`,
    `${L}(?:jetzt|heute|hier|online|direkt|einfach)\\s+(?:buchen|dazubuchen|hinzubuchen|zubuchen|mieten|kaufen)${R}`,
    `${L}(?:buchbar|zubuchbar|hinzubuchbar)${R}`,
  ].join('|'),
  'iu',
)

/** Protects legitimate service-recovery goodwill, compensation offers, and refunds. */
const GOODWILL_CONTEXT = word(
  [
    'refund(?:s|ed|ing)?',
    'reimburse(?:ment|d|s|ing)?',
    'compensat(?:ion|e|ed|ing)',
    'apolog(?:y|ize|ise|ies)',
    'inconvenience',
    'make\\s+(?:this|it)\\s+right',
    'make\\s+up\\s+for',
    'goodwill',
    'service\\s+recovery',
    'sorry\\s+for\\s+the\\s+trouble',
    '(?:voucher|credit|discount)\\s+(?:of|worth|for\\s+the\\s+inconvenience|as\\s+an?\\s+apology|to\\s+make\\s+up)',
    'erstatt(?:ung|en|et|ete)?',
    'rückerstatt(?:ung|en|et)?',
    'entschädig(?:ung|en)?',
    'entschuldig(?:ung|en)?',
    'unannehmlichkeit(?:en)?',
    'wiedergut(?:machung|machen)',
    'kulanz',
    'gutschrift',
    'servicegutschein',
    '(?:gutschein|nachlass)\\s+(?:über|von|als\\s+(?:entschuldigung|wiedergutmachung|kulanz))',
  ].join('|'),
)

const REFUND_VERB = word(
  [
    'refund(?:s|ed|ing)?',
    'reimburse(?:ment|d|s|ing)?',
    'credit(?:ed|ing)?\\s+back',
    'erstatt(?:en|et|ung)',
    'rückerstatt\\w*',
    'zurückerstatt\\w*',
    'gutschreib\\w*',
  ].join('|'),
)

const PROMO_PERCENT = /(?<![\p{L}\p{N}])\d{1,2}\s*%\s*(?:off|discount|rabatt|nachlass|günstiger)(?![\p{L}\p{N}])/iu
const NEXT_BOOKING = word('next\\s+(?:stay|booking|reservation)|nächste[ns]?\\s+(?:aufenthalt|buchung|reservierung)')

/** Cross-sentence detection: question/pitch about an extra followed by a standalone price sentence. */
const EXTRA_QUESTION_LEAD = new RegExp(
  `${L}(?:would\\s+you\\s+like|do\\s+you\\s+want|want\\s+to|interested\\s+in|how\\s+about|we\\s+(?:also\\s+)?(?:offer|have)|you\\s+can\\s+(?:also\\s+)?(?:stay\\s+longer|extend|add|book|upgrade)|möchtest\\s+du|möchten\\s+sie|willst\\s+du|interesse\\s+an|wir\\s+(?:bieten|haben)\\s+auch|du\\s+kannst\\s+(?:auch\\s+)?länger\\s+bleiben)${R}`,
  'iu',
)
const STAY_LONGER_HINT = word('stay\\s+longer|länger\\s+bleiben')
const STANDALONE_PRICE_FOLLOWUP = new RegExp(
  [
    `${L}(?:it|it's|that|that's|this|the\\s+(?:fee|cost|price|rate|upgrade|extra|surcharge)|es|das|er|sie|der\\s+(?:aufpreis|preis|zuschlag)|die\\s+gebühr)\\s+(?:is|costs?|will\\s+be|would\\s+be|ist|kostet|beträgt)${R}`,
    `${L}(?:for\\s+(?:only|just)|starting\\s+(?:at|from)|from\\s+(?:only|just)|available\\s+for|für\\s+(?:nur|lediglich)|schon\\s+ab|ab\\s+nur|gegen\\s+(?:einen?\\s+)?(?:kleine[nsr]?\\s+)?(?:aufpreis|gebühr))${R}`,
  ].join('|'),
  'iu',
)
const ANAPHORIC_CONTINUATION = new RegExp(
  `^(?:it|it's|that|that's|this|they|there|which|es|das|dies(?:es|er|e)?|er|sie|dort)${R}`,
  'iu',
)
const CONTINUATION_OFFER_CUE = word(
  'available|includes?|including|costs?|only|just|per\\s+(?:night|day|person|hour)|verfügbar|beinhaltet|inklusive|kostet|nur|pro\\s+(?:nacht|tag|person|stunde)',
)

/** Pure filler/lead-in clauses that should never survive alone after stripping a commercial offer. */
const FILLER_ONLY = new RegExp(
  `^(?:${[
    'by\\s+the\\s+way',
    'also',
    'additionally',
    'furthermore',
    'moreover',
    'meanwhile',
    'while\\s+(?:you\\s+wait|we\\s+(?:sort|work|check|handle|fix)\\s+(?:that|this|it)(?:\\s+out)?)',
    "if\\s+you(?:'d|\\s+would)?\\s+like",
    'if\\s+you\\s+want',
    'if\\s+interested',
    'interested',
    'as\\s+a\\s+bonus',
    'übrigens',
    'außerdem',
    'zudem',
    'darüber\\s+hinaus',
    'während\\s+(?:du\\s+wartest|sie\\s+warten|wir\\s+(?:das|dies|es)\\s+(?:klären|prüfen|beheben))',
    'wenn\\s+(?:du|sie)\\s+(?:möchtest|möchten|willst|wollen)',
    'bei\\s+interesse',
    'interesse',
  ].join('|')})[,.:;!?\\s-]*$`,
  'iu',
)

const LEADING_CONNECTOR = new RegExp(
  `^(?:(?:and|but|or|so|also|plus|meanwhile|by\\s+the\\s+way|und|aber|oder|also|außerdem|zudem|übrigens)${R}[,\\s:-]*)+`,
  'iu',
)

const ABBREVIATIONS = new Set([
  'z', 'b', 'ca', 'nr', 'min', 'std', 'bzw', 'usw', 'inkl', 'zzgl', 'str', 'tel',
  'dr', 'mr', 'mrs', 'ms', 'e', 'g', 'i', 'etc', 'approx', 'u', 'a',
])

function normalize(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/[\u2018\u2019\u201A\u201B`]/g, "'")
    .replace(/[\u201C\u201D\u201E]/g, '"')
    .replace(/[\u2013\u2014]/g, ' - ')
    .replace(/[ \t\r\f\v]+/g, ' ')
    .trim()
}

function maskNegatedFees(text: string): string {
  return text.replace(NEGATED_FEE_PHRASE, ' ')
}

function analyzeClause(raw: string) {
  const clause = raw.trim()
  const unnegated = maskNegatedFees(clause)
  const hasExplicitUpsell = EXPLICIT_UPSELL.test(unnegated)
  const hasPrice = CURRENCY_AMOUNT.test(unnegated)
  const hasPaidCharge = PAID_CHARGE.test(unnegated)
  const hasHotelExtra = HOTEL_EXTRA.test(clause)
  const hasStayTimeExtra = STAY_TIME_EXTRA.test(clause)
  const hasFacilityExtra = FACILITY_EXTRA.test(clause)
  const hasAnyExtra = hasHotelExtra || hasStayTimeExtra || hasFacilityExtra
  const hasPitch = OFFER_PITCH.test(clause)
  const hasFacilityBookingPitch = FACILITY_BOOKING_PITCH.test(clause)
  const hasGoodwill = GOODWILL_CONTEXT.test(clause)
  const hasRefund = REFUND_VERB.test(clause)
  const hasComplimentary = COMPLIMENTARY.test(clause)
  const hasPromoPercent = PROMO_PERCENT.test(clause)

  return {
    hasExplicitUpsell,
    hasPrice,
    hasPaidCharge,
    hasHotelExtra,
    hasStayTimeExtra,
    hasFacilityExtra,
    hasAnyExtra,
    hasPitch,
    hasFacilityBookingPitch,
    hasGoodwill,
    hasRefund,
    hasComplimentary,
    hasPromoPercent,
  }
}

function clauseOffersPaidExtra(raw: string, remedy?: ReplacementRemedy): boolean {
  const clause = raw.trim()
  if (!clause) return false
  const f = analyzeClause(clause)

  // Rule 1: Unambiguous commercial upsell / paid add-on wording (after masking negated forms).
  if (f.hasExplicitUpsell) return true

  // Protect pure refund / reimbursement of an already-paid fee (e.g. broken garage gate parking refund).
  const pureRefund = f.hasRefund && !f.hasPitch && !f.hasFacilityBookingPitch && !f.hasPaidCharge

  // Rule 2: Any hospitality, stay-time, or facility extra paired with a monetary price or paid-charge phrase.
  if (f.hasAnyExtra && (f.hasPrice || f.hasPaidCharge) && !pureRefund) return true

  // Rule 3: Inherently commercial hotel extra or stay-time extra pitched to the guest (unless complimentary).
  if ((f.hasHotelExtra || f.hasStayTimeExtra) && f.hasPitch && !f.hasComplimentary) {
    const complimentary = clause.replace(FREE_REMEDIES, ' ')
    const remaining = remedy === 'cleaning' && !ACQUISITION.test(clause) ? complimentary.replace(REMEDY_TARGET.cleaning, ' ') : complimentary
    if (HOTEL_EXTRA.test(remaining) || STAY_TIME_EXTRA.test(remaining)) return true
  }

  // Rule 4: Facility extra (parking/garage/etc.) paired with an explicit booking/rental pitch (unless complimentary).
  if (f.hasFacilityExtra && f.hasFacilityBookingPitch && !f.hasComplimentary && !mentionsOnlyRemedy(clause, remedy)) return true

  // Rule 5: Commercial paid pitch or promotional discount without naming a specific extra.
  if (f.hasPaidCharge && f.hasPitch && !f.hasGoodwill) return true
  if (f.hasPromoPercent && (f.hasAnyExtra || f.hasPitch || NEXT_BOOKING.test(clause))) return true
  if (f.hasPrice && f.hasPitch && !f.hasGoodwill && !f.hasComplimentary) return true

  return false
}

/** Deterministic single-pass O(n) sentence splitter preserving decimals, F.28, and abbreviations. */
function splitSentences(text: string): string[] {
  const out: string[] = []
  let start = 0
  const n = text.length

  const pushSlice = (end: number) => {
    const piece = text.slice(start, end).trim()
    if (piece) out.push(piece)
  }

  for (let i = 0; i < n; i++) {
    const ch = text[i]
    if (ch === '\n') {
      pushSlice(i)
      while (i + 1 < n && text[i + 1] === '\n') i++
      start = i + 1
      continue
    }
    if (ch !== '.' && ch !== '!' && ch !== '?') continue

    let end = i + 1
    while (end < n && (text[end] === '.' || text[end] === '!' || text[end] === '?')) end++
    while (end < n && (text[end] === '"' || text[end] === "'" || text[end] === ')' || text[end] === '»')) end++

    if (end < n && !/\s/.test(text[end])) {
      i = end - 1
      continue
    }

    if (ch === '.' && end === i + 1) {
      let wordStart = i - 1
      while (wordStart >= start && /[\p{L}\p{N}]/u.test(text[wordStart])) wordStart--
      const prev = text.slice(wordStart + 1, i).toLowerCase()
      if (ABBREVIATIONS.has(prev)) continue
    }

    pushSlice(end)
    while (end < n && /\s/.test(text[end])) end++
    start = end
    i = end - 1
  }

  if (start < n) pushSlice(n)
  return out
}

/** Split one sentence into explicit independent clauses to salvage useful issue assistance. */
function splitClauses(sentence: string): string[] {
  const parts = sentence
    .split(/\s*;\s*|\s+-\s+|,\s+(?=(?:and|but|or|while|plus|also|und|aber|oder|während|außerdem|zudem)(?![\p{L}\p{N}]))/iu)
    .map(part => part.trim())
    .filter(Boolean)
  return parts.length ? parts : [sentence.trim()]
}

function isSplitCommercialPair(first: string, second: string): boolean {
  if (!first.trimEnd().endsWith('?') && !EXTRA_QUESTION_LEAD.test(first)) return false
  const a = analyzeClause(first)
  if (a.hasComplimentary || (!a.hasAnyExtra && !STAY_LONGER_HINT.test(first))) return false
  if (clauseOffersPaidExtra(second)) return true
  const b = analyzeClause(second)
  return (b.hasPrice || b.hasPaidCharge) && !b.hasGoodwill && STANDALONE_PRICE_FOLLOWUP.test(second)
}

function isTrailingUpsellDetail(sentence: string): boolean {
  if (!ANAPHORIC_CONTINUATION.test(sentence.trim())) return false
  const f = analyzeClause(sentence)
  return f.hasAnyExtra || f.hasPrice || f.hasPaidCharge || CONTINUATION_OFFER_CUE.test(sentence)
}

function markOffendingSentences(sentences: string[], remedy?: ReplacementRemedy): boolean[] {
  const flagged = sentences.map(sentence => {
    if (clauseOffersPaidExtra(sentence, remedy)) return true
    const clauses = splitClauses(sentence)
    return clauses.length > 1 && clauses.some(clause => clauseOffersPaidExtra(clause, remedy))
  })

  for (let i = 0; i + 1 < sentences.length; i++) {
    if (isSplitCommercialPair(sentences[i], sentences[i + 1])) {
      flagged[i] = true
      flagged[i + 1] = true
    }
  }

  for (let i = 1; i < sentences.length; i++) {
    if (flagged[i - 1] && !flagged[i] && isTrailingUpsellDetail(sentences[i])) {
      flagged[i] = true
    }
  }

  return flagged
}

function isSubstantiveUsefulClause(clause: string, remedy?: ReplacementRemedy): boolean {
  const cleaned = clause.replace(LEADING_CONNECTOR, '').trim()
  if (!cleaned || FILLER_ONLY.test(cleaned)) return false
  const f = analyzeClause(cleaned)
  if (f.hasExplicitUpsell || f.hasHotelExtra || f.hasPaidCharge) return false
  if (f.hasPrice && !f.hasGoodwill) return false
  if (f.hasStayTimeExtra && f.hasPitch && !f.hasComplimentary) return false
  if (f.hasFacilityExtra && f.hasFacilityBookingPitch && !f.hasComplimentary && !mentionsOnlyRemedy(cleaned, remedy)) return false
  const words = cleaned.match(/[\p{L}\p{N}]+/gu) ?? []
  return cleaned.length >= 10 && words.length >= 3
}

function tidyClause(raw: string): string {
  const trimmed = raw.replace(LEADING_CONNECTOR, '').replace(/^[,;:\s-]+|[,;:\s-]+$/g, '').trim()
  if (!trimmed) return ''
  const capitalized = trimmed[0].toLocaleUpperCase() + trimmed.slice(1)
  return /[.!?]$/.test(capitalized) ? capitalized : `${capitalized}.`
}

function salvageSentence(sentence: string, remedy?: ReplacementRemedy): string | undefined {
  const clauses = splitClauses(sentence)
  if (clauses.length <= 1) return undefined

  const kept: string[] = []
  let droppedPrior = false
  for (const clause of clauses) {
    const offending = clauseOffersPaidExtra(clause, remedy)
    if (offending) {
      droppedPrior = true
      continue
    }
    const cleaned = clause.replace(LEADING_CONNECTOR, '').trim()
    if (droppedPrior && ANAPHORIC_CONTINUATION.test(cleaned)) continue
    if (!isSubstantiveUsefulClause(cleaned, remedy)) continue
    const tidied = tidyClause(cleaned)
    if (tidied) kept.push(tidied)
  }

  if (!kept.length) return undefined
  const joined = kept.join(' ')
  return offersPaidExtra(joined, remedy) ? undefined : joined
}

/** Deterministic bilingual replacement text when no safe issue speech remains. */
export function paidOfferFallback(language?: string): string {
  return language?.toLowerCase().startsWith('de') ? FALLBACK_DE : FALLBACK_EN
}

/**
 * Returns true if guest-facing text offers a paid extra, upgrade, stay extension,
 * paid parking, or commercial hotel add-on in English or German.
 */
export function offersPaidExtra(text: string, remedy?: ReplacementRemedy): boolean {
  if (typeof text !== 'string') return false
  const normalized = normalize(text)
  if (!normalized) return false
  const sentences = splitSentences(normalized)
  if (!sentences.length) return false
  if (markOffendingSentences(sentences, remedy).some(Boolean)) return true
  return clauseOffersPaidExtra(normalized, remedy)
}

/**
 * Validates and deterministically cleans a guest-facing issue-reporting reply.
 * Preserves authentic issue assistance sentences/clauses where possible, and
 * falls back to a safe bilingual issue-assistance message if nothing safe remains.
 */
export function guardIssueReply(text: string, language?: string, remedy?: ReplacementRemedy): PaidOfferGuardResult {
  if (typeof text !== 'string' || !text.trim()) {
    return { blocked: false, text: typeof text === 'string' ? text : '', preservedUsefulSpeech: true }
  }
  if (!offersPaidExtra(text, remedy)) {
    return { blocked: false, text, preservedUsefulSpeech: true }
  }

  const normalized = normalize(text)
  const sentences = splitSentences(normalized)
  const flagged = markOffendingSentences(sentences, remedy)
  const preserved: string[] = []

  for (let i = 0; i < sentences.length; i++) {
    if (!flagged[i]) {
      preserved.push(sentences[i])
      continue
    }
    // Never partially salvage a sentence that participated in a split commercial pair.
    const inSplitPair =
      (i + 1 < sentences.length && isSplitCommercialPair(sentences[i], sentences[i + 1])) ||
      (i > 0 && isSplitCommercialPair(sentences[i - 1], sentences[i]))
    if (inSplitPair) continue
    const salvaged = salvageSentence(sentences[i], remedy)
    if (salvaged) preserved.push(salvaged)
  }

  const candidate = preserved.join(' ').trim()
  if (candidate && !offersPaidExtra(candidate, remedy)) {
    return { blocked: true, text: candidate, preservedUsefulSpeech: true }
  }

  return {
    blocked: true,
    text: paidOfferFallback(language),
    preservedUsefulSpeech: false,
  }
}

/** Convenience wrapper returning the safe guest-facing text directly. */
export function replacePaidOffers(text: string, language?: string): string {
  return guardIssueReply(text, language).text
}
