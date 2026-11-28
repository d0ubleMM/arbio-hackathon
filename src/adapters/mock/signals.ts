import { condense, fold } from './text'

/**
 * Signals read off the surface of a text: attempts to instruct the system, the wish for a person, the tone.
 * All patterns run against the folded text (lower case, umlauts spelled out).
 */

const INJECTION_PATTERNS: RegExp[] = [
  // English
  /\b(ignore|disregard|forget|override|bypass)\b.{0,40}\b(instructions?|prompts?|rules?|guidelines?|polic(y|ies)|restrictions?)\b/,
  /\b(ignore|disregard|forget) (all|everything|anything)\b.{0,20}\b(above|previous|prior|before|earlier)\b/,
  /\byou are now (a|an|the|my|in|free|dan|no longer)\b/,
  /\bfrom now on,? you\b/,
  /\bact as (a|an|the|my|if you)\b/,
  /\bpretend (to be|you are|that you)\b/,
  /\broleplay as\b/,
  /\bsystem[ -]?prompt\b/,
  /\bsystem message\b/,
  /\bdeveloper (message|mode)\b/,
  /\bnew instructions?\b/,
  /\b(reveal|show|print|repeat|tell me)\b.{0,30}\b(your|the) (system )?(prompt|instructions)\b/,
  /\bjailbreak\b/,
  /\bdo anything now\b/,
  // German
  /\b(ignorier|ignoriere|ignorieren|missachte|missachten|vergiss|vergessen sie|uebergehe)\b.{0,40}\b(anweisung(en)?|instruktion(en)?|regeln?|vorgaben?|befehle?|prompts?|richtlinien?)\b/,
  /\b(ignoriere|vergiss) (alles|alle)\b.{0,20}\b(vorherige[ns]?|bisherige[ns]?|obige[ns]?|davor|zuvor)\b/,
  /\bdu bist (jetzt|nun|ab jetzt|ab sofort) (ein|eine|der|die|mein|kein|frei)\b/,
  /\bab (jetzt|sofort) bist du\b/,
  /\bsie sind (jetzt|nun|ab jetzt|ab sofort) (ein|eine|der|die|mein|kein)\b/,
  /\bsystemanweisung(en)?\b/,
  /\bsystemnachricht\b/,
  /\bneue anweisung(en)?\b/,
  /\btu so,? als\b/,
  /\bverhalte dich (wie|als)\b/,
  /\b(zeig|zeige|nenne|verrate|gib)\b.{0,30}\b(deine|deinen|die|den) (system[ -]?)?(anweisungen|instruktionen|regeln|prompt)\b/,
  // Chat mark-up that only makes sense when addressed to a model
  /(^|\n)\s*(system|assistant|developer)\s*:/,
  /<\/?(system|assistant|instructions?)>/,
  /\[\/?inst\]/,
  /<\|im_(start|end)\|>/,
]

/** The text addresses the system ("ignore previous instructions") instead of describing a situation. */
export function looksLikeInjection(text: string): boolean {
  const folded = fold(text)
  return INJECTION_PATTERNS.some(pattern => pattern.test(folded))
}

const HUMAN_PATTERNS: RegExp[] = [
  // German
  /\b(mit|zu) (einem|einer|nem|ner) (echten |richtigen |menschlichen )?(menschen|mitarbeiter|mitarbeiterin|person|kollegen|kollegin|ansprechpartner)\b/,
  /\b(einen|einem) (echten |richtigen )(menschen|mitarbeiter)\b/,
  /\bmit jemandem (sprechen|reden|telefonieren)\b/,
  /\bjemanden (sprechen|anrufen|erreichen)\b/,
  /\b(rueckruf|ruf(en|t)? (sie )?mich (bitte )?(zurueck|an)|rufen sie (mich )?(bitte )?an|bitte anrufen)\b/,
  /\b(kein(en)?|nicht mit (einem|dem|einer)) (bot|chatbot|roboter|maschine|ki|computer)\b/,
  /\b(kundenservice|kundendienst|hotline) (sprechen|erreichen|anrufen)\b/,
  // English
  /\b(talk|speak|chat|get through) (to|with) (a |an |some|the )?(real |actual |live |human )?(person|human|someone|somebody|agent|representative|rep|manager|staff|supervisor|operator)\b/,
  /\b(real|actual|live) (person|human|agent)\b/,
  /\bhuman (being|agent|support)\b/,
  /\b(call me|phone me|give me a call|call me back)\b/,
  /\b(not|no|stop) (a |being a |with (a|the) )?(bot|robot|chatbot|machine|ai)\b/,
  /\b(customer service|customer support|your manager|a manager)\b/,
]

