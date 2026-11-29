import type { GuestAnswerRequest, GuestCaseView, GuestFinding, GuestMessage, GuestStep, GuestVideoEntry } from '@core/contracts'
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

export type LiveState = 'idle' | 'starting' | 'unavailable' | 'disabled' | 'demo' | 'pairing' | 'whatsapp'

export function videoRequestCopy(state: LiveState): { label: MsgKey; hint: MsgKey } {
  if (state === 'whatsapp' || state === 'pairing') {
    return { label: 'guest.liveWhatsApp', hint: state === 'pairing' ? 'guest.liveAfterPairing' : 'guest.liveWhatsAppSub' }
  }
  const label = state === 'demo' ? 'guest.livePractice' : state === 'starting' ? 'common.loading' : 'guest.liveCall'
  const hints: Record<typeof state, MsgKey> = {
    idle: 'guest.liveCallSub',
    starting: 'guest.liveCallSub',
    unavailable: 'guest.liveStartFailed',
    disabled: 'guest.liveUnavailable',
    demo: 'guest.livePracticeSub',
  }
  return { label, hint: hints[state] }
}

// Follow only a direct WhatsApp conversation link. A booking or camera token never belongs in this URL.
export function whatsAppChatUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return
  try {
    const url = new URL(value)
    if (url.origin === 'https://wa.me' && !url.username && !url.password && !url.hash &&
        /^\/[1-9]\d{6,14}$/.test(url.pathname) && [...url.searchParams.keys()].every(key => key === 'text')) return url.href
  } catch {
    return
  }
}

export function videoChatEntry(value: GuestVideoEntry | undefined): GuestVideoEntry | undefined {
  if (value?.step === 'browser') return /^\/live\/\?lang=(de|en)&source=browser#invite=[a-zA-Z0-9_-]{43}$/.test(value.url) ? { step: 'browser', url: value.url } : undefined
  if (!value || (value.step !== 'request' && value.step !== 'pair')) return
  const url = whatsAppChatUrl(value.url)
  if (!url || !new URL(url).searchParams.get('text')?.trim()) return
  if (value.sandboxJoinUrl === undefined) return { step: value.step, url }
  const joinUrl = whatsAppChatUrl(value.sandboxJoinUrl)
  if (value.step !== 'pair' || !joinUrl) return
  const join = new URL(joinUrl)
  if (join.pathname !== new URL(url).pathname || !join.searchParams.get('text')?.trim() || joinUrl === url) return
  return { step: 'pair', url, sandboxJoinUrl: joinUrl }
}

/** Open cases show the camera action or explain how to continue if WhatsApp is unavailable. */
export function liveEntryShown(view: Pick<GuestCaseView, 'resolved'>): boolean {
  return !view.resolved
}

/** The case card's entry, unless the "your turn" card right below already offers live (no second live button). */
export function liveEntryInCard(view: Pick<GuestCaseView, 'resolved' | 'pendingAsk' | 'canStartLiveSession'>): boolean {
  if (!liveEntryShown(view)) return false
  const ask = view.pendingAsk?.kind
  return !(ask === 'live_session' || (ask === 'media' && view.canStartLiveSession))
}

export type FindingVerdict = 'yes' | 'no'

/** A finding of a media analysis, by media and index into its findings (the array order of the card can change). */
export function findingKey(finding: Pick<GuestFinding, 'mediaId' | 'index'>): string {
  return JSON.stringify([finding.mediaId, finding.index])
}

/**
 * The verdict shown on a finding: the guest's answer on this page while it is on its way or being changed (null:
 * asked again), otherwise the answer the server recorded.
 */
export function findingVerdict(finding: GuestFinding, local: Readonly<Record<string, FindingVerdict | null>>): FindingVerdict | undefined {
  const key = findingKey(finding)
  if (key in local) return local[key] ?? undefined
  return finding.confirmed === true ? 'yes' : finding.confirmed === false ? 'no' : undefined
}

/** "Ist es das?" as the guest answer the server records (finding.confirmed), so the reconciler uses it. */
export function findingAnswer(finding: Pick<GuestFinding, 'mediaId' | 'index'>, confirmed: boolean): GuestAnswerRequest {
  return { kind: 'finding', mediaId: finding.mediaId, index: finding.index, confirmed }
}
