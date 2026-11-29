import { isCrewReviewRoom, type CrewReviewRoom } from '../../core/contracts/crew-evidence'
import { createHash } from 'node:crypto'
import {
  isoTime,
  type CaseId,
  type ContractorId,
  type CrewEvidencePhase,
  type CrewVisitComparison,
  type CrewVisitEvidence,
  type CrewVisitScope,
  type EventEnvelope,
  type HttpDeps,
  type MediaId,
  type StoredMedia,
  type TicketId,
  type TicketStatus,
  type WorldState,
} from '@core/contracts'
import { scopeCovers } from '@core/ticket-desk'
import { liveCaseAccessible } from '@core/live-access'
import { TICKET_STATUS_AFTER, TICKET_STATUS_AFTER_REPORT } from '@core/state/status'
import { own } from '../http/guards'

const digest = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')

const working = (status: TicketStatus) => ['accepted', 'scheduled', 'awaiting_follow_up'].includes(status)

function visitBoundary({ payload: p }: EventEnvelope, ticketId: TicketId) {
  if (p.type === 'ticket.merged') return p.survivorTicketId === ticketId
  if (!('ticketId' in p) || p.ticketId !== ticketId) return false
  return (
    p.type === 'ticket.scheduled' ||
    p.type === 'ticket.work_reported' ||
    p.type === 'ticket.reopened' ||
    (p.type === 'ticket.updated' && (p.changes.window !== undefined || p.changes.scope !== undefined))
  )
}

function statusAtEvent({ payload: p }: EventEnvelope, ticketId: TicketId): TicketStatus | undefined {
  if (p.type === 'ticket.merged' && p.mergedTicketIds.includes(ticketId) && p.survivorTicketId !== ticketId)
    return 'closed'
  if (!('ticketId' in p) || p.ticketId !== ticketId) return
  if (p.type === 'ticket.work_reported') return TICKET_STATUS_AFTER_REPORT[p.outcome]
  if (Object.hasOwn(TICKET_STATUS_AFTER, p.type)) return TICKET_STATUS_AFTER[p.type as keyof typeof TICKET_STATUS_AFTER]
}

/** Both halves of a contractor's completion must belong to the same active incarnation on this case. */
function completedVisitReport(
  work: EventEnvelope[],
  caseLog: EventEnvelope[],
  ticketId: TicketId,
  member: ContractorId,
) {
  const report = work.findLast(({ payload: p }) => p.type === 'ticket.work_reported' && p.ticketId === ticketId)
  if (
    report?.payload.type !== 'ticket.work_reported' ||
    report.payload.outcome !== 'done' ||
    report.payload.contractorId !== member ||
    report.actor.kind !== 'contractor' ||
    report.actor.contractorId !== member
  )
    return
  const sourceId = report.payload.sourceMessageId
  const receipt = caseLog.findLast(
    ({ payload: p }) => p.type === 'contractor.message_received' && p.messageId === sourceId,
  )
  if (
    receipt?.payload.type !== 'contractor.message_received' ||
    receipt.payload.ticketId !== ticketId ||
    receipt.payload.contractorId !== member ||
    receipt.actor.kind !== 'contractor' ||
    receipt.actor.contractorId !== member ||
    receipt.payload.visitEvidence ||
    receipt.seq >= report.seq ||
    !caseLog.some((e) => e.id === report.id)
  )
    return
  // Ignore ordinary timeline notes while ruling out a replayed report against a different assignment.
  const previous = work.findLast((e) => e.seq < receipt.seq && statusAtEvent(e, ticketId) !== undefined)
  if (!previous || !working(statusAtEvent(previous, ticketId)!)) return
  if (
    work.some(
      (e) =>
        e.seq > receipt.seq &&
        e.id !== report.id &&
        (statusAtEvent(e, ticketId) !== undefined || visitBoundary(e, ticketId)),
    )
  )
    return
  return { report, receipt }
}

