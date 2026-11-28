import { commonPrefixLength, fold, NEGATORS, stemMatch, STOPWORDS, type TextLanguage } from './text'

/**
 * A small German/English lexicon of the things guests and craftsmen talk about. It is what lets the mock
 * match "Der Wasserhahn tropft" against an English fact description such as "true if the tap drips".
 *
 * - thing: an object, a room, a topic
 * - state: a condition or an action ("drips", "broken", "closed")
 * - modifier: degree, time, quantity ("still", "fully")
 * - answer: words that are a complete answer ("yes", "none", "all")
 * - generic: carries almost no topic ("problem", "apartment")
 */
export type ConceptKind = 'thing' | 'state' | 'modifier' | 'answer' | 'generic'

interface ConceptDef {
  id: string
  kind: ConceptKind
  en: string[]
  de: string[]
  /** A concept whose presence denies this one ("cold" denies "hot"). */
  opposite?: string
  /** Weight in classification. Defaults by kind. */
  weight?: number
}

const CONCEPTS: ConceptDef[] = [
  // ---- water, bathroom, kitchen -----------------------------------------------------------------
  { id: 'tap', kind: 'thing', en: ['tap', 'taps', 'faucet', 'spigot', 'mixer tap'], de: ['wasserhahn', 'hahn', 'hähne', 'armatur', 'mischbatterie', 'einhebelmischer', 'wasserkran'] },
  { id: 'water', kind: 'thing', en: ['water'], de: ['wasser'] },
  { id: 'shower', kind: 'thing', en: ['shower', 'showerhead'], de: ['dusche', 'duschkopf', 'brause', 'duschkabine'] },
  { id: 'bathtub', kind: 'thing', en: ['bathtub', 'tub', 'bath tub'], de: ['badewanne', 'wanne'] },
  { id: 'bathroom', kind: 'thing', en: ['bathroom', 'bath', 'restroom', 'washroom'], de: ['bad', 'badezimmer', 'bäder'] },
  { id: 'toilet', kind: 'thing', en: ['toilet', 'loo', 'wc', 'flush'], de: ['toilette', 'klo', 'wc', 'spülung', 'spülkasten', 'klospülung'] },
  { id: 'kitchen', kind: 'thing', en: ['kitchen', 'kitchenette'], de: ['küche', 'küchenzeile', 'kochnische'] },
  { id: 'sink', kind: 'thing', en: ['sink', 'basin', 'washbasin'], de: ['waschbecken', 'spüle', 'spülbecken', 'becken'] },
  { id: 'drain', kind: 'thing', en: ['drain', 'plughole', 'pipe', 'pipes'], de: ['abfluss', 'siphon', 'rohr', 'rohre'] },
  { id: 'boiler', kind: 'thing', en: ['boiler', 'water heater', 'geyser'], de: ['boiler', 'durchlauferhitzer', 'therme', 'warmwasserspeicher', 'warmwasserbereiter', 'heiztherme', 'gastherme'] },
  { id: 'heating', kind: 'thing', en: ['heating', 'heater', 'radiator', 'thermostat'], de: ['heizung', 'heizkörper', 'heizen', 'thermostat', 'fussbodenheizung'] },
  { id: 'aircon', kind: 'thing', en: ['air conditioning', 'aircon', 'air conditioner'], de: ['klimaanlage', 'klimagerät'] },
  // ---- access -------------------------------------------------------------------------------------
  { id: 'door', kind: 'thing', en: ['door', 'doors', 'front door', 'entrance'], de: ['tür', 'türen', 'haustür', 'wohnungstür', 'eingangstür', 'eingang'] },
  { id: 'key', kind: 'thing', en: ['key', 'keys'], de: ['schlüssel', 'schlüsselbund'] },
  { id: 'code', kind: 'thing', en: ['code', 'pin', 'passcode', 'keycode'], de: ['code', 'zugangscode', 'türcode', 'pin', 'zahlencode'] },
  { id: 'lock', kind: 'thing', en: ['lock', 'lockbox', 'key box', 'keybox', 'keypad', 'smart lock', 'key safe'], de: ['schloss', 'türschloss', 'schlüsselbox', 'schlüsselkasten', 'schlüsseltresor', 'schlüsselsafe', 'tastenfeld', 'zahlenschloss'] },
  // ---- connectivity, power, appliances ------------------------------------------------------------
  { id: 'wifi', kind: 'thing', en: ['wifi', 'wlan', 'internet', 'router', 'network', 'wireless', 'modem'], de: ['wlan', 'wifi', 'internet', 'router', 'netzwerk', 'fritzbox'] },
  { id: 'password', kind: 'thing', en: ['password'], de: ['passwort', 'kennwort'] },
  { id: 'power', kind: 'thing', en: ['power', 'electricity', 'fuse', 'fuse box', 'breaker', 'outlet', 'socket', 'blackout', 'power cut', 'outage'], de: ['strom', 'sicherung', 'sicherungskasten', 'steckdose', 'stromausfall', 'stromkreis'] },
  { id: 'light', kind: 'thing', en: ['light', 'lights', 'lamp', 'bulb', 'lighting'], de: ['licht', 'lampe', 'glühbirne', 'leuchte', 'beleuchtung'] },
  { id: 'tv', kind: 'thing', en: ['tv', 'television', 'remote control'], de: ['fernseher', 'tv', 'fernbedienung'] },
  { id: 'fridge', kind: 'thing', en: ['fridge', 'refrigerator', 'freezer'], de: ['kühlschrank', 'gefrierfach', 'gefrierschrank'] },
  { id: 'stove', kind: 'thing', en: ['stove', 'hob', 'oven', 'cooker', 'cooktop', 'microwave'], de: ['herd', 'ofen', 'backofen', 'kochfeld', 'herdplatte', 'mikrowelle', 'ceranfeld'] },
  { id: 'washer', kind: 'thing', en: ['washing machine', 'washer', 'laundry machine'], de: ['waschmaschine'] },
  { id: 'dryer', kind: 'thing', en: ['dryer', 'tumble dryer'], de: ['trockner', 'wäschetrockner'] },
  { id: 'dishwasher', kind: 'thing', en: ['dishwasher'], de: ['spülmaschine', 'geschirrspüler', 'geschirrspülmaschine'] },
  { id: 'coffee', kind: 'thing', en: ['coffee machine', 'kettle'], de: ['kaffeemaschine', 'wasserkocher'] },
  { id: 'hairdryer', kind: 'thing', en: ['hairdryer', 'hair dryer', 'blow dryer'], de: ['föhn', 'fön', 'haartrockner'] },
  { id: 'window', kind: 'thing', en: ['window', 'windows', 'blinds', 'shutter', 'shutters'], de: ['fenster', 'rollladen', 'rolladen', 'jalousie', 'rollo'] },
  { id: 'elevator', kind: 'thing', en: ['elevator', 'lift'], de: ['aufzug', 'fahrstuhl', 'lift'] },
  { id: 'display', kind: 'thing', en: ['display', 'screen', 'panel'], de: ['display', 'anzeige', 'bildschirm'] },
  { id: 'error', kind: 'thing', en: ['error', 'error code', 'fault', 'warning'], de: ['fehler', 'fehlercode', 'fehlermeldung', 'störung', 'störungscode'] },
  { id: 'part', kind: 'thing', en: ['spare part', 'cartridge', 'seal', 'gasket', 'valve'], de: ['ersatzteil', 'kartusche', 'dichtung', 'ventil'] },
  // ---- cleanliness --------------------------------------------------------------------------------
  { id: 'bed', kind: 'thing', en: ['bed', 'beds', 'mattress'], de: ['bett', 'betten', 'matratze'] },
  { id: 'linen', kind: 'thing', en: ['linen', 'sheets', 'bedding', 'towel', 'towels', 'pillow', 'duvet', 'blanket'], de: ['bettwäsche', 'bettlaken', 'laken', 'handtuch', 'handtücher', 'kissen', 'bettdecke', 'bezug', 'bezüge'] },
  { id: 'floor', kind: 'thing', en: ['floor', 'carpet'], de: ['boden', 'fussboden', 'teppich'] },
  { id: 'trash', kind: 'thing', en: ['trash', 'garbage', 'rubbish', 'bin', 'waste', 'leftovers'], de: ['müll', 'abfall', 'mülleimer', 'essensreste'] },
  { id: 'hair', kind: 'thing', en: ['hair', 'hairs'], de: ['haar', 'haare'] },
  { id: 'stain', kind: 'thing', en: ['stain', 'stains', 'smear'], de: ['fleck', 'flecken', 'schmierer'] },
  { id: 'dust', kind: 'thing', en: ['dust', 'dusty', 'cobweb'], de: ['staub', 'staubig', 'spinnweben'] },
  { id: 'mold', kind: 'thing', en: ['mold', 'mould', 'mildew'], de: ['schimmel', 'schimmlig', 'stockflecken'] },
  { id: 'pests', kind: 'thing', en: ['bug', 'bugs', 'insects', 'cockroach', 'cockroaches', 'bedbugs', 'bed bugs', 'ants', 'mice', 'vermin'], de: ['ungeziefer', 'insekten', 'kakerlake', 'kakerlaken', 'bettwanzen', 'ameisen', 'mäuse', 'schaben', 'silberfische'] },
  // ---- stay ---------------------------------------------------------------------------------------
  { id: 'checkout', kind: 'thing', en: ['checkout', 'check out', 'departure', 'leave', 'leaving'], de: ['checkout', 'auschecken', 'abreise', 'abreisen', 'auszug'] },
  { id: 'checkin', kind: 'thing', en: ['checkin', 'check in', 'arrival', 'arrive', 'arriving'], de: ['checkin', 'einchecken', 'anreise', 'anreisen', 'ankunft'] },
  { id: 'neighbours', kind: 'thing', en: ['neighbors', 'neighbours', 'neighbor', 'neighbour', 'party', 'music', 'construction'], de: ['nachbarn', 'nachbar', 'party', 'musik', 'baustelle'] },
  { id: 'parking', kind: 'thing', en: ['parking', 'garage'], de: ['parkplatz', 'garage', 'tiefgarage', 'stellplatz'] },
  { id: 'luggage', kind: 'thing', en: ['luggage', 'baggage', 'suitcase'], de: ['gepäck', 'koffer'] },
  { id: 'refund', kind: 'thing', en: ['refund', 'money back', 'compensation', 'discount', 'reimbursement', 'reimburse', 'voucher', 'rebate', 'price reduction'], de: ['erstattung', 'rückerstattung', 'geld zurück', 'entschädigung', 'rabatt', 'nachlass', 'preisnachlass', 'minderung', 'mietminderung', 'gutschein', 'gutschrift', 'erstatten', 'kompensation'] },
  // ---- danger -------------------------------------------------------------------------------------
  { id: 'gas', kind: 'thing', en: ['gas'], de: ['gas', 'gasgeruch'] },
  { id: 'smoke', kind: 'thing', en: ['smoke', 'fire', 'burning', 'flames', 'smoke detector', 'smoke alarm', 'alarm'], de: ['rauch', 'feuer', 'es brennt', 'flammen', 'rauchmelder', 'alarm', 'qualm'] },
  // ---- states -------------------------------------------------------------------------------------
  { id: 'drip', kind: 'state', en: ['drip', 'drips', 'dripping', 'dribble', 'trickle'], de: ['tropft', 'tropfen', 'tropfend', 'tröpfelt', 'tröpfeln', 'getropft'] },
  { id: 'leak', kind: 'state', en: ['leak', 'leaks', 'leaking', 'leaky', 'leakage'], de: ['leck', 'undicht', 'rinnt', 'läuft aus', 'ausgelaufen', 'auslaufen'] },
  { id: 'flood', kind: 'state', en: ['flood', 'flooding', 'flooded', 'burst pipe', 'water damage'], de: ['überschwemmung', 'überschwemmt', 'überflutet', 'rohrbruch', 'wasserschaden', 'unter wasser'] },
  { id: 'clogged', kind: 'state', en: ['clogged', 'blocked', 'backed up'], de: ['verstopft', 'verstopfung'] },
  { id: 'hot', kind: 'state', opposite: 'cold', en: ['hot', 'warm', 'heated'], de: ['warm', 'warmes', 'heiss', 'heisses'] },
  { id: 'cold', kind: 'state', opposite: 'hot', en: ['cold', 'freezing', 'icy', 'ice cold', 'chilly'], de: ['kalt', 'kaltes', 'eiskalt', 'eisig', 'frieren', 'friere'] },
  { id: 'lukewarm', kind: 'state', en: ['lukewarm', 'tepid'], de: ['lauwarm', 'handwarm', 'lau'] },
  { id: 'dirty', kind: 'state', opposite: 'clean', en: ['dirty', 'dirt', 'filthy', 'unclean', 'uncleaned', 'grimy', 'messy', 'disgusting', 'nasty', 'sticky', 'greasy'], de: ['schmutzig', 'schmutz', 'dreckig', 'dreck', 'verdreckt', 'unsauber', 'verschmutzt', 'eklig', 'ekelhaft', 'klebrig', 'fettig', 'versifft', 'ungeputzt', 'schmuddelig'] },
  { id: 'clean', kind: 'state', opposite: 'dirty', en: ['clean', 'cleaned', 'cleaning', 'cleanliness', 'tidy', 'spotless', 'hygiene'], de: ['sauber', 'gereinigt', 'geputzt', 'putzen', 'reinigung', 'sauberkeit', 'reinigen', 'hygiene', 'saubergemacht', 'endreinigung'] },
  { id: 'smell', kind: 'state', en: ['smell', 'smells', 'smelly', 'stink', 'stinks', 'odor', 'odour', 'stench', 'musty'], de: ['geruch', 'riecht', 'riechen', 'stinkt', 'stinken', 'gestank', 'muffig'] },
  { id: 'work', kind: 'state', opposite: 'broken', weight: 0.25, en: ['work', 'works', 'working', 'functioning'], de: ['funktioniert', 'funktionieren', 'funktionierte', 'geht', 'klappt'] },
  { id: 'broken', kind: 'state', opposite: 'work', weight: 0.25, en: ['broken', 'defective', 'damaged', 'faulty', 'out of order', 'cracked'], de: ['kaputt', 'defekt', 'beschädigt', 'gebrochen', 'abgebrochen', 'zerbrochen', 'gerissen', 'ausgefallen'] },
  { id: 'open', kind: 'state', opposite: 'close', en: ['open', 'opens', 'opened', 'opening', 'unlock', 'unlocks', 'unlocked'], de: ['öffnen', 'öffnet', 'offen', 'geöffnet', 'aufmachen', 'aufgemacht', 'aufschliessen', 'aufsperren', 'aufgeht', 'aufbekommen', 'aufkriegen', 'entriegeln'] },
  { id: 'close', kind: 'state', opposite: 'open', en: ['close', 'closed', 'closing', 'shut', 'turned off', 'turn off', 'tighten', 'tightened'], de: ['zudrehen', 'zugedreht', 'schliessen', 'geschlossen', 'zumachen', 'zugemacht', 'abdrehen', 'abgedreht', 'festgedreht', 'festdrehen'] },
  { id: 'locked_out', kind: 'state', en: ['locked out', 'cannot get in', 'cant get in', 'cannot get into', 'cant get into', 'cannot enter', 'cant enter'], de: ['ausgesperrt', 'ausgeschlossen', 'komme nicht rein', 'kommen nicht rein', 'komme nicht in', 'kommen nicht in', 'komme nicht hinein', 'kommen nicht hinein'] },
  { id: 'enter', kind: 'state', weight: 0.5, en: ['enter', 'get in', 'come in', 'access', 'entry', 'get inside', 'let in'], de: ['rein', 'hinein', 'herein', 'reinkommen', 'hereinkommen', 'zugang', 'zutritt', 'betreten', 'eintreten', 'reingehen', 'reinlassen'] },
  { id: 'stuck', kind: 'state', en: ['stuck', 'jammed'], de: ['klemmt', 'klemmen', 'verklemmt', 'blockiert'] },
  { id: 'slow', kind: 'state', en: ['slow', 'sluggish', 'lagging', 'weak signal'], de: ['langsam', 'lahm', 'schwaches signal'] },
  { id: 'disconnected', kind: 'state', en: ['disconnects', 'disconnected', 'offline', 'no connection', 'no signal'], de: ['bricht ab', 'abbrüche', 'offline', 'keine verbindung', 'kein signal', 'kein netz'] },
  { id: 'noise', kind: 'state', en: ['noise', 'noisy', 'loud', 'banging'], de: ['lärm', 'laut', 'krach', 'ruhestörung'] },
  { id: 'missing', kind: 'state', en: ['missing', 'lost', 'not there'], de: ['fehlt', 'fehlen', 'fehlte', 'verloren', 'nicht da', 'nicht vorhanden'] },
  { id: 'present', kind: 'state', en: ['at home', 'i am home', 'im home', 'be there', 'be home', 'i am there', 'present'], de: ['zuhause', 'zu hause', 'daheim', 'anwesend', 'vor ort', 'bin da', 'sind da', 'da sein'] },
  { id: 'consent', kind: 'state', en: ['consent', 'consented', 'allowed', 'allow', 'permission', 'may enter', 'can enter', 'agree'], de: ['einverstanden', 'erlaube', 'erlaubt', 'erlaubnis', 'dürfen', 'darf', 'gestattet', 'zustimmung'] },
  { id: 'late', kind: 'state', weight: 0.5, en: ['late', 'later', 'extend', 'extension'], de: ['spät', 'später', 'verlängern', 'verlängerung'] },
  { id: 'early', kind: 'state', weight: 0.5, en: ['early', 'earlier', 'sooner'], de: ['früh', 'früher'] },
  // ---- modifiers ----------------------------------------------------------------------------------
  { id: 'fully', kind: 'modifier', en: ['fully', 'completely', 'all the way', 'tightly', 'properly', 'entirely'], de: ['ganz', 'komplett', 'vollständig', 'fest', 'völlig', 'bis zum anschlag'] },
  { id: 'still', kind: 'modifier', en: ['still', 'anyway', 'nevertheless', 'keeps', 'continues'], de: ['noch', 'immer noch', 'noch immer', 'weiterhin', 'trotzdem', 'nach wie vor', 'dennoch'] },
  { id: 'again', kind: 'modifier', en: ['again', 'once more'], de: ['wieder', 'schon wieder', 'erneut', 'nochmal', 'nochmals'] },
  { id: 'only', kind: 'modifier', en: ['only', 'just'], de: ['nur', 'lediglich', 'bloss'] },
  { id: 'quick', kind: 'modifier', en: ['quickly', 'quick', 'soon', 'shortly'], de: ['schnell', 'kurz', 'rasch'] },
  { id: 'sometimes', kind: 'modifier', en: ['sometimes', 'occasionally', 'intermittent'], de: ['manchmal', 'gelegentlich', 'zeitweise', 'ab und zu'] },
  { id: 'night', kind: 'modifier', en: ['night', 'nights'], de: ['nacht', 'nächte', 'nächten', 'übernachtung'] },
  { id: 'day', kind: 'modifier', en: ['day', 'days'], de: ['tag', 'tage', 'tagen'] },
  { id: 'hour', kind: 'modifier', en: ['hour', 'hours', 'hrs'], de: ['stunde', 'stunden'] },
  { id: 'minute', kind: 'modifier', en: ['minute', 'minutes', 'mins'], de: ['minute', 'minuten'] },
  // ---- answers ------------------------------------------------------------------------------------
  { id: 'yes', kind: 'answer', en: ['yes', 'yeah', 'yep', 'yup', 'correct', 'right', 'exactly', 'sure', 'indeed'], de: ['ja', 'jawohl', 'jep', 'jo', 'genau', 'stimmt', 'richtig', 'korrekt', 'klar', 'doch'] },
  { id: 'no', kind: 'answer', en: ['no', 'nope', 'nah', 'not really'], de: ['nein', 'nö', 'nee', 'nicht wirklich', 'eher nicht', 'leider nicht'] },
  { id: 'none', kind: 'answer', en: ['none', 'nothing', 'no', 'not any', 'zero'], de: ['kein', 'keine', 'keinen', 'keinem', 'keiner', 'keins', 'keinerlei', 'nichts', 'gar nicht', 'überhaupt nicht'] },
  { id: 'all', kind: 'answer', en: ['all', 'every', 'everywhere', 'everything', 'whole', 'entire'], de: ['alle', 'alles', 'überall', 'sämtliche', 'gesamte', 'ganze', 'jede', 'jeder'] },
  { id: 'one', kind: 'answer', en: ['one', 'single', 'only one'], de: ['nur ein', 'nur eine', 'nur einer', 'nur einem', 'einzelne', 'einzige', 'einzigen'] },
  { id: 'several', kind: 'answer', en: ['both', 'several', 'multiple', 'many', 'a few'], de: ['beide', 'mehrere', 'einige', 'viele'] },
  { id: 'ok', kind: 'answer', en: ['ok', 'okay', 'fine', 'good', 'alright'], de: ['ok', 'okay', 'in ordnung', 'passt', 'gut', 'alles gut', 'einwandfrei'] },
  { id: 'unknown', kind: 'answer', en: ['dont know', 'not sure', 'unsure', 'no idea', 'unknown', 'cant tell'], de: ['weiss nicht', 'weiss ich nicht', 'keine ahnung', 'unsicher', 'nicht sicher', 'unbekannt'] },
  // ---- generic ------------------------------------------------------------------------------------
  { id: 'problem', kind: 'generic', en: ['problem', 'problems', 'issue', 'issues', 'trouble', 'complaint'], de: ['problem', 'probleme', 'ärger', 'beschwerde', 'reklamation', 'mangel'] },
  { id: 'help', kind: 'generic', en: ['help', 'assist', 'support'], de: ['hilfe', 'helfen', 'unterstützung'] },
  { id: 'apartment', kind: 'generic', en: ['apartment', 'flat', 'unit', 'room', 'rooms', 'place', 'accommodation'], de: ['wohnung', 'apartment', 'appartement', 'zimmer', 'unterkunft'] },
  { id: 'guest', kind: 'generic', en: ['guest', 'guests'], de: ['gast', 'gäste'] },
]

