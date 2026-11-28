import type { EventEnvelope, NewEvent, TicketWorkReported } from '../../core/contracts/events'
import { asId, type CaseId, type ContractorId, type EventId, type MediaId, type MessageId, type TicketId } from '../../core/contracts/ids'
import type { TicketState, WorldState } from '../../core/contracts/state'
import { repairPartLabel, repairWorkIds, repairWorkLabels, type RepairVideoDraft } from './repair-video'
import { pilotIssueContext } from './ticket-card'
import type { PilotStore } from './store'
import { approvedShared } from './ticket-bridge'
import { repairGroupKey } from './repair-storage'

export class RepairReportConflict extends Error {}

const reporter = { kind: 'system', component: 'pilot-reviewed-repair' } as const
const outcome = { fixed: 'done', not_fixed: 'not_done', partial: 'partial', needs_part: 'needs_part', no_access: 'no_access' } as const
const results = { done: 'fixed', not_done: 'not_fixed', partial: 'partial', needs_part: 'needs_part', no_access: 'no_access', wrong_team: 'unknown' } as const
const guestUpdate = {
  fixed: {
    de: 'Das Team meldet die Reparatur als erledigt. Ist das Problem für dich gelöst?',
    en: 'The team reports that the repair is complete. Is the issue resolved for you?',
  },
  not_fixed: {
    de: 'Die Reparatur hat das Problem laut Team noch nicht behoben. Der Auftrag bleibt offen.',
    en: 'The team reports that the repair did not fix the issue. The job remains open.',
  },
  needs_part: {
    de: 'Das Team benötigt ein Ersatzteil. Der Auftrag bleibt offen, bis die Reparatur weitergehen kann.',
    en: 'The team needs a replacement part. The job remains open while the team arranges the next step.',
  },
  no_access: {
    de: 'Das Team hatte keinen Zugang. Der Auftrag bleibt offen, bis ein weiterer Besuch vereinbart ist.',
    en: 'The team could not gain access. The job remains open while another visit is arranged.',
  },
  partial: {
    de: 'Das Team hat einen Teil der Arbeiten abgeschlossen. Der Auftrag bleibt für die restlichen Arbeiten offen.',
    en: 'The team has completed part of the work. The job remains open for the remaining work.',
  },
}

export function reviewedRepairDraft(report: TicketWorkReported): RepairVideoDraft {
  const { workDone = '', cause = '', partNeeded = '', note = '' } = report.details
  return { workPerformed: workDone, failureReason: cause, part: partNeeded, nextAction: note, result: results[report.outcome] }
}

/** A report from this channel carries a technician confirmation and its actual proof. Adapter
 * receipts and extracted diagnoses cannot create lessons or suspend a job's simulator. */
export function isReviewedRepair(event: EventEnvelope): event is EventEnvelope<TicketWorkReported> {
  const p = event.payload
  return p.type === 'ticket.work_reported' && event.actor.kind === 'contractor' &&
    event.actor.contractorId === p.contractorId && p.details.proofMediaIds?.length === 1 &&
    p.sourceMessageId === 'repair-video/' + p.details.proofMediaIds[0]
}

const issueChecks = {
  tap: {
    de: 'Prüfen Sie vor einem weiteren Teiletausch die betroffene Armatur. Öffnen und schließen Sie den Hahn nach der Arbeit und prüfen Sie ihn auf erneutes Tropfen.',
    en: 'Inspect the affected fixture before replacing another part. Run and close the tap after the work, then check for fresh drips.',
  },
  wifi: {
    de: 'Prüfen Sie die Verbindung an einem betroffenen Gerät vor und nach der Arbeit.',
    en: 'Test the connection on an affected device before and after the work.',
  },
  hot_water: {
    de: 'Prüfen Sie die Warmwasserversorgung an der betroffenen Entnahmestelle vor und nach der Arbeit.',
    en: 'Check the hot water supply at the affected fixture before and after the work.',
  },
  cleanliness: {
    de: 'Prüfen Sie den betroffenen Gegenstand oder Bereich nach der Reinigung erneut.',
    en: 'Recheck the affected item or area after cleaning.',
  },
}
const otherRepairCategories = ['access', 'appliance', 'electricity', 'heating', 'smoke_detector', 'water_leak']
const genericCheck = {
  de: 'Prüfen Sie den gemeldeten Fehler vor einem erneuten Versuch und testen Sie die Funktion nach der Arbeit.',
  en: 'Inspect the reported fault before repeating the work and test the equipment afterwards.',
}

