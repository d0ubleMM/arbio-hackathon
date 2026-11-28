import type { Team } from '../../core/contracts/common'
import type { EventEnvelope, TicketAccepted, TicketClosed, TicketCreated, TicketReopened } from '../../core/contracts/events'
import type { CaseId } from '../../core/contracts/ids'
import type { RedactedText } from '../../core/contracts/security'

export type CallSpeaker = 'guest' | 'staff'
export type CallTaskStatus = 'blocked' | 'queued' | 'in_progress' | 'completed'

export interface CallUtterance {
  id: string
  speaker: CallSpeaker
  text: RedactedText
}

export interface CallDecision {
  key: string
  question: RedactedText
}

export interface ConfirmedCallStep {
  taskId: string
  title: RedactedText
  owner: Team
  evidenceIds: readonly string[]
  decision?: CallDecision
}

type CoreReceipt<P extends TicketCreated | TicketAccepted | TicketClosed | TicketReopened> = Pick<EventEnvelope<P>, 'id' | 'payload'>

/**
 * Trusted input for a single case/call, in source order. Only the operator confirmation path
 * emits step_confirmed and decision_answered. The engine supplies work receipts, never the client
 * or the transcript model. Caller checks ticket/case ownership before projecting a receipt.
 */
export type CallConversationEvent =
  | ({ type: 'utterance' } & CallUtterance)
  | ({ type: 'step_confirmed'; id: string } & ConfirmedCallStep)
  | { type: 'decision_answered'; id: string; decisionKey: string; evidenceId: string; canProceed?: boolean }

export type CallFollowUpEvent = CallConversationEvent
  | { type: 'work_queued'; id: string; taskId: string; receipt: CoreReceipt<TicketCreated> }
  | { type: 'work_reopened'; id: string; taskId: string; receipt: CoreReceipt<TicketReopened> }
  | { type: 'work_started'; id: string; taskId: string; receipt: CoreReceipt<TicketAccepted> }
  | { type: 'work_verified'; id: string; taskId: string; receipt: CoreReceipt<TicketClosed> }

export interface CallFollowUpTask {
  taskId: string
  title: RedactedText
  owner: Team
  evidenceIds: string[]
  decisionKey?: string
  status: CallTaskStatus
  ticketId?: string
  queuedReceiptId?: string
  startedReceiptId?: string
  verifiedReceiptId?: string
}

export interface CallFollowUpQuestion extends CallDecision {
  taskIds: string[]
  answerEvidenceId?: string
  canProceed?: boolean
}

export interface CallFollowUpView {
  transcript: CallUtterance[]
  tasks: CallFollowUpTask[]
  questions: CallFollowUpQuestion[]
}

/** A read projection. Applying/replaying it never dispatches work or authorizes money or access. */
export function projectCallFollowUp(events: readonly CallFollowUpEvent[]): CallFollowUpView {
  const seen = new Set<string>()
  const transcript = new Map<string, CallUtterance>()
  const tasks = new Map<string, CallFollowUpTask>()
  const questions = new Map<string, CallFollowUpQuestion>()
  for (const event of events) {
    if (!event.id.trim() || seen.has(event.id)) continue
    seen.add(event.id)
    switch (event.type) {
      case 'utterance': {
        if (event.text.trim()) transcript.set(event.id, { id: event.id, speaker: event.speaker, text: event.text })
        break
      }
      case 'step_confirmed': {
        if (!event.taskId.trim() || tasks.has(event.taskId) || !event.title.trim()) break
        const evidenceIds = [...new Set(event.evidenceIds)]
        if (!evidenceIds.every(id => transcript.has(id)) ||
            !evidenceIds.some(id => transcript.get(id)?.speaker === 'staff')) break
        let decision: CallFollowUpQuestion | undefined
        if (event.decision) {
          const { key, question } = event.decision
          if (!key.trim() || !question.trim()) break
          decision = questions.get(key) ?? { key, question, taskIds: [] }
          decision.taskIds.push(event.taskId)
          questions.set(key, decision)
        }
        tasks.set(event.taskId, {
          taskId: event.taskId, title: event.title, owner: event.owner, evidenceIds,
          decisionKey: decision?.key, status: decision && !decision.canProceed ? 'blocked' : 'queued',
        })
        break
      }
      case 'decision_answered': {
        const question = questions.get(event.decisionKey)
        if (!question || question.answerEvidenceId || transcript.get(event.evidenceId)?.speaker !== 'staff') break
        question.answerEvidenceId = event.evidenceId
        question.canProceed = event.canProceed ?? true
        if (question.canProceed) {
          for (const taskId of question.taskIds) tasks.get(taskId)!.status = 'queued'
        }
        break
      }
      case 'work_queued': {
        const task = tasks.get(event.taskId)
        if (task?.status !== 'queued' || task.ticketId || event.receipt.payload.type !== 'ticket.created') break
        task.ticketId = event.receipt.payload.ticketId
        task.queuedReceiptId = event.receipt.id
        break
      }
      case 'work_reopened': {
        const task = tasks.get(event.taskId)
        if (!task?.ticketId || task.ticketId !== event.receipt.payload.ticketId) break
        task.status = 'queued'
        delete task.startedReceiptId
        delete task.verifiedReceiptId
        break
      }
      case 'work_started': {
        const task = tasks.get(event.taskId)
        if (task?.status !== 'queued' || task.ticketId !== event.receipt.payload.ticketId ||
            event.receipt.payload.type !== 'ticket.accepted') break
        task.status = 'in_progress'
        task.startedReceiptId = event.receipt.id
        break
      }
      case 'work_verified': {
        const task = tasks.get(event.taskId)
        const ticket = event.receipt.payload
        if (task?.status !== 'in_progress' || ticket.type !== 'ticket.closed' ||
            ticket.reason !== 'guest_confirmed' || ticket.ticketId !== task.ticketId) break
        task.status = 'completed'
        task.verifiedReceiptId = event.receipt.id
        break
      }
    }
  }
  return { transcript: [...transcript.values()], tasks: [...tasks.values()], questions: [...questions.values()] }
}

