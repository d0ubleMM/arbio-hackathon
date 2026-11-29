import type { CaseState, TranscriptEntry } from '@core/contracts'
import { wifiPartOf } from '../wifi'

/**
 * What a guest's reply says about the Wi-Fi after a step, in everyday wording ("Klappt leider nicht",
 * "bringt nix", "Jetzt geht es wieder, danke dir!").
 *
 * The classified facts come first (wifi.restored from perception, see reactions/react.ts) and the result of
 * the step is what everything else reads (menu, reconciler, guest page). This reading of the text is the
 * fallback for a reply no model has classified, and it is deliberately narrow in one respect: a sentence
 * whose subject is something else ("Die Heizung geht nicht") says nothing about the Wi-Fi.
 */

export type WifiReply = 'restored' | 'failed'

const FAILED = new RegExp(
  [
    // German
    '(?:geht|gehen|läuft|funktioniert|klappt|funzt|lädt|verbindet|tut(?: sich)?|hilft|ändert)\\b[^.!?]{0,30}?\\b(?:nicht|nichts|nix|kein(?:e[nrs]?)?)\\b',
    'bringt (?:leider |auch |alles |das |gar |überhaupt )*(?:nix|nichts)\\b',
    'hat (?:leider |auch |gar |überhaupt )*(?:nix|nichts|nicht) (?:gebracht|geholfen|geändert|genützt)',
    '(?:immer noch|weiterhin|nach wie vor|trotzdem)\\b[^.!?]{0,24}?\\b(?:nicht|nichts|nix|kein(?:e[nrs]?)?|aus|offline|tot|weg|rot)\\b',
    'ohne erfolg',
    'kein(?:e)? (?:änderung|verbesserung|unterschied|besserung)',
    // English
    'still (?:not|no\\b|down|offline|nothing|dead|broken|the same|doesn.t|does not|can.t|cannot|won.t)',
    '(?:does(?:n.t| not)|did(?:n.t| not)|won.t|will not|isn.t|is not|not) (?:work|help|load|connect|change)',
    'no (?:luck|change|difference|improvement)',
  ].join('|'),
  'iu',
)

/** Short complete recovery reports. Longer messages, including a second request after a
 * working connection, are assessed as a whole by perception before they can close the case. */
const RESTORED_AGAIN = new RegExp(
  '^(?:(?:ja|yes|danke|thanks|super|top|endlich|jetzt|nun|alles gut|great|now)[ ,.!]+)*' +
  '(?:' + [
    '(?:(?:das wlan|das internet|die verbindung|wlan|internet|es|alles) )?(?:geht|gehen|läuft|funktioniert|klappt|funzt|lädt) (?:es |alles )?(?:(?:jetzt|nun|endlich|inzwischen) )?wieder',
    '(?:(?:(?:das )?(?:wlan|internet)|die verbindung|es) ist )?wieder (?:da|online|verbunden|im netz)',
    '(?:(?:es|das) )?hat (?:jetzt |nun |endlich |super |prima )*(?:geklappt|funktioniert|geholfen)',
    '(?:(?:the (?:internet|wi[ -]?fi)|wi[ -]?fi|it) )?(?:works?|is working|loads?|is connected) (?:again|now)',
    '(?:(?:it.s|it is|we.re|we are|i.m|i am) (?:working|back(?: up and running)?|online|connected)|back online)',
    'that (?:worked|helped|did it|fixed it|did the trick)',
  ].join('|') + ')' +
  '(?: (?:now|again|prima|super|gut|bestens))*[,.! ]*(?:(?:(?:vielen dank|danke(?: dir| euch| schön)?)(?: für die (?:schnelle )?hilfe)?|merci|thanks|thank you)[,.! ]*)?$',
  'iu',
)

/** A longer reply may mention recovery alongside another request. Let perception read
 * that reply before recording the leading no as the result of the Wi-Fi step. */
const MENTIONS_RECOVERY = new RegExp([
  '(?:geht|gehen|läuft|funktioniert|klappt|funzt|lädt)\\b[^.!?]{0,24}\\bwieder\\b',
  '\\bwieder\\b[^.!?]{0,12}\\b(?:da|online|verbunden|drin|im netz)\\b',
  '\\bhat (?:jetzt |nun |endlich |super |prima )*(?:geklappt|funktioniert|geholfen)\\b',
  '(?:works?|working|loads?|connected)\\b[^.!?]{0,24}\\b(?:again|now)\\b',
  '(?:it.s|it is|is|are|we.re|we are|i.m|i am) (?:working|back|online|connected)\\b',
  '\\b(?:back online|that (?:worked|helped|did it|fixed it|did the trick))\\b',
].join('|'), 'iu')

