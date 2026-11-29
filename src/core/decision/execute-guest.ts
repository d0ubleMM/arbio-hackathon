import { firstVisualOffer, visualCallStep } from './visual-intake'
import { fieldWorkComplete, sameCompletedWork, selfHelpMayResolve } from '../ticket-desk'
import { RESERVED_FACTS } from '@core/contracts'
import type { MediaPurpose, NewEvent, SignalKind } from '@core/contracts'
import { pick } from '@shared/i18n'
import type { CaseView } from './case-view'
import { emit, ticketsOf } from './case-view'
import { GUEST_TEXT, MEDIA_REQUEST, say } from './messages'
import { withNightLine } from './night-phone'
import { guestMessage } from './say'
import { stepAttributes } from './selfhelp'
import { buildingHeatingOpenPoints, inspectionHeatingScope } from './reactions/live-heating'

/** Moves that only talk to the guest. Each returns [] when the move points at nothing that exists. */

export function askGuest(view: CaseView, factKey: string): NewEvent[] {
  const language = view.case.language
  if (factKey === RESERVED_FACTS.problem) return [guestMessage(view, 'question', say(GUEST_TEXT.askProblem, language), { factKey })]
  const spec = view.playbook?.facts.find(item => item.key === factKey)
  if (spec?.askGuest === undefined) return []
  return [guestMessage(view, 'question', pick(spec.askGuest, language), { factKey })]
}

export function requestMedia(view: CaseView, purpose: MediaPurpose): NewEvent[] {
  return [guestMessage(view, 'question', say(MEDIA_REQUEST[purpose], view.case.language), { mediaPurpose: purpose })]
}

export function offerLiveSession(view: CaseView): NewEvent[] {
  const analysed = view.case.media.filter(item => item.analysis !== undefined)
  const latest = analysed[analysed.length - 1]?.analysis
  const unclear = latest?.verdict === 'unclear'
  const invitation = firstVisualOffer(view)
  return [
    invitation ? guestMessage(view, 'offer', say(invitation, view.case.language), { stepId: visualCallStep })
      : guestMessage(view, 'question', say(GUEST_TEXT.liveOffer, view.case.language)),
    emit({
      type: 'live.session_offered',
      caseId: view.case.id,
      reason: unclear ? 'media_unclear' : 'agent_suggested',
      openPoints: unclear && inspectionHeatingScope(view.case, view.world, view.deps) === 'building'
        ? buildingHeatingOpenPoints(latest.openPoints, view.case.language) : [...(unclear ? latest.openPoints : [])],
    }),
  ]
}

/**
 * The instruction is rendered from the playbook with the unit's attributes. If anything is still missing the
 * text is not sent: the caller asks the back office instead (see execute).
 */
export function instructGuest(view: CaseView, stepId: string): { events: NewEvent[]; missingAttribute?: string } {
  const step = view.playbook?.selfHelp.find(item => item.id === stepId)
  if (step === undefined) return { events: [] }
  const language = view.case.language
  const { attributes, missing } = stepAttributes(view, step)
  const rendered = view.deps.playbook.renderInstruction(pick(step.instruction, language), attributes)
  const missingAttribute = missing[0] ?? rendered.missing[0]
  if (missingAttribute !== undefined) return { events: [], missingAttribute }
  const own = view.case.selfHelp.filter(attempt => attempt.stepId === stepId)
  const attempt = Math.max(0, ...own.map(item => item.attempt)) + 1
  return {
    events: [
      emit({ type: 'self_help.attempted', caseId: view.case.id, stepId, attempt, via: 'chat' }),
      // A locked-out guest at night gets the way in and the night phone number in one message.
      guestMessage(view, 'instruction', withNightLine(view, `${rendered.text} ${say(GUEST_TEXT.instructionSuffix, language)}`), { stepId }),
    ],
  }
}

export function checkResolution(view: CaseView): NewEvent[] {
  const done = ticketsOf(view).filter(ticket => ticket.status === 'done_unconfirmed')
  if (done.length ? !fieldWorkComplete(view.world, view.case) : !selfHelpMayResolve(view.world, view.case)) return []
  const text = done.length > 0 ? GUEST_TEXT.checkAfterWork : GUEST_TEXT.checkAfterSelfHelp
  return [
    emit({ type: 'resolution.check_sent', caseId: view.case.id, ticketIds: done.map(ticket => ticket.id) }),
    guestMessage(view, 'check', say(text, view.case.language)),
  ]
}

/** Only the guest's own "it works" closes the case here. */
export function resolve(view: CaseView): NewEvent[] {
  if (view.case.resolution.reportedWorked !== true) return []
  if (view.case.resolution.workCheck ? !sameCompletedWork(view.world, view.case) : !selfHelpMayResolve(view.world, view.case)) return []
  return [
    guestMessage(view, 'closing', say(GUEST_TEXT.closing, view.case.language)),
    emit({ type: 'case.resolved', caseId: view.case.id, confirmedBy: 'guest' }),
  ]
}

export function offerHuman(view: CaseView): NewEvent[] {
  const signal: SignalKind | undefined = view.case.signals.find(item => item.level === 1)?.kind
  return [
    emit({ type: 'human.offered', caseId: view.case.id, reason: signal ?? 'agent_choice' }),
    guestMessage(view, 'offer', say(GUEST_TEXT.humanOffer, view.case.language)),
  ]
}
