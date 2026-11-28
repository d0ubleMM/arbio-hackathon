import { chosenOption, type AnswerWords } from '../../../src/core/call-out-choice'
import type { KnowledgeScope, Money, QuestionCard, StaffAnswerRequest, Team, TicketPriority, TicketRow } from '@core/contracts'

const PRIORITY_RANK: Record<TicketPriority, number> = { emergency: 0, high: 1, normal: 2, low: 3 }

/** Questions in the order a person should answer them: most guests waiting first, then "now", then oldest. */
export function sortQuestions<Q extends QuestionCard>(questions: readonly Q[]): Q[] {
  return [...questions].sort(
    (a, b) =>
      b.waitingGuests - a.waitingGuests ||
      (a.urgency === b.urgency ? 0 : a.urgency === 'now' ? -1 : 1) ||
      (a.waitingSince < b.waitingSince ? -1 : a.waitingSince > b.waitingSince ? 1 : 0),
  )
}

export const QUEUE_TEAMS: readonly Team[] = ['guest_comms', 'local_ops', 'guest_experience', 'central_ops', 'finance']

export function filterQuestions<Q extends QuestionCard>(questions: readonly Q[], team: Team | 'all'): Q[] {
  return team === 'all' ? [...questions] : questions.filter((question) => question.team === team)
}

/** Who has to act next on a ticket, as a column of the board. */
export type OwnerGroup = 'agent' | 'technician' | 'cleaning' | 'guest' | `team:${Team}`

export function ownerGroup(ticket: Pick<TicketRow, 'owner' | 'team'>): OwnerGroup {
  switch (ticket.owner) {
    case 'agent':
      return 'agent'
    case 'guest':
      return 'guest'
    case 'contractor':
      return ticket.team === 'cleaning' ? 'cleaning' : 'technician'
    case 'staff':
      // A staff ticket of the technicians or cleaners is handled by Property Management, who steers them.
      return ticket.team === 'maintenance' || ticket.team === 'cleaning' ? 'team:local_ops' : `team:${ticket.team}`
  }
}

export const OWNER_ORDER: readonly OwnerGroup[] = [
  'agent',
  'technician',
  'cleaning',
  'team:local_ops',
  'team:guest_comms',
  'team:guest_experience',
  'team:central_ops',
  'team:finance',
  'guest',
]

function byUrgency(a: TicketRow, b: TicketRow): number {
  return (
    PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] ||
    (a.dueBy ?? '9999').localeCompare(b.dueBy ?? '9999') ||
    a.title.localeCompare(b.title)
  )
}

/** Tickets grouped by who acts next, in a fixed column order, most urgent first. */
export function groupTickets<T extends TicketRow>(tickets: readonly T[], options: { keepEmpty?: readonly OwnerGroup[] } = {}): { group: OwnerGroup; tickets: T[] }[] {
  const open = tickets.filter((ticket) => ticket.status !== 'closed')
  const keep = new Set(options.keepEmpty ?? [])
  return OWNER_ORDER.map((group) => ({ group, tickets: open.filter((ticket) => ownerGroup(ticket) === group).sort(byUrgency) })).filter(
    (column) => column.tickets.length > 0 || keep.has(column.group),
  )
}

export type ScopeChoice = 'case' | 'unit' | 'building' | 'global'

/** Scope choices the question allows, narrowest first. The first one is preselected. */
export function scopeChoices(hint: KnowledgeScope): ScopeChoice[] {
  if (hint.level === 'unit') return ['case', 'unit', 'building', 'global']
  if (hint.level === 'building') return ['case', 'building', 'global']
  return ['case', 'global']
}

export function suggestedScope(hint: KnowledgeScope): ScopeChoice {
  return hint.level
}

export function scopeFor(choice: ScopeChoice, hint: KnowledgeScope): StaffAnswerRequest['store']['scope'] {
  if (choice === 'case') return { level: 'case' }
  if (choice === 'global') return { level: 'global' }
  if (choice === 'unit') {
    if (hint.level !== 'unit') throw new Error('this question has no flat to store the answer for')
    return { level: 'unit', unitId: hint.unitId, buildingId: hint.buildingId }
  }
  if (hint.level === 'global') throw new Error('this question has no building to store the answer for')
  return { level: 'building', buildingId: hint.buildingId }
}

/** What the answer is stored as: nothing for "only this case", else a fact (knowledge) or a precedent. */
export function storeFor(question: Pick<QuestionCard, 'kind' | 'scopeHint'>, choice: ScopeChoice, suggested?: 'fact' | 'precedent' | 'none'): StaffAnswerRequest['store'] {
  const scope = scopeFor(choice, question.scopeHint)
  if (choice === 'case') return { as: 'none', scope }
  const as = suggested && suggested !== 'none' ? suggested : question.kind === 'knowledge' ? 'fact' : 'precedent'
  return { as, scope }
}

/** Only a selected emergency call-out incurs the quoted surcharge. */
export function approvalAmount(question:Pick<QuestionCard,'afterHoursCallOut'|'options'|'proposal'>, draft:AnswerWords & {amount?:Money}):Money | undefined {
  if (draft.decision === 'reject' || (question.afterHoursCallOut && chosenOption(question,draft) !== 'now')) return undefined
  return draft.amount
}
