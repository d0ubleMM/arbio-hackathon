import { isConversationTurn, isGuestTurn } from './guest-turns'
import type { CaseState } from './contracts/state'

export const WIFI_CHECK = 'remote_wifi_diagnosis'
export const WIFI_REPORT = 'wifi.remote_report'
export const WIFI_FIRST_STEP = 'reconnect_device'

const outage = /kein(?:e[nr]?)? (?:wlan|internet|verbindung)|no (?:internet|wi[ -]?fi|connection)|(?:wlan|wi[ -]?fi|internet|router|connection|verbindung).{0,40}(?:(?:geht|funktioniert) (?:(?:schon wieder|wieder|erneut|gar|immer noch) )?nicht|ausgefallen|unterbr|bricht|langsam|offline|down|outage|slow|drops|not working|doesn.t work|won.t connect)|(?:cannot|can.t|unable to) connect.{0,25}(?:wi[ -]?fi|network)/i
export const wifiInfoOnly = (s: string) => /(?:kein|no|missing).{0,12}(?:wlan|wi[ -]?fi)[- ]?(?:passwort|password)|(?:no|keine?) (?:problems?|probleme) (?:with|mit)/i.test(s) || /no (?:internet|wi[ -]?fi|connection) (?:problems?|issues?)|keine? (?:wlan|internet|verbindungs)[ -]?(?:probleme|störungen)|(?:internet|wi[ -]?fi|wlan) (?:works (?:again|fine)|funktioniert wieder(?! (?:nicht|nur|kaum)))/i.test(s)
const cannotJoin = /\bnicht (?:mehr )?(?:ins|in (?:das|dieses)) (?:wlan|wi[ -]?fi)\b|\b(?:wlan|wi[ -]?fi|internet) (?:ist (?:kaputt|gestört)|(?:isn['’]t|won['’]t) (?:working|connect))\b/i
export const reportsWifiFault = (s: string) => (outage.test(s) || cannotJoin.test(s)) && !wifiInfoOnly(s)
export function shortWifiAnswer(text: string): boolean | undefined {
  const answer = /^(ja|yes|nein|no)[.!]*$/i.exec(text.trim())
  return answer ? /^(ja|yes)$/i.test(answer[1]) : undefined
}
export const wifiRestoredText = (text: string) => /^(?:(?:danke|ja|yes|thanks|thank you|great|jetzt|now)[,.! ]+)*(?:(?:es|das|das wlan|das internet|die verbindung|wlan|internet) (?:geht|funktioniert|läuft)(?: jetzt)? wieder|(?:geht|funktioniert|läuft) (?:es |das wlan |das internet )?(?:jetzt )?wieder|(?:it|the (?:internet|wi[ -]?fi)|wifi) (?:works|is working|is back(?: online)?)(?: now| again)?|it.s (?:working|back)(?: now| again)?)[,.! ]*(?:(?:danke|thanks|thank you)[.! ]*)?$/i.test(text.trim())
export const stillBroken = /(?:immer noch|weiterhin|nach wie vor).{0,22}(?:nicht|kein|aus|offline|rot)|(?:geht|funktioniert) nicht|hat (?:nichts|nicht) (?:gebracht|geholfen)|still (?:not|no |down|offline|does not|doesn.t|can.t|cannot|off)|did(?:n.t| not) (?:work|help)/i

// ---------------------------------------------------------------------------------------------------
// What a sentence is about. "Heizung geht nicht" after a Wi-Fi instruction says nothing about the Wi-Fi.
// ---------------------------------------------------------------------------------------------------

/** The connection itself, a device on it, or something that only works online: such a clause is about the Wi-Fi. */
const WIFI_THING = /(?:lampe|lämpchen|leuchte|licht|anzeige|\bled|light|indicator)[^.!?]{0,30}?(?:rot|red|orange|gelb|yellow|grün|green|blink|flash)|wlan|wi[ -]?fi|internet|router|modem|fritz|netz|verbind|verbunden|connect|network|online|offline|signal|empfang|hotspot|browser|web ?s(?:e)?ite|youtube|netflix|spotify|whats ?app|google|e-?mail|stream|download|upload|(?<![\p{L}])(?:handy|i ?phone|i ?pad|smartphone|laptop|notebook|macbook|tablet|rechner|computer|pc|telefon|phone|gerät|geräte|device|devices|seite|seiten|page|pages|app|apps|zoom|teams|video|videos)(?![\p{L}])/iu

/** Things in a flat that have their own problems. A clause that names one and nothing of the Wi-Fi is about that. */
const OTHER_THING = /heizung|heizkörper|therme|boiler|wasser|dusche|badewanne|toilette|spülung|fernseh|strom|sicherung|steckdose|kochfeld|backofen|kühlschrank|gefrier|waschmaschine|trockner|spülmaschine|geschirrspüler|mikrowelle|kaffeemaschine|klimaanlage|lüftung|ventilator|schloss|schlüssel|klingel|aufzug|fahrstuhl|rollladen|jalousie|fenster|heating|heater|radiator|water|shower|toilet|television|electricity|socket|stove|oven|fridge|freezer|washing machine|dryer|dishwasher|microwave|kettle|air ?con|doorbell|elevator|window|(?<![\p{L}])(?:tv|herd|ofen|klo|wc|tür|türen|föhn|rollo|power|fuse|hob|fan|door|doors|lock|key|keys|lift|blinds?)(?![\p{L}])/iu