const KIND_WEIGHT: Record<ConceptKind, number> = { thing: 1, state: 1, modifier: 0.25, answer: 0, generic: 0.25 }

/** Everyday words that the prefix rule would mistake for a lexicon term ("clear" is not "clean"). */
const FALSE_FRIENDS = new Set([
  'clear', 'clearly', 'cleared', 'show', 'shows', 'showed', 'showing', 'shown', 'closet', 'shuttle', 'stainless',
  'entertainment', 'enterprise', 'accessories', 'accessory', 'kaltmiete', 'warmmiete',
])

interface Term {
  concept: string
  words: string[]
  /** 'both' when the same spelling is listed for German and English. */
  language: TextLanguage | 'both'
}

function compileTerms(): Term[] {
  const terms: Term[] = []
  for (const concept of CONCEPTS) {
    const english = new Set(concept.en.map(fold))
    const german = new Set(concept.de.map(fold))
    for (const term of english) terms.push({ concept: concept.id, words: term.split(' '), language: german.has(term) ? 'both' : 'en' })
    for (const term of german) if (!english.has(term)) terms.push({ concept: concept.id, words: term.split(' '), language: 'de' })
  }
  return terms
}

const TERMS = compileTerms()
const WORD_TERMS = TERMS.filter(term => term.words.length === 1)
const PHRASE_TERMS = TERMS.filter(term => term.words.length > 1)
const BY_ID = new Map(CONCEPTS.map(concept => [concept.id, concept]))

