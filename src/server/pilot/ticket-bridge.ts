import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { EventEnvelope, NewEvent, TicketUpdated } from '../../core/contracts/events'
import type { ContractorId, EventId, MessageId } from '../../core/contracts/ids'
import { asId, isoTime } from '../../core/contracts/ids'
import type { Directory } from '../../core/contracts/reference'
import type { TicketState, WorldState } from '../../core/contracts/state'
import { latestReview } from '../voice-handover/proposal'
import { buildPilotJobCard, routing } from './ticket-card'
import { opaqueExternalId, type PilotTicketConnector, type PilotTicketPatch } from './ticket-connector'
import type { PilotStore } from './store'
export { createHttpPilotTicketConnector, type PilotTicketConnector } from './ticket-connector'

const key = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const fieldTeams = { maintenance: 'maintenance', cleaning: 'cleaning', local_team: 'local_ops' } as const
const stamp = z.iso.datetime({ precision: 3 })
const visit = z.strictObject({ from: stamp, to: stamp }).refine(w => w.from < w.to)
const identity = { externalId: opaqueExternalId, receiptId: opaqueExternalId, revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional() }
const receipt = z.discriminatedUnion('status', [
  z.strictObject({ ...identity, status: z.literal('scheduled'), window: visit }),
  z.strictObject({ ...identity, status: z.enum(['accepted', 'done', 'needs_part', 'no_access']) }),
])
type Receipt = z.infer<typeof receipt>
type ReportResult = 'applied' | 'duplicate' | 'invalid' | 'unavailable'
type Mode = 'external' | 'simulated'

