import { viewOf } from '../case-view'
import { keyBoxUnavailable } from '../execute-office'
import { instructGuest } from '../execute-guest'
import { effectiveFacts } from '../facts'
import { explainRouterLight, shortWifiAnswer, wifiRestoredText, WIFI_CHECK, WIFI_FIRST_STEP } from '../../wifi'
import type { CaseReopened, CoreDeps, EventEnvelope, EventPayload, GuestMessageReceived, NewEvent, ResolutionReported, WorldState } from '@core/contracts'
import { agentMaySpeak, caseOf, emit, guestMessage, type ReactionInput } from './context'
import { notifyOtherStaysOfOverrun } from './heating-notice'
import { onDeviceEvent, onExternalMessageInterpreted } from './external'
import { onFactsAssertedHandover, onHumanOfferAnswered, onHumanRequested, onMediaAnalyzedHandover, onSignalRaised } from './handover'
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
import { onCompensationAnswered, onVerificationCompleted } from './verification'

/**
 * The deterministic consequences of one stored event for the cases it touches. Called once per event with the
 * world after it; no model is involved. Every reaction checks the world, so that the same situation never
 * produces the same reaction twice.
 */

function onGuestMessage(input: ReactionInput<GuestMessageReceived>): NewEvent[] {
  const c = caseOf(input.world, input.event.payload.caseId)
  if (c?.playbookId === 'access' && c.status !== 'resolved' && c.facts['access.inside']?.value !== true &&
      (c.selfHelp.some(s => s.stepId === 'go_to_backup_key') || c.systemActions.some(s => s.ruleId === 'send_backup_key_directions'))) {
    const text = input.event.payload.text
    const atBox = /(?:^|[.!?]\s*)(?:i (?:have )?found (?:the |it,? the )?(?:key ?box|box)|i(?:'m| am) (?:standing )?at the (?:key ?box|box)|ich (?:habe die (?:schlüssel)?box gefunden|(?:bin|stehe) (?:jetzt )?(?:an|vor) der (?:schlüssel)?box))\b/i.test(text)
    if (atBox && c.facts['access.at_backup_key']?.value !== true) return emit(input, [{type:'facts.asserted',caseId:c.id,
      source:'guest_answer',assertions:[{key:'access.at_backup_key',value:true,provenance:'guest_confirmed',at:input.event.at}]}])
    if (agentMaySpeak(c) && /(?:my phone|mein (?:handy|akku)).{0,24}?(?:[0-9]|10)\s*%/i.test(text)) {
      const de = c.language.startsWith('de'), phone = input.deps.guestHelpPhone
      const line = de ? 'Bleib bitte bei der Schlüsselbox. ' + (phone ? 'Du erreichst den Gästeservice unter '+phone+'.' : 'Falls der Chat abbricht, nutze die Gästeservice-Nummer in deiner Buchungsbestätigung.'):
        'Please stay by the key box. ' + (phone ? 'You can reach guest support on '+phone+'.' : 'If the chat drops, use the guest support contact in your booking confirmation.')
      return emit(input, [guestMessage(input.deps, c, 'info', line)])
    }
  }
  if (c?.playbookId === 'wifi' && agentMaySpeak(c) && (c.selfHelp.length || c.ticketIds.length)) {
    const reply = input.event.payload
    const step = c.selfHelp.at(-1)
    const result: EventPayload[] = []
    let restored = wifiRestoredText(reply.text)
    // A description of an optional router photo leaves the reconnect question open.
    const prompt = c.transcript.findLast(turn => turn.id !== reply.messageId &&
      !(turn.from === 'agent' && turn.kind === 'info' && turn.relatesTo?.factKey === 'wifi.router_light'))
    if (step?.stepId === WIFI_FIRST_STEP && step.worked === undefined && prompt?.from === 'agent' &&
        prompt.kind === 'instruction' && prompt.relatesTo?.stepId === WIFI_FIRST_STEP && c.transcript.at(-1)?.id === reply.messageId) {
      const answer = shortWifiAnswer(reply.text)
      if (answer !== undefined) {
        restored = answer
        result.push({type:'self_help.result',caseId:c.id,stepId:step.stepId,worked:restored,via:'guest_report'})
      }
    }
    if (restored) result.push(
      {type:'facts.asserted',caseId:c.id,source:'guest_answer',assertions:[{key:'wifi.restored',value:true,provenance:'guest_confirmed',at:input.event.at}]},
      {type:'resolution.reported',caseId:c.id,worked:true},
    )
    if (result.length) return emit(input,result)
  }
  if (c === undefined || c.status !== 'resolved') return []
  const reopened: CaseReopened = { type: 'case.reopened', caseId: c.id, reason: 'guest_reported_again' }
  return emit(input, [reopened])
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
    case 'guest.message_received':
      if (payload.arrivalReply) return []
      return [...onGuestMessage(input(payload)), ...onGuestMessageLookup(input(payload))]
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
      if (!c || !agentMaySpeak(c)) return []
      return emit(input(payload), [guestMessage(deps, c, 'status', c.language.startsWith('de')
        ? 'Ich habe ein Ticket für die Fernprüfung angelegt. Wir prüfen die Verbindung und frühere Störungsmeldungen. Sie müssen dafür nichts weiter tun.'
        : 'I’ve opened a remote diagnostics ticket. We’ll check the connection and previous outage reports. You don’t need to do anything else.', {ticketId:payload.ticketId})])
    }
    case 'signal.raised':
      return onSignalRaised(input(payload))
    case 'human.offer_answered':
      return onHumanOfferAnswered(input(payload))
    case 'media.analyzed': {
      const handover = onMediaAnalyzedHandover(input(payload))
      const c = world.cases[payload.caseId]
      if (handover.length || c?.playbookId !== 'wifi' || !agentMaySpeak(c) || payload.verdict !== 'unclear') return handover
      const text = c.language.startsWith('de') ? 'Die Routerleuchten sind auf der Aufnahme nicht eindeutig zu erkennen. Sie können ohne weiteres Foto fortfahren.' :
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
  return dispatch(world, event, deps)
}
