import { isGuestTurn, RENEW_WORK_CHECK } from '../guest-turns'
import { guestInputCount, sameCompletedWork, selfHelpMayResolve } from '../ticket-desk'
import { currentCompensationEntry, guestPlanSteps, canVerifyCompensation, currentServiceVoucher, outstandingCompensation } from '../compensation-request'
import type { CaseState, FactSpec, GuestAsk, LanguageTag, Money, Playbook, PolicyRules, TranscriptEntry, WorldState } from '@core/contracts'
import { RESERVED_FACTS } from '@core/contracts'
import { SERVICE_VOUCHER } from '../contracts/service-recovery'
import { pick } from '@shared/i18n'
import { text } from './labels'
import { factIsKnown, handedToTeam, moneyText } from './shared'
import { isAfter } from './time'

/**
 * The one thing the guest is asked for right now. Several things can be open at once; the order below says
 * which one wins: consent and confirmation first, then offers, then results of what the guest tried, then
 * plain information.
 */

type AskFinder = (c: CaseState, context: AskContext) => GuestAsk | undefined

interface AskContext {
  world: WorldState
  language: LanguageTag
  playbook: Playbook | undefined
  rules: PolicyRules
}

const verificationAsk: AskFinder = (c, { language }) => {
  const pending = c.verifications.find(v => v.status === 'requested' && (v.purpose !== 'accept_compensation' || canVerifyCompensation(c)))
  if (pending === undefined) return undefined
  return { kind: 'verification', purpose: pending.purpose, prompt: text(`ask.verification.${pending.purpose}`, language) }
}

const planAsk: AskFinder = (c, { playbook }) =>
  c.plan?.status === 'proposed' && (!c.plan.steps.length || guestPlanSteps(c, playbook).length > 0) ? { kind: 'plan', planId: c.plan.planId, version: c.plan.version } : undefined

const compensationAsk: AskFinder = (c, { language }) => {
  const offered = c.compensation.findLast(entry => entry.status === 'offered' && entry.amount !== undefined && currentCompensationEntry(c, entry))
  return offered?.amount && compensationOfferAsk(offered.ruleId, offered.amount, language)
}

function compensationOfferAsk(ruleId: string, amount: Money, language: LanguageTag): GuestAsk {
  return { kind: 'compensation', ruleId, amount, prompt: text('ask.compensation', language, { amount: moneyText(amount, language) }) }
}

const humanAsk: AskFinder = (c, { language }) =>
  c.humanOffer !== undefined && c.humanOffer.accepted === undefined && !handedToTeam(c)
    ? { kind: 'human_offer', prompt: text('ask.human', language) }
    : undefined

const liveAsk: AskFinder = (c, { language }) =>
  c.liveSession?.status === 'offered' ? { kind: 'live_session', prompt: text('ask.live', language), openPoints: [...c.liveSession.openPoints] } : undefined

const selfHelpAsk: AskFinder = (c, { language, playbook }) => {
  const latest = c.selfHelp.at(-1)
  if (latest === undefined || latest.worked !== undefined) return undefined
  // Once the team asks about a completed visit, an earlier DIY step no longer owns the guest's reply.
  if ((handedToTeam(c) || c.resolution.workCheck) && c.resolution.checkSentAt && !isAfter(latest.at, c.resolution.checkSentAt)) return undefined
  const check = playbook?.selfHelp.find((s) => s.id === latest.stepId)?.successCheck
  const question = check === undefined ? text('ask.selfHelp', language) : text('ask.selfHelpCheck', language, { check: pick(check, language) })
  return { kind: 'self_help_result', stepId: latest.stepId, question }
}

const resolutionAsk: AskFinder = (c, { language, world }) => {
  if (!c.resolution.checkSentAt || c.resolution.reportedWorked !== undefined) return undefined
  const check = c.resolution.workCheck
  if (!check && !selfHelpMayResolve(world, c)) return undefined
  if (check && (check.guestInputCount !== guestInputCount(c) || !sameCompletedWork(world, c))) return undefined
  return { kind: 'resolution', question: text('ask.resolution', language), ...(check && { checkId: check.id }) }
}