/** Derived from durable event identities. A return to the same apartment gets a new visit. */
function resolveCrewVisit(
  deps: Pick<HttpDeps, 'engine'>,
  contractorId: ContractorId,
  ticketId: TicketId,
  caseId: CaseId,
  world: WorldState,
  allowCompleted: boolean,
  asOf?: number,
): CrewVisitScope | undefined {
  const ticket = own(world.tickets, ticketId)
  const cs = own(world.cases, caseId)
  if (
    !ticket ||
    !cs ||
    cs.status === 'resolved' ||
    ticket.mergedInto ||
    ticket.contractorId !== contractorId ||
    !(working(ticket.status) || (allowCompleted && ticket.status === 'done_unconfirmed')) ||
    !ticket.caseIds.includes(caseId) ||
    !cs.ticketIds.includes(ticketId) ||
    !scopeCovers(ticket.scope, cs)
  )
    return
  // A linked case can join after dispatch. The original case carries the ticket's entire work history.
  const work = deps.engine.eventsOfCase(ticket.caseIds[0]!)
  const caseLog = caseId === ticket.caseIds[0] ? work : deps.engine.eventsOfCase(caseId)
  const completion =
    ticket.status === 'done_unconfirmed' ? completedVisitReport(work, caseLog, ticketId, contractorId) : undefined
  if (ticket.status === 'done_unconfirmed' && !completion) return
  const assignment = work.findLast(
    ({ payload: p }) =>
      (p.type === 'ticket.accepted' || p.type === 'ticket.dispatched' || p.type === 'ticket.dispatch_requested') &&
      p.ticketId === ticketId &&
      p.contractorId === contractorId,
  )
  if (!assignment) return
  const visit = work.findLast((e) => e.id !== completion?.report.id && visitBoundary(e, ticketId))
  const caseBoundary = caseLog.findLast(
    ({ payload: p }) =>
      (p.type === 'case.reopened' && p.caseId === caseId) ||
      (p.type === 'ticket.case_linked' && p.ticketId === ticketId && p.caseId === caseId),
  )
  const anchors = [assignment, visit, caseBoundary]
  if (completion && anchors.some((e) => e && e.seq >= completion.receipt.seq)) return
  if (asOf !== undefined && (!Number.isFinite(asOf) || anchors.some((e) => e && Date.parse(e.at) > asOf))) return
  const visitId = digest(
    JSON.stringify(['crew-visit-v1', caseId, ticketId, contractorId, ...anchors.map((e) => e?.id)]),
  )
  return { caseId, ticketId, contractorId, visitId }
}

/** A writable crew visit. Reports close the work incarnation to new uploads and retries. */
export function currentCrewVisit(
  deps: Pick<HttpDeps, 'engine'>,
  contractorId: ContractorId,
  ticketId: TicketId,
  caseId: CaseId,
  world = deps.engine.world(),
  asOf?: number,
) {
  return resolveCrewVisit(deps, contractorId, ticketId, caseId, world, false, asOf)
}

/** Internal read scope for the guest's own current stay; guest authentication and media selection remain with the caller. */
export function crewVisitForGuestReview(
  deps: Pick<HttpDeps, 'engine' | 'directory' | 'clock'>,
  contractorId: ContractorId,
  ticketId: TicketId,
  caseId: CaseId,
  world = deps.engine.world(),
) {
  if (
    world.seq !== deps.engine.world().seq ||
    !liveCaseAccessible(own(world.cases, caseId), deps.directory, deps.clock.now())
  )
    return
  return resolveCrewVisit(deps, contractorId, ticketId, caseId, world, true)
}

function sameScope(a: CrewVisitScope, b: CrewVisitScope) {
  return (
    a.caseId === b.caseId && a.ticketId === b.ticketId && a.contractorId === b.contractorId && a.visitId === b.visitId
  )
}

/** Internal historical read for a trusted, exact scope; transport callers authorize before exposing results. */
export function listCrewVisitEvidence(deps: Pick<HttpDeps, 'engine'>, scope: CrewVisitScope): CrewVisitEvidence[] {
  return own(deps.engine.world().tickets, scope.ticketId)?.visitEvidence?.filter((e) => sameScope(e, scope)) ?? []
}

/** Compares only real stored contractor photos from the exact visit; a missing/deleted/corrupt image is unavailable. */
export async function readCrewVisitPhoto(
  deps: Pick<HttpDeps, 'engine' | 'media'>,
  scope: CrewVisitScope,
  mediaId: MediaId,
): Promise<{ evidence: CrewVisitEvidence; bytes: Uint8Array; mime: string } | undefined> {
  const evidence = listCrewVisitEvidence(deps, scope).find((e) => e.mediaId === mediaId && e.kind === 'photo')
  if (!evidence) return
  const meta = await deps.media.getMeta(mediaId)
  if (
    meta?.origin !== 'contractor' ||
    meta.caseId !== scope.caseId ||
    meta.kind !== 'photo' ||
    meta.mime !== evidence.mime ||
    meta.sha256 !== evidence.sha256
  )
    return
  const bytes = await deps.media.read(mediaId)
  return bytes?.length === meta.bytes && digest(bytes) === meta.sha256
    ? { evidence, bytes, mime: meta.mime }
    : undefined
}

