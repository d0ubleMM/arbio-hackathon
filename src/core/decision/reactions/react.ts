import { detectGuestEmergency } from '../../guest-emergency'
import { isConversationTurn, isGuestTurn, workCheckReference } from '../../guest-turns'
import { guestUnaware, viewOf } from '../case-view'
import { handoverOnly } from '../menu'
import { selfHelpMayResolve } from '../../ticket-desk'
import { keyBoxUnavailable } from '../execute-office'
import { checkResolution, instructGuest } from '../execute-guest'
import { renewWorkCheckText } from '../../visibility/guest-asks'
import { effectiveFacts } from '../facts'
import { nightLineFor, nightPhone } from '../night-phone'
import { currentCompensationEntry, guestPlanSteps } from '../../compensation-request'
import { promptBefore, wifiReply } from '../wifi-reply'
import { explainRouterLight, reportsFailedWifiStep, saysStillBroken, shortWifiAnswer, WIFI_CHECK, WIFI_FIRST_STEP } from '../../wifi'
import type { CaseReopened, CaseState, CoreDeps, EventEnvelope, EventPayload, FactsAsserted, GuestMessageReceived, NewEvent, ResolutionReported, SelfHelpResult, TranscriptEntry, WorldState } from '@core/contracts'
import { agentMaySpeak, caseOf, emit, factsAsserted, guestMessage, nowOf, playbookOf, timeZoneOf, type ReactionInput } from './context'
import { acousticDistress, acousticDistressSignal, authenticatedGuestEmotion, hasNegativeVoiceEmotion } from '../../contracts/voice-emotion'
import { classifyGuestTurn } from '@shared/human-call-intent'
import { notifyOtherStaysOfOverrun } from './heating-notice'
import { onDeviceEvent, onExternalMessageInterpreted } from './external'
import { emergencyHandover, handOver, onFactsAssertedHandover, onHumanOfferAnswered, onHumanRequested, onMediaAnalyzedHandover, onSignalRaised } from './handover'
import {
  onClassifiedLookup,
  onGuestMessageLookup,
  onJobUpdatedLookup,
  onKnowledgeStoredLookup,
  onReservationUpsertedLookup,
  onStayChangedLookup,
} from './lookup'
import { say } from './messages'
import { onPlanConfirmed, onPlanCorrectionRequested } from './plan'
import { onQuestionAnswered } from './questions'
import { onSystemActionCompleted } from './system-actions'
import { onTicketAccepted, onTicketDispatchFailed, onTicketMerged, onTicketScheduled, onTicketWorkReported } from './tickets'
import { describeDeadline, HANDOVER_REPLY_MINUTES, replyBy } from './time'
import { onCompensationAnswered, onVerificationCompleted } from './verification'

/**
 * The deterministic consequences of one stored event for the cases it touches. Called once per event with the
 * world after it; no model is involved. Every reaction checks the world, so that the same situation never
 * produces the same reaction twice.
 */

/** The connection can recover while a different job, proposed visit or refund still needs attention. */
function reportWifiRecovery(c: CaseState, world: WorldState, deps: CoreDeps): EventPayload[] {
  const openJob = deps.state.ticketsOfCase(world, c.id).some(ticket => ticket.status !== 'closed' && ticket.derivedFrom.playbookId !== 'wifi')
  const openClaim = c.compensation.some(item =>
    (item.status === 'proposed' || item.status === 'approved' || item.status === 'offered') && currentCompensationEntry(c, item))
  const playbook = playbookOf(c, deps)
  const openPlan = c.plan?.status === 'proposed' && guestPlanSteps(c, playbook).some(step =>
    step.kind === 'compensation' || (step.kind === 'dispatch' && !playbook?.work.some(rule => rule.id === step.workRuleId)))
  if (c.resolution.reportedWorked === true || openJob || openClaim || openPlan) return []
  return [{ type: 'resolution.reported', caseId: c.id, worked: true }]
}

