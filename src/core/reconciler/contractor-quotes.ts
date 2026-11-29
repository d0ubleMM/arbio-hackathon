import type { ContractorQuote, CoreDeps, ExternalMessageInterpreted, LanguageTag, Money, NewEvent, QuestionAnswered, QuestionState, TicketState, WorldState } from '@core/contracts'
import { localParts } from '../decision/time'
import { quoteWindowAvailable } from '../quote-window'
import { operatingLanguage, ticketCleaner } from './brief'
import { namedContractor, timeZoneOf } from './contractors'
import { policyVerdict, ruleOf, withoutUnreachable } from './dispatch'
import { dispatchEvents } from './dispatch-events'
import { knowledgeScopeOf, RECONCILER, urgencyFor } from './keys'
import { isCallOutQuestion, isNobodyQuestion, questionsOfTicket } from './questions'
import { BACK_OFFICE_LANGUAGE, say, type TextKey } from './texts'
import { isCurrentQuoteEnquiry } from './quote-enquiry'
import { formatClock, formatLocal, formatMoney, formatWindow } from './time'

const L = BACK_OFFICE_LANGUAGE
type Option = ContractorQuote['options'][number]
type QuoteQuestion = QuestionState & { subject: Extract<QuestionState['subject'], { kind: 'external_contractor' }> & { quote: ContractorQuote } }

function quoteQuestions(world: WorldState, ticket: TicketState): QuoteQuestion[] {
  return questionsOfTicket(world, ticket, 'external_contractor').filter((q): q is QuoteQuestion =>
    q.subject.kind === 'external_contractor' && q.subject.quote !== undefined &&
    (ticket.dispatchedAt === undefined || q.askedAt >= ticket.dispatchedAt))
}

export function currentContractorQuote(world: WorldState, ticket: TicketState): QuoteQuestion | undefined {
  return quoteQuestions(world, ticket).filter((q) => q.status !== 'withdrawn').at(-1)
}

function validMoney(money: Money): boolean {
  return money.currency === 'EUR' && Number.isSafeInteger(money.amountMinor) && money.amountMinor >= 0
}

function offeredDay(part: string, startsAt: string, receivedAt: string, zone: string): boolean {
  const start = new Date(startsAt)
  const proposed = localParts(start, zone)
  const received = localParts(new Date(receivedAt), zone)
  const calendarDay = (d: typeof proposed) => Date.UTC(d.year, d.month - 1, d.day)
  const daysAhead = (calendarDay(proposed) - calendarDay(received)) / 86400000
  if (/\b(today|heute)\b/i.test(part)) return daysAhead === 0
  if (/\b(tomorrow|morgen)\b/i.test(part)) return daysAhead === 1
  const isoDate = /\b(\d{4})-(\d{2})-(\d{2})\b/.exec(part)
  if (isoDate) return Number(isoDate[1]) === proposed.year && Number(isoDate[2]) === proposed.month && Number(isoDate[3]) === proposed.day
  const european = /\b(\d{1,2})\.(\d{1,2})\.(\d{2}|\d{4})\b/.exec(part)
  if (european) return Number(european[1]) === proposed.day && Number(european[2]) === proposed.month &&
    Number(european[3]) === (european[3]?.length === 2 ? proposed.year % 100 : proposed.year)
  const weekday = ['en', 'de'].flatMap((language) => (['short', 'long'] as const).map((width) =>
    new Intl.DateTimeFormat(language, { timeZone: zone, weekday: width }).format(start).replace(/\.$/, '')))
  return daysAhead >= 0 && daysAhead <= 7 && weekday.some((name) => new RegExp(`\\b${name}\\b`, 'i').test(part))
}

