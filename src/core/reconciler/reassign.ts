import type { Contractor, CoreDeps, NewEvent, PayloadOf, QuestionState, TicketState, TimeWindow, WorldState } from '@core/contracts'
import { declinesApproval } from '../call-out-choice'
import { operatingLanguage } from './brief'
import { compareContractors, contractorPool, nextWorkingSlot, timeZoneOf, windowInTime } from './contractors'
import { dispatchSubject, policyVerdict, withoutUnreachable } from './dispatch'
import { contractorNote, dispatchEvents, placeLabel } from './dispatch-events'
import { RECONCILER, urgencyFor } from './keys'
import { ask, bundle } from './questions'
import { BACK_OFFICE_LANGUAGE, say, shortTitle } from './texts'
import { formatLocal, formatWindow, MINUTE_MS } from './time'

/**
 * A job that its contractor does not answer (tick.ts, silentContractor): the back office is asked who should
 * take it, with the next qualified people as tap options and the first of them as the proposal. The answer is
 * carried out here: the dispatch to the silent contractor is withdrawn (he is told, and is not offered the job
 * again), and the chosen person gets the job card. Nobody is sent whom the answer did not name, and never with
 * a call-out fee: a person who is not working now gets the next regular slot.
 */

const L = BACK_OFFICE_LANGUAGE

/** More names than this do not fit on a card; the others can still be named in a typed answer. */
const MAX_OPTIONS = 3

export interface Candidate {
  contractor: Contractor
  /** The regular slot the person would get; undefined when the person can come in time now. */
  window?: TimeWindow
}

export { isSilentContractorQuestion as isSilentQuestion } from './questions'

/** The dispatch a silent question is about is still open: the same contractor has the job and has not answered. */
export function silentDispatchOpen(question: Pick<QuestionState, 'askedAt'>, ticket: TicketState): boolean {
  return ticket.status === 'dispatched' && ticket.contractorId !== undefined && ticket.dispatchedAt !== undefined && question.askedAt >= ticket.dispatchedAt
}

/** Whether an answer from `team` may send this contractor: the dispatch rule, with that team's say as the approval. */
function allowedOn(world: WorldState, ticket: TicketState, contractor: Contractor, team: QuestionState['team'], deps: CoreDeps): boolean {
  const approves = team === deps.policyRules.contractor.approvalTeam
  const verdict = policyVerdict(world, ticket, dispatchSubject(ticket, contractor, deps), deps)
  // A job without a guest case has no rule to check: the team that approves contractors decides by naming one.
  if (verdict === undefined) return approves
  if (verdict.outcome === 'allow' || verdict.outcome === 'allow_clipped') return true
  return verdict.outcome === 'needs_staff_approval' && (verdict.approverTeam ?? deps.policyRules.contractor.approvalTeam) === team
}

/**
 * Who else could take the job, in the roster's order: the pool without the contractor who has it, without those
 * who declined or could not be reached, and without anyone the answering team may not send. People who can come
 * in time first, then by their next regular slot.
 */
export function reassignCandidates(world: WorldState, ticket: TicketState, team: QuestionState['team'], deps: CoreDeps): Candidate[] {
  const reachable = withoutUnreachable(world, ticket)
  const timeZone = timeZoneOf(ticket, deps)
  const now = deps.clock.now().getTime()
  const inTime: Candidate[] = []
  const later: Required<Candidate>[] = []
  for (const contractor of contractorPool(reachable, deps).sort(compareContractors)) {
    if (contractor.id === ticket.contractorId || reachable.declinedBy.includes(contractor.id)) continue
    if (!allowedOn(world, ticket, contractor, team, deps)) continue
    if (windowInTime(contractor, reachable, deps) !== undefined) {
      inTime.push({ contractor })
      continue
    }
    const window = nextWorkingSlot(contractor, timeZone, now)
    if (window !== undefined) later.push({ contractor, window })
  }
  return [...inTime, ...later.sort((a, b) => (a.window.from === b.window.from ? 0 : a.window.from < b.window.from ? -1 : 1))]
}

function giveLabel(candidate: Candidate, timeZone: string): string {
  const when = candidate.window === undefined ? '' : say('optGiveWhen', L, { window: formatWindow(candidate.window, timeZone, L) })
  return say('optGiveTo', L, { name: candidate.contractor.name, when })
}

function holderName(ticket: TicketState, deps: CoreDeps): string {
  return (ticket.contractorId === undefined ? undefined : deps.directory.getContractor(ticket.contractorId)?.name) ?? say('theContractor', L)
}

