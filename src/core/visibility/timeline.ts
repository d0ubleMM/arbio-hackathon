import type { Actor, AgentAction, ContractorId, Directory, EventEnvelope, EventPayload, Money, PolicyVerdict, StaffId, TimelineEntry } from '@core/contracts'
import { STAFF_LANGUAGE, priorityLabel, teamLabel } from './labels'
import { humanize, moneyText, oneLine, staffName } from './shared'

/** One readable line per event for the staff timeline, with the reason wherever the event carries one. */

const L = STAFF_LANGUAGE
const SESSION_HASH = /^[0-9a-f]{64}$/
const money = (amount: Money): string => moneyText(amount, L)

function timelineStaffName(directory: Directory, staffId: StaffId, actor: Actor): string {
  const direct = staffName(directory, staffId)
  if (direct !== staffId) return direct
  if (actor.kind === 'staff') {
    const fromActor = staffName(directory, actor.staffId)
    if (fromActor !== actor.staffId) return fromActor
    if (!SESSION_HASH.test(actor.staffId)) return actor.staffId
  }
  return SESSION_HASH.test(staffId) ? 'Back office' : staffId
}

export function actionText(action: AgentAction): string {
  switch (action.type) {
    case 'ask_guest':
      return `ask the guest for ${action.factKey}`
    case 'request_media':
      return `ask for a ${action.purpose} photo or video`
    case 'offer_live_session':
      return 'offer a live video session'
    case 'instruct_guest':
      return `coach the guest: ${humanize(action.stepId)}`
    case 'run_system_action':
      return `run ${action.ruleId}`
    case 'propose_plan':
      return 'propose the plan'
    case 'check_resolution':
      return 'check whether it is fixed'
    case 'ask_backoffice':
      return `ask the back office (${action.kind}${action.knowledgeKey === undefined ? '' : `: ${action.knowledgeKey}`})`
    case 'propose_compensation':
      return `propose compensation ${action.ruleId}`
    case 'offer_human':
      return 'offer a person'
    case 'handover':
      return `hand over (${action.reason})`
    case 'resolve':
      return 'resolve the case'
    case 'wait':
      return `wait for the ${action.on}`
  }
}

function verdictText(verdict: PolicyVerdict): string {
  const clipped = verdict.clippedTo === undefined ? '' : ` to ${money(verdict.clippedTo)}`
  const approver = verdict.approverTeam === undefined ? '' : ` by ${teamLabel(verdict.approverTeam, L)}`
  return `${verdict.outcome.replace(/_/g, ' ')}${clipped}${approver}`
}

function verdictReason(verdict: PolicyVerdict): string | undefined {
  return verdict.reasons.length === 0 ? undefined : verdict.reasons.join('; ')
}

interface Line {
  text: string
  reason?: string
}

function contractor(directory: Directory, id: ContractorId): string {
  return directory.getContractor(id)?.name ?? id
}

/** Lines for the events about tickets. */
function ticketLine(p: EventPayload, directory: Directory): Line | undefined {
  switch (p.type) {
    case 'ticket.created':
      return { text: `Ticket for ${teamLabel(p.team, L)} (${priorityLabel(p.priority, L)}, ${p.scope.level}): ${oneLine(p.title, 120)}` }
    case 'ticket.updated':
      return { text: `Ticket changed: ${Object.keys(p.changes).join(', ')}`, reason: p.reason }
    case 'ticket.case_linked':
      return { text: 'Case linked to an existing ticket' }
    case 'ticket.dispatch_requested':
      return { text: `Job being sent to ${contractor(directory, p.contractorId)}` }
    case 'ticket.dispatched':
      return { text: `Job sent to ${contractor(directory, p.contractorId)}` }
    case 'ticket.dispatch_failed':
      return { text: `Job could not be sent to ${contractor(directory, p.contractorId)}`, reason: p.reason }
    case 'ticket.accepted':
      return { text: `${contractor(directory, p.contractorId)} accepted the job` }
    case 'ticket.declined':
      return { text: `${contractor(directory, p.contractorId)} declined the job`, ...(p.reason === undefined ? {} : { reason: p.reason }) }
    case 'ticket.scheduled':
      return { text: `Visit scheduled ${p.window.from} to ${p.window.to} (by ${p.source})` }
    case 'contractor.message_received':
      return { text: `${contractor(directory, p.contractorId)} wrote${p.wasVoice ? ' (voice note)' : ''}: ${oneLine(p.text, 140)}` }
    case 'ticket.work_reported': {
      const done = p.details.workDone === undefined ? '' : `: ${oneLine(p.details.workDone, 120)}`
      return { text: `${contractor(directory, p.contractorId)} reported ${p.outcome.replace(/_/g, ' ')}${done}`, ...(p.details.cause === undefined ? {} : { reason: p.details.cause }) }
    }
    case 'ticket.merged':
      return { text: `${p.mergedTicketIds.length} ticket(s) merged into one (${p.scope.level})`, reason: p.reason }
    case 'ticket.closed':
      return { text: 'Ticket closed', reason: p.reason.replace(/_/g, ' ') }
    case 'ticket.reopened':
      return { text: 'Ticket reopened', reason: p.reason }
    case 'ticket.reminder_sent':
      return { text: `Reminder ${p.attempt} sent to ${contractor(directory, p.contractorId)}` }
    case 'ticket.external_synced':
      return { text: `Mirrored to ${p.system} (${p.operation})` }
    default:
      return undefined
  }
}