// An interpreted amount or start time must occur in the same alternative of the attributed receipt.
function sourceSupports(source: string, option: Pick<Option, 'window' | 'cost'>, zone: string, receivedAt: string): boolean {
  const [hour, minute] = formatClock(option.window.from, zone).split(':')
  const clock = new RegExp(`\\b0?${Number(hour)}(?:[:.]${minute}${minute === '00' ? '|\\s+Uhr' : ''})\\b`, 'i')
  return source.split(/,?\s+(?:or|oder|alternativ|alternatively|otherwise|sonst)\s+|;\s*/i).some((part) => {
    if (!clock.test(part) || !offeredDay(part, option.window.from, receivedAt, zone)) return false
    const amounts = [...part.matchAll(/(?:(?<![\d.,])(\d+(?:[.,]\d{1,2})?)\s*(?:euros?\b|EUR\b|€)|(?:\bEUR|euros?\b|€)\s*(\d+(?:[.,]\d{1,2})?)(?![\d.,]\d))/gi)]
      .map((m) => Math.round(Number((m[1] ?? m[2])!.replace(',', '.')) * 100))
    if (option.cost) return amounts.length === 1 && amounts[0] === option.cost.amountMinor
    return amounts.length === 0 && !/(?:[€$£]|\b(?:EUR|euros?|USD|CHF|GBP)\b)/i.test(part)
  })
}

/** "No surcharge" names the normal rate, not a surcharge: such phrases are read first and taken out. */
const NO_SURCHARGE = /\b(?:no|without|ohne|kein(?:e[nr]?)?)\s+(?:surcharge|zuschlag|aufschlag|aufpreis)\w*/gi

/** What a note about an offer can say, as fixed terms. Anything else stays in the firm's own wording (the "why"). */
const TERM_WORDS: readonly [RegExp, TextKey][] = [
  [/surcharge|zuschlag|aufschlag|notdienst|emergency rate|night rate/i, 'termSurcharge'],
  [/call[- ]?out|anfahrt/i, 'termCallOut'],
  [/plus (?:hours|labou?r|working time|stunden)|hourly|zzgl\.? ?(?:stunden|arbeitszeit)|zuz(?:ü|ue)glich (?:stunden|arbeitszeit)|stundensatz|nach aufwand/i, 'termPlusHours'],
  [/material|ersatzteil|\bparts\b|\bteile\b/i, 'termPlusMaterial'],
  [/normal|regular|regul(?:ä|ae)r|standard rate|standardtarif/i, 'termNormalRate'],
]

/**
 * The conditions of an offer for a label or a job card: the price and fixed terms in the reader's language
 * ("180,00 EUR · Anfahrtspauschale, zzgl. Arbeitszeit"). The note itself comes from a model that read the
 * firm's message, in whatever language; it is never shown as it is.
 */
export function quoteTerms(option: Pick<Option, 'note' | 'cost'>, language: LanguageTag): string {
  const price = option.cost && formatMoney(option.cost, language)
  const note = option.note ?? ''
  const plain = note.replace(NO_SURCHARGE, ' ')
  const keys = TERM_WORDS.filter(([pattern]) => pattern.test(plain)).map(([, key]) => key)
  if (plain !== note && !keys.includes('termNormalRate')) keys.push('termNormalRate')
  const terms = keys.map((key) => say(key, language)).join(', ')
  return [price, terms].filter(Boolean).join(' · ') || say('quoteNoPrice', language)
}

export function isQuoteQuestion(question: Pick<QuestionState, 'bundleKey'>): boolean {
  return question.bundleKey.startsWith('contractor_quote|')
}

function ask(ticket: TicketState, quote: ContractorQuote, contractorId: NonNullable<TicketState['contractorId']>, deps: CoreDeps, why: string): NewEvent {
  const contractor = deps.directory.getContractor(contractorId)
  const name = contractor?.name ?? say('theFirm', L)
  const choose = quote.options.length > 0
  // Nothing bookable was offered: one question with a proposal to tap, instead of an instruction without an answer.
  const fetch = say('optFetchOffer', L)
  return { actor: RECONCILER, payload: {
    type: 'question.asked', questionId: deps.ids.next('question'), team: 'local_ops', urgency: urgencyFor(ticket.priority),
    caseIds: [...ticket.caseIds], ticketId: ticket.id, kind: choose ? 'approval' : 'exception', subject: { kind: 'external_contractor', ticketId: ticket.id, contractorId, quote },
    text: say(choose ? 'qQuoteChoose' : 'qQuoteMissing', L, { name }),
    why: `${why} Wortlaut des Betriebs: „${quote.source}“`,
    ...(choose ? { options: quote.options.map((o) => o.label) } : { options: [fetch, say('optOtherFirm', L)], proposal: { answer: fetch, basis: say('qQuoteMissingBasis', L) } }),
    scopeHint: knowledgeScopeOf(ticket.scope),
    bundleKey: `contractor_quote|${ticket.id}|${quote.enquiryEffectId}|${quote.messageId}`,
  } }
}

