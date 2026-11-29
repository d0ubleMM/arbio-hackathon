import { conditional, negation, normalize, reportedOrQuoted } from '../../shared/speech-clauses'
export { classifyGuestTurn } from '../../shared/human-call-intent'
import type { RedactedText } from '../../core/contracts/security'

export type CallTaskKind = 'maintenance' | 'cleaning' | 'local_team' | 'guest_update'
export type StaffTurnInterpretation =
  | { kind: 'task'; task: CallTaskKind }
  | { kind: 'clarify'; reason: 'team' | 'scope' | 'policy' }
  | { kind: 'none' }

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