/** Lines for the events of the conversation and the agent. */
function caseLine(p: EventPayload, directory: Directory, actor: Actor): Line | undefined {
  switch (p.type) {
    case 'case.opened':
      return { text: `Case opened (${p.source ?? 'guest'}, ${p.channel}, ${p.language})` }
    case 'case.history_imported':
      return { text: `${p.messages.length} earlier message(s) taken over from the channel manager` }
    case 'guest.message_received':
      return { text: `${p.supersededWorkCheck ? 'Guest feedback on an earlier completion check' : 'Guest'}: ${oneLine(p.text, 140)}` }
    case 'guest.media_received':
      if (!p.capturedLive) return { text: `Guest sent a ${p.kind}` }
      return { text: `Guest sent a ${p.kind} (${p.origin === 'live_session' ? 'recorded in the live session' : 'camera capture reported by the app'})` }
    case 'case.classified':
      return { text: `Classified as ${p.category ?? 'unknown'} (${Math.round(p.confidence * 100)} %)` }
    case 'facts.asserted':
      return { text: `Facts (${p.source.replace(/_/g, ' ')}): ${p.assertions.map((a) => `${a.key}=${JSON.stringify(a.value)}`).join(', ')}` }
    case 'media.analyzed':
      return { text: `Media looked at: ${p.verdict}, ${p.findings.length} finding(s)` }
    case 'finding.confirmed':
      return { text: `Guest ${p.confirmed ? 'confirmed' : 'rejected'} finding ${p.index + 1} of a picture` }
    case 'decision.recorded':
      return {
        text: `Agent chose to ${actionText(p.chosen)}${p.executed ? '' : ' (not carried out)'}; policy: ${verdictText(p.policy)}`,
        reason: [p.rationale, verdictReason(p.policy)].filter((r): r is string => r !== undefined && r !== '').join(' · '),
      }
    case 'agent.message_sent':
      return { text: `Agent (${p.kind}): ${oneLine(p.text, 140)}` }
    case 'self_help.attempted':
      return { text: `Guest coached: ${humanize(p.stepId)} (attempt ${p.attempt})` }
    case 'self_help.result':
      return { text: `Self-help ${humanize(p.stepId)}: ${p.worked === true ? 'worked' : p.worked === false ? 'did not work' : 'unclear'}` }
    case 'plan.proposed':
      return { text: `Plan v${p.version} proposed with ${p.steps.length} step(s)` }
    case 'plan.confirmed':
      return { text: `Guest confirmed plan v${p.version}` }
    case 'plan.correction_requested':
      return { text: `Guest asked to correct the plan: ${oneLine(p.text, 120)}` }
    case 'resolution.check_sent':
      return { text: 'Asked the guest whether it is fixed' }
    case 'resolution.reported':
      return { text: `Guest says it ${p.worked ? 'works' : 'does not work yet'}` }
    case 'case.resolved':
      return { text: `Case resolved (confirmed by ${p.confirmedBy})` }
    case 'case.reopened':
      return { text: 'Case reopened', reason: p.reason.replace(/_/g, ' ') }
    case 'signal.raised':
      return { text: `Signal ${p.signal.replace(/_/g, ' ')} (level ${p.level})`, reason: p.evidence }
    case 'human.offered':
      return { text: 'Offered a person', reason: p.reason.replace(/_/g, ' ') }
    case 'human.offer_answered':
      return { text: `Guest ${p.accepted ? 'wants' : 'does not want'} a person` }
    case 'human.requested':
      return { text: 'Guest asked for a person' }
    case 'case.handed_over':
      return { text: `Handed over: ${p.summary.join(' / ')}`, reason: p.reason.replace(/_/g, ' ') }
    case 'case.taken_over':
      return { text: `${timelineStaffName(directory, p.staffId, actor)} took over` }
    case 'case.returned_to_agent':
      return { text: `${timelineStaffName(directory, p.staffId, actor)} gave the case back to the agent`, ...(p.note === undefined ? {} : { reason: p.note }) }
    case 'staff.message_sent':
      return { text: `${timelineStaffName(directory, p.staffId, actor)}: ${oneLine(p.text, 140)}` }
    case 'live.session_offered':
      return { text: 'Live session offered', reason: p.reason.replace(/_/g, ' ') }
    case 'live.session_started':
      return { text: 'Live session started' }
    case 'live.session_completed':
      return { text: `Live session ended (${p.endReason}): ${oneLine(p.summary.join(' / '), 140)}` }
    default:
      return undefined
  }
}