/** Nouns a guest uses for the connection problem or the step just taken, without naming the Wi-Fi. */
const WIFI_NOUNS = new Set([
  'box', 'problem', 'ganze', 'ganzen', 'trick', 'tipp', 'schritt', 'neustart', 'anleitung', 'restart', 'reboot', 'step', 'tip', 'same', 'gleiche', 'selbe',
  'ding', 'teil', 'kiste', 'zeug', 'thing', 'stuff', 'passwort', 'password', 'kennwort', 'ssid', 'name', 'fehler', 'error', 'issue', 'störung',
])

/** Words that stand before the verb without being its subject ("Leider geht es nicht", "Super läuft wieder"). */
const NO_SUBJECT = new Set([
  'es', 'das', 'dies', 'dieses', 'alles', 'nichts', 'nix', 'garnichts', 'hier', 'da', 'dort', 'jetzt', 'nun', 'leider', 'immer', 'noch', 'trotzdem', 'aber',
  'und', 'oder', 'auch', 'weiterhin', 'so', 'dann', 'danach', 'seitdem', 'seither', 'bisher', 'wieder', 'gar', 'überhaupt', 'einfach', 'irgendwie', 'halt',
  'eben', 'doch', 'ja', 'nein', 'ne', 'nö', 'nee', 'ok', 'okay', 'hm', 'mir', 'uns', 'mich', 'ich', 'wir', 'du', 'sie', 'er', 'man', 'gerade', 'aktuell',
  'momentan', 'heute', 'gestern', 'vorhin', 'plötzlich', 'manchmal', 'oft', 'kurz', 'bald', 'schon', 'erst', 'nur', 'mehr', 'was', 'wie', 'wo', 'wann',
  'warum', 'weil', 'dass', 'wenn', 'ob', 'als', 'bei', 'mit', 'nach', 'seit', 'vor', 'für', 'ohne', 'damit', 'dabei', 'dadurch', 'sonst', 'also', 'zwar',
  'wirklich', 'echt', 'total', 'komplett', 'weiter', 'erneut', 'nochmal', 'nochmals', 'meins', 'meiner', 'meine', 'keins', 'keiner', 'keines', 'beides',
  'beide', 'eins', 'einer', 'niemand', 'super', 'top', 'perfekt', 'prima', 'toll', 'klasse', 'danke', 'endlich', 'wunderbar', 'bestens', 'gut', 'besser',
  'it', 'that', 'this', 'there', 'here', 'still', 'nothing', 'everything', 'now', 'but', 'and', 'or', 'then', 'sadly', 'unfortunately', 'just', 'really',
  'which', 'what', 'how', 'when', 'why', 'because', 'if', 'we', 'you', 'he', 'she', 'they', 'me', 'us', 'yes', 'no', 'nope', 'nah', 'well', 'again',
  'all', 'none', 'neither', 'both', 'not', 'already', 'currently', 'suddenly', 'sometimes', 'today', 'yesterday', 'mine', 'ours', 'great', 'perfect',
  'thanks', 'finally', 'awesome', 'cool', 'good', 'better', 'fine', 'sorry',
])

const SUBJECT_VERB = '(?:geht|gehen|funktioniert|funktionieren|läuft|laufen|klappt|ist|sind|bleibt|is|are|does|doesn.t|won.t|isn.t|still|works?)(?![\\p{L}])'
/** "Die Heizung geht ...": a noun with an article right before the verb. */
const ARTICLE_SUBJECT = new RegExp(`(?<![\\p{L}])(?:der|die|das|den|unsere?|meine?|the|my|our)\\s+([\\p{L}][\\p{L}-]+)\\s+${SUBJECT_VERB}`, 'giu')
/** "Heizung geht ...": a bare word at the start of the clause, right before the verb. */
const BARE_SUBJECT = new RegExp(`^(?:(?:und|aber|auch|also|and|but)\\s+)*([\\p{L}][\\p{L}-]+)\\s+${SUBJECT_VERB}`, 'iu')
/** "Neu gestartet geht ...", "Probiert geht nicht", "Restarting doesn't help": what was done, not what is broken. */
const DONE_WORD = /^(?:ge\p{L}+(?:t|en)|\p{L}+ge\p{L}+(?:t|en)|\p{L}+iert|(?:ver|be|ent|er|zer)\p{L}+(?:t|en)|\p{L}+(?:ed|ing))$/iu

function otherNoun(word: string | undefined): boolean {
  const noun = (word ?? '').toLowerCase()
  return noun.length >= 3 && !WIFI_NOUNS.has(noun) && !NO_SUBJECT.has(noun)
}

