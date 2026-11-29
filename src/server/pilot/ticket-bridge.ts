import { createFieldJobs } from './field-jobs'
import { reviewCleaningSchedule } from '../crew/cleaning-schedule'
import { localWifiKey } from './wifi'
import { WIFI_CHECK } from '../../core/wifi'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { EventEnvelope, NewEvent, TicketCreated, TicketUpdated } from '../../core/contracts/events'
import type { TimeWindow } from '../../core/contracts/common'
import type { ContractorId, EventId, MessageId, TicketId } from '../../core/contracts/ids'
import { asId, isoTime } from '../../core/contracts/ids'
import type { Directory } from '../../core/contracts/reference'
import type { TicketState, WorldState } from '../../core/contracts/state'
import { latestReview } from '../voice-handover/proposal'
import { TICKET_STATUS_AFTER_REPORT } from '../../core/state/status'
import { pilotTicketActor, createMainYield, mainCaseFor, mainRoutingQuestion, MainStoreUnavailable, type MainCaseOwnership } from './main-ownership'
import { isReviewedRepair, priorRepairInstructions } from './repair-learning'
import { buildPilotJobCard, pilotIssueContext, routing } from './ticket-card'
import { createGuestProgress, visitTimeFormat } from './guest-progress'
import { createPilotAppointments, offeredWindows } from './appointments'
import { guestAvailability } from './appointment-times'
import { PilotConnectorResponseError, opaqueExternalId, type PilotTicketConnector, type PilotTicketPatch } from './ticket-connector'
import type { PilotStore } from './store'
export { createHttpPilotTicketConnector, type PilotTicketConnector } from './ticket-connector'

const key = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const fieldTeams = { maintenance: 'maintenance', cleaning: 'cleaning', local_team: 'local_ops' } as const
export const externalTicketIntent = (ticketId: TicketId) => 'pilot.ticket_submit.' + key('pilot-external',ticketId)
const stamp = z.iso.datetime({ precision: 3 })
const visit = z.strictObject({ from: stamp, to: stamp }).refine(w => w.from < w.to)
const identity = { externalId: opaqueExternalId, receiptId: opaqueExternalId, revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional() }
const receipt = z.discriminatedUnion('status', [
  z.strictObject({ ...identity, status: z.literal('offered'), windows: offeredWindows }),
  z.strictObject({ ...identity, status: z.literal('scheduled'), window: visit }),
  z.strictObject({ ...identity, status: z.enum(['accepted', 'done', 'needs_part', 'no_access']) }),
])
type Receipt = z.infer<typeof receipt>
type ReportResult = 'applied' | 'duplicate' | 'invalid' | 'unavailable'
type Mode = 'external' | 'simulated' | 'operational'

function approved(t: Pick<TicketState,'team'|'caseIds'|'scope'|'derivedFrom'>, prior: EventEnvelope[], world: WorldState) {
  if (!Object.values(fieldTeams).some(team => team === t.team) || t.caseIds.length !== 1) return false
  const c = world.cases[t.caseIds[0]]
  if (!c || t.scope.buildingId !== c.buildingId || 'unitId' in t.scope && t.scope.unitId !== c.unitId ||
    'reservationId' in t.scope && t.scope.reservationId !== c.reservationId) return false
  const rule = t.derivedFrom.workRuleId
  if (t.derivedFrom.playbookId === 'pilot_guest_plan') {
    const decision = prior.findLast(({ payload: p }) => (p.type === 'plan.confirmed' || p.type === 'plan.correction_requested') && p.caseId === c.id && p.planId === rule)
    if (decision?.payload.type !== 'plan.confirmed' || decision.actor.kind !== 'guest' || decision.actor.reservationId !== c.reservationId) return false
    const { planId, version } = decision.payload
    const proposal = prior.findLast(({ payload: p, seq }) => seq < decision.seq && p.type === 'plan.proposed' && p.caseId === c.id)
    return proposal?.payload.type === 'plan.proposed' && proposal.payload.planId === planId && proposal.payload.version === version &&
      proposal.payload.steps.some(step => step.kind === 'dispatch' && step.workRuleId === t.team)
  }
  if (t.derivedFrom.playbookId !== 'staff_voice_follow_up') return false
  const [task, ...evidence] = rule.split('/')
  const utterance = evidence.join('/')
  if (!Object.hasOwn(fieldTeams, task) || fieldTeams[task as keyof typeof fieldTeams] !== t.team) return false
  if (utterance.startsWith('answer/')) return prior.some(({ actor, payload: p }) => p.type === 'question.answered' &&
    actor.kind === 'staff' && actor.staffId === p.staffId && 'answer/' + p.questionId === utterance &&
    c.questionIds.includes(p.questionId) && world.questions[p.questionId]?.bundleKey.startsWith('voice/'))
  const review = latestReview(prior)
  return review?.status === 'approved' && review.steps.some(step => step.action.kind === 'task' && step.action.task === task && step.utterance === utterance)
}

/** A merge joins work, never permissions. Every case must trace through a trusted merge to its
 * original individually approved job for this building's shared equipment. */