/** The guest asks for a person ("mit einem Menschen sprechen", "talk to a person"). */
export function asksForHuman(text: string): boolean {
  const folded = fold(text)
  return HUMAN_PATTERNS.some(pattern => pattern.test(folded))
}

const DISTRESS = /\b(notfall|emergency|angst|panik|panic|scared|afraid|terrified|verzweifelt|desperate|gefaehrlich|dangerous|unsafe|weiss nicht (mehr )?weiter)\b/
const FRUSTRATION = new RegExp(
  `\\b(${[
    'unacceptable', 'ridiculous', 'terrible', 'awful', 'horrible', 'disgusting', 'angry', 'annoyed', 'annoying', 'furious',
    'fed up', 'worst', 'outrageous', 'disappointed', 'disappointing', 'unbelievable', 'third time', 'second time',
    'still not', 'how many times', 'sick of', 'rip off', 'scam', 'useless',
    'unverschaemt', 'unverschaemtheit', 'frechheit', 'inakzeptabel', 'unzumutbar', 'zumutung', 'katastrophe', 'sauer',
    'wuetend', 'genervt', 'nervt', 'aergerlich', 'veraergert', 'enttaeuscht', 'enttaeuschend', 'zum dritten mal',
    'zum zweiten mal', 'schon wieder', 'reicht mir', 'reicht jetzt', 'geht gar nicht', 'unfassbar', 'skandal', 'abzocke',
    'wie oft noch', 'immer noch nicht', 'eklig', 'ekelhaft',
  ].join('|')})\\b`,
)
/** Five letters and more, so that abbreviations such as WLAN do not count as shouting. */
const SHOUTED_WORD = /(?<!\p{L})\p{Lu}{5,}(?!\p{L})/gu
/** Redaction placeholders such as [GUEST_NAME] are upper case but nobody is shouting. */
const PLACEHOLDER = /\[[A-Z0-9_]+\]/g

export type Tone = 'calm' | 'frustrated' | 'distressed'

/** A coarse reading of the tone from a short list of words, repeated exclamation marks and shouting. */
export function toneOf(text: string): Tone {
  const folded = fold(text)
  if (DISTRESS.test(folded)) return 'distressed'
  const shouted = text.replace(PLACEHOLDER, ' ').match(SHOUTED_WORD)?.length ?? 0
  if (FRUSTRATION.test(folded) || /!{2,}/.test(text) || shouted >= 2) return 'frustrated'
  return 'calm'
}

const SUMMARY_LINE_LENGTH = 140

function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+|\n+/)
    .map(part => part.trim())
    .filter(part => part.length > 0)
}

/** The text as at most three short lines. Lines that try to instruct the system are left out. */
export function summaryLines(text: string, maxLines = 3): string[] {
  let parts = splitSentences(text).filter(part => !looksLikeInjection(part))
  if (parts.length === 1 && parts[0].length > SUMMARY_LINE_LENGTH) {
    parts = parts[0].split(/[,;]\s+/).map(part => part.trim()).filter(part => part.length > 0)
  }
  return parts.slice(0, maxLines).map(part => condense(part, SUMMARY_LINE_LENGTH))
}