interface Attachment {
  mime: string
  bytes: Uint8Array
  durationSeconds?: number
}

export interface SaveCrewVisitEvidenceInput {
  scope: CrewVisitScope
  requestId: string
  /** SHA-256 of the ingress request, including original media, computed by the authenticated transport. */
  fingerprint: string
  phase: CrewEvidencePhase
  subject: string
  guestReviewRoom?: CrewReviewRoom
  beforeMediaId?: MediaId
  description?: string
  transcript?: string
  visualSummary?: string
  /** Bytes that have passed media validation/normalization in the processing pipeline. */
  media: Attachment & { kind: 'photo' | 'video' }
  voice?: Attachment
}

export type CrewVisitEvidenceResult =
  | { ok: true; evidence: CrewVisitEvidence }
  | { ok: false; reason: 'forbidden' | 'conflict' | 'invalid' }

type ReceiptInput = Pick<
  SaveCrewVisitEvidenceInput,
  'scope' | 'requestId' | 'fingerprint' | 'phase' | 'subject' | 'beforeMediaId'
>

function visitReceiptPrefix({ scope, requestId }: ReceiptInput) {
  return 'crew-visit:' + digest(JSON.stringify([scope.caseId, scope.ticketId, scope.contractorId, requestId])) + ':'
}

function visitReceiptId(input: ReceiptInput) {
  const { scope, phase, subject, beforeMediaId, fingerprint } = input
  return (
    visitReceiptPrefix(input) +
    digest(JSON.stringify([scope.visitId, phase, subject.trim(), beforeMediaId, fingerprint]))
  )
}

/** Transports can replay an authorized request before repeating transcription, encoding or vision. */
export function findCrewVisitReceipt(
  deps: Pick<HttpDeps, 'engine'>,
  input: ReceiptInput,
): CrewVisitEvidenceResult | undefined {
  const { scope } = input
  const prefix = visitReceiptPrefix(input)
  const event = deps.engine
    .eventsOfCase(scope.caseId)
    .findLast(
      ({ actor, payload: p }) =>
        actor.kind === 'contractor' &&
        actor.contractorId === scope.contractorId &&
        p.type === 'contractor.message_received' &&
        p.ticketId === scope.ticketId &&
        p.contractorId === scope.contractorId &&
        p.visitEvidence &&
        p.channelMessageId.startsWith(prefix),
    )
  const p = event?.payload
  if (p?.type !== 'contractor.message_received' || !p.visitEvidence) return
  return p.channelMessageId === visitReceiptId(input) && sameScope(p.visitEvidence, scope)
    ? { ok: true, evidence: p.visitEvidence }
    : { ok: false, reason: 'conflict' }
}

export type CompareCrewVisit = (
  before: { evidence: CrewVisitEvidence; bytes: Uint8Array; mime: string },
  current: { mediaId: MediaId; bytes: Uint8Array; mime: string },
  active: () => boolean,
) => Promise<Omit<CrewVisitComparison, 'referenceMediaId' | 'referencePurpose'> | undefined>

