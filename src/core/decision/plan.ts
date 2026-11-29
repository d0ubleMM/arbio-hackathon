import type { FactSet, LanguageTag, NewEvent, Playbook, PlanAsk, PlanProposed, PlanStep } from '@core/contracts'
import { isoTime } from '@core/contracts'
import { fill, pick } from '@shared/i18n'
import type { CaseView } from './case-view'
import { emit } from './case-view'
import { effectiveFacts, knownValue, valueLabel } from './facts'
import { GUEST_TEXT, SYSTEM_ACTION_STEP, say } from './messages'
import { planBasis } from './plan-basis'
import type { PlanBasis } from './plan-basis'
import { withNightLine } from './night-phone'
import { guestWaitingForReply, runningJobStatus } from './reply'
import { guestMessage } from './say'
import { addDays, formatClock, localParts, zonedInstant } from './time'

/** Fact sources whose values a guest may see again on the plan card. */
const SHOWN_SOURCES = new Set(['guest', 'media', 'unit_attribute'])

function understanding(view: CaseView, playbook: Playbook, facts: FactSet): string[] {
  if (view.case.guestSummary.length > 0) return [...view.case.guestSummary]
  const language = view.case.language
  const lines = playbook.facts.flatMap(spec => {
    const value = knownValue(facts, spec.key)
    if (spec.summary === undefined || value === undefined || !SHOWN_SOURCES.has(spec.source)) return []
    return [fill(pick(spec.summary, language), { value: valueLabel(spec, value, language) })]
  })
  return lines.length > 0 ? lines : [pick(playbook.title, language)]
}

function steps(view: CaseView, basis: PlanBasis): PlanStep[] {
  const language = view.case.language
  const work: PlanStep[] = basis.work.map(rule => ({
    id: `work_${rule.id}`,
    label: pick(rule.guestLabel, language),
    kind: 'dispatch',
    workRuleId: rule.id,
  }))
  const system: PlanStep[] = basis.systemActions.map(rule => ({
    id: `system_${rule.id}`,
    label: say(SYSTEM_ACTION_STEP[rule.action], language),
    kind: 'system_action',
  }))
  // No amount on the card: the policy has not decided one yet.
  const money: PlanStep[] =
    basis.compensation.length > 0 ? [{ id: 'compensation', label: say(GUEST_TEXT.planCompensationStep, language), kind: 'compensation' }] : []
  return [...work, ...system, ...money]
}

/** Four-hour slots from now on, today and tomorrow, in the building's time zone. */
const SLOTS: [number, number][] = [
  [8 * 60, 12 * 60],
  [12 * 60, 16 * 60],
  [16 * 60, 20 * 60],
]

function presenceOptions(view: CaseView, language: LanguageTag): { id: string; label: string }[] {
  const timezone = view.deps.directory.getBuilding(view.case.buildingId)?.timezone ?? view.deps.policyRules.backOffice.timezone
  const now = view.deps.clock.now()
  const today = localParts(now, timezone)
  const options: { id: string; label: string }[] = []
  for (const [offset, dayLabel] of [
    [0, GUEST_TEXT.today],
    [1, GUEST_TEXT.tomorrow],
  ] as const) {
    const day = addDays(today, offset)
    for (const [from, to] of SLOTS) {
      const start = zonedInstant(day, from, timezone)
      const end = zonedInstant(day, to, timezone)
      if (end.getTime() <= now.getTime()) continue
      const shownStart = start.getTime() < now.getTime() ? now : start
      options.push({
        id: `${isoTime(shownStart)}/${isoTime(end)}`,
        label: `${say(dayLabel, language)} ${formatClock(shownStart, timezone)}–${formatClock(end, timezone)}`,
      })
    }
  }
  return options.slice(0, 4)
}

/** Nobody enters if the guest says no: "only when I am there" is always one of the answers. */
function accessAsks(view: CaseView, basis: PlanBasis): PlanAsk[] {
  if (!basis.work.some(rule => rule.needsAccess)) return []
  const language = view.case.language
  return [
    {
      id: 'access',
      kind: 'entry_consent',
      question: say(GUEST_TEXT.entryConsentQuestion, language),
      options: [
        { id: 'guest_present', label: say(GUEST_TEXT.entryOnlyWhenPresent, language) },
        { id: 'entry_consented', label: say(GUEST_TEXT.entryAllowed, language) },
      ],
    },
    { id: 'presence_window', kind: 'presence_window', question: say(GUEST_TEXT.presenceQuestion, language), options: presenceOptions(view, language) },
  ]
}

export function proposePlan(view: CaseView): NewEvent[] {
  const playbook = view.playbook
  if (playbook === null) return []
  const facts = effectiveFacts(view)
  const basis = planBasis(view, playbook, facts)
  if (basis.work.length === 0) return []
  const planId = view.deps.ids.next('plan')
  const payload: PlanProposed = {
    type: 'plan.proposed',
    caseId: view.case.id,
    planId,
    version: (view.case.plan?.version ?? 0) + 1,
    understanding: understanding(view, playbook, facts),
    steps: steps(view, basis),
    asks: accessAsks(view, basis),
    basedOnFacts: basis.factKeys,
    findingMediaIds: view.case.media.filter(item => (item.analysis?.findings.length ?? 0) > 0).map(item => item.mediaId),
  }
  // A guest who asks ("Any news?") while a job is already running (S01 at 10:20: the urgent boiler job is with
  // the contractor before any plan) hears that job and the next update time first, then that the card covers the rest.
  const running = guestWaitingForReply(view) ? runningJobStatus(view) : undefined
  if (running !== undefined) {
    const text = `${running.text} ${say(GUEST_TEXT.planAfterRunningJob, view.case.language)}`
    return [emit(payload), guestMessage(view, 'info', withNightLine(view, text), { planId }, { answerFirst: true })]
  }
  return [emit(payload), guestMessage(view, 'info', withNightLine(view, say(GUEST_TEXT.planIntro, view.case.language)), { planId })]
}
