import { conditional, negation, normalize, reportedOrQuoted } from './speech-clauses'

const directRequest = [
  /\b(?:i (?:want|need|would like) to|i'd like to|(?:can|may|could) i|let me) (?:please )?(?:speak|talk|chat) (?:directly )?(?:to|with) (?:a |an |the |your )?(?:real |live |human )?(?:person|human|agent|representative|employee|manager|supervisor)\b/,
  /\b(?:(?:i (?:want|need|demand)|get me|put me (?:through )?to|connect me (?:to|with)|transfer me to) (?:a |an |the |your )?(?:real |live |human )?(?:person|human|agent|representative|employee|manager|supervisor))\b/,
  /^(?:a |an )?(?:real |live )?(?:human|agent|human agent|human being|person)(?: now)?(?: please)?[!?. ]*$/,
  /\b(?:ich (?:will|möchte|moechte)|(?:kann|darf|könnte) ich) (?:bitte |jetzt |sofort )*(?:mit (?:einem |einer |dem |der |jemandem )?(?:echten |echter )?(?:menschen|person|mitarbeiter(?:in)?|mitarbeitenden|vorgesetzten|team) (?:reden|sprechen|verbunden werden)|mit jemandem (?:vom team |aus dem team )?(?:sprechen|reden))\b/,
  /\b(?:ich (?:will|möchte|moechte|brauche|verlange)|(?:verbind|verbinde|verbinden sie|verbinden) (?:sie )?mich mit) (?:jetzt |sofort )?(?:mit )?(?:eine[mnr]? |der |dem |den )?(?:echten |echte )?(?:menschen|mitarbeiter(?:in)?|person|vorgesetzten)\b/,
  /^(?:bitte )?(?:einen (?:echten )?menschen|eine echte person|einen mitarbeiter|eine mitarbeiterin)(?: bitte)?[!?. ]*$/,
  // A request to get in touch with the desk is distinct from asking to use a telephone.
  /^(?:ich bitte um (?:einen )?(?:rückruf|rueckruf)|bitte (?:ein |einen )?(?:anruf|rückruf|rueckruf)|(?:anruf|rückruf|rueckruf) bitte)$/,
  /^(?:ich (?:möchte|moechte|will|würde gern(?:e)?|wuerde gern(?:e)?)|(?:kann|darf|könnte|koennte) ich) (?:bitte |gerne? |kurz |jetzt )*(?:euch|dich|die rezeption) anrufen(?: bitte)?$/,
  // Ask the desk to connect this guest now, including callback requests in ordinary chat.
  /\b(?:i(?: would|'d) (?:like|love) to|i (?:need|want) to|(?:can|could|may) i) (?:please )?(?:speak|talk) (?:to|with) (?:someone|somebody|the team|your team|reception|the front desk)\b/,
  /\b(?:can|could|would) (?:someone|somebody|you|the team|your team) (?:please )?(?:give me a call|call me(?: back)?|phone me)(?: now| please)?$/,
  /^(?:please )?(?:call me(?: back)?|give me a call|phone me)(?: please| now)?$/,
  /\b(?:can|could|may) (?:i|we) (?:please )?(?:call (?:you|the front desk|reception)|talk (?:by|on the) phone)(?:$| (?:please|now)$| (?:about|regarding|to discuss)\b)/,
  /\b(?:kann|könnte|koennte) (?:mich (?:jemand|wer)(?: vom team)?|(?:jemand|wer)(?: vom team)? mich) (?:bitte |kurz |jetzt )*(?:anrufen|zurückrufen|zurueckrufen|durchstellen)\b/,
  /\b(?:kannst du|könnt ihr|koennt ihr|können sie|koennen sie) mich (?:bitte |kurz |jetzt )*(?:anrufen|zurückrufen|zurueckrufen|durchstellen)\b/,
  /^(?:bitte )?(?:ruf(?:t|en sie)? mich (?:bitte |kurz )?(?:an|zurück|zurueck)|stell(?:t|en sie)? mich (?:bitte )?durch|um (?:einen )?rückruf|anrufen)(?: bitte)?$/,
  /\b(?:ich (?:möchte|moechte|will|würde (?:gern|gerne)|wuerde (?:gern|gerne))|(?:kann|darf|könnte|koennte) ich) (?:bitte |gern |gerne |kurz |jetzt )*(?:mit (?:jemandem(?: vom team)?|der rezeption|euch|dir|dem team|einem menschen|einer person|einem mitarbeiter|einer mitarbeiterin)) (?:telefonieren|reden|sprechen)\b/,
  /\b(?:können|könnten|koennen|koennten) wir (?:bitte |kurz |jetzt )*telefonieren\b/,
]

const severeUpset = [
  /\bi(?:'m| am| feel) (?:(?:really|absolutely|completely|so) )?(?:furious|livid|enraged|terrified|scared for my safety)\b/,
  /\bi(?:'m| am) (?:extremely|absolutely|incredibly) (?:upset|angry)\b/,
  /\b(?:this|that)(?: is|'s) (?:absolutely|completely|totally|utterly) unacceptable\b/,
  /\bich (?:bin|werde) (?:(?:wirklich|total|richtig|absolut|so|extrem) )?(?:stinksauer|außer mir|ausser mir|rasend|wütend|wuetend)\b/,
  /\bich bin (?:richtig|extrem|total) sauer\b/,
  /\b(?:ich raste (?:gleich|jetzt) aus|das ist (?:absolut|völlig|voellig|komplett) (?:inakzeptabel|untragbar|unzumutbar))\b/,
]

const contact = /\b(?:call(?:back)?|phone|talk|speak|human|person|representative|front desk|anruf(?:en)?|r[uü]ckruf(?:en)?|rueckruf(?:en)?|telefonieren|sprechen|reden|verbinden|mitarbeiter(?:in)?|menschen|rezeption)\b/
const scheduled = /\b(?:tomorrow|tonight|later|next (?:week|month|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|in (?:\d+|an?|one|two|three) (?:hours?|days?|minutes?)|at \d+(?::\d\d)?|morgen|später|spaeter|heute (?:abend|nachmittag)|nächste[rmn]? (?:woche|monat)|in (?:\d+|einer?|zwei|drei) (?:stunde[n]?|tagen?|minuten?)|um \d+(?::\d\d)?(?: uhr)?)\b/
const timingQuestion = /^(?:when (?:can|may|could|should|do|does|will)|what time|wann|um wie viel uhr)\b/
const thirdParty = /\b(?:(?:call|phone|talk to|speak to) (?:my|our) (?:landlord|family|friend|partner|mother|father|office)|(?:jemanden|meine[nmr]?) (?:privat )?anrufen|mit meine[mr] (?:familie|freundin|freund|partner|mutter|vermieter) (?:telefonieren|sprechen))\b/
const nameOrPhoneUse = /^(?:(?:please )?call me (?!back\b|now\b|please\b|about\b|regarding\b|at\b|on\b)[\p{L}]+|(?:can|could|may) i call you (?!about\b|regarding\b|now\b|please\b|to\b)[\p{L}]+|i (?:need|want) to make a (?:phone )?call|(?:kann|darf|könnte|koennte) ich (?:kurz )?telefonieren)$/u
const refusesContact = [
  /\b(?:i|we) (?:do not|don't|no longer) (?:want|need) (?:a (?:call(?:back)?|human|person|agent)|to (?:speak|talk|be called|be connected|be transferred))\b/,
  /\b(?:please )?(?:do not|don't|never|no need to) (?:call|phone|contact|transfer|connect) (?:me|us)\b/,
  /^(?:please )?no (?:call(?:back)?|human|phone call)(?: please)?$/,
  /\b(?:ich|wir) (?:will|wollen|möchte|möchten|moechte|moechten) (?:bitte )?(?:nicht (?:angerufen|zurückgerufen|zurueckgerufen|verbunden)|kein(?:en)? (?:anruf|rückruf|rueckruf))\b/,
  /\b(?:bitte )?ruf(?:t|en)?(?: sie)? (?:mich|uns) (?:bitte |jetzt |mehr )*nicht (?:an|zurück|zurueck)\b/,
  /\b(?:bitte nicht (?:anrufen|zurückrufen|zurueckrufen|durchstellen)|kein(?:en)? (?:anruf|rückruf|rueckruf))\b/,
]
const postponeContact = /^(?:(?:actually|aber|doch) )?(?:not now|not yet|nicht jetzt|jetzt nicht|nicht sofort)(?: please| bitte)?$/
const withdrawsContact = /\b(?:never mind|cancel that|forget it|doch nicht|vergiss (?:das|es)|hat sich erledigt)\b/

/** Bare negation after a conjunction can still belong to the preceding subject. */
export function hasIndependentContactWording(clause: string, previous: string): boolean {
  const words = clause.trim()
  if (!/^(?:do not|don't|never)\b/i.test(words) || /\bplease\b/i.test(words)) return true
  // A temporal qualifier alone can still describe what the second-person subject did.
  return !/^you\b/i.test(previous.trim()) && /\b(?:again|anymore)\b/i.test(words)
}

function clausesOf(input: string): string[] {
  return input.split(/[.!?;,]+/).flatMap(sentence =>
    sentence.split(/\b(?:aber|but)\b|\band (?=i\b)|\bund (?=ich\b)/)
      .filter((clause, index, parts) => index === 0 || hasIndependentContactWording(clause, parts[0])),
  ).map(s => s.trim()).filter(Boolean)
}

function notAnImmediateRequest(clause: string): boolean {
  return nameOrPhoneUse.test(clause) || thirdParty.test(clause) ||
    (contact.test(clause) && (scheduled.test(clause) || timingQuestion.test(clause)))
}

function explicitlySchedulesContact(clause: string): boolean {
  if (!scheduled.test(clause)) return false
  const request = clause.replace(scheduled, ' ').replace(/\s+/g, ' ').trim()
  return requestsInClause(request)
}

const requestsInClause = (clause: string) => directRequest.some(pattern => pattern.test(clause))
const refusesInClause = (clause: string) => refusesContact.some(pattern => {
  const match = pattern.exec(clause)
  if (!match) return false
  if (match.index === 0) return true
  const prefix = clause.slice(0, match.index)
  return /\b(?:and|und|so|also) $/.test(prefix) && hasIndependentContactWording(clause.slice(match.index), prefix)
})

export function explicitlyRefusesContact(text: string): boolean {
  return clausesOf(normalize(text)).some(refusesInClause)
}
const standaloneTime = (clause: string) => scheduled.test(clause) && clause.replace(scheduled, '').trim() === ''
const postponesPreviousRequest = (clauses: string[], i: number) => i > 0 && requestsInClause(clauses[i - 1]) &&
  (standaloneTime(clauses[i]) || postponeContact.test(clauses[i]))

/** Plain schedule/phone-use statements must not turn a model's callback guess into an immediate ring. */
export function onlyNonImmediateContact(text: string): boolean {
  const input = normalize(text)
  const clauses = clausesOf(input)
  return (withdrawsContact.test(input) && clauses.some(requestsInClause) ||
    clauses.some((clause, i) => notAnImmediateRequest(clause) || refusesInClause(clause) ||
      explicitlySchedulesContact(clause) || postponesPreviousRequest(clauses, i) ||
      (i > 0 && standaloneTime(clauses[i - 1]) && requestsInClause(clause)))) &&
    classifyGuestTurn(text) !== 'human_requested'
}

export function classifyGuestTurn(text: string, acousticDistress = false): 'human_requested' | 'severe_upset' | null {
  const input = normalize(text)
  const clauses = clausesOf(input)
  // Honour a withdrawal even if the speaker requested someone earlier in this turn.
  if (withdrawsContact.test(input)) return null
  const direct = clauses.map(requestsInClause)
  const delayedByPreviousClause = (i: number) => i > 0 && standaloneTime(clauses[i - 1])
  const delayed = clauses.some((clause, i) => explicitlySchedulesContact(clause) || postponesPreviousRequest(clauses, i) ||
    (delayedByPreviousClause(i) && direct[i]))
  const refused = clauses.some(refusesInClause)
  const acoustic = acousticDistress && !delayed && !refused
  if (reportedOrQuoted(input) || conditional.test(input)) return acoustic ? 'severe_upset' : null
  let wantsCall: boolean | undefined
  let upset = false
  for (const [i, clause] of clauses.entries()) {
    if (refusesInClause(clause) || postponesPreviousRequest(clauses, i)) wantsCall = false
    else if (negation.test(clause)) {
      // An explicit later refusal cancels an earlier request in the same message.
      if (/\b(?:call|phone|transfer|human|agent|person|team|anruf(?:en)?|rückruf|telefonieren|durchstellen|verbinden|menschen|mitarbeiter(?:in)?)\b/.test(clause)) wantsCall = false
    } else {
      if (!delayedByPreviousClause(i) && !notAnImmediateRequest(clause) && direct[i]) wantsCall = true
      if (severeUpset.some(pattern => pattern.test(clause))) upset = true
    }
  }
  if (wantsCall) return 'human_requested'
  if ((upset && wantsCall !== false && !delayed && !refused) || acoustic) return 'severe_upset'
  return null
}

/** The same explicit request opens a human conversation from typed and spoken guest turns. */
export function requestsHumanCall(text: string): boolean {
  return classifyGuestTurn(text) === 'human_requested'
}

/** A standalone contact request has no incident details for the perception model to extract. */
export function isStandaloneHumanCallRequest(text: string): boolean {
  const line = normalize(text).replace(/[.!?]+$/, '').trim()
  if (notAnImmediateRequest(line)) return false
  const unadorned = line.replace(/^(?:please|bitte)[, ]+/, '').replace(/[, ]+(?:please|bitte)$/, '')
  return [line, unadorned].some(value => directRequest.some(pattern => pattern.exec(value)?.[0] === value))
}