/** Server-selected identity of work requested through the existing ticket reconciler. */
export interface CallWorkBinding {
  taskId: string
  category: string
  dedupeKey: string
  playbookId: string
  workRuleId: string
  /** Global ledger cursor before asking the engine to perform this particular work. */
  afterSeq: number
}

/** Use trusted engine ledger receipts to follow work. The caller supplies the chronological ledger slice. */
export function projectCallFollowUpFromEngine(input: {
  caseId: CaseId
  callEvents: readonly CallConversationEvent[]
  ledger: readonly EventEnvelope[]
  bindings: readonly CallWorkBinding[]
}): CallFollowUpView {
  const events: CallFollowUpEvent[] = [...input.callEvents]
  const linkedTasks = new Map<string, string>()
  // More than one matching candidate cannot prove which promise a ticket fulfils.
  const candidates = new Map<string, Set<string>>()
  const caseJoinedAt = new Map<string, number>()
  const created = new Map<string, TicketCreated>()
  const recordCandidate = (ticket: TicketCreated, createdSeq: number, joinedAt: number) => {
    const matches = input.bindings.filter(binding =>
      createdSeq > binding.afterSeq && ticket.team === confirmedOwners.get(binding.taskId) &&
      ticket.category === binding.category && ticket.dedupeKey === binding.dedupeKey &&
      ticket.derivedFrom.playbookId === binding.playbookId && ticket.derivedFrom.workRuleId === binding.workRuleId)
    if (matches.length !== 1) return
    const taskId = matches[0].taskId
    if (!caseJoinedAt.has(ticket.ticketId)) caseJoinedAt.set(ticket.ticketId, joinedAt)
    const ids = candidates.get(taskId) ?? new Set<string>()
    ids.add(ticket.ticketId)
    candidates.set(taskId, ids)
  }
  const confirmedOwners = new Map(projectCallFollowUp(input.callEvents).tasks.map(task => [task.taskId, task.owner]))
  const createdSeqs = new Map<string, number>()
  for (const entry of input.ledger) {
    const event = entry.payload
    if (event.type === 'ticket.created') {
      created.set(event.ticketId, event)
      createdSeqs.set(event.ticketId, entry.seq)
      if (event.caseIds.includes(input.caseId)) recordCandidate(event, entry.seq, entry.seq)
    } else if (event.type === 'ticket.case_linked' && event.caseId === input.caseId) {
      const ticket = created.get(event.ticketId)
      if (ticket) recordCandidate(ticket, createdSeqs.get(event.ticketId)!, entry.seq)
    }
  }
  for (const [taskId, ids] of candidates) {
    if (ids.size === 1) linkedTasks.set([...ids][0], taskId)
  }
  for (const entry of input.ledger) {
    const p = entry.payload
    if (p.type !== 'ticket.created' && p.type !== 'ticket.accepted' &&
        p.type !== 'ticket.closed' && p.type !== 'ticket.reopened') continue
    const taskId = linkedTasks.get(p.ticketId)
    if (!taskId || (p.type !== 'ticket.created' && entry.seq < caseJoinedAt.get(p.ticketId)!)) continue
    const id = 'engine/' + entry.id
    if (p.type === 'ticket.created') events.push({ type: 'work_queued', id, taskId, receipt: { id: entry.id, payload: p } })
    if (p.type === 'ticket.accepted') events.push({ type: 'work_started', id, taskId, receipt: { id: entry.id, payload: p } })
    if (p.type === 'ticket.closed') events.push({ type: 'work_verified', id, taskId, receipt: { id: entry.id, payload: p } })
    if (p.type === 'ticket.reopened') events.push({ type: 'work_reopened', id, taskId, receipt: { id: entry.id, payload: p } })
  }
  return projectCallFollowUp(events)
}
