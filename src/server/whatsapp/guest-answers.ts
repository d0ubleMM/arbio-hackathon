import type {CaseState, GuestCaseView, HttpDeps} from '@core/contracts'
import {viewDeps} from '../http/guards'
import {compensationOffer} from './guest-compensation'
import {planPrompt, planReply} from './guest-plan'
import {currentVerificationAsk, verificationAskKey} from './guest-verification'

export type ChatQuestion = {key: string; text: string; step: string | null; claim?: string}
export const isGuestDecision = (key?: string | null) => !!key && /^(?:plan|compensation|verification)\//u.test(key)

function unpack(value: string | null) {
  if (!value) return undefined
  try { return JSON.parse(value) as unknown } catch { return undefined }
}

export function guestAnswers(deps: HttpDeps) {
  const zone = (cs: CaseState) => deps.directory.getBuilding(cs.buildingId)?.timezone ?? deps.policyRules.backOffice.timezone
  const viewOf = (cs: CaseState) => deps.core.visibility.guestCase(deps.engine.world(), cs.id, viewDeps(deps))
  function verification(cs: CaseState, view: GuestCaseView) {
    return currentVerificationAsk(deps.engine, cs, view.pendingAsk)
  }
  function question(cs: CaseState, view = viewOf(cs), step: string | null = null): ChatQuestion | undefined {
    if (cs.status === 'resolved') return
    const verify = verification(cs, view)
    if (verify) {
      const key = verificationAskKey(deps.engine, cs, verify)
      if (!key) return
      const de = cs.language.startsWith('de')
      const instruction = verify.purpose === 'reveal_access_secret'
        ? (de ? 'Zum privaten Abruf der Zugangsdaten antworte mit LINK.' : 'Reply LINK to privately view your access details.')
        : key.startsWith('verification/retry/')
          ? (de ? 'Für einen neuen SMS-Code antworte mit CODE NEU.' : 'Reply NEW CODE for a new text message code.')
          : (de ? 'Antworte hier mit dem SMS-Code für diese Bestätigung. Für einen neuen Code sende CODE NEU.' :
            'Reply here with the SMS code for this verification. To request a new code, send NEW CODE.')
      return {key, text: verify.prompt + '\n' + instruction, step: null}
    }
    const ask = view.pendingAsk
    if (ask?.kind === 'plan' && view.plan) {
      const result = planPrompt(view.plan, cs.language, deps.clock.now(), unpack(step), zone(cs))
      return {key: 'plan/' + ask.planId + '/' + ask.version, text: result.text, step: 'draft' in result ? JSON.stringify(result.draft) : null}
    }
    const offer = compensationOffer(ask, cs, deps.engine.eventsOfCase(cs.id))
    if (offer) return {key: offer.key, text: offer.prompt, step: null, claim: offer.claim}
  }
  function choosingWindow(view: GuestCaseView, delivered: string | null) {
    const draft = unpack(delivered)
    return view.pendingAsk?.kind === 'plan' && draft && typeof draft === 'object' && 'step' in draft && draft.step === 'ask' &&
      'answers' in draft && Array.isArray(draft.answers) && view.plan?.asks[draft.answers.length]?.kind === 'presence_window'
  }
  function answerPlan(cs: CaseState, view: GuestCaseView, delivered: string | null, text: string, statedAt: Date) {
    if (view.pendingAsk?.kind === 'plan' && view.plan) {
      return planReply(view.plan, cs.language, deps.clock.now(), unpack(delivered), text, zone(cs), statedAt)
    }
  }
  return {question, viewOf, verification, choosingWindow, answerPlan}
}