function issueOf(store: PilotStore, ticket: TicketState) {
  if (ticket.caseIds.length !== 1 || ticket.scope.level === 'building' || !['maintenance', 'cleaning'].includes(ticket.team)) return
  const ledger = store.engine.eventsOfCase(ticket.caseIds[0])
  const creation = ledger.find(e => e.payload.type === 'ticket.created' && e.payload.ticketId === ticket.id)
  if (creation?.payload.type !== 'ticket.created') return
  const category = creation.payload.category
  const createdAtSeq = creation.seq
  const { kind, subject } = pilotIssueContext(creation.payload, ledger.filter(e => e.seq < creation.seq))
  if (ticket.team === 'maintenance' && otherRepairCategories.includes(category)) return { kind: category, subject, createdAtSeq }
  if (kind) return { kind, subject, createdAtSeq }
}

const wrongPart = ['Ersatzteil passt nicht', 'Replacement part does not fit']
const leakPersists = ['Undichtigkeit besteht weiterhin', 'Leak persists']
function reportedReason(report: TicketWorkReported, labels: string[]) {
  return (report.details.cause ?? '').split('\n').some(line => labels.includes(line.trim()))
}

function reportedFailure(report: TicketWorkReported) {
  if (report.outcome === 'not_done') return true
  return ['needs_part', 'partial'].includes(report.outcome) &&
    (reportedReason(report, wrongPart) || reportedReason(report, leakPersists))
}

type ReviewInput = { caseId: CaseId; ticketId: TicketId; contractorId: ContractorId; mediaId: MediaId; draft: RepairVideoDraft; groupKey?:string }

function precedent(store: PilotStore, ticket: TicketState, source: TicketWorkReported, by: 'technician' | 'guest'): NewEvent[] {
  const issue = issueOf(store, ticket)
  if (!issue || ticket.scope.level === 'building') return []
  const { unitId, buildingId } = ticket.scope
  return [{ actor: reporter, payload: {
    type: 'knowledge.stored', knowledgeId: store.ids.next('knowledge'), kind: 'precedent', trust: 'reported',
    author: by === 'guest' ? { kind: 'agent' } : { kind: 'contractor', contractorId: source.contractorId }, sourceTicketId: ticket.id,
    scope: { level: 'unit', unitId, buildingId }, key: ['pilot', 'repair', ticket.team, issue.kind, issue.subject ?? 'unit', by].join('.'),
    // Only exact catalogued work labels survive review into a reusable brief. Custom notes stay on their ticket.
    value: repairWorkIds(source.details.workDone ?? ''), note: source.sourceMessageId,
  } }]
}

export function reviewedRepairEvents(store: PilotStore, world: WorldState, input: ReviewInput): NewEvent[] {
  const { caseId, ticketId, contractorId, mediaId, draft } = input
  const ticket = world.tickets[ticketId], c = world.cases[caseId]
  const shared = Boolean(ticket && ticket.caseIds.length > 1)
  if (!ticket || !c || ['closed','declined'].includes(ticket.status) || ticket.mergedInto ||
      (shared ? input.groupKey !== repairGroupKey(ticket.caseIds) || !approvedShared(ticket,world,store) : ticket.scope.level === 'building' || Boolean(input.groupKey)) ||
      ticket.caseIds[0] !== caseId || !c.ticketIds.includes(ticketId) ||
      ticket.scope.buildingId !== c.buildingId || ('unitId' in ticket.scope && ticket.scope.unitId !== c.unitId) ||
      ('reservationId' in ticket.scope && ticket.scope.reservationId !== c.reservationId) ||
      (ticket.contractorId && ticket.contractorId !== contractorId) || !mediaId || !Object.hasOwn(outcome, draft.result) || draft.result === 'unknown') {
    throw new RepairReportConflict('Repair review no longer matches this job')
  }
  const linked = ticket.caseIds.map(id=>world.cases[id])
  if (linked.some(cs=>!cs || !cs.ticketIds.includes(ticketId) || cs.buildingId!==ticket.scope.buildingId))
    throw new RepairReportConflict('Repair review no longer matches this building')
  const active = linked.filter(cs=>cs.status!=='resolved')
  if (!active.length) throw new RepairReportConflict('All related guest cases have closed')
  const actor = { kind: 'contractor', contractorId } as const
  const sourceMessageId = asId<MessageId>('repair-video/' + mediaId)
  const report: TicketWorkReported = { type: 'ticket.work_reported', ticketId, contractorId,
    outcome: outcome[draft.result], sourceMessageId, confidence: 1, details: {
      workDone: draft.workPerformed, cause: draft.failureReason, partNeeded: draft.part, note: draft.nextAction, proofMediaIds: [mediaId],
    } }
  const events: NewEvent[] = [
    { actor, payload: { type: 'contractor.message_received', ticketId, contractorId, messageId: sourceMessageId,
      channelMessageId: sourceMessageId, text: 'Technician confirmed the video report.', wasVoice: false, mediaIds: [mediaId] } },
    { actor, payload: report },
  ]
  if (!shared && reportedFailure(report)) events.push(...precedent(store, ticket, report, 'technician'))
  for (const cs of active) {
    if (draft.result === 'fixed') events.push({ actor: reporter, payload: { type: 'resolution.check_sent', caseId:cs.id, ticketIds: [ticketId] } })
    events.push({ actor: reporter, payload: { type: 'agent.message_sent', caseId:cs.id, messageId: store.ids.next('message'),
      kind: draft.result === 'fixed' ? 'check' : 'status', relatesTo: { ticketId },
      text: guestUpdate[draft.result][cs.language.toLowerCase().startsWith('de') ? 'de' : 'en'],
    } })
  }
  return events
}

