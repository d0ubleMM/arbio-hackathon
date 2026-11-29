import { serviceReplyTo } from '../../core/service-recovery/state'
import { createPilotWifi, type PilotWifiOptions } from './wifi'
import { WIFI_CHECK, freshWifiEpisode, reportsWifiFault, wifiRestoredText } from '../../core/wifi'
import { heatingReply, legacyHeatingComplaint } from './heating'
import { mainCaseFor, pilotTicketActor } from './main-ownership'
import type { CaseId, MediaId, PlanId, ReservationId } from '../../core/contracts/ids'
import { isoTime } from '../../core/contracts/ids'
import type { NewEvent, TicketCreated } from '../../core/contracts/events'
import type { Directory } from '../../core/contracts/reference'
import type { CaseState, TicketState, WorldState } from '../../core/contracts/state'
import type { Redactor } from '../../core/contracts/security'
import { callLifecycle } from '../voice-handover/coordinator'
import { latestReview } from '../voice-handover/proposal'
import { disputedRepairEvents } from './repair-learning'
import { hotWaterEvidence } from './workload-operations'
import type { PilotStore } from './store'
import { pilotEmergencyAssessment, type createPilotIntelligence, type PilotAssessment } from './intelligence'

const bot = { kind: 'agent', component: 'decision' } as const
const guest = (c: CaseState) => ({ kind: 'guest', reservationId: c.reservationId }) as const
export class PilotConflict extends Error {}
export function shortHeadline(c: CaseState) {
  return (
    c.guestSummary.at(-1) ??
    c.transcript.find((m) => m.from === 'guest')?.text ??
    (c.language.startsWith('de') ? 'Neue Gastmeldung' : 'New guest case')
  ).slice(0, 140)
}
export function guestPlanEvent(store: PilotStore, c: CaseState, plan: NonNullable<PilotAssessment['plan']>, understanding: string, newMedia?: MediaId): NewEvent {
  const evidence = c.media.map(m => m.mediaId)
  if (newMedia) evidence.push(newMedia)
  return { actor: bot, payload: {
    type: 'plan.proposed', caseId: c.id, planId: store.ids.next('plan'), version: (c.plan?.version ?? 0) + 1,
    understanding: [understanding], steps: [{id: plan.team, label: plan.title, kind: 'dispatch', workRuleId: plan.team}],
    asks: [], basedOnFacts: [], findingMediaIds: evidence,
  }}
}
export function createPilotCases(
  store: PilotStore,
  directory: Directory,
  redactor: Redactor,
  intelligence: ReturnType<typeof createPilotIntelligence>,
  wifiOptions: PilotWifiOptions = {},
) {
  const wifi = createPilotWifi(store, directory, wifiOptions)
  const message = (
    c: CaseState,
    text: string,
    kind: 'info' | 'status' | 'check' | 'instruction' | 'question' | 'holding' | 'safety' = 'info',
    mediaStep?: string,
  ): NewEvent => ({
    actor: bot,
    payload: { type: 'agent.message_sent', caseId: c.id, messageId: store.ids.next('message'), kind, text,
      ...(mediaStep && {relatesTo: {stepId: mediaStep, mediaPurpose: 'device_error'}}) },
  })
  function keepChecking(c: CaseState, job: TicketState): NewEvent[] {
    const events: NewEvent[] = []
    if (job.status === 'done_unconfirmed') {
      events.push({actor:guest(c), payload:{type:'ticket.reopened',ticketId:job.id,reason:'guest_reported_again'}})
    }
    events.push(message(c,c.language.startsWith('de')
      ? 'Das Ticket bleibt offen. Unser Team prüft die Verbindung weiter.'
      : 'Your ticket is still open. Our team is continuing the check.', 'status'))
    return events
  }
  const now = () => isoTime(store.clock.now())
  const event = (c: CaseState, a: PilotAssessment): NewEvent[] => {
    const id = c.id
    const model = {
      provider: a.source,
      model: a.source === 'gemini' ? 'bounded-selection' : 'pilot-playbook',
    }
    const result: NewEvent[] = [
      {
        actor: bot,
        payload: {
          type: 'case.classified',
          caseId: id,
          playbookId: a.kind,
          category: a.kind,
          confidence: 1,
          model,
        },
      },
      {
        actor: bot,
        payload: {
          type: 'facts.asserted',
          caseId: id,
          source: 'perception',
          tone: a.tone,
          assertions: [],
          model,
        },
      },
      message(
        c,
        a.reply,
        a.action === 'handover'
          ? 'holding'
          : a.action === 'instruct_guest'
            ? 'instruction'
            : a.action === 'check_resolution'
              ? 'check'
              : 'question',
        a.action === 'request_media' ? a.stepId : undefined,
      ),
    ]
    if (a.escalation)
      result.push({
        actor: bot,
        payload: {
          type: 'case.handed_over',
          caseId: id,
          reason: a.escalation,
          summary: [
            ...c.transcript
              .filter((t) => t.from === 'guest')
              .slice(-2)
              .map((t) => t.text),
            a.staffTip,
          ],
        },
      })
    if (a.stepId && a.action === 'instruct_guest')
      result.push({
        actor: bot,
        payload: {
          type: 'self_help.attempted',
          caseId: id,
          stepId: a.stepId,
          attempt: c.selfHelp.filter((s) => s.stepId === a.stepId).length + 1,
          via: 'chat',
        },
      })
    if (a.action === 'check_resolution')
      result.push({ actor: bot, payload: { type: 'resolution.check_sent', caseId: id, ticketIds: [] } })
    if (a.action === 'propose_plan' && a.plan && !c.ticketIds.length && c.plan?.status !== 'proposed')
      result.push(guestPlanEvent(store, c, a.plan, a.reply))
    return result
  }
  const engine = {
    ...store.engine,
    async submit(events: NewEvent[], when?: (world: WorldState) => boolean) {
      const first = events.find((e) => e.payload.type === 'guest.message_received')
      if (first?.payload.type !== 'guest.message_received') return store.engine.submit(events, when)
      const p = first.payload,
        c = store.engine.world().cases[p.caseId]
      if (!c) throw new PilotConflict()
      const emergency = pilotEmergencyAssessment(c, p.text, directory)
      if (emergency) return store.transact(w => {
        if (when && !when(w)) return []
        const current = w.cases[p.caseId]
        if (!current) throw new PilotConflict()
        // The call coordinator may already have prepared an ordinary handover for this same guest turn.
        const turn = events.filter(({ actor, payload }) => !(actor.kind === 'agent' && actor.component === 'signals' &&
          payload.type === 'case.handed_over' && payload.caseId === p.caseId &&
          (payload.reason === 'guest_requested' || payload.reason === 'guest_distress')))
        if (current.status === 'resolved') turn.unshift({ actor: guest(current), payload: { type: 'case.reopened', caseId: p.caseId, reason: 'guest_reported_again' } })
        return [...turn, message(current, emergency.reply, 'safety'),
          { actor: bot, payload: { type: 'case.handed_over', caseId: p.caseId, reason: 'safety', summary: [emergency.staffTip] } }]
      }, 'pilot.turn/' + p.messageId)
      if (events.some(e => e.payload.type === 'case.handed_over')) return store.engine.submit(events, when)
      if (serviceReplyTo(c, p)) return store.engine.submit(events, when)
      const recurrence = c.status === 'resolved' && c.playbookId === 'wifi' && reportsWifiFault(p.text)
      const episode = (state: CaseState): CaseState => recurrence ? {
        ...state, ...freshWifiEpisode(state), status:'open', resolution:{reopenCount:state.resolution.reopenCount + 1},
      } : state
      const ledger = store.engine.eventsOfCase(c.id)
      if (
        c.owner.kind === 'staff' ||
        callLifecycle(ledger).phase !== 'assistant' ||
        latestReview(ledger)?.status === 'review' ||
        (c.status === 'resolved' && !recurrence)
      )
        return store.engine.submit(events, when)
      const assessment = await intelligence.assess(episode(c), redactor.forReservation(c.reservationId)(p.text))
      if (when && assessment.action === 'diagnose_wifi' && !when(store.engine.world())) return []
      const report = assessment.action === 'diagnose_wifi' ? await wifi.inspect(c) : []
      return store.transact((w) => {
        if (when && !when(w)) return []
        const stored = w.cases[c.id]
        if (!stored || (stored.status === 'resolved') !== recurrence || stored.resolution.reopenCount !== c.resolution.reopenCount) throw new PilotConflict()
        const current = episode(stored)
        const history = store.engine.eventsOfCase(c.id)
        if (
          current.owner.kind === 'staff' ||
          callLifecycle(history).phase !== 'assistant' ||
          latestReview(history)?.status === 'review'
        )
          return events
        const turn: NewEvent[] = recurrence ? [
          {actor:guest(current),payload:{type:'case.reopened',caseId:c.id,reason:'guest_reported_again'}}, ...events,
        ] : events
        if (assessment.action === 'diagnose_wifi') {
          const job = wifi.existing(current,w)
          if (job) return [...turn, ...keepChecking(current,job)]
          return [...turn, ...event(current, assessment), ...wifi.open(current, w, report)]
        }
        const job = wifi.existing(current,w)
        if (current.playbookId === 'wifi' && (wifiRestoredText(p.text) || assessment.action === 'check_resolution' && current.selfHelp.at(-1)?.stepId === 'wifi_reconnect' && /^(?:yes|ja)[.! ]*$/i.test(p.text.trim())) && !assessment.escalation &&
            current.ticketIds.every(id => w.tickets[id]?.status === 'closed' || id === job?.id)) {
          const closed: NewEvent[] = job ? [{actor:pilotTicketActor, payload:{type:'ticket.closed',ticketId:job.id,reason:'guest_confirmed'}}] : []
          return [...turn, ...closed, {actor:guest(current),payload:{type:'resolution.reported',caseId:c.id,worked:true}},
            message(current,current.language.startsWith('de') ? 'Danke, dass du Bescheid sagst. Der WLAN-Fall ist erledigt.' : 'Thanks for letting us know. Your Wi-Fi case is resolved.','status'),
            {actor:guest(current),payload:{type:'case.resolved',caseId:c.id,confirmedBy:'guest'}}]
        }
        // Media and a typed reply can arrive together. Decide against the state in this write transaction.
        const reply = assessment.kind === 'heating' && (assessment.action === 'request_media' || assessment.action === 'propose_plan')
          ? { ...assessment, ...heatingReply(current, p.text) } : assessment
        return [...turn, ...event(current, reply)]
      }, 'pilot.turn/' + p.messageId)
    },
  }
  // A neighbor can report a failed central repair first. Each household still answers its own
  // unanswered check, even if the common ticket has already reopened for another guest.
  function waitingForSharedAnswer(c: CaseState, t: TicketState) {
    if (t.caseIds.length < 2 || t.scope.level !== 'building' || t.scope.buildingId !== c.buildingId) return false
    const events = store.engine.eventsOfCase(c.id)
    const request = events.findLast(e => e.payload.type === 'resolution.check_sent' && e.payload.caseId === c.id &&
      e.payload.ticketIds.includes(t.id))
    const answer = events.findLast(e => e.payload.type === 'resolution.reported' && e.payload.caseId === c.id)
    return Boolean(request && (!answer || request.seq > answer.seq))
  }
  function canConfirm(c: CaseState, w: WorldState) {
    if (
      c.status === 'resolved' ||
      c.owner.kind !== 'agent' ||
      callLifecycle(store.engine.eventsOfCase(c.id)).phase !== 'assistant'
    )
      return false
    const jobs = c.ticketIds.map((id) => w.tickets[id]).filter((t) => t && t.status !== 'closed')
    return jobs.length
      ? jobs.every((t) => t.derivedFrom.workRuleId === WIFI_CHECK || t.status === 'done_unconfirmed' || waitingForSharedAnswer(c,t))
      : c.plan?.status !== 'proposed' && Boolean(c.selfHelp.length || c.resolution.checkSentAt)
  }
  async function confirmPlan(id: CaseId, reservationId: ReservationId, planId: PlanId, version: number) {
    return store.transact(
      (w) => {
        const c = w.cases[id],
          plan = c?.plan
        if (
          !store.guestCanAccessCase(c, reservationId) ||
          !plan ||
          plan.planId !== planId ||
          plan.version !== version
        )
          throw new PilotConflict()
        if (plan.status === 'confirmed') return []
        if (
          plan.status !== 'proposed' ||
          c.status === 'resolved' ||
          c.owner.kind !== 'agent' ||
          callLifecycle(store.engine.eventsOfCase(id)).phase !== 'assistant'
        )
          throw new PilotConflict()
        const step = plan.steps[0],
          team = step?.workRuleId
        if (team !== 'maintenance' && team !== 'cleaning') throw new PilotConflict()
        const entry: TicketCreated = {
          type: 'ticket.created',
          caseIds: [id],
          ticketId: store.ids.next('ticket'),
          scope: { level: 'unit', unitId: c.unitId, buildingId: c.buildingId },
          team,
          category: c.category ?? 'maintenance',
          title: step.label,
          guestLabel: step.label,
          priority: 'normal',
          needsAccess: !(team === 'maintenance' && c.category === 'hot_water' &&
            hotWaterEvidence(c, directory, store.clock.now().getTime())?.central === true),
          dueBy: directory.nextCheckIn(c.unitId, now())?.checkIn,
          dedupeKey: 'pilot-plan/' + planId,
          derivedFrom: { playbookId: 'pilot_guest_plan', playbookVersion: 1, workRuleId: planId },
          brief: {
            problem: [step.label],
            tried: c.selfHelp.map((s) => ({
              step: s.stepId,
              outcome: s.worked === false ? 'did_not_work' : 'unclear',
            })),
            equipment: [],
            missingEquipment: [],
            evidence: c.media.map((m) => ({ mediaId: m.mediaId, label: m.kind })),
            access: { mode: 'unknown' },
            likelyParts: [],
          },
        }
        return [
          { actor: guest(c), payload: { type: 'plan.confirmed', caseId: id, planId, version, answers: {} } },
          {
            actor: guest(c),
            payload: {
              type: 'facts.asserted',
              caseId: id,
              source: 'plan_confirmation',
              assertions: [
                { key: 'pilot.confirmed_work', value: team, provenance: 'guest_confirmed', at: now() },
              ],
            },
          },
          { actor: pilotTicketActor, payload: entry },
          message(
            c,
            c.language.startsWith('de')
              ? 'Danke, du hast den Auftrag freigegeben. Hier erscheint die Rückmeldung des Teams.'
              : 'Thank you for confirming. The team’s update will appear here.',
            'status',
          ),
        ]
      },
      'pilot.plan/' + id + '/' + planId + '/' + version,
    )
  }
  async function resolution(id: CaseId, reservationId: ReservationId, worked: boolean) {
    const before = store.engine.world().cases[id]
    const remote = !worked && store.guestCanAccessCase(before, reservationId) && before.playbookId === 'wifi' && before.selfHelp.length && canConfirm(before,store.engine.world())
      ? await wifi.inspect(before) : []
    return store.transact((w) => {
      const c = w.cases[id]
      if (!store.guestCanAccessCase(c, reservationId)) throw new PilotConflict()
      if (worked && c.status === 'resolved') return []
      if (!canConfirm(c, w)) throw new PilotConflict()
      const events: NewEvent[] = [
        { actor: guest(c), payload: { type: 'resolution.reported', caseId: id, worked } },
      ]
      const recorded = c.selfHelp.at(-1)
      if (recorded && recorded.worked === undefined)
        events.push({
          actor: guest(c),
          payload: {
            type: 'self_help.result',
            caseId: id,
            stepId: recorded.stepId,
            worked,
            via: 'guest_report',
          },
        })
      if (worked) {
        for (const ticketId of c.ticketIds)
          if ((w.tickets[ticketId]?.status === 'done_unconfirmed' || w.tickets[ticketId]?.derivedFrom.workRuleId === WIFI_CHECK && w.tickets[ticketId]?.status !== 'closed') &&
              w.tickets[ticketId].caseIds.every(linked => linked === id || w.cases[linked]?.status === 'resolved'))
            events.push({
              actor: guest(c),
              payload: { type: 'ticket.closed', ticketId, reason: 'guest_confirmed' },
            })
        events.push(
          message(
            c,
            c.language.startsWith('de')
              ? 'Danke für die Bestätigung. Dein Anliegen ist erledigt.'
              : 'Thank you for confirming the fix. Your case is resolved.',
            'status',
          ),
          { actor: guest(c), payload: { type: 'case.resolved', caseId: id, confirmedBy: 'guest' } },
        )
      } else {
        const wifiJob = wifi.existing(c,w)
        if (wifiJob && c.ticketIds.every(id => w.tickets[id]?.status === 'closed' || id === wifiJob.id))
          return [...events, ...keepChecking(c,wifiJob)]
        const open = c.ticketIds.filter((t) => w.tickets[t]?.status === 'done_unconfirmed')
        for (const ticketId of open)
          events.push({
            actor: guest(c),
            payload: { type: 'ticket.reopened', ticketId, reason: 'guest_reported_again' },
          })
        if (open.length === 1) events.push(...disputedRepairEvents(store, w.tickets[open[0]]))
        const de = c.language.startsWith('de')
        const sharedFollowUp = c.ticketIds.some(id => w.tickets[id]?.status !== 'closed' && w.tickets[id] && waitingForSharedAnswer(c,w.tickets[id]))
        if (remote.length && !open.length) {
          events.push(...wifi.open(c,w,remote), message(c,de ? 'Ich habe ein Ticket zur WLAN-Fernprüfung angelegt. Wir übernehmen die weitere Prüfung.' : 'I have opened a remote Wi-Fi diagnostics ticket. We will take it from here.','status'))
        } else if (open.length || sharedFollowUp || !['tap', 'wifi', 'hot_water', 'cleanliness'].includes(c.playbookId ?? '')) {
          events.push(
            {
              actor: bot,
              payload: {
                type: 'case.handed_over',
                caseId: id,
                reason: 'repeat_contact',
                summary: [shortHeadline(c)],
              },
            },
            message(
              c,
              de
                ? 'Danke für die Rückmeldung. Ich hole das Team dazu.'
                : 'Thank you for letting us know. I’ve requested the team’s help.',
              'holding',
            ),
          )
        } else {
          const team = c.playbookId === 'cleanliness' ? 'cleaning' : 'maintenance'
          const title =
            team === 'cleaning'
              ? de
                ? 'Reinigung anfragen'
                : 'Request cleaning'
              : de
                ? 'Haustechnik anfragen'
                : 'Request maintenance'
          events.push(
            ...event(c, {
              kind: c.playbookId as 'tap' | 'wifi' | 'hot_water' | 'cleanliness',
              source: 'local',
              tone: 'calm',
              action: 'propose_plan',
              escalation: null,
              reply: de
                ? 'Der Versuch hat nicht geholfen. Soll ich das zuständige Team beauftragen?'
                : 'That did not resolve it. Shall I request help from the team?',
              staffTip: '',
              plan: { team, title },
            }),
          )
        }
      }
      return events
    })
  }
  async function resumeHeating(id: CaseId, token: string) {
    return store.transact(w => {
      const c = w.cases[id]
      const grant = store.tokens.verifyGuestToken(token)
      if (!grant || !store.guestCanAccessCase(c, grant.reservationId)) throw new PilotConflict()
      const report = legacyHeatingComplaint(c)
      if (!report || mainCaseFor(c)) return []
      const ledger = store.engine.eventsOfCase(id)
      if (callLifecycle(ledger).phase !== 'assistant' || latestReview(ledger)?.status === 'review') return []
      return event(c, {kind: 'heating', tone: c.tone, escalation: null, source: 'local', staffTip: '', ...heatingReply(c, report.text)})
    })
  }
  return { refreshWifi:wifi.refresh, engine, canConfirm, confirmPlan, resolution, resumeHeating }
}