function onGuestMessage(input: ReactionInput<GuestMessageReceived>): NewEvent[] {
  const c = caseOf(input.world, input.event.payload.caseId)
  if (c?.playbookId === 'access' && c.status !== 'resolved' && c.facts['access.inside']?.value !== true &&
      (c.selfHelp.some(s => s.stepId === 'go_to_backup_key') || c.systemActions.some(s => s.ruleId === 'send_backup_key_directions'))) {
    const text = input.event.payload.text
    const atBox = /(?:^|[.!?]\s*)(?:i (?:have )?found (?:the |it,? the )?(?:key ?box|box)|i(?:'m| am) (?:standing )?at the (?:key ?box|box)|ich (?:habe die (?:schlüssel)?box gefunden|(?:bin|stehe) (?:jetzt )?(?:an|vor) der (?:schlüssel)?box))\b/i.test(text)
    if (atBox && c.facts['access.at_backup_key']?.value !== true) return emit(input, [{type:'facts.asserted',caseId:c.id,
      source:'guest_answer',assertions:[{key:'access.at_backup_key',value:true,provenance:'guest_confirmed',at:input.event.at}]}])
    if (agentMaySpeak(c) && /(?:my phone|mein (?:handy|akku)).{0,24}?(?:[0-9]|10)\s*%/i.test(text)) {
      const de = c.language.startsWith('de'), phone = nightPhone(input.deps)
      const line = de ? 'Bleib bitte bei der Schlüsselbox. ' + (phone ? 'Du erreichst den Gästeservice unter '+phone+'.' : 'Falls der Chat abbricht, nutze die Gästeservice-Nummer in deiner Buchungsbestätigung.'):
        'Please stay by the key box. ' + (phone ? 'You can reach guest support on '+phone+'.' : 'If the chat drops, use the guest support contact in your booking confirmation.')
      return emit(input, [guestMessage(input.deps, c, 'info', line)])
    }
  }
  if (c?.playbookId === 'wifi' && agentMaySpeak(c) && (c.selfHelp.length || c.ticketIds.length)) {
    const reply = input.event.payload
    const step = c.selfHelp.at(-1)
    // A direct answer to the step: the agent's last turn before this message is the step's instruction (a
    // note about an optional router photo leaves the question open; a different question does not).
    const prompt = promptBefore(c, reply.messageId, routerLightNote)
    const direct = step !== undefined && step.worked === undefined && prompt?.from === 'agent' && prompt.kind === 'instruction' &&
      prompt.relatesTo?.stepId === step.stepId && c.transcript.at(-1)?.id === reply.messageId
    const said = wifiReply(reply.text)
    if (direct) {
      // A bare Ja/Nein only answers the first step ("did the page load?"); everyday wording answers any step.
      const short = step.stepId === WIFI_FIRST_STEP ? shortWifiAnswer(reply.text) : undefined
      const worked = short ?? (said === undefined ? undefined : said === 'restored')
      // The step result is the one record of the outcome: the fact and the resolution follow from it (onSelfHelpResult).
      if (worked !== undefined) return emit(input, [{type:'self_help.result',caseId:c.id,stepId:step.stepId,worked,via:'guest_report'}])
    } else if (said === 'restored' && c.resolution.reportedWorked !== true) {
      return emit(input, [
        factsAsserted(c.id, 'guest_answer', [{key:'wifi.restored',value:true,provenance:'guest_confirmed',at:input.event.at}]),
        ...reportWifiRecovery(c, input.world, input.deps),
      ])
    }
  }
  if (c !== undefined && c.status === 'handed_over') return acknowledgeAfterHandover(input, c)
  if (c === undefined || c.status !== 'resolved') return []
  const reopened: CaseReopened = { type: 'case.reopened', caseId: c.id, reason: 'guest_reported_again' }
  return emit(input, [reopened])
}

const routerLightNote = (turn: TranscriptEntry): boolean => turn.from === 'agent' && turn.kind === 'info' && turn.relatesTo?.factKey === 'wifi.router_light'

/** How long an acknowledgement stands for the guest's next messages, and how long a colleague's reply counts as "in conversation". */
const ACK_QUIET_MINUTES = 10

/**
 * A guest writes into a case a person has: the agent has no turn there, but silence is no answer either. One
 * short acknowledgement with the time by which the colleague replies. Nothing while a colleague is writing
 * with the guest, and not again for a message right after the handover text or an earlier acknowledgement.
 */
function acknowledgeAfterHandover(input: ReactionInput<GuestMessageReceived>, c: CaseState): NewEvent[] {
  const now = nowOf(input.deps)
  const before = c.transcript.filter(turn => turn.id !== input.event.payload.messageId && turn.historical !== true && turn.from !== 'guest')
  const last = before.at(-1)
  const recent = last !== undefined && now.getTime() - Date.parse(last.at) < ACK_QUIET_MINUTES * 60_000
  // The handover's own holding message and an earlier acknowledgement both just told the guest until when.
  if (recent && (last.from === 'staff' || (last.from === 'agent' && last.kind === 'holding'))) return []
  // The time first promised at the handover stands while it lies ahead; after it, a new one from now.
  const handedOverAt = c.handover === undefined ? undefined : new Date(c.handover.at)
  const promised = handedOverAt === undefined || Number.isNaN(handedOverAt.getTime()) ? undefined : replyBy(handedOverAt, input.deps.policyRules, HANDOVER_REPLY_MINUTES, 'night_phone')
  const by = promised !== undefined && promised.getTime() > now.getTime() ? promised : replyBy(now, input.deps.policyRules, HANDOVER_REPLY_MINUTES, 'night_phone')
  const text = say('handoverAck', c.language, { by: describeDeadline(by, now, timeZoneOf(c, input.deps), c.language) })
  const night = nightLineFor(c, input.deps)
  return emit(input, [guestMessage(input.deps, c, 'holding', night === undefined ? text : `${text} ${night}`)])
}

/**
 * The guest's own word on a self-help step. A step that worked asserts the fact the playbook says it
 * resolves, so that no work rule keeps reading "still broken"; for the Wi-Fi that is also the resolution. A
 * Wi-Fi step that did not work says the connection is still down: the next steps of the playbook read that.
 */
function onSelfHelpResult(input: ReactionInput<SelfHelpResult>): NewEvent[] {
  const p = input.event.payload
  const c = caseOf(input.world, p.caseId)
  if (c === undefined || c.status === 'resolved' || p.via !== 'guest_report' || p.worked === null) return []
  const step = playbookOf(c, input.deps)?.selfHelp.find(item => item.id === p.stepId)
  const resolves = step?.resolves
  if (p.worked) {
    const out: EventPayload[] = []
    if (resolves !== undefined && c.facts[resolves.fact]?.value !== resolves.value) {
      out.push(factsAsserted(c.id, 'guest_answer', [{ key: resolves.fact, value: resolves.value, provenance: 'guest_confirmed', at: input.event.at }]))
    }
    if (c.playbookId === 'wifi') out.push(...reportWifiRecovery(c, input.world, input.deps))
    return emit(input, out)
  }
  if (c.playbookId !== 'wifi' || resolves === undefined || typeof resolves.value !== 'boolean' || c.facts[resolves.fact]?.value === !resolves.value) return []
  return emit(input, [factsAsserted(c.id, 'guest_answer', [{ key: resolves.fact, value: !resolves.value, provenance: 'guest_confirmed', at: input.event.at }])])
}

/**
 * The classified facts of a guest message: perception says the internet works again (or still does not)
 * in their own words. A pending step can receive a result, or the guest can report recovery independently.
 */
function wifiResultFromFacts(input: ReactionInput<FactsAsserted>, c: CaseState): NewEvent[] {
  const p = input.event.payload
  if (p.source !== 'perception' || !agentMaySpeak(c) || c.resolution.reportedWorked === true) return []
  const restored = p.assertions.find(a => a.key === 'wifi.restored' && typeof a.value === 'boolean' && (a.confidence ?? 1) >= 0.6)
  const step = c.selfHelp.at(-1)
  const last = c.transcript.findLast(isConversationTurn)
  if (last?.from !== 'guest' || last.historical) return []
  // A working connection is only one fact. Closing also requires a report about the whole
  // request in this turn. A previous positive fact can persist when only the guest's intent changes.
  const onlyRecovery = p.assertions.some(a => a.key === 'wifi.recovery_only' && a.value === true && (a.confidence ?? 1) >= 0.8)
  const connection = c.facts['wifi.restored']
  const confirmsRecovery = onlyRecovery && connection?.value === true && (connection.confidence ?? 1) >= 0.6 && !c.wantsHuman
  if (!confirmsRecovery && restored?.value !== false) return []

  const prompt = promptBefore(c, last.id, routerLightNote)
  const direct = step !== undefined && step.worked === undefined && prompt?.from === 'agent' &&
    prompt.kind === 'instruction' && prompt.relatesTo?.stepId === step.stepId
  // Short answers to a step or an existing check were already recorded on guest.message_received.
  if ((step || c.ticketIds.length) && (wifiReply(last.text) !== undefined ||
      (direct && step.stepId === WIFI_FIRST_STEP && shortWifiAnswer(last.text) !== undefined))) return []
  if (direct) return emit(input, [{ type: 'self_help.result', caseId: c.id, stepId: step.stepId, worked: confirmsRecovery, via: 'guest_report' }])
  return confirmsRecovery && c.source === 'guest'
    ? emit(input, reportWifiRecovery(c, input.world, input.deps))
    : []
}

/** The guest's last message of this Wi-Fi episode says in its own words that the connection is still down. */
function guestSaidWifiFailed(c: CaseState): boolean {
  const last = c.transcript.slice(c.wifiEpisodeMessageIndex ?? 0).findLast(isGuestTurn)
  if (last === undefined) return false
  return wifiReply(last.text) === 'failed' || shortWifiAnswer(last.text) === false || reportsFailedWifiStep(last.text) || saysStillBroken(last.text)
}

function onResolutionReported(input: ReactionInput<ResolutionReported>): NewEvent[] {
  const p = input.event.payload
  const c = caseOf(input.world, p.caseId)
  if (p.worked || c === undefined || !agentMaySpeak(c)) return []
  return emit(input, [guestMessage(input.deps, c, 'status', say('stillNotWorking', c.language))])
}

function dispatch(world: WorldState, event: EventEnvelope, deps: CoreDeps): NewEvent[] {
  const payload = event.payload
  const input = <P extends EventPayload>(p: P): ReactionInput<P> => ({ world, event: { ...event, payload: p }, deps })
  switch (payload.type) {
    case 'case.opened':
    case 'case.classified':
      return onClassifiedLookup(input(payload))
    case 'guest.message_received': {
      const emergency = detectGuestEmergency(payload.text)
      const c = caseOf(world, payload.caseId)
      if (c && emergency) {
        return emit(input(payload), emergencyHandover(world, c, deps, emergency.kind, emergency.language))
      }
      if (payload.arrivalReply || payload.supersededWorkCheck) return []
      if (workCheckReference(c, payload)) {
        const view = viewOf(world, payload.caseId, deps)
        if (view && agentMaySpeak(view.case) && !guestUnaware(view.case) && !handoverOnly(view) && renewWorkCheckText(view.case, { world, language: view.case.language, playbook: view.playbook ?? undefined, rules: deps.policyRules })) {
          return checkResolution(view).map(result => ({ ...result, causedBy: event.id }))
        }
        return []
      }
      if (c?.serviceFollowUp?.replyMessageId === payload.messageId || (c?.status === 'resolved' && payload.serviceReply)) return []
      // The assisted call coordinator owns handovers for its own voice turns.
      const soloInspection = payload.via === 'live_session' && payload.voiceSource === 'call'
      if (c && c.status !== 'resolved' && (payload.mediaIds.length > 0 || soloInspection) &&
          hasNegativeVoiceEmotion(authenticatedGuestEmotion({ ...event, payload }, c))) {
        const intent = classifyGuestTurn(payload.text, true)
        if (intent) {
          const reason = intent === 'human_requested' ? 'guest_requested' : 'guest_distress'
          return [...acousticDistressSignal(c), ...handOver(input(payload), c, reason, acousticDistress)]
        }
      }
      if (payload.voiceEmotion && !payload.text.trim()) return []
      return [...onGuestMessage(input(payload)), ...onGuestMessageLookup(input(payload))]
    }
    case 'stay.changed':
      return onStayChangedLookup(input(payload))
    case 'reservation.upserted':
      return onReservationUpsertedLookup(input(payload))
    case 'knowledge.stored':
      return onKnowledgeStoredLookup(input(payload))
    case 'job.updated':
      return onJobUpdatedLookup(input(payload))
    case 'human.requested':
      return onHumanRequested(input(payload))
    case 'facts.asserted': {
      const handover = onFactsAssertedHandover(input(payload))
      const c = world.cases[payload.caseId]
      // Perception read "I am at the key box" from wording the pattern above does not know: after the guest was
      // sent there, their own words confirm it. The code itself still needs the one-time code.
      if (!handover.length && c?.playbookId === 'access' && c.status !== 'resolved' && payload.source === 'perception' &&
          c.facts['access.inside']?.value !== true && c.transcript.findLast(isConversationTurn)?.from === 'guest' &&
          payload.assertions.some(a => a.key === 'access.at_backup_key' && a.value === true && a.provenance === 'inferred' && (a.confidence ?? 1) >= 0.6) &&
          c.facts['access.at_backup_key']?.provenance === 'inferred' &&
          (c.selfHelp.some(s => s.stepId === 'go_to_backup_key') || c.systemActions.some(s => s.ruleId === 'send_backup_key_directions'))) {
        return emit(input(payload), [factsAsserted(c.id, 'guest_answer', [{ key: 'access.at_backup_key', value: true, provenance: 'guest_confirmed', at: event.at }])])
      }
      if (!handover.length && c?.playbookId === 'wifi') {
        const result = wifiResultFromFacts(input(payload), c)
        if (result.length) return result
      }
      if (!handover.length && c?.playbookId === 'access' && c.status !== 'resolved' && c.facts['access.inside']?.value !== true &&
          payload.assertions.some(a => a.key === 'access.at_backup_key' && a.value === true && a.provenance === 'guest_confirmed') &&
          !deps.directory.getUnit(c.unitId)?.secrets.includes('lockbox_code')) {
        const view = viewOf(world, c.id, deps)
        if (view) return keyBoxUnavailable(view)
      }
      if (!handover.length && payload.assertions.some(a => a.key === 'building.heating_notice_overrun' && a.value === true && a.provenance === 'system')) {
        return notifyOtherStaysOfOverrun(input(payload))
      }
      if (!handover.length && c?.playbookId === 'access' && agentMaySpeak(c) && payload.source === 'lookup' &&
          payload.assertions.some(a => a.key === 'access.guest_at_door' && a.value === true && a.provenance === 'system') &&
          c.facts['access.inside']?.value !== true && !c.selfHelp.some(a => a.stepId === 'go_to_backup_key')) {
        const view = viewOf(world, c.id, deps)
        if (view?.playbook && deps.playbook.applicableSelfHelp(view.playbook, effectiveFacts(view), c.selfHelp).some(step => step.id === 'go_to_backup_key')) {
          return instructGuest(view, 'go_to_backup_key').events
        }
      }
      if (handover.length || c?.playbookId !== 'wifi' || !agentMaySpeak(c) || !['media_analysis','live_session'].includes(payload.source)) return handover
      const light = payload.assertions.find(a => a.key === 'wifi.router_light' && (a.confidence ?? 0) >= 0.65)
      const text = explainRouterLight(light?.value, c.language)
      if (!text || c.transcript.at(-1)?.text === text) return []
      return emit(input(payload), [guestMessage(deps, c, 'info', text, { factKey:'wifi.router_light' })])
    }
    case 'ticket.created': {
      if (payload.derivedFrom.workRuleId !== WIFI_CHECK) return []
      const c = world.cases[payload.caseIds[0]]
      if (!c) return []
      const out: EventPayload[] = []
      // The remote check opened because the step did not help: its result is recorded, so the guest page stops
      // asking "did it work?" and the next turn reads a result instead of the guest's words.
      // A guest's report is only what the guest said: a check that opened for another reason (the facts, a
      // sentence about the heating) leaves the step without a result.
      const step = c.selfHelp.at(-1)
      if (step !== undefined && step.worked === undefined && guestSaidWifiFailed(c)) out.push({ type: 'self_help.result', caseId: c.id, stepId: step.stepId, worked: false, via: 'guest_report' })
      if (agentMaySpeak(c)) out.push(guestMessage(deps, c, 'status', c.language.startsWith('de')
        ? 'Ich habe eine Fernprüfung gestartet. Wir prüfen die Verbindung und frühere Störungsmeldungen. Du musst dafür nichts weiter tun.'
        : 'I’ve started a remote check. We’ll check the connection and previous outage reports. You don’t need to do anything else.', {ticketId:payload.ticketId}))
      return emit(input(payload), out)
    }
    case 'signal.raised':
      return onSignalRaised(input(payload))
    case 'human.offer_answered':
      return onHumanOfferAnswered(input(payload))
    case 'media.analyzed': {
      const handover = onMediaAnalyzedHandover(input(payload))
      const c = world.cases[payload.caseId]
      if (handover.length || c?.playbookId !== 'wifi' || !agentMaySpeak(c) || payload.verdict !== 'unclear') return handover
      const text = c.language.startsWith('de') ? 'Die Routerleuchten sind auf der Aufnahme nicht eindeutig zu erkennen. Du kannst ohne weiteres Foto weitermachen.' :
        'I can’t read the router lights clearly in that image. You can continue without another photo.'
      return emit(input(payload), [guestMessage(deps,c,'info',text,{ factKey:'wifi.router_light' })])
    }
    case 'plan.confirmed':
      return onPlanConfirmed(input(payload))
    case 'plan.correction_requested':
      return onPlanCorrectionRequested(input(payload))
    case 'verification.completed':
      return onVerificationCompleted(input(payload))
    case 'resolution.reported':
      return onResolutionReported(input(payload))
    case 'self_help.result':
      return onSelfHelpResult(input(payload))
    case 'ticket.scheduled':
      return onTicketScheduled(input(payload))
    case 'ticket.accepted':
      return onTicketAccepted(input(payload))
    case 'ticket.work_reported':
      return onTicketWorkReported(input(payload))
    case 'ticket.merged':
      return onTicketMerged(input(payload))
    case 'ticket.dispatch_failed':
      return onTicketDispatchFailed(input(payload))
    case 'question.answered':
      return onQuestionAnswered(input(payload))
    case 'compensation.answered':
      return onCompensationAnswered(input(payload))
    case 'system_action.completed':
      return onSystemActionCompleted(input(payload))
    case 'external.message_interpreted':
      return onExternalMessageInterpreted(input(payload))
    case 'device.event_received':
      return onDeviceEvent(input(payload))
    default:
      return []
  }
}

export function react(world: WorldState, event: EventEnvelope, deps: CoreDeps): NewEvent[] {
  // A reaction may infer recovery from a message, a successful step or a new fact.
  // Only an explicit guest answer may confirm a completed visit.
  return dispatch(world, event, deps).filter(({ payload }) => {
    if (payload.type !== 'resolution.reported' || !payload.worked) return true
    const c = caseOf(world, payload.caseId)
    return c !== undefined && selfHelpMayResolve(world, c)
  })
}