/** Called only in the guest's explicit negative-resolution transaction when a single job is in question. */
export function disputedRepairEvents(store: PilotStore, ticket: TicketState): NewEvent[] {
  const ledger = store.engine.eventsOfCase(ticket.caseIds[0])
  const latest = ledger.findLast(e => e.payload.type === 'ticket.work_reported' && e.payload.ticketId === ticket.id)
  const check = ledger.findLast(e => e.payload.type === 'resolution.check_sent')
  if (!latest || !isReviewedRepair(latest) || latest.payload.outcome !== 'done' || check?.payload.type !== 'resolution.check_sent' ||
      check.seq <= latest.seq || check.payload.ticketIds.length !== 1 || check.payload.ticketIds[0] !== ticket.id) return []
  return precedent(store, ticket, latest.payload, 'guest').map(event => ({ ...event, causedBy: latest.id }))
}

export interface RepairInstruction { de: string; en: string; sourceTicketId: TicketId; sourceEventId: EventId }

/** beforeSeq pins remote creates to the evidence available at original ticket creation (including retries). */
export function priorRepairInstructions(store: PilotStore, ticket: TicketState, beforeSeq = Infinity): RepairInstruction[] {
  const world = store.engine.world()
  const target = world.cases[ticket.caseIds[0]], scope = ticket.scope
  if (!target || scope.level === 'building' || scope.unitId !== target.unitId || scope.buildingId !== target.buildingId) return []
  const issue = issueOf(store, ticket)
  if (!issue) return []
  const prefix = ['pilot', 'repair', ticket.team, issue.kind, ''].join('.')
  const matching = Object.values(world.knowledge).filter(entry => !entry.retired && entry.kind === 'precedent' && entry.trust === 'reported' &&
    entry.key.startsWith(prefix) && entry.scope.level === 'unit' && entry.scope.unitId === scope.unitId && entry.scope.buildingId === scope.buildingId)
  const found: { seq: number; instruction: RepairInstruction }[] = []
  for (const entry of matching) {
    const [subject, by] = entry.key.slice(prefix.length).split('.')
    if (issue.subject && subject !== 'unit' && subject !== issue.subject) continue
    if (by !== 'guest' && by !== 'technician') continue
    const previous = entry.sourceTicketId && world.tickets[entry.sourceTicketId]
    if (!previous || previous.caseIds.length !== 1) continue
    const ledger = store.engine.eventsOfCase(previous.caseIds[0])
    const report = ledger.find(e => isReviewedRepair(e) && e.payload.ticketId === previous.id && e.payload.sourceMessageId === entry.note)
    if (!report || !isReviewedRepair(report)) continue
    const evidence = by === 'guest' && report.payload.outcome === 'done'
      ? ledger.find(e => e.seq > report.seq && e.actor.kind === 'guest' && e.payload.type === 'ticket.reopened' &&
          e.payload.ticketId === previous.id && e.payload.reason === 'guest_reported_again')
      : by === 'technician' && reportedFailure(report.payload) ? report : undefined
    if (!evidence || evidence.seq >= beforeSeq) continue
    const actions = repairWorkIds(report.payload.details.workDone ?? '').map(id => repairWorkLabels[id])
    const incompatible = by === 'technician' && reportedReason(report.payload, wrongPart)
    const part = repairPartLabel(report.payload.details.partNeeded ?? '')
    const check = Object.hasOwn(issueChecks, issue.kind) ? issueChecks[issue.kind as keyof typeof issueChecks] : genericCheck
    const instruction = (language: 'de' | 'en') => {
      const text = language === 'de'
        ? by === 'guest' ? 'Ein Gast bestätigte nach dem letzten Reparaturversuch, dass der Fehler weiter bestand.' : 'Das Team meldete einen erfolglosen Reparaturversuch in dieser Wohnung.'
        : by === 'guest' ? 'A guest reported that the issue persisted after a previous repair in this unit.' : 'The team reported an unsuccessful repair in this unit.'
      const work = actions.map(a => language === 'de' ? '„' + a.de + '“' : '“' + a.en + '”').join(', ')
      const actionText = work ? (language === 'de' ? 'Im vorherigen Bericht steht ' + work + '.' : 'The previous report records ' + work + '.') : ''
      const component = part ? (language === 'de' ? 'Im Bericht wird das Teil „' + part.de + '“ genannt.' : 'The report lists the part “' + part.en + '”.') : ''
      const fit = incompatible ? (language === 'de'
        ? 'Ein Ersatzteil passte beim vorherigen Besuch nicht. Prüfen Sie Modell und Maße vor der Teileauswahl.'
        : 'A replacement part did not fit on the previous visit. Check the model and dimensions before selecting a part.') : ''
      return [text, actionText, component, fit, check[language]].filter(Boolean).join(' ')
    }
    found.push({ seq: evidence.seq, instruction: { de: instruction('de'), en: instruction('en'), sourceTicketId: previous.id, sourceEventId: evidence.id } })
  }
  // The latest relevant failed attempt is enough to guide a visit without filling the next job with old history.
  return found.sort((a, b) => b.seq - a.seq).slice(0, 1).map(item => item.instruction)
}

