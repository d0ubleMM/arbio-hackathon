import type { GuestCaseView, GuestMessage, GuestStep } from '@core/contracts'
import { formatWindow, type Lang } from '../app/format'
import type { MsgKey } from '../app/strings'

/** The step that is happening now: the first one that is not done. undefined when everything is done. */
export function currentStep(steps: readonly GuestStep[]): GuestStep | undefined {
  return steps.find((step) => step.state === 'current' || step.state === 'changed') ?? steps.find((step) => step.state !== 'done')
}

/**
 * The line under the status sentence: what the guest can count on, with a time. Uses the current step's
 * detail (written by the server, e.g. "Ankunft gegen 14:20"), otherwise its time window.
 */
export function statusSubline(view: GuestCaseView, now: Date, lang: Lang): string | undefined {
  if (view.resolved) return undefined
  const step = currentStep(view.steps)
  if (!step) return undefined
  if (step.detail) return step.detail
  if (step.window) return formatWindow(step.window, now, lang)
  return undefined
}

/** Messages from before the system took over, and the rest, each in time order. */
export function splitMessages(messages: readonly GuestMessage[]): { earlier: GuestMessage[]; recent: GuestMessage[] } {
  const sorted = [...messages].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
  return { earlier: sorted.filter((m) => m.historical), recent: sorted.filter((m) => !m.historical) }
}

/** Ids of steps whose state changed between two renders (for the one-time step animation). */
export function changedStepIds(previous: ReadonlyMap<string, GuestStep['state']>, steps: readonly GuestStep[]): string[] {
  if (previous.size === 0) return []
  return steps.filter((step) => previous.has(step.id) ? previous.get(step.id) !== step.state : step.state !== 'upcoming').map((step) => step.id)
}

/** Fraction of the track that is filled: done steps over all gaps between steps. */
export function trackProgress(steps: readonly GuestStep[]): number {
  if (steps.length <= 1) return steps[0]?.state === 'done' ? 1 : 0
  const lastDone = steps.reduce((index, step, i) => (step.state === 'done' ? i : index), -1)
  return Math.max(0, lastDone) / (steps.length - 1)
}

/**
 * Who is on the case, for the card. "A person took over" only once a colleague has the case (teamState
 * 'with_person'); while it is only handed over, or when the server does not say, the card says that the team has
 * it and someone will answer. The headline carries the time.
 */
export function whoLine(view: Pick<GuestCaseView, 'handledBy' | 'teamState'>): { team: boolean; name: MsgKey; sub: MsgKey } {
  if (view.handledBy !== 'team') return { team: false, name: 'guest.whoAssistant', sub: 'guest.whoAssistantSub' }
  if (view.teamState === 'with_person') return { team: true, name: 'guest.whoTeam', sub: 'guest.whoTeamSub' }
  return { team: true, name: 'guest.whoTeamWaiting', sub: 'guest.whoTeamWaitingSub' }
}

/** The view with the guest's "Ist es das?" answer on one finding (fixture mode, where no server records it). */
export function withFindingAnswer(view: GuestCaseView, mediaId: string, index: number, confirmed: boolean): GuestCaseView {
  const plan = view.plan
  if (!plan || !plan.findings.some((f) => f.mediaId === mediaId && f.index === index)) return view
  return { ...view, plan: { ...plan, findings: plan.findings.map((f) => (f.mediaId === mediaId && f.index === index ? { ...f, confirmed } : f)) } }
}