/** "X has not accepted the job in Y. Who should take it?", with the next people as options. */
export function silentContractorQuestion(world: WorldState, ticket: TicketState, sentMs: number, deps: CoreDeps): NewEvent {
  const timeZone = timeZoneOf(ticket, deps)
  const name = holderName(ticket, deps)
  const candidates = reassignCandidates(world, ticket, 'local_ops', deps)
  const first = candidates[0]
  const keep = say('optKeepWaiting', L, { name })
  const minutes = Math.round((deps.clock.now().getTime() - sentMs) / MINUTE_MS)
  return ask(ticket, deps, {
    kind: 'exception',
    // The proposed person is pinned: a plain "yes" sends exactly that one.
    subject: { kind: 'no_contractor', ticketId: ticket.id, ...(first === undefined ? {} : { contractorId: first.contractor.id, ...(first.window === undefined ? {} : { window: first.window }) }) },
    team: 'local_ops',
    urgency: urgencyFor(ticket.priority),
    text: say('qSilentText', L, { name, place: placeLabel(world, ticket, deps) }),
    why: say('qSilentWhy', L, { name, sent: formatLocal(sentMs, timeZone, L), minutes }),
    proposal:
      first === undefined
        ? { answer: keep, basis: say('qSilentBasisNobody', L) }
        : {
            answer: giveLabel(first, timeZone),
            basis:
              first.window === undefined
                ? say('qSilentBasisNow', L, { name: first.contractor.name })
                : say('qSilentBasisLater', L, { name: first.contractor.name, window: formatWindow(first.window, timeZone, L) }),
          },
    options: [...candidates.slice(0, MAX_OPTIONS).map((candidate) => giveLabel(candidate, timeZone)), keep],
    bundleKey: bundle(deps, ticket, 'exception', 'contractor_silent'),
  })
}

// ---------------------------------------------------------------------------------------------------
// The answer
// ---------------------------------------------------------------------------------------------------

type Answer = PayloadOf<'question.answered'>

function wordsOf(answer: Answer): string[] {
  return [answer.value, answer.understoodAs, answer.answerText].filter((s): s is string => typeof s === 'string').map((s) => s.trim().toLowerCase()).filter((s) => s !== '')
}

function nameTokens(name: string): string[] {
  return name.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((token) => token.length >= 4)
}

/**
 * The candidates an answer names: by the full name, or by a word of the name that no other candidate and not the
 * silent contractor shares ("Kowalczyk" for "Haustechnik Kowalczyk").
 */
function namedIn(words: readonly string[], candidates: readonly Candidate[], holder: string): Candidate[] {
  const text = words.join(' \n ')
  const said = new Set(text.split(/[^\p{L}\p{N}]+/u))
  return candidates.filter((candidate) => {
    if (text.includes(candidate.contractor.name.toLowerCase())) return true
    const others = new Set([...candidates.filter((c) => c !== candidate).flatMap((c) => nameTokens(c.contractor.name)), ...nameTokens(holder)])
    return nameTokens(candidate.contractor.name).some((token) => !others.has(token) && said.has(token))
  })
}

function note(ticket: TicketState, reason: string): NewEvent {
  return { actor: RECONCILER, payload: { type: 'ticket.updated', ticketId: ticket.id, changes: {}, reason } }
}

/**
 * The back office answered the not-accepted question. `said` is the answer as it may be quoted (cleaned).
 * - The dispatch it was about is over (accepted, declined, closed meanwhile): a note, nothing else.
 * - "Leave it with X" or a no: a note; the job stays where it is.
 * - A named person, or a plain yes to the proposal: the old dispatch is withdrawn, the chosen person is sent.
 * - Nobody we can send: a note; the job stays where it is.
 */
export function onSilentAnswer(world: WorldState, ticket: TicketState, question: QuestionState, answer: Answer, said: string, deps: CoreDeps): NewEvent[] {
  const holderId = ticket.contractorId
  if (holderId === undefined || !silentDispatchOpen(question, ticket)) return [note(ticket, say('reasonNoContractorAnswer', L, { said }))]
  const name = holderName(ticket, deps)
  const words = wordsOf(answer)
  const keep = say('optKeepWaiting', L, { name }).toLowerCase()
  if (words.includes(keep) || answer.decision === 'reject' || words.some(declinesApproval)) return [note(ticket, say('reasonKeptWaiting', L, { name, said }))]
  const candidates = reassignCandidates(world, ticket, question.team, deps)
  const named = namedIn(words, candidates, name)
  const pinned = question.subject.kind === 'no_contractor' ? question.subject.contractorId : undefined
  const proposal = question.proposal?.answer.trim().toLowerCase()
  const agreed = answer.decision === 'approve' || (proposal !== undefined && words.includes(proposal))
  const chosen = named.length === 1 ? named[0] : named.length === 0 && agreed ? candidates.find((c) => c.contractor.id === pinned) : undefined
  if (chosen === undefined) return [note(ticket, say('reasonReassignNobody', L, { name, said }))]
  const language = operatingLanguage(ticket.scope, deps)
  const reason = say('reasonReassigned', L, { to: chosen.contractor.name, from: name, said })
  const dispatch = dispatchEvents(world, ticket, chosen.contractor, deps, chosen.window === undefined ? {} : { window: chosen.window, windowReason: reason })
  if (!dispatch.some(event => event.payload.type === 'ticket.dispatch_requested')) return dispatch
  return [
    { actor: RECONCILER, payload: { type: 'ticket.declined', ticketId: ticket.id, contractorId: holderId, reason: say('declineWithdrawn', L) } },
    ...(chosen.window === undefined ? [note(ticket, reason)] : []),
    ...dispatch,
    contractorNote(world, ticket, holderId, say('jobReassigned', language, { title: shortTitle(ticket.title), unit: placeLabel(world, ticket, deps) }), deps),
  ]
}
