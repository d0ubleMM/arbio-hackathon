import { guestPlanSteps } from '../compensation-request'
import { guestOwnsCase, matchesGuest } from '../guest-access'
import { liveCaseAccessible } from '../live-access'
import type {
  CaseId,
  CaseMedia,
  CaseState,
  GuestCaseView,
  GuestFinding,
  GuestId,
  GuestHomeView,
  GuestMessage,
  GuestPlanCard,
  GuestStep,
  IsoTime,
  LanguageTag,
  MediaId,
  Playbook,
  ReservationId,
  TicketState,
  ViewDeps,
  WorldState,
} from '@core/contracts'
import { asId, type MessageId } from '@core/contracts'
import { pick } from '@shared/i18n'
import { caseReleases } from './guest-releases'
import { pendingAsk, renewWorkCheckText } from './guest-asks'
import { headline } from './guest-headline'
import { isOfficeJob, officeJobText, text, ticketStatusText } from './labels'
import { latestIso, playbookOf, requireCase, teamStateOf, timeZoneOf, visibleTickets } from './shared'
import { clockText, isAfter, windowText } from './time'

/**
 * The guest's view of one case. Built field by field from what the guest may know: nothing internal is
 * copied over wholesale, so a new internal field can never leak by accident.
 */

const GUEST_MEDIA_ORIGINS: readonly CaseMedia['origin'][] = ['guest', 'live_session']

function guestMedia(c: CaseState): Set<MediaId> {
  return new Set(c.media.filter((m) => GUEST_MEDIA_ORIGINS.includes(m.origin)).map((m) => m.mediaId))
}

function messages(c: CaseState): GuestMessage[] {
  const visible = c.media.filter(item => GUEST_MEDIA_ORIGINS.includes(item.origin))
  const kinds = new Map(visible.map(item => [item.mediaId, item.kind]))
  const shown = new Set<MediaId>()
  const transcript = c.transcript.map((entry): GuestMessage => {
    const mediaIds = entry.mediaIds.filter(id => kinds.has(id))
    for (const id of mediaIds) shown.add(id)
    return {
      id: entry.id,
      from: entry.from === 'guest' ? 'guest' : entry.from === 'agent' ? 'assistant' : 'team',
      text: entry.text,
      at: entry.at,
      mediaIds,
      ...(mediaIds.length && { mediaKinds: Object.fromEntries(mediaIds.map(id => [id, kinds.get(id)])) }),
      ...(entry.historical === true ? { historical: true } : {}),
    }
  })
  // An upload can have no caption or spoken narration. Keep its receipt visible after reload.
  for (const item of visible) {
    if (item.origin !== 'guest' || shown.has(item.mediaId)) continue
    transcript.push({
      id: asId<MessageId>('upload-' + item.mediaId), from: 'guest', text: '', at: item.at,
      mediaIds: [item.mediaId], mediaKinds: { [item.mediaId]: item.kind },
    })
  }
  return transcript.sort((a, b) => a.at.localeCompare(b.at))
}

function findings(c: CaseState, mediaIds: readonly MediaId[]): GuestFinding[] {
  const readable = guestMedia(c)
  const wanted = mediaIds.length > 0 ? new Set(mediaIds) : readable
  return c.media
    .filter((m) => wanted.has(m.mediaId) && readable.has(m.mediaId))
    .flatMap((m) =>
      // The index points into this media's findings: the guest's "Ist es das?" answer refers to it. A finding
      // the guest rejected is not shown again; the indexes of the others stay as they are.
      (m.analysis?.findings ?? []).flatMap((f, index): GuestFinding[] =>
        f.confirmedByGuest === false
          ? []
          : [
              {
                mediaId: m.mediaId,
                index,
                label: f.label,
                ...(f.room === undefined ? {} : { room: f.room }),
                ...(f.atSeconds === undefined ? {} : { atSeconds: f.atSeconds }),
                ...(f.box === undefined ? {} : { box: { ...f.box } }),
                ...(f.confirmedByGuest === undefined ? {} : { confirmed: f.confirmedByGuest }),
              },
            ],
      ),
    )
}

function planCard(c: CaseState, playbook: Playbook | undefined): GuestPlanCard | undefined {
  const plan = c.plan
  if (plan === undefined) return undefined
  const steps = guestPlanSteps(c, playbook)
  if (plan.steps.length > 0 && steps.length === 0) return undefined
  return {
    planId: plan.planId,
    version: plan.version,
    status: plan.status === 'proposed' ? 'awaiting_confirmation' : plan.status,
    understanding: [...plan.understanding],
    steps: steps.map((s) => ({ label: s.label, ...(s.window === undefined ? {} : { window: { ...s.window } }) })),
    asks: plan.asks.map((a) => ({
      id: a.id,
      kind: a.kind,
      question: a.question,
      ...(a.options === undefined ? {} : { options: a.options.map((o) => ({ id: o.id, label: o.label })) }),
    })),
    findings: findings(c, plan.findingMediaIds),
  }
}