export function receiveContractorQuote(world: WorldState, message: ExternalMessageInterpreted, deps: CoreDeps): NewEvent[] {
  const enquiry = message.availabilityEnquiry
  if (!enquiry || message.intent !== 'availability_offer') return []
  const ticket = world.tickets[enquiry.ticketId]
  const effect = world.effects[enquiry.effectId]
  if (!ticket || (ticket.status !== 'open' && ticket.status !== 'declined') || !effect || effect.status !== 'delivered') return []
  const request = effect.request
  if (!isCurrentQuoteEnquiry(world, ticket, effect)) return []
  if (request.purpose !== 'availability_enquiry' || request.relatesTo.ticketId !== ticket.id || request.to.kind !== 'contractor' ||
      request.to.contractorId !== enquiry.contractorId || (ticket.dispatchedAt && effect.requestedAt < ticket.dispatchedAt)) return []
  const contractor = namedContractor(withoutUnreachable(world, ticket), enquiry.contractorId, deps)
  if (!contractor) return []
  const existing = quoteQuestions(world, ticket)
  if (existing.some((q) => q.subject.quote.messageId === message.messageId)) return []
  const notes = ticket.caseIds.flatMap((id) => world.cases[id]?.notes ?? []).filter((n) => n.kind === 'external' && !n.text.startsWith('Read as '))
  const receipt = notes.find((n) => n.refId === message.messageId)
  if (!receipt) return []
  const previous = currentContractorQuote(world, ticket)?.subject.quote
  if (previous && (previous.receivedAt > receipt.at || (previous.receivedAt === receipt.at &&
      notes.findIndex((n) => n.refId === previous.messageId) > notes.indexOf(receipt)))) return []

  const zone = timeZoneOf(ticket, deps)
  const clean = ticketCleaner(world, ticket, deps, L)
  const source = clean(receipt.text.replace(/^(?:phone|email|web|review|other): /, ''))
  const options: Option[] = []
  for (const offered of message.options) {
    if (!offered.window || !quoteWindowAvailable(offered.window, deps.clock.now().getTime()) || (offered.cost !== undefined && !validMoney(offered.cost))) continue
    if (!sourceSupports(source, { window: offered.window, ...(offered.cost ? { cost: offered.cost } : {}) }, zone, receipt.at)) continue
    const note = offered.note && clean(offered.note.trim())
    const terms = { ...(offered.cost === undefined ? {} : { cost: offered.cost }), ...(note ? { note } : {}) }
    const { window } = offered
    const slot = window.from === window.to ? formatLocal(window.from, zone, L) : formatWindow(window, zone, L)
    const label = `${slot} · ${quoteTerms(terms, L)}`
    if (!options.some((o) => o.label === label)) options.push({ label, window, ...terms })
  }
  const quote = { enquiryEffectId: enquiry.effectId, messageId: message.messageId, receivedAt: receipt.at, source, options }
  const withdraw: NewEvent[] = questionsOfTicket(world, ticket).filter((q) => q.status === 'open' &&
    (q.subject.kind === 'external_contractor' || isNobodyQuestion(q, ticket, deps) || isCallOutQuestion(q, ticket, deps)))
    .map((q) => ({ actor: RECONCILER, payload: { type: 'question.withdrawn', questionId: q.id, reason: 'no_longer_needed' } }))
  return [...withdraw, ask(ticket, quote, contractor.id, deps, 'Der Betrieb hat auf die Terminanfrage geantwortet. Gewählt wird genau ein angebotener Termin mit den genannten Konditionen.')]
}