/** A previous extraction mistake can withhold a repeated success claim. Only the current reviewer
 * can determine the new outcome. The original extraction and both reports remain untouched. */
export function needsOutcomeReview(store: PilotStore, ticket: TicketState, draft: RepairVideoDraft): boolean {
  if (draft.result !== 'fixed' || ticket.scope.level === 'building') return false
  const actions = repairWorkIds(draft.workPerformed)
  if (!actions.length) return false
  const target = issueOf(store, ticket), scope = ticket.scope, world = store.engine.world()
  const currentCase = world.cases[ticket.caseIds[0]]
  if (!target || currentCase?.unitId !== scope.unitId || currentCase.buildingId !== scope.buildingId) return false

  for (const previous of Object.values(world.tickets)) {
    if (previous.id === ticket.id || previous.team !== ticket.team || !previous.reports.length ||
        previous.caseIds.length !== 1 || previous.scope.level === 'building' ||
        previous.scope.unitId !== scope.unitId || previous.scope.buildingId !== scope.buildingId) continue
    const caseId = previous.caseIds[0], previousCase = world.cases[caseId]
    if (previousCase?.unitId !== scope.unitId || previousCase.buildingId !== scope.buildingId) continue
    const issue = issueOf(store, previous)
    if (issue?.kind !== target.kind || issue.subject !== target.subject) continue
    const corrected = store.engine.eventsOfCase(caseId).filter(isReviewedRepair).filter(event =>
      event.seq < target.createdAtSeq && event.payload.ticketId === previous.id &&
      ['not_done', 'partial', 'needs_part', 'no_access'].includes(event.payload.outcome))
    for (const { payload: report } of corrected) {
      const id = report.details.proofMediaIds![0]
      const original = store.repairs.get({ caseId, ticketId: previous.id, contractorId: report.contractorId }, id)
      if (!original?.reviewed || original.narration !== 'extracted' || original.draft.result !== 'fixed') continue
      const predicted = repairWorkIds(original.draft.workPerformed)
      if (actions.length === predicted.length && actions.every((action, i) => action === predicted[i])) return true
    }
  }
  return false
}