export async function saveCrewVisitEvidence(
  deps: HttpDeps,
  input: SaveCrewVisitEvidenceInput,
  authorized: () => boolean,
  compare?: CompareCrewVisit,
): Promise<CrewVisitEvidenceResult> {
  const { scope, requestId, phase, media, voice, beforeMediaId } = input
  const current = (world: WorldState) =>
    authorized() &&
    currentCrewVisit(deps, scope.contractorId, scope.ticketId, scope.caseId, world)?.visitId === scope.visitId
  if (!current(deps.engine.world())) return { ok: false, reason: 'forbidden' }
  const subject = input.subject.trim()
  if (
    (input.guestReviewRoom !== undefined && (!isCrewReviewRoom(input.guestReviewRoom) || phase !== 'before' || media.kind !== 'photo')) ||
    !subject ||
    subject.length > 120 ||
    !requestId ||
    requestId.length > 128 ||
    !/^[a-f0-9]{64}$/.test(input.fingerprint) ||
    !['before', 'progress', 'after'].includes(phase) ||
    (phase === 'after') !== !!beforeMediaId ||
    !['photo', 'video'].includes(media.kind) ||
    !media.bytes.length ||
    (voice && !voice.bytes.length) ||
    (input.description?.length ?? 0) > 2000 ||
    (input.transcript?.length ?? 0) > 8000 ||
    (input.visualSummary?.length ?? 0) > 8000
  )
    return { ok: false, reason: 'invalid' }

  const receipt = visitReceiptId(input)
  const prior = () => findCrewVisitReceipt(deps, input)
  const previous = prior()
  if (previous) return previous
  const before = beforeMediaId ? await readCrewVisitPhoto(deps, scope, beforeMediaId) : undefined
  if (beforeMediaId && (before?.evidence.phase !== 'before' || before.evidence.subject !== subject)) {
    return { ok: false, reason: 'conflict' }
  }

  const written: StoredMedia[] = []
  let recorded = false
  try {
    if (!current(deps.engine.world())) return { ok: false, reason: 'forbidden' }
    const common = { caseId: scope.caseId, origin: 'contractor', capturedLive: false } as const
    const primary = await deps.media.put({ ...media, ...common })
    written.push(primary)
    const narration = voice && (await deps.media.put({ ...voice, ...common, kind: 'audio' }))
    if (narration) written.push(narration)
    const active = () => current(deps.engine.world())
    let comparison: CrewVisitComparison | undefined
    if (before && media.kind === 'photo' && compare && active()) {
      // A missing model assessment leaves the original images available for human review.
      const outcome = await compare(
        before,
        { mediaId: primary.id, bytes: media.bytes, mime: primary.mime },
        active,
      ).catch(() => {
        deps.logger.warn('crew.visit_comparison_unavailable', {})
        return undefined
      })
      if (
        outcome &&
        ['clean', 'dirty', 'unclear'].includes(outcome.verdict) &&
        (typeof outcome.sameArea === 'boolean' || outcome.sameArea === null) &&
        typeof outcome.observation === 'string' &&
        outcome.observation.trim() &&
        outcome.observation.length <= 2000 &&
        (outcome.nextView === undefined || (typeof outcome.nextView === 'string' && outcome.nextView.length <= 2000))
      ) {
        comparison = {
          referenceMediaId: before.evidence.mediaId,
          referencePurpose: 'before_work',
          verdict: outcome.sameArea === true ? outcome.verdict : 'unclear',
          sameArea: outcome.sameArea,
          observation: outcome.observation,
          ...(outcome.nextView && { nextView: outcome.nextView }),
        }
      }
    }
    const evidence: CrewVisitEvidence = {
      ...scope,
      phase,
      subject,
      ...(input.guestReviewRoom && {guestReviewRoom:input.guestReviewRoom}),
      ...(comparison && { comparison }),
      mediaId: primary.id,
      kind: media.kind,
      mime: primary.mime,
      sha256: primary.sha256,
      recordedAt: isoTime(deps.clock.now()),
      ...(beforeMediaId && { beforeMediaId }),
      ...(narration && { voiceMediaId: narration.id }),
      ...(input.description && { description: input.description }),
      ...(input.transcript && { transcript: input.transcript }),
      ...(input.visualSummary && { visualSummary: input.visualSummary }),
    }
    const actor = { kind: 'contractor', contractorId: scope.contractorId } as const
    await deps.engine.submit(
      [
        {
          actor,
          payload: {
            type: 'contractor.message_received',
            ticketId: scope.ticketId,
            contractorId: scope.contractorId,
            messageId: deps.ids.next('message'),
            channelMessageId: receipt,
            wasVoice: !!voice || !!input.transcript,
            text: input.description ?? input.transcript ?? subject,
            mediaIds: written.map((m) => m.id),
            visitEvidence: evidence,
          },
        },
      ],
      (world) => current(world) && !prior(),
    )
    const result = prior()
    recorded = !!result?.ok && result.evidence.mediaId === primary.id
    if (!current(deps.engine.world())) return { ok: false, reason: 'forbidden' }
    return result ?? { ok: false, reason: 'conflict' }
  } finally {
    if (!recorded) {
      // A store can throw after appending. Keep media actually referenced by the ledger in that case.
      const linked = prior()
      for (const m of written) {
        if (linked?.ok && (linked.evidence.mediaId === m.id || linked.evidence.voiceMediaId === m.id)) continue
        await deps.media.delete(m.id)
      }
    }
  }
}