/**
 * Short words mean different things in the two languages ("bad" is a bathroom in German, "bin" is "am"),
 * so short terms of the other language are ignored.
 */
function usable(term: Term, language: TextLanguage): boolean {
  if (term.language === 'both' || term.language === language) return true
  const length = term.words.join(' ').length
  return term.language === 'de' ? length >= 5 : length >= 4
}

/**
 * A word matches a lexicon term by the prefix rule. Beyond the shared prefix only an ending may differ
 * (three letters at most), unless the term is the first part of a compound ("Wasser" in "Wasserdruck").
 */
function matchesTerm(word: string, term: string): boolean {
  if (!stemMatch(word, term)) return false
  const shared = commonPrefixLength(word, term)
  if (term.length > word.length) return term.length - shared <= 3
  return shared === term.length || word.length - shared <= 3
}

/** German compounds: "Eingangstür" ends in "tür". The longest tail wins ("Schmutzfleck" is a stain, not a leak). */
function compoundTail(word: string): string | undefined {
  let best: Term | undefined
  for (const term of WORD_TERMS) {
    const tail = term.words[0]
    if (term.language === 'en' || tail.length < 4 || tail.length >= word.length || !word.endsWith(tail)) continue
    const kind = kindOf(term.concept)
    if (kind !== 'thing' && kind !== 'state') continue
    if (best === undefined || tail.length > best.words[0].length) best = term
  }
  return best?.concept
}