export function approvedShared(t: TicketState, world: WorldState, store: PilotStore) {
  if (t.caseIds.length < 2 || t.scope.level !== 'building' || t.team !== 'maintenance' || t.category !== 'hot_water' || t.needsAccess) return false
  const related = new Set<TicketId>([t.id])
  const sources = new Set<TicketId>()
  const cases = new Set<string>()
  const histories = new Map(t.caseIds.map(id => [id, store.engine.eventsOfCase(id)]))
  const merges = [...new Map([...histories.values()].flat().map(e => [e.id,e])).values()].filter(e => e.payload.type === 'ticket.merged')
    .sort((a,b) => b.seq - a.seq)
  for (const e of merges) {
    const p = e.payload
    if (p.type !== 'ticket.merged' || !related.has(p.survivorTicketId)) continue
    if (p.scope.level !== 'building' || p.scope.buildingId !== t.scope.buildingId ||
        !(e.actor.kind === 'system' && e.actor.component === 'building-monitor' || e.actor.kind === 'agent' && e.actor.component === 'reconciler')) return false
    for (const id of p.mergedTicketIds) related.add(id)
  }
  if (related.size < 2) return false
  for (const ledger of histories.values()) {
    for (const e of ledger) {
      const p = e.payload
      if (p.type !== 'ticket.created' || !related.has(p.ticketId) || sources.has(p.ticketId)) continue
      if (p.scope.buildingId !== t.scope.buildingId || p.category !== t.category || p.team !== t.team || p.needsAccess || p.caseIds.length !== 1) return false
      const history = histories.get(p.caseIds[0])
      if (!history || !approved(p, history.filter(entry => entry.seq < e.seq), world)) return false
      sources.add(p.ticketId)
      cases.add(p.caseIds[0])
    }
  }
  return sources.size === related.size && cases.size === t.caseIds.length && new Set(t.caseIds.map(id=>world.cases[id]?.unitId)).size >= 2
}

function buildingCard(t: Pick<TicketState,'scope'>) {
  return { ...routing({ level:'building', buildingId:t.scope.buildingId }), title:'Inspect the building hot water supply',
    description:'Inspect the shared hot water equipment. Confirm restoration with the affected residents through the service team. This job covers common equipment only.' }
}

function changedCard(changes: TicketUpdated['changes']): PilotTicketPatch {
  const patch: PilotTicketPatch = {}
  if (changes.priority !== undefined) patch.priority = changes.priority
  if (changes.dueBy === null || stamp.safeParse(changes.dueBy).success) patch.dueBy = changes.dueBy
  if (changes.scope) Object.assign(patch, { unitId: null }, routing(changes.scope))
  return patch
}

// Old planning facts may carry a member ID. Keep personnel attribution inside operations.
const planFields = z.strictObject({
  eta:z.iso.datetime().nullable(),blocked:z.enum(['part','access','follow_up','guest_confirmation','capacity','overdue','waiting_on_prior_job','external_approval']).nullable(),
  confidence:z.enum(['low','medium','high']),team:z.enum(['maintenance','cleaning','local_ops','guest_comms','guest_experience','central_ops','finance']),
  memberId:z.string().nullable().optional(),
})
function latestPlanning(ledger: EventEnvelope[], ticket: TicketState) {
  const key = 'pilot.workload.estimate.' + ticket.id
  for (let i = ledger.length - 1; i >= 0; i--) {
    const estimate = ledger[i], p = estimate.payload
    if (estimate.actor.kind !== 'agent' || estimate.actor.component !== 'proactive' ||
        p.type !== 'facts.asserted' || p.source !== 'lookup' || p.caseId !== ticket.caseIds[0]) continue
    const field = p.assertions.findLast(f => f.key === key && f.provenance === 'system')
    if (!field) continue
    // The latest trusted assertion supersedes older revisions even when its value is unusable.
    if (typeof field.value !== 'string') return
    try {
      const v = planFields.parse(JSON.parse(field.value))
      return { estimate, patch: {revision:estimate.seq, estimatedCompletionAt:v.eta, confidence:v.confidence,
        waitingFor:v.blocked, responsibleTeam:v.team} }
    } catch { return }
  }
}