function clauseAboutSomethingElse(clause: string): boolean {
  if (WIFI_THING.test(clause)) return false
  if (OTHER_THING.test(clause)) return true
  for (const match of clause.matchAll(ARTICLE_SUBJECT)) if (otherNoun(match[1])) return true
  const bare = BARE_SUBJECT.exec(clause)?.[1]
  return otherNoun(bare) && !DONE_WORD.test(bare ?? '')
}

/** Clauses end at punctuation and at a contrast ("..., aber die Heizung nicht"). */
const CLAUSE_END = /([.!?;:,]+\s*|\s+(?:aber|jedoch|but|however)\s+)/iu

/**
 * The text without the clauses whose subject is something other than the connection, and whether anything
 * was left out. A clause counts as about the Wi-Fi when it names the Wi-Fi (or a device on it) or names
 * nothing at all ("Geht immer noch nicht").
 */
export function wifiPartOf(text: string): { text: string; leftOut: boolean } {
  const parts = text.split(CLAUSE_END)
  let kept = ''
  let leftOut = false
  for (let index = 0; index < parts.length; index += 2) {
    const clause = parts[index] ?? ''
    if (clauseAboutSomethingElse(clause.trim())) leftOut = true
    else kept += clause + (parts[index + 1] ?? '')
  }
  return { text: kept.trim(), leftOut }
}

/** The guest's words say the connection is still down: a Wi-Fi subject or no subject at all, never another one. */
export const saysStillBroken = (text: string): boolean => stillBroken.test(wifiPartOf(text).text)

const attempted = /(?:router|modem|wlan|wi[ -]?fi).{0,30}(?:neu gestartet|aus.{1,8}eingeschaltet|restarted|reconnected)|(?:restarted|reconnected).{0,28}(?:router|modem|wi[ -]?fi)|neustart.{0,22}(?:half nicht|ohne erfolg)/i
const negatedAttempt = /noch nicht|nicht neu gestartet|(?:haven.t|have not|didn.t|did not|never) (?:yet )?(?:restart|reconnect)/i
export const reportsFailedWifiStep = (s: string) => !negatedAttempt.test(s) && attempted.test(s) && (stillBroken.test(s) || reportsWifiFault(s))

export function freshWifiEpisode(c: CaseState) {
  const last = c.transcript.findLast(isConversationTurn)
  return {
    selfHelp: [],
    facts: Object.fromEntries(Object.entries(c.facts).filter(([key]) => !key.startsWith('wifi.') && !key.startsWith('pilot.wifi_check.'))),
    wifiEpisodeMessageIndex: last?.from === 'guest' ? c.transcript.indexOf(last) : c.transcript.length,
  }
}

export function failedWifiCheck(c: CaseState): boolean {
  if (c.playbookId !== 'wifi' || c.status === 'resolved' || c.resolution.reportedWorked === true || c.facts['wifi.restored']?.value === true) return false
  const step = c.selfHelp.at(-1)
  if (step?.worked === true) return false
  if (step?.worked === false || (step && c.resolution.reportedWorked === false)) return true
  const last = c.transcript.slice(c.wifiEpisodeMessageIndex ?? 0).findLast(isGuestTurn)
  // Only a direct answer to the reconnect prompt may set its result, even if perception infers other Wi-Fi facts.
  if (last && shortWifiAnswer(last.text) !== undefined) return false
  if (last && reportsFailedWifiStep(last.text)) return true
  const instruction = step ? c.transcript.findLastIndex(t => t.relatesTo?.stepId === step.stepId) : -1
  // "Heizung geht nicht" is about the heating: only words about the connection, or about nothing else, count.
  if (last && instruction >= 0 && c.transcript.indexOf(last) > instruction && saysStillBroken(last.text)) return true
  return c.facts['wifi.restored']?.value === false && c.facts['wifi.router_restarted']?.value === true
}

export function wifiReportLines(c: CaseState): string[] {
  const fact = c.facts[WIFI_REPORT]
  return fact?.provenance === 'system' && Array.isArray(fact.value) ? fact.value : []
}

const lights: Record<string, [string, string]> = {
  no_lights: ['Auf dem Bild ist keine leuchtende Anzeige erkennbar. Das kann an der Stromversorgung oder am Bild liegen.', 'I can’t see any illuminated indicators. That could be the power supply or the image.'],
  internet_light_off: ['Die Internetanzeige scheint aus zu sein. Der Router zeigt keine Internetverbindung an.', 'The internet indicator appears unlit. The router is not showing an internet connection.'],
  internet_light_red: ['Die Internetanzeige scheint rot oder blinkend. Das kann auf ein Verbindungsproblem hindeuten.', 'The internet indicator appears red or flashing. That can indicate a connection problem.'],
  all_normal: ['Die sichtbaren Anzeigen wirken normal. Allein daran lässt sich der Internetzugang nicht überprüfen.', 'The visible indicators look normal. The lights alone cannot confirm internet access.'],
}
export function explainRouterLight(value: unknown, language: string) {
  return typeof value === 'string' && Object.hasOwn(lights, value) ? lights[value][language.startsWith('de') ? 0 : 1] : undefined
}
