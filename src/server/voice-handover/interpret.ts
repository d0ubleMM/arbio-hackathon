import type { RedactedText } from '../../core/contracts/security'

export type CallTaskKind = 'maintenance' | 'cleaning' | 'local_team' | 'guest_update'
export type StaffTurnInterpretation =
  | { kind: 'task'; task: CallTaskKind }
  | { kind: 'clarify'; reason: 'team' | 'scope' | 'policy' }
  | { kind: 'none' }

const reported = /\b(?:said|says|asked|told me|quoted|the example|for example|hat gesagt|hat geschrieben|meinte|sagte|sagt|zitat|zum beispiel)\b/
const conditional = /\b(?:if|unless|suppose|assuming|whether|hypothetically|falls|wenn|sofern|ob|angenommen|hypothetisch)\b/
const negation = /\b(?:not|never|no|without|(?:don|doesn|didn|isn|wasn|won|can|shouldn|wouldn)'?t|nicht|nie|kein(?:e[rmns]?)?|ohne)\b/
const reportedOrQuoted = (text: string) => reported.test(text) || /["„“”«»]/.test(text) || /(?:^|\s)'[^']+'(?:\s|[.!?,]|$)/.test(text)
const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim()

const directRequest = [
  /\b(?:i (?:want|need|would like) to|i'd like to|(?:can|may|could) i|let me) (?:please )?(?:speak|talk|chat) (?:directly )?(?:to|with) (?:a |an |the |your )?(?:real |live |human )?(?:person|human|agent|representative|employee|manager|supervisor)\b/,
  /\b(?:(?:i (?:want|need|demand)|get me|put me (?:through )?to|connect me (?:to|with)|transfer me to) (?:a |an |the |your )?(?:real |live |human )?(?:person|human|agent|representative|employee|manager|supervisor))\b/,
  /^(?:a |an )?(?:real |live )?(?:human|agent|human agent|human being|person)(?: now)?(?: please)?[!?. ]*$/,
  /\b(?:ich (?:will|möchte|moechte)|(?:kann|darf|könnte) ich) (?:bitte |jetzt |sofort )*(?:mit (?:einem |einer |dem |der |jemandem )?(?:echten |echter )?(?:menschen|person|mitarbeiter(?:in)?|mitarbeitenden|vorgesetzten|team) (?:reden|sprechen|verbunden werden)|mit jemandem (?:vom team |aus dem team )?(?:sprechen|reden))\b/,
  /\b(?:ich (?:will|möchte|moechte|brauche|verlange)|(?:verbind|verbinde|verbinden sie|verbinden) (?:sie )?mich mit) (?:jetzt |sofort )?(?:mit )?(?:eine[mnr]? |der |dem |den )?(?:echten |echte )?(?:menschen|mitarbeiter(?:in)?|person|vorgesetzten)\b/,
  /^(?:bitte )?(?:einen (?:echten )?menschen|eine echte person|einen mitarbeiter|eine mitarbeiterin)(?: bitte)?[!?. ]*$/,
]

const severeUpset = [
  /\bi(?:'m| am| feel) (?:(?:really|absolutely|completely|so) )?(?:furious|livid|enraged|terrified|scared for my safety)\b/,
  /\bi(?:'m| am) (?:extremely|absolutely|incredibly) (?:upset|angry)\b/,
  /\b(?:this|that)(?: is|'s) (?:absolutely|completely|totally|utterly) unacceptable\b/,
  /\bich (?:bin|werde) (?:(?:wirklich|total|richtig|absolut|so|extrem) )?(?:stinksauer|außer mir|ausser mir|rasend|wütend|wuetend)\b/,
  /\bich bin (?:richtig|extrem|total) sauer\b/,
  /\b(?:ich raste (?:gleich|jetzt) aus|das ist (?:absolut|völlig|voellig|komplett) (?:inakzeptabel|untragbar|unzumutbar))\b/,
]

export function classifyGuestTurn(text: RedactedText): 'human_requested' | 'severe_upset' | null {
  const input = normalize(text)
  if (reportedOrQuoted(input) || conditional.test(input)) return null
  const clauses = input.split(/[.!?;,]+|\b(?:aber|but)\b|\band (?=i\b)|\bund (?=ich\b)/).map(s => s.trim()).filter(Boolean)
  // Honour a withdrawal even if the speaker requested someone earlier in this turn.
  if (/\b(?:never mind|cancel that|forget it|doch nicht|vergiss (?:das|es)|hat sich erledigt)\b/.test(input)) return null
  const asserted = clauses.filter(clause => !negation.test(clause))
  if (asserted.some(clause => directRequest.some(pattern => pattern.test(clause)))) return 'human_requested'
  if (asserted.some(clause => severeUpset.some(pattern => pattern.test(clause)))) return 'severe_upset'
  return null
}

const teams: ReadonlyArray<readonly [CallTaskKind, RegExp]> = [
  ['maintenance', /\b(?:maintenance(?: team)?|plumber|technician|repair team|handwerker(?:in)?|haustechnik|hausmeister(?:in)?|techniker(?:in)?|klempner(?:in)?|installateur(?:in)?)\b/],
  ['cleaning', /\b(?:cleaner(?:s)?|cleaning(?: team| crew| service)?|housekeeping|reinigung(?:skraft|skräfte|steam|sdienst)?|putzteam)\b/],
  ['local_team', /\b(?:local (?:ops|team|operations)|on[- ]site team|team vor ort|lokal(?:e|en|es) team)\b/],
  ['guest_update', /\b(?:the guest|our guest|den gast|dem gast|die gäste|den gästen|der gastfamilie)\b/],
]

const privateOrFinancial = /\b(?:refund\w*|reimburs\w*|money|pay(?:ment)?|compensat\w*|voucher|discount|credit|bank|access|entry|enter|unlock|code|pin|password|key|keys|zahlung|zahlen|betrag|erstatte\w*|erstattung|rückerstatte?\w*|rueckerstatte?\w*|rückerstattung|rueckerstattung|geld|gutschein|entschädig\w*|rabatt|türcode|türpin|türöffn\w*|zugang\w*|zutritt\w*|schlüssel|schluessel|passwort|eur|usd|gbp|euros?|dollars?)\b|[€$£]|\[(?:secret|code|pin|token|iban|card)\]/i
const withdrawal = /\b(?:cancel|withdraw|instead of|forget that|never mind|zurücknehmen|widerruf\w*|abbrechen|stornier\w*|vergiss|statt)\b/
const actionPrefix = /^(?:(?:okay|ok|yes|ja|also|then|dann|danach|jetzt|now|first|zuerst),?\s+)*(?:(?:can|could|would) you (?:please )?|bitte |please |kannst du (?:bitte )?|können sie (?:bitte )?)?(?:i(?:'ll| will) |we(?:'ll| will) |ich(?: werde)? |wir(?: werden)? )?/
const knownVerb = /^(?:send|dispatch|call|contact|notify|assign|arrange|ask|tell|inform|update|message|let|schick(?:e|en)?|verständig(?:e|en)?|kontaktier(?:e|en)?|beauftrag(?:e|en)?|ruf(?:e|en)?|sag(?:e|en)?|informier(?:e|en)?|benachrichtig(?:e|en)?|meld(?:e|en)?|gib)\b/
const otherVerb = /^(?:book|reserve|cancel|arrange|order|issue|buy|repair|fix|reparier(?:e|en)?|replace|organize|organise|schedule|change|mark|close|finish|verify|resolve|dokumentier(?:e|en)?|buche?n?|reservier(?:e|en)?|bestell(?:e|en)?|änder(?:e|n)?|organisier(?:e|en)?|markier(?:e|en)?|schließ(?:e|en)?|erledig(?:e|en)?)\b/
const modal = /\b(?:maybe|possibly|perhaps|might|could be|should we|later|or|either|depending|only if|only when|eventuell|möglicherweise|vielleicht|oder|sollen wir|unter umständen|nur wenn|erst wenn)\b/

function startsCommand(text: string) {
  const verb = normalize(text).replace(actionPrefix, '')
  return knownVerb.test(verb) || otherVerb.test(verb)
}

function classifyStaffClause(input: string): StaffTurnInterpretation {
  if (!input || reportedOrQuoted(input) || withdrawal.test(input) || negation.test(input)) return { kind: 'none' }
  if (privateOrFinancial.test(input)) return { kind: 'clarify', reason: 'policy' }
  if (conditional.test(input) || modal.test(input)) return { kind: 'clarify', reason: 'scope' }
  const verb = input.replace(actionPrefix, '')
  if (otherVerb.test(verb) && !knownVerb.test(verb)) return { kind: 'clarify', reason: 'scope' }
  if (!knownVerb.test(verb)) return { kind: 'none' }
  const matches = teams.filter(([, pattern]) => pattern.test(input))
  if (matches.length !== 1) return { kind: 'clarify', reason: 'team' }
  return { kind: 'task', task: matches[0][0] }
}

/** Called for an authenticated staff turn. A result is a draft category, never a work receipt. */
export function interpretStaffTurn(text: RedactedText): StaffTurnInterpretation {
  return classifyStaffClause(normalize(text))
}

export interface InterpretedStaffStep {
  excerpt: RedactedText
  clause: string
  interpretation: Exclude<StaffTurnInterpretation, { kind: 'none' }>
}

/** Split only in front of a new command. A time, qualifier or other trailing detail stays in its source clause. */
function instructionClauses(text: string): string[] {
  const breaks = /[.!?;]\s+|[;,]\s*|\n+|\s+(?:and(?:\s+then)?|und(?:\s+dann)?|then|danach|anschließend)\s+/giu
  const clauses: string[] = []
  let start = 0
  for (const match of text.matchAll(breaks)) {
    const next = match.index + match[0].length
    if (!startsCommand(text.slice(next))) continue
    const before = text.slice(start, match.index).trim()
    if (!before) continue
    clauses.push(before)
    start = next
  }
  const last = text.slice(start).trim()
  if (last) clauses.push(last)
  return clauses
}

export function interpretStaffSteps(text: RedactedText, redactExcerpt?: (clause: string) => RedactedText): InterpretedStaffStep[] {
  const input = normalize(text)
  if (!input || reportedOrQuoted(input) || withdrawal.test(input)) return []
  // Negation in a compound instruction may apply to more than one verb. Never silently discard it.
  if (negation.test(input)) return []
  const guarded = privateOrFinancial.test(input) || conditional.test(input) || modal.test(input)
  const clauses = guarded ? [text] : instructionClauses(text)
  const steps: InterpretedStaffStep[] = []
  for (const clause of clauses) {
    const interpretation = classifyStaffClause(normalize(clause))
    if (interpretation.kind !== 'none') steps.push({ clause, excerpt: redactExcerpt ? redactExcerpt(clause) : text, interpretation })
  }
  return steps
}