/** Lines for the back office, money, verification and the world around the case. */
function officeLine(p: EventPayload, directory: Directory, actor: Actor): Line | undefined {
  switch (p.type) {
    case 'question.asked':
      return { text: `Asked ${teamLabel(p.team, L)} (${p.urgency.replace('_', ' ')}): ${oneLine(p.text, 140)}`, reason: p.why }
    case 'question.case_added':
      return { text: 'Joined an open back-office question' }
    case 'question.answered':
      return { text: `${timelineStaffName(directory, p.staffId, actor)} answered: ${oneLine(p.understoodAs, 140)}` }
    case 'question.withdrawn':
      return { text: 'Back-office question withdrawn', reason: p.reason.replace(/_/g, ' ') }
    case 'knowledge.stored':
      return { text: `Stored ${p.kind} ${p.key} = ${JSON.stringify(p.value)} (${p.scope.level}, ${p.trust})` }
    case 'knowledge.retired':
      return { text: `${timelineStaffName(directory, p.staffId, actor)} retired a piece of knowledge`, reason: p.reason }
    case 'knowledge.conflict_detected':
      return { text: `Conflicting answer for ${p.key}` }
    case 'verification.requested':
      return { text: `One-time code sent (${p.purpose.replace(/_/g, ' ')}, ${p.channel})` }
    case 'verification.completed':
      return { text: `One-time code ${p.ok ? 'passed' : 'failed'} (${p.purpose.replace(/_/g, ' ')}, attempt ${p.attempts})` }
    case 'compensation.proposed':
      return { text: `Compensation ${p.ruleId} proposed: ${money(p.requested)}; policy: ${verdictText(p.policy)}`, ...(verdictReason(p.policy) === undefined ? {} : { reason: verdictReason(p.policy) }) }
    case 'compensation.decided':
      return { text: `Compensation ${p.approved ? 'approved' : 'rejected'}: ${money(p.amount)} (by ${p.by === 'policy' ? 'policy' : timelineStaffName(directory, p.by, actor)})` }
    case 'compensation.offered':
      return { text: `Compensation offered to the guest: ${money(p.amount)}` }
    case 'compensation.answered':
      return { text: `Guest ${p.accepted ? 'accepted' : 'declined'} the compensation` }
    case 'system_action.requested':
      return { text: `System action ${p.action.replace(/_/g, ' ')}; policy: ${verdictText(p.policy)}`, ...(verdictReason(p.policy) === undefined ? {} : { reason: verdictReason(p.policy) }) }
    case 'system_action.completed':
      return { text: `System action ${p.action.replace(/_/g, ' ')} ${p.ok ? 'done' : 'failed'}`, ...(p.detail === undefined ? {} : { reason: p.detail }) }
    case 'outbound.requested':
      return { text: `Message to ${p.to.kind} via ${p.channel} (${p.content.kind.replace('_', ' ')})` }
    case 'outbound.delivered':
      return { text: 'Message delivered' }
    case 'outbound.failed':
      return { text: 'Message could not be delivered', reason: p.reason }
    case 'security.flagged':
      return { text: `Security flag: ${p.kind.replace(/_/g, ' ')}`, reason: p.detail }
    case 'issue.detected':
      return { text: `Noticed: ${oneLine(p.summary, 140)}` }
    case 'issue.resolved':
      return { text: 'Issue no longer open', reason: p.reason.replace(/_/g, ' ') }
    case 'external.message_received':
      return { text: `${p.party.name} (${p.party.role}, ${p.channel}): ${oneLine(p.text, 140)}` }
    case 'external.message_interpreted':
      return { text: `Outside message read as ${p.intent}${p.requiresDecision ? ', decision needed' : ''}: ${oneLine(p.summary, 140)}` }
    case 'device.event_received':
      return { text: `Lock ${p.deviceId}: ${p.kind.replace(/_/g, ' ')}${p.batteryLevel === undefined ? '' : ` (${p.batteryLevel} %)`}` }
    case 'reservation.upserted':
      return { text: `Booking ${p.reservation.status}: ${p.reservation.checkIn} to ${p.reservation.checkOut}` }
    case 'stay.changed':
      return { text: `Stay ${p.change.replace(/_/g, ' ')}` }
    case 'job.updated':
      return { text: `Plan job "${oneLine(p.job.name, 80)}" ${p.change.replace(/_/g, ' ')}`, ...(p.reason === undefined ? {} : { reason: p.reason }) }
    case 'rule.proposed':
      return { text: `Rule proposed: ${oneLine(p.text, 140)}` }
    case 'rule.decided':
      return { text: `${timelineStaffName(directory, p.staffId, actor)} ${p.approved ? 'approved' : 'rejected'} a rule` }
    default:
      return undefined
  }
}

export function timelineEntry(event: EventEnvelope, directory: Directory): TimelineEntry {
  const p = event.payload
  const line = caseLine(p, directory, event.actor) ?? ticketLine(p, directory) ?? officeLine(p, directory, event.actor) ?? { text: humanize(p.type) }
  return {
    seq: event.seq,
    at: event.at,
    type: p.type,
    actor: event.actor.kind,
    text: line.text,
    ...(line.reason === undefined || line.reason === '' ? {} : { reason: line.reason }),
  }
}