function approved(t: TicketState, prior: EventEnvelope[], world: WorldState) {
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

function changedCard(changes: TicketUpdated['changes']): PilotTicketPatch {
  const patch: PilotTicketPatch = {}
  if (changes.priority !== undefined) patch.priority = changes.priority
  if (changes.dueBy === null || stamp.safeParse(changes.dueBy).success) patch.dueBy = changes.dueBy
  if (changes.scope) Object.assign(patch, { unitId: null }, routing(changes.scope))
  return patch
}

export function createPilotTicketBridge({ store, directory, mode = 'simulated', connector, simulatedDelayMs = 20 * 60_000 }: {
  store: PilotStore; directory: Pick<Directory, 'listContractors'>; mode?: Mode; connector?: PilotTicketConnector; simulatedDelayMs?: number
}) {
  if (mode === 'external' && !connector) throw new Error('External ticket connector is required')
  if (!Number.isSafeInteger(simulatedDelayMs) || simulatedDelayMs < 0 || simulatedDelayMs > 86_400_000) throw new Error('Invalid simulated delay')
  const system = 'pilot-' + mode
  const actor = { kind: 'system', component: system } as const
  const command = (t: TicketState, op: string) => ({ idempotencyKey: key(system, t.id, op) })
  const synced = (t: TicketState, externalId: string, operation: 'create' | 'update' | 'close', causedBy: EventId): NewEvent =>
    ({ actor, causedBy, payload: { type: 'ticket.external_synced', ticketId: t.id, operation, externalId, system } })
  function assigned(t: TicketState): ContractorId {
    if (t.contractorId) return t.contractorId
    if (mode === 'simulated') {
      const known = directory.listContractors({ team: t.team, buildingId: t.scope.buildingId }).find(c => !c.external)
      if (known) return known.id
    }
    // A provider receipt identifies its team queue; it does not prove that a particular person wrote it.
    return asId<ContractorId>(system + '-queue-' + t.team)
  }
  function receiptMessageId(r: Receipt) { return asId<MessageId>('job-' + key(system, r.externalId, r.receiptId)) }
  function eventsForReport(t: TicketState, r: Receipt, world: WorldState): NewEvent[] {
    if (t.status === 'closed' || t.status === 'done_unconfirmed') return []
    const ticketId = t.id
    const contractorId = assigned(t)
    if (r.status === 'accepted') return ['open','dispatching','dispatched'].includes(t.status) ?
      [{ actor, payload: { type: 'ticket.accepted', ticketId, contractorId } }] : []
    if (r.status === 'scheduled') {
      const window = { from: isoTime(new Date(r.window.from)), to: isoTime(new Date(r.window.to)) }
      if (t.status === 'scheduled' && t.window?.from === window.from && t.window.to === window.to) return []
      const events: NewEvent[] = [...(!t.acceptedAt ? [{ actor, payload: { type: 'ticket.accepted' as const, ticketId, contractorId } }] : []),
        { actor, payload: { type: 'ticket.scheduled', ticketId, window, source: 'contractor' } }]
      const minutes = Math.ceil((Date.parse(window.from) - store.clock.now().valueOf()) / 60_000)
      for (const caseId of t.caseIds) {
        const c = world.cases[caseId]
        if (!c || c.status === 'resolved') continue
        const de = c.language.toLowerCase().startsWith('de')
        const time = minutes > 0 && minutes <= 120 ? (de ? 'in etwa ' + minutes + ' Min.' : 'in about ' + minutes + ' min') :
          new Intl.DateTimeFormat(de ? 'de-DE' : 'en-GB', { dateStyle: 'short', timeStyle: 'short', timeZone: 'UTC' }).format(new Date(window.from)) + ' UTC'
        const source = mode === 'simulated' ? (de ? 'Das simulierte Ticketsystem' : 'The simulated ticket system') : (de ? 'Das zuständige Team' : 'The team')
        const text = source + (de ? ' hat ein Zeitfenster bestätigt. Beginn ' : ' confirmed a time window starting ') + time + '.'
        events.push({ actor, payload: { type: 'agent.message_sent', kind: 'status', caseId, messageId: store.ids.next('message'), text, relatesTo: { ticketId } } })
      }
      return events
    }
    const message = receiptMessageId(r)
    const events: NewEvent[] = [{ actor, payload: { type: 'ticket.work_reported', ticketId, contractorId,
      outcome: r.status, details: {}, confidence: 1, sourceMessageId: message } }]
    if (r.status === 'done') for (const caseId of t.caseIds) {
      const c = world.cases[caseId]
      if (!c || c.status === 'resolved') continue
      const de = c.language.toLowerCase().startsWith('de')
      const text = mode === 'simulated' ? (de ? 'Im simulierten Ticketsystem ist die Arbeit als erledigt gemeldet. Ist das Problem für Sie gelöst?' :
        'The simulated ticket system reports the work is done. Is the issue resolved for you?') :
        (de ? 'Das zuständige Team meldet die Arbeit als erledigt. Ist das Problem für Sie gelöst?' : 'The team reports that the work is done. Is the issue resolved for you?')
      events.push({ actor, payload: { type: 'resolution.check_sent', caseId, ticketIds: [ticketId] } },
        { actor, payload: { type: 'agent.message_sent', caseId, messageId: store.ids.next('message'), text, kind: 'check', relatesTo: { ticketId } } })
    }
    return events
  }

  async function applyReport(r: Receipt): Promise<ReportResult> {
    const world = store.engine.world()
    const matched = Object.values(world.tickets).filter(t => t.externalId === r.externalId)
    if (matched.length !== 1) return 'unavailable'
    const t = matched[0]
    const ledger = store.engine.eventsOfCase(t.caseIds[0])
    if (!ledger.some(({ payload: p }) => p.type === 'ticket.external_synced' && p.ticketId === t.id && p.system === system &&
      p.operation === 'create' && p.externalId === r.externalId)) return 'unavailable'
    let result: ReportResult = 'duplicate'
    await store.transact(current => {
      const ticket = current.tickets[t.id]
      if (!ticket || ticket.externalId !== r.externalId) return []
      const previous = store.engine.eventsOfCase(ticket.caseIds[0]).findLast(({ actor, payload: p }) =>
        actor.kind === 'system' && actor.component === system && p.type === 'contractor.message_received' &&
        p.ticketId === ticket.id && /^receipt revision [0-9]+:/.test(p.text))
      if (previous?.payload.type === 'contractor.message_received') {
        const revision = Number(/^receipt revision ([0-9]+):/.exec(previous.payload.text)?.[1])
        if (r.revision === undefined || r.revision <= revision) return []
      }
      const events = eventsForReport(ticket, r, current)
      if (!events.length) return []
      result = 'applied'
      const version = r.revision === undefined ? '' : ' revision ' + r.revision
      const evidence: NewEvent = { actor, payload: { type: 'contractor.message_received', ticketId: t.id,
        contractorId: assigned(ticket), messageId: receiptMessageId(r), channelMessageId: r.receiptId,
        text: 'receipt' + version + ': ' + r.status, wasVoice: false, mediaIds: [] } }
      return [evidence, ...events]
    }, key(system, t.id, 'receipt', r.receiptId))
    return result
  }

  async function syncTicket(t: TicketState, world: WorldState) {
    const ledger = store.engine.eventsOfCase(t.caseIds[0])
    const created = ledger.find(({ payload: p }) => p.type === 'ticket.created' && p.ticketId === t.id)
    if (created?.payload.type !== 'ticket.created') return
    const creation = ledger.find(({ payload: p }) => p.type === 'ticket.external_synced' && p.ticketId === t.id && p.operation === 'create')
    if (!creation && !approved(t, ledger.filter(e => e.seq < created.seq), world)) return
    if (creation && (creation.payload.type !== 'ticket.external_synced' || creation.payload.system !== system)) return
    const makeKey = command(t, 'create')
    let externalId = t.externalId
    if (!creation) {
      if (externalId) return
      if (mode === 'simulated' && t.status === 'closed') return
      if (mode === 'external') {
        // A create may be committed remotely even if its response is lost. Persist the intent
        // before sending. If the case closes in between, recover its remote ID and then close it.
        const caseId = created.payload.caseIds[0]
        const intent = 'pilot.ticket_submit.' + key(system, t.id)
        await store.transact(current => {
          if (current.cases[caseId]?.facts[intent]?.value === true || current.tickets[t.id]?.status === 'closed') return []
          return [{ actor, causedBy: created.id, payload: { type: 'facts.asserted', caseId, source: 'lookup',
            assertions: [{ key: intent, value: true, provenance: 'system', at: isoTime(store.clock.now()) }] } }]
        })
        if (store.engine.world().cases[caseId]?.facts[intent]?.value !== true) return
      }
      externalId = mode === 'simulated' ? 'SIM-' + makeKey.idempotencyKey.slice(0, 24) :
        opaqueExternalId.parse((await connector!.create(buildPilotJobCard(created.payload, ledger.filter(e => e.seq < created.seq)), makeKey)).externalId)
      const assignedId = externalId
      await store.transact(latest => {
        if (Object.values(latest.tickets).some(other => other.id !== t.id && other.externalId === assignedId)) throw new Error('Ambiguous external reference')
        return [synced(t, assignedId, 'create', created.id)]
      }, makeKey.idempotencyKey)
    }
    if (!externalId) return
    for (const e of ledger) {
      const p = e.payload
      const merged = p.type === 'ticket.merged' && p.mergedTicketIds.includes(t.id)
      if (!merged && (!('ticketId' in p) || p.ticketId !== t.id || !['ticket.updated', 'ticket.closed', 'ticket.reopened'].includes(p.type))) continue
      if (ledger.some(receipt => receipt.causedBy === e.id && receipt.payload.type === 'ticket.external_synced' && receipt.payload.system === system)) continue
      const op = p.type === 'ticket.closed' || merged ? 'close' : 'update'
      const updateKey = command(t, e.id)
      if (mode === 'external') {
        if (merged) await connector!.close(externalId, 'merged', updateKey)
        else if (p.type === 'ticket.closed') await connector!.close(externalId, p.reason, updateKey)
        else if (p.type === 'ticket.reopened') await connector!.update(externalId, { status: 'open' }, updateKey)
        else if (p.type === 'ticket.updated') {
          const patch = changedCard(p.changes)
          if (Object.keys(patch).length === 0) continue
          await connector!.update(externalId, patch, updateKey)
        }
      }
      const assignedId = externalId
      await store.transact(() => [synced(t, assignedId, op, e.id)], updateKey.idempotencyKey)
    }
    if (mode !== 'simulated' || t.status === 'closed') return
    const reopen = ledger.findLast(({ payload: p }) => p.type === 'ticket.reopened' && p.ticketId === t.id)
    const cycle = reopen?.id ?? created.id
    const current = store.engine.world().tickets[t.id]
    if (current.status === 'open' || current.status === 'dispatched' || current.status === 'accepted') {
      const from = store.clock.now().valueOf() + simulatedDelayMs
      await applyReport({ externalId, receiptId: 'schedule-' + key(cycle).slice(0, 24), status: 'scheduled',
        window: { from: isoTime(new Date(from)), to: isoTime(new Date(from + 15 * 60_000)) } })
    }
    const scheduled = store.engine.world().tickets[t.id]
    if (scheduled.status === 'scheduled' && scheduled.window && store.clock.now().valueOf() >= Date.parse(scheduled.window.from)) {
      await applyReport({ externalId, receiptId: 'done-' + key(cycle).slice(0, 24), status: 'done' })
    }
  }

  let running: Promise<void> | undefined
  let wakeAgain = false
  async function tick() {
    const world = store.engine.world()
    const failed = []
    for (const t of Object.values(world.tickets)) {
      try { await syncTicket(t, world) } catch { failed.push(t.id) }
    }
    if (failed.length) throw new Error('External ticket synchronization needs retry')
  }
  return { source: mode,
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