export function approveContractorQuote(world: WorldState, ticket: TicketState, question: QuestionState, answer: QuestionAnswered, deps: CoreDeps): NewEvent[] {
  if (question.subject.kind !== 'external_contractor' || !question.subject.quote || !question.subject.contractorId ||
      (ticket.status !== 'open' && ticket.status !== 'declined') || question.team !== 'local_ops' || answer.decision === 'reject') return []
  const { contractorId, quote } = question.subject
  // The question offered nothing to book: the answer says who gets an offer. It is kept on the ticket, the
  // ticket shows that a person is on it, and nobody is asked the same thing again.
  if (quote.options.length === 0) {
    const said = ticketCleaner(world, ticket, deps, L)(answer.understoodAs.trim() === '' ? answer.answerText.trim() : answer.understoodAs.trim())
    return [{ actor: RECONCILER, payload: { type: 'ticket.updated', ticketId: ticket.id, changes: { deskProgress: 'working' }, reason: say('reasonTakenByOffice', L, { said }) } }]
  }
  const contractor = namedContractor(withoutUnreachable(world, ticket), contractorId, deps)
  const current = quote.options.filter((o) => quoteWindowAvailable(o.window, deps.clock.now().getTime()))
  const choice = current.find((o) => o.label === answer.answerText.trim())
  const amountMatches = answer.amount === undefined || (answer.amount.currency === choice?.cost?.currency && answer.amount.amountMinor === choice?.cost?.amountMinor)
  if (!contractor || !choice || answer.decision !== 'approve' || !amountMatches) {
    return [ask(ticket, { ...quote, options: contractor ? current : [] }, contractorId, deps, 'Die Antwort hat kein aktuelles Angebot zu dem genannten Preis freigegeben.')]
  }
  const dispatch = policyVerdict(world, ticket, { kind: 'dispatch', workRuleId: ticket.derivedFrom.workRuleId, actFirst: ruleOf(ticket, deps)?.actFirst ?? false, external: contractor.external }, deps)
  const cost = choice.cost && policyVerdict(world, ticket, { kind: 'contractor_cost', ticketId: ticket.id, amount: choice.cost }, deps)
  const authorized = (v: typeof dispatch) => v?.outcome === 'allow' || v?.outcome === 'allow_clipped' || (v?.outcome === 'needs_staff_approval' && (v.approverTeam ?? 'local_ops') === question.team)
  if (!authorized(dispatch) || (choice.cost && !authorized(cost)) || cost?.ownerConsent) {
    const why = cost?.ownerConsent ? 'Für diesen Betrag ist die schriftliche Zustimmung des Eigentümers erforderlich. Bitte übernimm die Freigabe.' :
      'Die geltende Richtlinie erlaubt diese Beauftragung nicht. Bitte kläre die Freigabe im zuständigen Team.'
    return [{ actor: RECONCILER, payload: { type: 'question.asked', questionId: deps.ids.next('question'), kind: 'exception',
      subject: { kind: 'free' }, team: 'local_ops', caseIds: [...ticket.caseIds], ticketId: ticket.id, urgency: urgencyFor(ticket.priority),
      text: why, why: `Angebot von ${contractor.name}: ${choice.label}`, options: [say('optTakeApproval', L), say('optDropOffer', L)], scopeHint: knowledgeScopeOf(ticket.scope), bundleKey: `${question.bundleKey}|authorization` } }]
  }
  const language = operatingLanguage(ticket.scope, deps)
  const terms = quoteTerms(choice, language)
  return dispatchEvents(world, ticket, contractor, deps, { window: choice.window, windowReason: `Freigegebenes Angebot von ${contractor.name}: ${choice.label}`,
    quoteTerms: language.startsWith('de') ? `Bestätigte Angebotskonditionen: ${terms}` : `Confirmed quote terms: ${terms}` })
}