// ---------------------------------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------------------------------

function understood(c: CaseState): boolean {
  return c.plan?.confirmedAt !== undefined || c.selfHelp.length > 0 || c.status === 'resolved'
}

/** When something the guest would care about last changed: a new time, team or scope. */
function lastChangeAt(t: TicketState): IsoTime | undefined {
  const reasons = t.changes.map((change) => change.at)
  const rescheduled = t.window !== undefined && (t.status === 'scheduled' || t.status === 'awaiting_follow_up') ? [t.updatedAt] : []
  return latestIso([...reasons, ...rescheduled])
}

function ticketState(t: TicketState, c: CaseState, isUnderstood: boolean): GuestStep['state'] {
  if (t.status === 'closed' || t.status === 'done_unconfirmed') return 'done'
  if (isAfter(lastChangeAt(t), c.lastGuestActivityAt)) return 'changed'
  if (t.status === 'open' && !isUnderstood) return 'upcoming'
  return 'current'
}

/** A ticket closed without the work being done must not read "Done" to the guest. */
function closedText(t: TicketState, language: LanguageTag): string {
  if (t.closedReason === 'superseded') return text('ticket.closed.superseded', language)
  if (t.closedReason === 'cancelled' || t.closedReason === 'no_longer_needed') return text('ticket.closed.not_needed', language)
  return ticketStatusText(t.status, language)
}

function ticketDetail(t: TicketState, ctx: StepContext): string {
  if (t.status === 'closed') return closedText(t, ctx.language)
  if (t.window !== undefined && t.status !== 'done_unconfirmed') return windowText(t.window, ctx.now, ctx.timeZone, ctx.language)
  // A job the back office does itself (the remote Wi-Fi check): nobody is being "arranged".
  if (isOfficeJob(t)) return officeJobText(t, ctx.language)
  return ticketStatusText(t.status, ctx.language)
}

function ticketStep(t: TicketState, c: CaseState, isUnderstood: boolean, ctx: StepContext): GuestStep {
  const detail = ticketDetail(t, ctx)
  return {
    id: `ticket:${t.id}`,
    label: t.guestLabel,
    state: ticketState(t, c, isUnderstood),
    detail,
    ...(t.window === undefined ? {} : { window: { ...t.window } }),
  }
}

interface StepContext {
  now: Date
  timeZone: string
  language: LanguageTag
}

function solvedState(c: CaseState, tickets: TicketState[]): GuestStep['state'] {
  if (c.status === 'resolved') return 'done'
  const allDone = tickets.length > 0 && tickets.every((t) => t.status === 'closed' || t.status === 'done_unconfirmed')
  return c.resolution.checkSentAt !== undefined || allDone ? 'current' : 'upcoming'
}

function steps(c: CaseState, tickets: TicketState[], ctx: StepContext): GuestStep[] {
  const isUnderstood = understood(c)
  // A case the system noticed itself was not reported by the guest.
  const first = c.source === 'proactive' ? text('step.noticed', ctx.language) : text('step.reported', ctx.language)
  return [
    { id: 'reported', label: first, state: 'done' },
    { id: 'understood', label: text('step.understood', ctx.language), state: isUnderstood ? 'done' : 'current' },
    ...tickets.map((t) => ticketStep(t, c, isUnderstood, ctx)),
    { id: 'solved', label: text('step.solved', ctx.language), state: solvedState(c, tickets) },
  ]
}

// ---------------------------------------------------------------------------------------------------

/** A technician or the cleaning is on it while the agreed window is running. Never a name. */
function onIt(tickets: TicketState[], ctx: StepContext): GuestCaseView['onIt'] {
  const now = ctx.now.getTime()
  for (const t of tickets) {
    if (t.status !== 'scheduled' || t.window === undefined) continue
    if (now < Date.parse(t.window.from) || now > Date.parse(t.window.to)) continue
    const kind = t.team === 'maintenance' ? 'technician' : t.team === 'cleaning' ? 'cleaning' : undefined
    if (kind === undefined) continue
    return { kind, line: text(`onIt.${kind}`, ctx.language, { to: clockText(new Date(t.window.to), ctx.timeZone) }) }
  }
  return undefined
}