function lookupWord(word: string, language: TextLanguage): string[] {
  if (word.length < 2 || FALSE_FRIENDS.has(word)) return []
  // Function words only ever stand for themselves ("nicht" is not "nichts", "noch" is not "nochmal").
  const exactOnly = STOPWORDS.has(word) || NEGATORS.has(word)
  let bestLength = 0
  let exact = false
  let concepts = new Set<string>()
  for (const term of WORD_TERMS) {
    const text = term.words[0]
    if (!usable(term, language) || (exactOnly ? text !== word : !matchesTerm(word, text))) continue
    const isExact = text === word
    const length = commonPrefixLength(word, text)
    if ((isExact && !exact) || (isExact === exact && length > bestLength)) {
      concepts = new Set([term.concept])
      bestLength = length
      exact = isExact
    } else if (isExact === exact && length === bestLength) {
      concepts.add(term.concept)
    }
  }
  if (!exact && language === 'de' && word.length >= 8) {
    const tail = compoundTail(word)
    if (tail !== undefined) concepts.add(tail)
  }
  return [...concepts]
}

const wordCache = new Map<string, string[]>()
const WORD_CACHE_LIMIT = 4000

/** Concepts a single folded word stands for. The most specific term wins ("Wasserhahn" is a tap, not water). */
export function conceptsOfWord(word: string, language: TextLanguage): string[] {
  const cacheKey = `${language}:${word}`
  const cached = wordCache.get(cacheKey)
  if (cached !== undefined) return cached
  const concepts = lookupWord(word, language)
  if (wordCache.size >= WORD_CACHE_LIMIT) wordCache.clear()
  wordCache.set(cacheKey, concepts)
  return concepts
}