/** A bare "Geht", "Läuft, danke": the whole reply is that it works. */
const RESTORED_BARE =
  /^(?:ja[,.! ]+|super[,.! ]+|top[,.! ]+|perfekt[,.! ]+|danke[,.! ]+|jetzt |nun |endlich )*(?:es |das |alles )?(?:geht|läuft|funktioniert|klappt)(?:\s(?:es|das|alles))?(?:\s(?:jetzt|nun|endlich|super|prima))*[,.! ]*(?:(?:vielen dank|danke(?: dir| euch| schön)?|merci|top|super)[,.! ]*)*$/iu

/**
 * A reply that opens with a no-word ("Nö", "Nein, ...", "No, ..."). The no answers the question that was
 * asked ("Geht es immer noch nicht?" "Ne, jetzt geht es wieder"), so what follows decides. "No problem" is
 * no no, and neither is "Ne Sekunde" (eine Sekunde).
 */
const LEADING_NO = /^(?:leider nein|leider nicht|nö|nee|ne(?! (?:sekunde|minute|frage|weile|idee|ahnung))|nein|negativ|nope|nah|no(?! (?:problem|worries|issue)))(?![\p{L}\p{N}])[\s,.;:!-]*/iu
const NO_PROBLEM = /^no (?:problem|worries|issue)s?(?![\p{L}])[\s,.;:!-]*/iu

const NEGATED = /\b(?:nicht|nichts|nix|kein(?:e[nrs]?)?|leider|aber|nur|kaum|immer noch|trotzdem|not|no|never|still|but|only|barely|hardly)\b|n['’]t\b/iu

/** A question is not a report ("Geht es wieder?", "Soll ich den Router neu starten?"). */
const QUESTION = /\?\s*$/

export function wifiReply(text: string): WifiReply | undefined {
  const whole = text.trim()
  if (whole === '' || QUESTION.test(whole)) return undefined
  // What the guest says about other things (the heating, the shower) is left out before anything is read.
  const { text: said, leftOut } = wifiPartOf(whole)
  if (said === '') return undefined
  const no = LEADING_NO.exec(said)
  if (no !== null) {
    const rest = said.slice(no[0].length)
    if (FAILED.test(rest)) return 'failed'
    if (RESTORED_AGAIN.test(rest)) return !leftOut && !NEGATED.test(rest) ? 'restored' : undefined
    // "Nein, geht": the no and the bare "it works" contradict each other. "Nein." before a sentence about
    // something else answers we do not know what. Both are left to the classified facts.
    if (RESTORED_BARE.test(rest) || MENTIONS_RECOVERY.test(rest) || (leftOut && rest === '')) return undefined
    return 'failed'
  }
  const plain = said.replace(NO_PROBLEM, '')
  if (FAILED.test(plain)) return 'failed'
  if ((RESTORED_AGAIN.test(plain) || RESTORED_BARE.test(plain)) && !leftOut && !NEGATED.test(plain)) return 'restored'
  return undefined
}

/** The guest asks about doing something themselves, such as restarting the router. */
const ASKS_FOR_STEP =
  /(?:router|fritz ?box|modem|\bbox\b)[^.!?]{0,40}?(?:neu ?start|neustart|restart|reboot|aus(?:schalten|stecken|machen)|stecker|strom)|\bneu ?starten\b|\bneustart\b|\brestart\b|\breboot\b|kann ich (?:selbst |selber |noch |irgend)*(?:et)?was (?:tun|machen|probieren|versuchen)|soll ich\b|should i\b|can i (?:do|try)|anything (?:else )?i can|richtige[ns]? (?:wlan|netz|netzwerk)|which (?:network|wi-?fi)|welche[ms]? (?:wlan|netz|netzwerk)/iu

export function asksForOwnStep(text: string): boolean {
  return ASKS_FOR_STEP.test(text)
}

/** The agent's or a colleague's last turn before the given guest message, leaving out notes that ask nothing. */
export function promptBefore(c: CaseState, messageId: string, skip: (turn: TranscriptEntry) => boolean): TranscriptEntry | undefined {
  const index = c.transcript.findIndex(turn => turn.id === messageId)
  const earlier = index < 0 ? c.transcript : c.transcript.slice(0, index)
  return earlier.findLast(turn => turn.from !== 'guest' && !skip(turn))
}