function canStartLiveSession(c: CaseState, playbook: Playbook | undefined): boolean {
  return c.channel === 'web' || c.channel === 'whatsapp' || c.liveSession?.status === 'offered' || playbook?.media?.offerLiveSessionWhenUnclear === true
}

function safetyNote(c: CaseState, playbook: Playbook | undefined, language: LanguageTag): string | undefined {
  const note = playbook?.safety.guestSafetyNote
  return note === undefined || c.status === 'resolved' ? undefined : pick(note, language)
}

function updatedAt(c: CaseState, tickets: TicketState[]): IsoTime {
  const latest = latestIso([c.openedAt, c.lastGuestActivityAt, c.lastAgentActivityAt, c.transcript.at(-1)?.at, ...tickets.map((t) => t.updatedAt)])
  return latest ?? c.openedAt
}

export function guestCase(world: WorldState, caseId: CaseId, deps: ViewDeps): GuestCaseView {
  const c = requireCase(world, caseId)
  const playbook = playbookOf(c, deps.playbooks)
  const tickets = visibleTickets(world, c)
  const language = c.language
  const now = deps.clock.now()
  const timeZone = timeZoneOf(c.buildingId, deps)
  const askContext = { world, language, playbook, rules: deps.policyRules }
  const ask = pendingAsk(c, askContext)
  const renewal = renewWorkCheckText(c, askContext)
  const teamState = teamStateOf(c)
  const team = teamState !== undefined
  const plan = planCard(c, playbook)
  const note = safetyNote(c, playbook, language)
  const releases = caseReleases(world, c, deps.directory, now)
  const physically = c.status === 'resolved' ? undefined : onIt(tickets, { now, timeZone, language })
  return {
    caseId: c.id,
    ...(releases.length ? {releases} : {}),
    language,
    headline: headline({ world, case: c, tickets, ask, playbook, rules: deps.policyRules, now, timeZone, language }),
    handledBy: team ? 'team' : 'assistant',
    ...(teamState === undefined ? {} : { teamState }),
    ...(physically === undefined ? {} : { onIt: physically }),
    steps: steps(c, tickets, { now, timeZone, language }),
    ...(plan === undefined ? {} : { plan }),
    messages: messages(c),
    ...(ask === undefined ? {} : { pendingAsk: ask }),
    ...(renewal && { renewWorkCheckText: renewal }),
    ...(note === undefined ? {} : { safetyNote: note }),
    canRequestHuman: c.status !== 'resolved' && !team,
    canStartLiveSession: canStartLiveSession(c, playbook) && liveCaseAccessible(c, deps.directory, now),
    resolved: c.status === 'resolved',
    updatedAt: updatedAt(c, tickets),
  }
}

/**
 * A case the system noticed by itself (source proactive) stays internal until someone has written to the
 * guest about it: before that the guest would see a problem nobody has explained, perhaps one the team is
 * still deciding how to handle (a double booking).
 */
function knownToGuest(c: CaseState): boolean {
  return c.source !== 'proactive' || c.transcript.some((entry) => entry.historical !== true)
}

export function guestHome(world: WorldState, reservationId: ReservationId, deps: ViewDeps): GuestHomeView {
  const reservation = deps.directory.getReservation(reservationId)
  if (reservation === undefined) throw new Error(`reservation not found: ${reservationId}`)
  const unit = deps.directory.getUnit(reservation.unitId)
  const building = unit === undefined ? undefined : deps.directory.getBuilding(unit.buildingId)
  const cases = Object.values(world.cases)
    .filter((c) => guestOwnsCase(c,reservation) && knownToGuest(c))
    .sort((a, b) => Date.parse(b.openedAt) - Date.parse(a.openedAt))
  const language = deps.directory.getGuest(reservation.guestId)?.language ?? cases[0]?.language ?? 'en'
  return {
    unitLabel: unit?.label ?? reservation.unitId,
    buildingName: building?.name ?? '',
    checkIn: reservation.checkIn,
    checkOut: reservation.checkOut,
    language,
    cases: cases.map((c) => guestCase(world, c.id, deps)),
  }
}

export function guestMayReadMedia(world: WorldState, reservationId: ReservationId, mediaId: MediaId, guestId?: GuestId): boolean {
  return Object.values(world.cases).some(
    (c) => c.reservationId === reservationId && c.guestId !== null && (guestId === undefined || matchesGuest(c.guestId,guestId)) && c.media.some((m) => m.mediaId === mediaId && GUEST_MEDIA_ORIGINS.includes(m.origin)),
  )
}