function lastAgentMessage(c: CaseState): TranscriptEntry | undefined {
  return c.transcript.findLast((entry) => entry.from === 'agent' && entry.historical !== true)
}

const mediaAsk: AskFinder = (c, { language, rules }) => {
  const request = lastAgentMessage(c)
  const purpose = request?.relatesTo?.mediaPurpose
  if (request === undefined || purpose === undefined) return undefined
  const answered = c.media.some((m) => (m.origin === 'guest' || m.origin === 'live_session') && isAfter(m.at, request.at))
  if (answered) return undefined
  const prompt = request.text.trim() === '' ? text('ask.media', language) : request.text
  return { kind: 'media', purpose, prompt, maxVideoSeconds: rules.media.maxVideoSeconds }
}

function optionsOf(spec: FactSpec | undefined, language: LanguageTag): { id: string; label: string }[] | undefined {
  if (spec === undefined) return undefined
  if (spec.type === 'boolean') {
    return [
      { id: 'true', label: text('answer.yes', language) },
      { id: 'false', label: text('answer.no', language) },
    ]
  }
  if (spec.type !== 'enum' || spec.options === undefined) return undefined
  return spec.options.map((option) => {
    const label = spec.optionLabels?.[option]
    return { id: option, label: label === undefined ? option : pick(label, language) }
  })
}

const answerAsk: AskFinder = (c, { language, playbook }) => {
  const question = lastAgentMessage(c)
  const factKey = question?.relatesTo?.factKey
  if (question === undefined || question.kind !== 'question' || factKey === undefined) return undefined
  if (factIsKnown(c.facts, factKey)) return undefined
  const guestRepliedSince = c.transcript.slice(c.transcript.indexOf(question) + 1).some(isGuestTurn)
  if (guestRepliedSince) return undefined
  const options = optionsOf(playbook?.facts.find((f) => f.key === factKey), language)
  return { kind: 'answer', factKey, question: question.text, ...(options === undefined ? {} : { options }) }
}

const GUEST_DECISIONS: AskFinder[] = [verificationAsk, planAsk, compensationAsk, humanAsk, liveAsk]

/** An outstanding consent or offer takes precedence over asking whether a repair worked. */
export function hasPendingGuestDecision(c: CaseState, context: AskContext): boolean {
  return GUEST_DECISIONS.some(find => find(c, context) !== undefined)
}

export function renewWorkCheckText(c: CaseState, context: AskContext): string | undefined {
  const check = c.resolution.workCheck
  if (!check || c.status === 'resolved' || handedToTeam(c) || c.wantsHuman || c.humanOffer?.accepted ||
      context.playbook?.safety.alwaysHuman || context.rules.alwaysHumanCategories.some(category => category === (c.category ?? context.playbook?.category)) || c.resolution.reportedWorked !== undefined ||
      check.guestInputCount === guestInputCount(c) || !sameCompletedWork(context.world, c)) return undefined
  if (outstandingCompensation(c) || c.liveSession?.status === 'started') return undefined
  // Guests can return to the finished visit from an optional photo or the general "what is the problem?" prompt.
  const ask = pendingAsk(c, context)
  if (ask && ask.kind !== 'media' && !(ask.kind === 'answer' && ask.factKey === RESERVED_FACTS.problem)) return undefined
  return pick(RENEW_WORK_CHECK, context.language)
}

const FINDERS: AskFinder[] = [
  ...GUEST_DECISIONS,
  selfHelpAsk,
  resolutionAsk,
  mediaAsk,
  answerAsk,
]

export function pendingAsk(c: CaseState, context: AskContext): GuestAsk | undefined {
  if (c.status === 'resolved') {
    if (currentServiceVoucher(c, 'accepted') &&
        c.verifications.some(v => v.purpose === 'accept_compensation' && v.status !== 'passed')) {
      return { kind: 'verification', purpose: 'accept_compensation', prompt: text('ask.verification.accept_compensation', context.language) }
    }
    const amount = currentServiceVoucher(c, 'offered')?.amount
    return amount && compensationOfferAsk(SERVICE_VOUCHER, amount, context.language)
  }
  for (const find of FINDERS) {
    const ask = find(c, context)
    if (ask !== undefined) return ask
  }
  return undefined
}