export interface PhraseHit {
  concept: string
  /** Index of the first and the last word of the phrase. */
  start: number
  end: number
}

function phraseAt(words: string[], at: number, phrase: string[]): boolean {
  if (at + phrase.length > words.length) return false
  return phrase.every((part, offset) => (part.length < 4 ? words[at + offset] === part : stemMatch(words[at + offset], part)))
}

/** Multi-word terms ("geld zurück", "locked out") found in a list of folded words. */
export function phraseHits(words: string[], language: TextLanguage): PhraseHit[] {
  const hits: PhraseHit[] = []
  const seen = new Set<string>()
  for (const term of PHRASE_TERMS) {
    if (!usable(term, language)) continue
    for (let at = 0; at < words.length; at++) {
      const id = `${term.concept}@${at}`
      if (seen.has(id) || !phraseAt(words, at, term.words)) continue
      seen.add(id)
      hits.push({ concept: term.concept, start: at, end: at + term.words.length - 1 })
    }
  }
  return hits
}

/** Counts words that are spelled exactly like a term of only one of the two languages. Breaks ties in language detection. */
export function languageEvidence(words: string[]): { de: number; en: number } {
  const evidence = { de: 0, en: 0 }
  for (const word of words) {
    if (word.length < 4) continue
    for (const term of WORD_TERMS) {
      if (term.language === 'both' || term.words[0] !== word) continue
      evidence[term.language] += 1
      break
    }
  }
  return evidence
}

export function kindOf(concept: string): ConceptKind {
  return BY_ID.get(concept)?.kind ?? 'generic'
}

export function oppositeOf(concept: string): string | undefined {
  return BY_ID.get(concept)?.opposite
}

/** How much a concept says about the topic of a text, 0..1. */
export function topicWeight(concept: string): number {
  const def = BY_ID.get(concept)
  if (def === undefined) return 0
  return def.weight ?? KIND_WEIGHT[def.kind]
}
