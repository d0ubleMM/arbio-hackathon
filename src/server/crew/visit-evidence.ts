import { createHash } from 'node:crypto'
import {
  isoTime,
  type CaseId,
  type ContractorId,
  type CrewEvidencePhase,
  type CrewVisitComparison,
  type CrewVisitEvidence,
  type CrewVisitScope,
  type HttpDeps,
  type MediaId,
  type StoredMedia,
  type TicketId,
  type WorldState,
} from '@core/contracts'
import { scopeCovers } from '@core/ticket-desk'
import { own } from '../http/guards'

const digest = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')

/** Derived from durable event identities. The same company returning to the same apartment gets a new visit. */
export function currentCrewVisit(
  deps: Pick<HttpDeps, 'engine'>,
  contractorId: ContractorId,
  ticketId: TicketId,
  caseId: CaseId,
  world = deps.engine.world(),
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
    !['accepted', 'scheduled', 'awaiting_follow_up'].includes(ticket.status) ||
    !ticket.caseIds.includes(caseId) ||
    !cs.ticketIds.includes(ticketId) ||
    !scopeCovers(ticket.scope, cs)
  )
    return
  // A linked case can join after dispatch. The original case carries the ticket's entire work history.
  const workLog = deps.engine.eventsOfCase(ticket.caseIds[0]!)
  const assignment = workLog.findLast(
    ({ payload: p }) =>
      (p.type === 'ticket.accepted' || p.type === 'ticket.dispatched' || p.type === 'ticket.dispatch_requested') &&
      p.ticketId === ticketId &&
      p.contractorId === contractorId,
  )
  if (!assignment) return
  const visit = workLog.findLast(({ payload: p }) => {
    if (p.type === 'ticket.merged') return p.survivorTicketId === ticketId
    if (!('ticketId' in p) || p.ticketId !== ticketId) return false
    return (
      p.type === 'ticket.scheduled' ||
      p.type === 'ticket.work_reported' ||
      p.type === 'ticket.reopened' ||
      (p.type === 'ticket.updated' && (p.changes.window !== undefined || p.changes.scope !== undefined))
    )
  })
  const caseLog = caseId === ticket.caseIds[0] ? workLog : deps.engine.eventsOfCase(caseId)
  const caseBoundary = caseLog.findLast(
    ({ payload: p }) =>
      (p.type === 'case.reopened' && p.caseId === caseId) ||
      (p.type === 'ticket.case_linked' && p.ticketId === ticketId && p.caseId === caseId),
  )
  const anchors = [assignment, visit, caseBoundary]
  if (asOf !== undefined && (!Number.isFinite(asOf) || anchors.some((e) => e && Date.parse(e.at) > asOf))) return
  const visitId = digest(
    JSON.stringify(['crew-visit-v1', caseId, ticketId, contractorId, ...anchors.map((e) => e?.id)]),
  )
  return { caseId, ticketId, contractorId, visitId }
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