export function createPilotTicketBridge({ store, directory, mode = 'operational', connector, mainOwnsReservation, mainYield, simulatedDelayMs = 20 * 60_000, simulatedGuestUpdateMs }: {
  store: PilotStore; directory: Pick<Directory, 'listContractors'> & Partial<Pick<Directory, 'getBuilding' | 'getReservation'>>; mode?: Mode; connector?: PilotTicketConnector; mainOwnsReservation?: MainCaseOwnership; mainYield?: ReturnType<typeof createMainYield>; simulatedDelayMs?: number; simulatedGuestUpdateMs?: number
}) {
  if (mode === 'external' && !connector) throw new Error('External ticket connector is required')
  if (!Number.isSafeInteger(simulatedDelayMs) || simulatedDelayMs < 0 || simulatedDelayMs > 86_400_000) throw new Error('Invalid simulated delay')
  const system = 'pilot-' + mode
  const ownership = mainYield ?? createMainYield(store, mainOwnsReservation)
  const appointments = createPilotAppointments(store,directory,mode,connector)
  const publishDueGuestProgress = createGuestProgress(store, system, mode === 'simulated' ? simulatedGuestUpdateMs : undefined,
    id => directory.getBuilding?.(id)?.timezone, appointments.waitingFor)
  const actor = { kind: 'system', component: system } as const
  const command = (t: TicketState, op: string) => ({ idempotencyKey: key(system, t.id, op) })
  const synced = (t: TicketState, externalId: string, operation: 'create' | 'update' | 'close', causedBy: EventId): NewEvent =>
    ({ actor, causedBy, payload: { type: 'ticket.external_synced', ticketId: t.id, operation, externalId, system } })
  function assigned(t: TicketState): ContractorId {
    if (t.contractorId) return t.contractorId
    const original = store.engine.eventsOfCase(t.caseIds[0]).find(({payload:p}) =>
      p.type === 'ticket.external_synced' && p.ticketId === t.id && p.operation === 'create' && p.externalId === t.externalId)?.payload
    const createdBy = original?.type === 'ticket.external_synced' ? original.system : system
    if (createdBy === 'pilot-simulated' && t.team !== 'maintenance') {
      const known = directory.listContractors({ team: t.team, buildingId: t.scope.buildingId }).find(c => !c.external)
      if (known) return known.id
    }
    // A provider receipt identifies its team queue; it does not prove that a particular person wrote it.
    return asId<ContractorId>(createdBy + '-queue-' + t.team)
  }
  function candidates(ticket: TicketCreated, prior: EventEnvelope[]) {
    if (ticket.team !== 'maintenance') {
      return directory.listContractors({team:ticket.team,buildingId:ticket.scope.buildingId,skill:ticket.skill})
        .filter(c => !c.external).sort((a,b) => Number(b.kind === 'cleaning_partner') - Number(a.kind === 'cleaning_partner'))
    }
    const issue = pilotIssueContext(ticket, prior).kind
    // A hot-water complaint alone does not distinguish a heating fault from a faulty mixer.
    const skills = ticket.skill?.trim() ? [ticket.skill.trim()] : issue === 'tap' ? ['plumbing'] :
      issue === 'hot_water' ? ['heating', 'plumbing'] : issue === 'heating' ? ['heating'] : []
    if (!skills.length) return []
    const roster = directory.listContractors({ team: 'maintenance', buildingId: ticket.scope.buildingId, skill: skills[0] })
    return roster.filter(c => skills.every(skill => c.skills.includes(skill)) &&
      (!c.external || c.kind === 'technician' && c.serviceBuildingIds !== 'all' && c.serviceBuildingIds.includes(ticket.scope.buildingId)))
  }
  const fieldJobs = createFieldJobs({store,directory,enabled:mode !== 'simulated', reportEvents:eventsForReport,
    candidates:(t,ledger) => {
      const created = ledger.find(({payload:p}) => p.type === 'ticket.created' && p.ticketId === t.id)
      return created?.payload.type === 'ticket.created' ? candidates(created.payload,ledger.filter(e=>e.seq < created.seq)) : []
    },
  })
  function receiptMessageId(r: Receipt) { return asId<MessageId>('job-' + key(system, r.externalId, r.receiptId)) }
  function guestUpdates(
    ticket: TicketState,
    world: WorldState,
    textFor: (de: boolean, team: string) => string,
    kind: 'status' | 'check' = 'status',
  ): NewEvent[] {
    const events: NewEvent[] = []
    for (const caseId of ticket.caseIds) {
      const guestCase = world.cases[caseId]
      if (!guestCase || guestCase.status === 'resolved' || mainCaseFor(guestCase)) continue
      const de = guestCase.language.toLowerCase().startsWith('de')
      const names = de
        ? { maintenance: 'Die Haustechnik', cleaning: 'Das Reinigungsteam', local_ops: 'Das Team vor Ort' }
        : { maintenance: 'The maintenance team', cleaning: 'The cleaning team', local_ops: 'The local team' }
      const team = Object.hasOwn(names, ticket.team)
        ? names[ticket.team as keyof typeof names]
        : de ? 'Das zuständige Team' : 'The team'
      const text = textFor(de, team)
      if (kind === 'check') {
        events.push({ actor, payload: { type: 'resolution.check_sent', caseId, ticketIds: [ticket.id] } })
      }
      events.push({ actor, payload: {
        type: 'agent.message_sent', kind, caseId, messageId: store.ids.next('message'),
        text: mode === 'simulated' ? 'Simulation · ' + text : text, relatesTo: { ticketId: ticket.id },
      } })
    }
    return events
  }

  function eventsForReport(t: TicketState, r: Receipt, world: WorldState): NewEvent[] {
    if (t.status === 'closed' || t.status === 'done_unconfirmed') return []
    const ticketId = t.id
    const contractorId = assigned(t)
    if (t.derivedFrom.workRuleId === WIFI_CHECK && !['accepted','done'].includes(r.status)) return []
    if (r.status === 'offered') {
      if (t.caseIds.length !== 1 || t.scope.level === 'building') return []
      const c = world.cases[t.caseIds[0]]
      return c && t.team === 'maintenance' ? appointments.receive(c,t,r.receiptId,r.windows) : []
    }
    if (r.status === 'accepted') {
      if (!['open', 'dispatching', 'dispatched'].includes(t.status)) return []
      return [
        { actor, payload: { type: 'ticket.accepted', ticketId, contractorId } },
        ...guestUpdates(t, world, (de, team) => team + (de
          ? ' hat den Auftrag übernommen. Wir warten auf die nächste Rückmeldung.'
          : ' has accepted the job. We’re waiting for their next update.')),
      ]
    }
    if (r.status === 'scheduled') {
      const window = { from: isoTime(new Date(r.window.from)), to: isoTime(new Date(r.window.to)) }
      const review = reviewCleaningSchedule(world, t, store.clock.now(), window, store.ids)
      if (!review.allowed) return review.events
      if (t.status === 'scheduled' && t.window?.from === window.from && t.window.to === window.to) return review.events
      const changed = t.window && (t.window.from !== window.from || t.window.to !== window.to)
      const minutes = Math.ceil((Date.parse(window.from) - store.clock.now().valueOf()) / 60_000)
      const updates = guestUpdates(t, world, (de, team) => {
        const formatter = visitTimeFormat(de, directory.getBuilding?.(t.scope.buildingId)?.timezone)
        const range = formatter.formatRange(new Date(window.from), new Date(window.to))
        const when = minutes > 0 && minutes <= 120
          ? (de ? 'Beginn in etwa ' + minutes + ' Min.' : 'It starts in about ' + minutes + ' min.') : ''
        const message = de
          ? team + (changed ? ' hat das Zeitfenster verschoben.' : ' hat ein Zeitfenster bestätigt.')
          : team + (changed ? ' has changed the visit window.' : ' has confirmed a visit window.')
        return [message, range + '.', when].filter(Boolean).join(' ')
      })
      const events: NewEvent[] = []
      if (!t.acceptedAt) events.push({ actor, payload: { type: 'ticket.accepted', ticketId, contractorId } })
      events.push(...review.events, { actor, payload: { type: 'ticket.scheduled', ticketId, window, source: 'contractor' } }, ...updates)
      return events
    }
    if (t.status === 'awaiting_follow_up' && t.reports.at(-1)?.outcome === r.status) return []
    const report: NewEvent = { actor, payload: { type: 'ticket.work_reported', ticketId, contractorId,
      outcome: r.status, details: {}, confidence: 1, sourceMessageId: receiptMessageId(r) } }
    switch (r.status) {
      case 'needs_part':
        return [report, ...guestUpdates(t, world, (de, team) => team + (de
          ? ' braucht ein Ersatzteil. Wir warten auf eine Rückmeldung, wann die Arbeit weitergehen kann.'
          : ' needs a replacement part. We’re waiting to hear when work can continue.'))]
      case 'no_access':
        if (t.scope.level === 'building') return [report, ...guestUpdates(t, world, (de, team) => team + (de
          ? ' konnte die gemeinsame Anlage nicht erreichen. Der Auftrag bleibt offen.' : ' could not reach the shared equipment. The job remains open.'))]
        return [report, ...guestUpdates(t, world, (de, team) => team + (de
          ? ' konnte die Wohnung nicht betreten. Der Auftrag bleibt offen, bis der Zugang geklärt ist.'
          : ' could not get into the apartment. The job remains open while access is being clarified.'))]
      case 'done':
        return [report, ...guestUpdates(t, world, (de, team) => team + (de
          ? ' meldet die Arbeit als erledigt. Ist das Problem für dich gelöst?'
          : ' reports that the work is done. Is the issue resolved for you?'), 'check')]
    }
  }

  async function applyReport(r: Receipt, automatic = false): Promise<ReportResult> {
    const world = store.engine.world()
    const matched = Object.values(world.tickets).filter(t => t.externalId === r.externalId)
    if (matched.length !== 1) return 'unavailable'
    const matchedTicket = matched[0]
    for (const id of matchedTicket.caseIds) await ownership.refresh(id)
    const currentWorld = store.engine.world()
    const t = currentWorld.tickets[matchedTicket.id]
    if (!t || t.caseIds.some(id => mainCaseFor(currentWorld.cases[id]))) return 'unavailable'
    if (t.mergedInto || t.status === 'closed' || (t.caseIds.length > 1 && !approvedShared(t,world,store))) return 'unavailable'
    const ledger = store.engine.eventsOfCase(t.caseIds[0])
    if (!ledger.some(({ actor: a, payload: p }) => a.kind === 'system' && a.component === system &&
      p.type === 'ticket.external_synced' && p.ticketId === t.id && p.system === system &&
      p.operation === 'create' && p.externalId === r.externalId)) return 'unavailable'
    let result: ReportResult = 'duplicate'
    await store.transact(current => {
      const ticket = current.tickets[t.id]
      if (!ticket || ticket.externalId !== r.externalId || ticket.mergedInto || ticket.status === 'closed' ||
          (ticket.caseIds.length > 1 && !approvedShared(ticket,current,store))) return []
      const history = store.engine.eventsOfCase(ticket.caseIds[0])
      if (automatic && history.some(e => isReviewedRepair(e) && e.payload.ticketId === ticket.id)) return []
      const previous = history.findLast(({ actor, payload: p }) =>
        actor.kind === 'system' && actor.component === system && p.type === 'contractor.message_received' &&
        p.ticketId === ticket.id && /^receipt revision [0-9]+:/.test(p.text))
      if (previous?.payload.type === 'contractor.message_received') {
        const revision = Number(/^receipt revision ([0-9]+):/.exec(previous.payload.text)?.[1])
        if (r.revision === undefined || r.revision <= revision) return []
      }
      const events = eventsForReport(ticket, r, current)
      // A newer identical receipt advances the provider's revision, even when there is
      // nothing new to tell the guest. Otherwise a delayed intermediate receipt could undo it.
      if (!events.length && r.revision === undefined) return []
      if (events.length) result = 'applied'
      const version = r.revision === undefined ? '' : ' revision ' + r.revision
      const evidence: NewEvent = { actor, payload: { type: 'contractor.message_received', ticketId: t.id,
        contractorId: assigned(ticket), messageId: receiptMessageId(r), channelMessageId: r.receiptId,
        text: 'receipt' + version + ': ' + r.status, wasVoice: false, mediaIds: [] } }
      return [evidence, ...events]
    }, key(system, t.id, 'receipt', r.receiptId))
    return result
  }

  function ticketHistory(t: TicketState) {
    const events = t.caseIds.flatMap(id => store.engine.eventsOfCase(id))
    return [...new Map(events.map(e => [e.id,e])).values()].sort((a,b) => a.seq - b.seq)
  }
  async function cancelYielded(t: TicketState, ledger: EventEnvelope[]) {
    const externalId = t.externalId
    if (!externalId) {
      // The ticket may already have been closed locally after a lost create response. Never replay
      // create to discover whether the partner accepted it. Give staff one reconciliation item.
      const created = ledger.find(e => e.payload.type === 'ticket.created' && e.payload.ticketId === t.id)
      if (created?.payload.type !== 'ticket.created') return
      const originalCase = created.payload.caseIds[0], intent = 'pilot.ticket_submit.' + key(system,t.id)
      const submitted = ledger.some(e => e.actor.kind === 'system' && e.actor.component === system &&
        e.payload.type === 'facts.asserted' && e.payload.caseId === originalCase && e.payload.source === 'lookup' &&
        e.payload.assertions.some(a => a.key === intent && a.value === true && a.provenance === 'system'))
      if (!submitted) return
      await store.transact(current => {
        const ticket = current.tickets[t.id]
        if (!ticket || ticket.externalId || !ticket.caseIds.some(id=>mainCaseFor(current.cases[id]))) return []
        if (Object.values(current.questions).some(q=>q.bundleKey==='pilot-main-routing/'+ticket.id)) return []
        return [mainRoutingQuestion(store,ticket)]
      },'pilot-main-routing-reconcile/'+t.id)
      return
    }
    const closure = ledger.findLast(e => (e.payload.type === 'ticket.closed' && e.payload.ticketId === t.id) ||
      (e.payload.type === 'ticket.merged' && e.payload.mergedTicketIds.includes(t.id)))
    if (!closure) return
    const known = ledger.some(e => e.actor.kind === 'system' && e.actor.component === system && e.payload.type === 'ticket.external_synced' &&
      e.payload.ticketId === t.id && e.payload.operation === 'create' && e.payload.system === system && e.payload.externalId === externalId)
    if (!known || ledger.some(e => e.actor.kind === 'system' && e.actor.component === system && e.causedBy === closure.id &&
      e.payload.type === 'ticket.external_synced' && e.payload.operation === 'close' && e.payload.externalId === externalId)) return
    const cmd = command(t,closure.id)
    if (mode === 'external') await connector!.close(externalId,closure.payload.type === 'ticket.closed' ? closure.payload.reason : 'merged',cmd)
    await store.transact(() => [synced(t,externalId,'close',closure.id)],cmd.idempotencyKey)
  }
  async function syncTicket(t: TicketState, world: WorldState) {
    const ledger = ticketHistory(t)
    if (t.caseIds.some(id => mainCaseFor(world.cases[id]))) return cancelYielded(t,ledger)
    const created = ledger.find(({ payload: p }) => p.type === 'ticket.created' && p.ticketId === t.id)
    if (created?.payload.type !== 'ticket.created') return
    const creation = ledger.find(({ payload: p }) => p.type === 'ticket.external_synced' && p.ticketId === t.id && p.operation === 'create')
    const remoteWifi = created.actor.kind === 'system' && created.actor.component === 'pilot-case-engine' &&
      created.payload.derivedFrom.workRuleId === WIFI_CHECK && created.payload.category === 'wifi' &&
      created.payload.team === 'central_ops' && !created.payload.needsAccess && created.payload.scope.level === 'reservation' &&
      t.caseIds.length === 1 && created.payload.scope.reservationId === world.cases[t.caseIds[0]]?.reservationId
    if (remoteWifi) {
      const caseId = t.caseIds[0], marker = localWifiKey(t.id)
      if (world.cases[caseId]?.facts[marker]?.value === true) return
      // Previous releases sent local Wi-Fi jobs through the simulator. Adopt open local jobs,
      // including jobs created just before a restart. Preserve every real submission intent.
      if (mode !== 'external' && t.status !== 'closed' && !t.mergedInto) {
        const externalIntent = externalTicketIntent(t.id)
        await store.transact(current => {
          const cs = current.cases[caseId], job = current.tickets[t.id]
          if (!cs || !job || job.status === 'closed' || job.mergedInto || mainCaseFor(cs) ||
              cs.facts[marker]?.value === true || cs.facts[externalIntent]?.value === true) return []
          const receipts = store.engine.eventsOfCase(caseId).filter(e => e.payload.type === 'ticket.external_synced' && e.payload.ticketId === t.id)
          if (receipts.some(e => e.actor.kind !== 'system' || e.actor.component !== 'pilot-simulated' ||
              e.payload.type !== 'ticket.external_synced' || e.payload.system !== 'pilot-simulated')) return []
          if (job.externalId && !receipts.some(e => e.payload.type === 'ticket.external_synced' &&
              e.payload.operation === 'create' && e.payload.externalId === job.externalId)) return []
          return [{actor:pilotTicketActor,payload:{type:'facts.asserted',caseId,source:'lookup',assertions:[
            {key:marker,value:true,provenance:'system',at:isoTime(store.clock.now())}]} }]
        })
        return
      }
    }
    const shared = t.caseIds.length > 1
    if (shared ? !approvedShared(t,world,store) : !remoteWifi && !creation && !approved(t, ledger.filter(e => e.seq < created.seq), world)) return
    if (creation && (creation.payload.type !== 'ticket.external_synced' || creation.payload.system !== system)) return
    const makeKey = command(t, 'create')
    let externalId = t.externalId
    if (!creation) {
      if (externalId || (mode !== 'external' && world.cases[created.payload.caseIds[0]]?.facts[externalTicketIntent(t.id)]?.value === true)) return
      const intent = 'pilot.ticket_submit.' + key(system, t.id)
      const originalCaseId = created.payload.caseIds[0]
      const priorIntent = world.cases[originalCaseId]?.facts[intent]?.value === true
      if (t.status === 'closed' && !priorIntent) return
      // Earlier tickets in this sweep may have required network I/O. Recheck before any create,
      // including retrying a previously frozen request whose remote outcome is unknown.
      for (const id of t.caseIds) await ownership.refresh(id,true)
      const current = store.engine.world()
      if (t.caseIds.some(id => mainCaseFor(current.cases[id]))) return cancelYielded(current.tickets[t.id],ticketHistory(current.tickets[t.id]))
      if (mode === 'external') {
        // A create may be committed remotely even if its response is lost. Freeze the first submitted
        // instructions with its intent so subsequent case links, knowledge retirement or retries
        // cannot change the remote command. Legacy intents predate repair instructions.
        const caseId = created.payload.caseIds[0], original = created.payload
        const lessonKey = intent + '.repair_instructions', buildingKey = intent + '.building'
        await store.transact(current => {
          const active = current.tickets[t.id]
          if (current.cases[caseId]?.facts[intent]?.value === true || current.cases[caseId]?.facts[localWifiKey(t.id)]?.value === true || !active || active.externalId || active.status === 'closed' || active.mergedInto ||
              active.caseIds.some(id => mainCaseFor(current.cases[id]))) return []
          const building = active.caseIds.length > 1
          if (building && !approvedShared(active,current,store)) return []
          const lessons = building ? [] : priorRepairInstructions(store, { ...t, caseIds: original.caseIds, scope: original.scope }, created.seq).map(i => i.en)
          const at = isoTime(store.clock.now())
          return [{ actor, causedBy: created.id, payload: { type: 'facts.asserted', caseId, source: 'lookup',
            assertions: [{ key: intent, value: true, provenance: 'system', at },
              ...(building ? [{ key: buildingKey, value: true, provenance:'system' as const, at }] : []),
              ...(lessons.length ? [{ key: lessonKey, value: lessons, provenance: 'system' as const, at }] : [])] } }]
        })
        const saved = store.engine.eventsOfCase(caseId).find(e => e.causedBy === created.id && e.actor.kind === 'system' &&
          e.actor.component === system && e.payload.type === 'facts.asserted' && e.payload.assertions.some(a => a.key === intent && a.value === true))
        if (saved?.payload.type !== 'facts.asserted') return
        const frozen = saved.payload.assertions.find(a => a.key === lessonKey)?.value
        const communal = saved.payload.assertions.some(a => a.key === buildingKey && a.value === true)
        const card = communal ? { ...buildingCard(original), team:original.team, priority: original.priority, status:'open' as const } :
          buildPilotJobCard(original, store.engine.eventsOfCase(originalCaseId).filter(e => e.seq < created.seq), Array.isArray(frozen) ? frozen : [])
        externalId = opaqueExternalId.parse((await connector!.create(card, makeKey)).externalId)
      } else {
        externalId = (mode === 'operational' ? 'ARB-' : 'SIM-') + makeKey.idempotencyKey.slice(0, 24)
      }
      const assignedId = externalId
      let checked = true
      // Keep the acknowledged partner ID even if ownership becomes unreadable during the call.
      // This makes cancellation possible without ever reissuing the create after a transfer.
      try { for (const id of t.caseIds) await ownership.refresh(id,true) } catch { checked = false }
      await store.transact(latest => {
        if (Object.values(latest.tickets).some(other => other.id !== t.id && other.externalId === assignedId)) throw new Error('Ambiguous external reference')
        const active = latest.tickets[t.id]
        if (mode !== 'external' && (!active || active.externalId || latest.cases[originalCaseId]?.facts[externalTicketIntent(t.id)]?.value === true)) return []
        const notice = !remoteWifi && checked && active && !active.caseIds.some(id => mainCaseFor(latest.cases[id])) && active.status !== 'closed' && active.status !== 'done_unconfirmed' &&
          (active.caseIds.length === 1 || approvedShared(active,latest,store))
          ? guestUpdates(active, latest, (de, team) => team + (de
            ? ' hat einen neuen Auftrag im Ticketsystem. Wir warten auf die Bestätigung des Teams.'
            : ' has a new job in the ticket system. We’re waiting for the team to acknowledge it.'))
          : []
        const events = [synced(t, assignedId, 'create', created.id), ...notice]
        if (mode === 'operational' && checked && active?.status === 'open' && !active.contractorId && !active.mergedInto &&
            !active.caseIds.some(id => mainCaseFor(latest.cases[id])) &&
            latest.cases[originalCaseId]?.facts[externalTicketIntent(t.id)]?.value !== true) {
          const prior = ledger.filter(e => e.seq < created.seq)
          if (active.caseIds.length > 1 ? approvedShared(active,latest,store) : approved(active,prior,latest)) {
            // Outside firms require a named staff assignment. The responsible team owns the queue in the meantime.
            const member = candidates(created.payload as TicketCreated,prior).find(c => !c.external)
            events.push({actor,causedBy:created.id,payload:{type:'ticket.dispatched',ticketId:t.id,
              contractorId:member?.id ?? asId<ContractorId>(system+'-queue-'+active.team),channelMessageId:assignedId}})
          }
        }
        // Historic rehearsals keep their original assignment policy.
        if (mode === 'simulated' && checked && active?.team === 'maintenance' && active.status === 'open' &&
            !active.contractorId && !active.mergedInto && active.caseIds.length === 1 &&
            !mainCaseFor(latest.cases[originalCaseId]) && latest.cases[originalCaseId]?.facts[externalTicketIntent(t.id)]?.value !== true) {
          const prior = ledger.filter(e => e.seq < created.seq)
          if (approved(active, prior, latest)) {
            const technician = candidates(created.payload as TicketCreated, prior)[0]
            if (technician) events.push({ actor, causedBy: created.id, payload: {
              type: 'ticket.dispatched', ticketId: t.id, contractorId: technician.id, channelMessageId: assignedId,
            } })
          }
        }
        return events
      }, makeKey.idempotencyKey)
      const after = store.engine.world()
      if (!checked) return
      if (after.tickets[t.id].caseIds.some(id => mainCaseFor(after.cases[id])))
        return cancelYielded(after.tickets[t.id],ticketHistory(after.tickets[t.id]))
    }
    if (!externalId) return
    for (const e of ledger) {
      const p = e.payload
      const merged = p.type === 'ticket.merged' && p.mergedTicketIds.includes(t.id)
      const expanded = shared && p.type === 'ticket.merged' && p.survivorTicketId === t.id
      const reviewed = isReviewedRepair(e) && e.payload.ticketId === t.id
      if (!merged && !expanded && !reviewed && (!('ticketId' in p) || p.ticketId !== t.id || !['ticket.updated', 'ticket.closed', 'ticket.reopened'].includes(p.type))) continue
      if (ledger.some(receipt => receipt.causedBy === e.id && receipt.payload.type === 'ticket.external_synced' && receipt.payload.system === system)) continue
      const op = p.type === 'ticket.closed' || merged ? 'close' : 'update'
      const updateKey = command(t, e.id)
      if (mode === 'external') {
        if (expanded) await connector!.update(externalId, { ...buildingCard(t), unitId:null }, updateKey)
        else if (merged) await connector!.close(externalId, 'merged', updateKey)
        else if (p.type === 'ticket.closed') await connector!.close(externalId, p.reason, updateKey)
        else if (p.type === 'ticket.work_reported') await connector!.update(externalId, { status: TICKET_STATUS_AFTER_REPORT[p.outcome] }, updateKey)
        else if (p.type === 'ticket.reopened') await connector!.update(externalId, { status: 'open' }, updateKey)
        else if (p.type === 'ticket.updated') {
          const patch = changedCard(p.changes)
          if (remoteWifi && e.actor.kind === 'system' && e.actor.component === 'pilot-case-engine' && p.changes.brief)
            patch.description = p.changes.brief.problem.join(' ')
          if (shared && p.changes.scope) Object.assign(patch, buildingCard(t), {unitId:null})
          if (Object.keys(patch).length === 0) continue
          await connector!.update(externalId, patch, updateKey)
        }
      }
      const assignedId = externalId
      let checked = true
      // Persist the acknowledgement and withhold further updates if ownership changed during I/O.
      try { for (const id of t.caseIds) await ownership.refresh(id,true) } catch { checked = false }
      await store.transact(latest => {
        const active = latest.tickets[t.id]
        const notices = checked && expanded && creation && creation.seq < e.seq && active && approvedShared(active,latest,store)
          ? guestUpdates(active,latest,de=>de ? 'Das Team prüft die gemeinsame Warmwasserversorgung im Gebäude.' : 'The team is checking the shared hot water supply in the building.') : []
        return [synced(t, assignedId, op, e.id), ...notices]
      }, updateKey.idempotencyKey)
      if (!checked) return
      const after = store.engine.world()
      if (after.tickets[t.id].caseIds.some(id => mainCaseFor(after.cases[id])))
        return cancelYielded(after.tickets[t.id],ticketHistory(after.tickets[t.id]))
    }
    if (t.status === 'closed') return
    const appointmentLedger = store.engine.eventsOfCase(t.caseIds[0])
    if (remoteWifi) return
    if (await appointments.sync(t,appointmentLedger) || mode !== 'simulated') return
    if (appointmentLedger.some(e => isReviewedRepair(e) && e.payload.ticketId === t.id)) return
    const reopen = ledger.findLast(({ payload: p }) => p.type === 'ticket.reopened' && p.ticketId === t.id)
    const cycle = reopen?.id ?? created.id
    const current = store.engine.world().tickets[t.id]
    if (current.status === 'open' || current.status === 'dispatched' || current.status === 'accepted') {
      // In a human-led maintenance case the simulator operator can speak the technician's concrete times.
      const cs = world.cases[current.caseIds[0]]
      if (cs && current.team === 'maintenance' && current.derivedFrom.playbookId === 'staff_voice_follow_up' &&
          guestAvailability(cs.transcript,directory.getBuilding?.(cs.buildingId)?.timezone ?? 'UTC').size) return
      const from = store.clock.now().valueOf() + simulatedDelayMs
      await applyReport({ externalId, receiptId: 'schedule-' + key(cycle).slice(0, 24), status: 'scheduled',
        window: { from: isoTime(new Date(from)), to: isoTime(new Date(from + 15 * 60_000)) } }, true)
    }
    const scheduled = store.engine.world().tickets[t.id]
    const negotiated = appointmentLedger.some(e => e.actor.kind === 'system' && e.actor.component === 'pilot-appointments' &&
      e.payload.type === 'ticket.scheduled' && e.payload.ticketId === t.id)
    if (scheduled.status === 'scheduled' && scheduled.window && store.clock.now().valueOf() >= Date.parse(negotiated ? scheduled.window.to : scheduled.window.from)) {
      await applyReport({ externalId, receiptId: 'done-' + key(cycle).slice(0, 24), status: 'done' }, true)
    }
  }

  // A receiver may not implement optional planning metadata. Deliver lifecycle commands independently
  // and coalesce forecasts to the newest snapshot so an obsolete estimate never delays a job closure.
  const planningRetry = new Map<TicketId,{eventId:EventId;after:number}>()
  async function syncPlanning(t:TicketState) {
    if (mode!=='external' || !t.externalId || t.mergedInto || t.status==='closed') { planningRetry.delete(t.id); return }
    const ledger=store.engine.eventsOfCase(t.caseIds[0])
    const latest = latestPlanning(ledger,t)
    if (!latest || !ledger.some(e=>e.payload.type==='ticket.external_synced' && e.payload.operation==='create' && e.payload.ticketId===t.id && e.payload.system===system)) return
    const {estimate, patch} = latest
    const rejectedKey='pilot.workload.planning-rejected.'+t.id
    const refused=ledger.some(e=>e.actor.kind==='system' && e.actor.component===system && e.causedBy===estimate.id && e.payload.type==='facts.asserted' && e.payload.assertions.some(f=>f.key===rejectedKey))
    if (refused || ledger.some(e=>e.causedBy===estimate.id && e.payload.type==='ticket.external_synced' && e.payload.system===system)) return
    const retry=planningRetry.get(t.id), now=store.clock.now()
    if(retry?.eventId===estimate.id && retry.after>now.getTime()) return
    const ext=t.externalId, cmd=command(t,estimate.id)
    try {
      await connector!.update(ext,{planning:patch},cmd)
    } catch(error) {
      if(error instanceof PilotConnectorResponseError && [400,405,415,422].includes(error.status)){
        await store.transact(()=>[{actor,causedBy:estimate.id,payload:{type:'facts.asserted',caseId:t.caseIds[0],source:'lookup',
          assertions:[{key:rejectedKey,value:error.status,at:isoTime(now),provenance:'system'}]}}],cmd.idempotencyKey+'/rejected')
        planningRetry.delete(t.id)
      } else {
        planningRetry.set(t.id,{eventId:estimate.id,after:now.getTime()+30_000})
      }
      return
    }
    await store.transact(()=>[synced(t,ext,'update',estimate.id)],cmd.idempotencyKey)
    planningRetry.delete(t.id)
  }

  let running: Promise<void> | undefined
  let wakeAgain = false
  async function tick() {
    let completeRead = true, globalOutage = false
    try { await ownership.refresh() } catch (error) { completeRead = false; globalOutage = error instanceof MainStoreUnavailable }
    const world = store.engine.world()
    const failed: TicketId[] = []
    for (const t of Object.values(world.tickets)) {
      try {
        if (globalOutage && !t.caseIds.some(id => mainCaseFor(world.cases[id]))) { failed.push(t.id); continue }
        if (!completeRead && !t.caseIds.some(id => mainCaseFor(world.cases[id])))
          for (const id of t.caseIds) await ownership.refresh(id)
        await syncTicket(t,store.engine.world())
      } catch { failed.push(t.id) }
    }
    if (mode==='external') for (const t of Object.values(store.engine.world().tickets)) {
      if (failed.includes(t.id)) continue
      try { await syncPlanning(t) } catch { failed.push(t.id) }
    }
    if (completeRead) await publishDueGuestProgress(store.engine.world())
    if (failed.length) throw new Error('External ticket synchronization needs retry')
  }
  return { source: mode, appointments, fieldJobs, assignee: assigned,
    async simulateOffer(externalId: string, receiptId: string, windows: TimeWindow[]): Promise<ReportResult> {
      if (mode !== 'simulated') return 'unavailable'
      const parsed = receipt.safeParse({ externalId,receiptId,windows,status:'offered' })
      return parsed.success ? applyReport(parsed.data) : 'invalid'
    },
    sync(): Promise<void> {
      if (running) { wakeAgain = true; return running }
      running = (async () => {
        do { wakeAgain = false; await tick() } while (wakeAgain)
      })().finally(() => { running = undefined })
      return running
    },
    async report(raw: unknown): Promise<ReportResult> {
      const parsed = receipt.safeParse(raw)
      if (!parsed.success) return 'invalid'
      return mode === 'external' ? applyReport(parsed.data) : 'unavailable'
    },
  }
}
