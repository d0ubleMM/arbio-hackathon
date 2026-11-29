import { createHash, randomUUID } from 'node:crypto'
import {
  asId, isConfirmed, type CaseState, type CaseId, type Clock, type ContractorId, type Directory, type LiveCleanlinessComparison, type LiveSessionSink,
  type MediaId, type MediaStore, type PerceptionModel, type Redactor, type ReferenceMedia, type MediaInput, type UploadValidator, type UnitId, type TicketId, type TicketState, type WorldState,
} from '@core/contracts'
import { liveCaseAccessible } from '@core/live-access'
import type { FrameScreen } from '../pilot/realtime-privacy'
import { prepareStoredPhoto } from './io/photo-metadata'
import { cleaningScreenJpeg } from './io/cleaning-screen-jpeg'

type TargetArea = 'kitchen' | 'bathroom' | 'bedding'

/** The crew ledger reader authorizes this exact visit, surface, and use of the photo in the guest's live call. */
export interface ApprovedBeforeWorkPhoto {
  caseId: CaseId
  unitId: UnitId
  ticketId: TicketId
  contractorId: ContractorId
  visitId: string
  mediaId: MediaId
  mime: string
  sha256: string
  room: string
  subject: string
}

type Source =
  | { purpose: 'clean_reference'; photo: ReferenceMedia }
  | { purpose: 'before_work'; photo: ApprovedBeforeWorkPhoto; team: TicketState['team']; status: TicketState['status'] }

export interface CleaningComparisonDeps {
  directory: Directory
  clock: Clock
  redactor: Redactor
  screenFrame: FrameScreen
  perception: PerceptionModel
  beforeWork?(c: CaseState, area: TargetArea | undefined, world: WorldState): ApprovedBeforeWorkPhoto | undefined
}

type Compare = NonNullable<LiveSessionSink['compareCleanliness']>

function unclear(language: string): LiveCleanlinessComparison {
  return language.startsWith('de')
    ? { verdict: 'unclear', sameArea: false, observation: 'Ein zuverlässiger Vergleich ist gerade nicht möglich.', nextView: 'Zeig bitte dieselbe Stelle aus einem ähnlichen Blickwinkel.' }
    : { verdict: 'unclear', sameArea: false, observation: 'A reliable comparison is unavailable.', nextView: 'Please show the same spot from a similar angle.' }
}

function noMatchingReference(language: string): LiveCleanlinessComparison {
  return { verdict: 'unclear', sameArea: false, observation: language.startsWith('de')
    ? 'Für diese Stelle ist kein passendes Vergleichsfoto verfügbar.'
    : 'No matching reference photo is available for this spot.' }
}

function complaintArea(c: CaseState) {
  const issue = c.facts['cleanliness.issue']
  if (!isConfirmed(issue)) return
  switch (issue?.value) {
    case 'kitchen_dirty': return 'kitchen'
    case 'bathroom_dirty': return 'bathroom'
    case 'bedding_used': return 'bedding'
  }
}

function matchesComplaintRoom(room: string, target: TargetArea | undefined) {
  if (!target) return true
  const first = room.toLowerCase().trim().split(/[\s_./-]+/u)[0]
  const labels = { kitchen: ['kitchen', 'küche'], bathroom: ['bathroom', 'bad', 'badezimmer'], bedding: ['bedroom', 'schlafzimmer', 'bedding'] }
  return !!first && labels[target].includes(first)
}

function activeLiveCase(deps: CleaningComparisonDeps, world: WorldState, caseId: CaseId, sessionId: string) {
  const c = world.cases[caseId]
  if (!c || c.id !== caseId || c.owner.kind !== 'agent' || c.status === 'handed_over' ||
      c.liveSession?.status !== 'started' || c.liveSession.sessionId !== sessionId ||
      !liveCaseAccessible(c, deps.directory, deps.clock.now())) return
  const unit = deps.directory.getUnit(c.unitId)
  if (unit?.id === c.unitId) return { c, unit }
}

/** Display the optional after-work tool only for this guest's running call and its authorized job. */
export function canReviewCompletedWork(
  deps: CleaningComparisonDeps, world: WorldState | undefined, caseId: CaseId, sessionId: string,
): boolean {
  if (!world || !deps.perception.compareCleaningPair) return false
  try {
    const context = activeLiveCase(deps, world, caseId, sessionId)
    if (!context) return false
    const { c } = context
    const area = c.playbookId === 'cleanliness' ? complaintArea(c) : undefined
    return beforeWork(c, area, world, deps)?.status === 'done_unconfirmed'
  } catch {
    return false
  }
}

function beforeWork(c: CaseState, area: TargetArea | undefined, world: WorldState, deps: CleaningComparisonDeps): Extract<Source, { purpose: 'before_work' }> | undefined {
  if (!deps.beforeWork) return
  const jobs = c.ticketIds.map(id => world.tickets[id]).filter(t => t && (t.team === 'cleaning' || t.team === 'maintenance') && !t.mergedInto &&
    ['accepted', 'scheduled', 'awaiting_follow_up', 'done_unconfirmed'].includes(t.status) && t.caseIds.includes(c.id))
  if (jobs.length !== 1) return
  const job = jobs[0]!
  // A fresh call may verify work already reported as done; only the crew reader can attest its last visit.
  if (c.playbookId !== 'cleanliness' && job.status !== 'done_unconfirmed') return
  if (job.caseIds.length !== 1 || !job.contractorId || job.scope.level === 'building' || job.scope.unitId !== c.unitId || job.scope.buildingId !== c.buildingId ||
      (job.scope.level === 'reservation' && job.scope.reservationId !== c.reservationId)) return
  const photo = deps.beforeWork(c, area, world)
  if (!photo || photo.caseId !== c.id || photo.unitId !== c.unitId || photo.ticketId !== job.id ||
      photo.contractorId !== job.contractorId || !photo.visitId || !photo.room.trim() || !photo.subject.trim() ||
      !photo.mime.startsWith('image/') || !/^[a-f0-9]{64}$/.test(photo.sha256)) return
  const expectedRoom = area === 'bedding' ? 'bedroom' : area
  if (expectedRoom && photo.room !== expectedRoom) return
  return { purpose: 'before_work', photo, team: job.team, status: job.status }
}

function sourceRevision(source?: Source): string | undefined {
  if (!source) return
  const p = source.photo
  return source.purpose === 'clean_reference'
    ? JSON.stringify([source.purpose, p.mediaId, p.room, p.subject, source.photo.takenAt, source.photo.source])
    : JSON.stringify([source.purpose, source.team, source.status, p.mediaId, p.room, p.subject, source.photo.caseId, source.photo.unitId,
        source.photo.ticketId, source.photo.contractorId, source.photo.visitId, source.photo.mime, source.photo.sha256])
}

async function loadBaseline(source: Source, media: MediaStore, validator: UploadValidator, active: () => boolean) {
  const id = source.photo.mediaId
  const meta = await media.getMeta(id)
  if (!active() || meta?.id !== id || meta.kind !== 'photo' ||
      !Number.isSafeInteger(meta.bytes) || meta.bytes <= 0 || meta.bytes > 8 * 1024 * 1024) return
  if (source.purpose === 'before_work') {
    if (meta.origin !== 'contractor' || meta.caseId !== source.photo.caseId ||
        meta.sha256 !== source.photo.sha256 || meta.mime !== source.photo.mime) return
  } else if (meta.origin !== 'reference' || meta.caseId !== undefined) return
  const bytes = media.readRange
    ? await media.readRange(id, 0, meta.bytes, meta.sha256)
    : await media.read(id)
  if (!active() || !bytes || meta.bytes !== bytes.byteLength || createHash('sha256').update(bytes).digest('hex') !== meta.sha256) return
  const checked = validator.validate({ bytes, kind: 'photo', declaredMime: meta.mime })
  if (!checked.ok) return
  const photo = await prepareStoredPhoto(bytes, checked.mime)
  if (!active() || !photo) return
  if (source.purpose === 'before_work') {
    const screenedJpeg = await cleaningScreenJpeg(photo.bytes, photo.mime)
    if (!screenedJpeg || !active()) return
    return { bytes: screenedJpeg, mime: 'image/jpeg', mediaId: id }
  }
  return { ...photo, mediaId: id }
}

/** Resolve references from the current booking. Camera pixels are ephemeral. */
export function createCleaningComparison(
  deps: CleaningComparisonDeps, media: MediaStore, validator: UploadValidator, world: () => WorldState | undefined,
): Compare {
  return async input => {
    const id = asId<CaseId>(input.caseRef)
    const original = world()?.cases[id]
    const fallback = unclear(original?.language ?? 'en')
    if (!original || !deps.perception.compareCleaningPair) return fallback
    const targetArea = original.playbookId === 'cleanliness' ? complaintArea(original) : undefined
    const select = (): { source?: Source } | undefined => {
      if (!input.active()) return
      const state = world()
      if (!state) return
      const context = activeLiveCase(deps, state, id, input.sessionId)
      if (!context) return
      const { c, unit } = context
      if (c.playbookId !== original.playbookId || c.reservationId !== original.reservationId ||
          c.guestId !== original.guestId || c.unitId !== original.unitId ||
          (c.playbookId === 'cleanliness' && complaintArea(c) !== targetArea)) return
      if (input.referenceMediaId === undefined) {
        const source = beforeWork(c, targetArea, state, deps)
        if (source) return { source }
        if (c.playbookId === 'cleanliness') return {}
        return
      }
      if (c.playbookId !== 'cleanliness') return
      const eligible = unit.referenceMedia.filter(r =>
        r.cleaningComparisonApproved === true && (r.source === 'cleaning' || r.source === 'inspection') && !!r.room.trim() &&
        r.mediaId === input.referenceMediaId && matchesComplaintRoom(r.room, targetArea))
      if (eligible.length === 1) return { source: { purpose: 'clean_reference', photo: eligible[0]! } }
    }

    try {
      const scope = select()
      if (!scope) return fallback
      const source = scope.source
      const revision = sourceRevision(source)
      const active = () => {
        const current = select()
        return current !== undefined && sourceRevision(current.source) === revision
      }
      if (!source && !targetArea) return noMatchingReference(original.language)
      const current = validator.validate({ bytes: input.jpeg, kind: 'photo', declaredMime: 'image/jpeg' })
      if (!current.ok || current.mime !== 'image/jpeg') return fallback
      const preview = await prepareStoredPhoto(input.jpeg, current.mime)
      if (!preview || !active()) return fallback
      const redact = deps.redactor.forReservation(original.reservationId)
      let baseline: MediaInput | undefined
      if (source) {
        const resolved = await loadBaseline(source, media, validator, active)
        if (!active()) return fallback
        if (resolved) baseline = { ...resolved, room: redact(source.photo.room),
          ...(source.photo.subject && { label: redact(source.photo.subject) }) }
      }
      if (!baseline && (source || !targetArea)) return fallback
      const signal = AbortSignal.timeout(5_000)
      if (!await deps.screenFrame(preview.bytes, signal) || !active()) return fallback
      if (baseline && (!await deps.screenFrame(baseline.bytes, signal) || !active())) return fallback
      const result = await deps.perception.compareCleaningPair({
        ...(baseline && { reference: baseline }), ...(targetArea && { targetArea }),
        current: { ...preview, mediaId: asId<MediaId>('preview-' + randomUUID()) },
        referencePurpose: source?.purpose ?? 'clean_reference', language: original.language, active,
      })
      if (!active()) return fallback
      const dirt = result.currentDirt
      const dirtText = targetArea && result.verdict !== 'clean' && (!baseline || result.sameArea === true) && dirt?.area === targetArea && redact(dirt.observation).trim().slice(0, 400)
      const currentDirt = targetArea && dirtText ? { currentDirt: { area: targetArea, observation: dirtText } } : {}
      const nextView = result.nextView && redact(result.nextView).trim().slice(0, 240)
      if (!source || !baseline) return { ...noMatchingReference(original.language), ...(nextView && { nextView }), ...currentDirt }
      if (result.sameArea !== true || !['clean', 'dirty', 'unclear'].includes(result.verdict))
        return { ...fallback, ...(nextView && { nextView }), ...currentDirt }
      const observation = redact(result.observation).trim().slice(0, 400)
      if (!observation) return { ...fallback, ...(nextView && { nextView }), ...currentDirt }
      return { verdict: result.verdict, sameArea: true, observation, ...(nextView && { nextView }), ...currentDirt,
        referenceMediaId: baseline.mediaId, referencePurpose: source.purpose,
        ...(source.purpose === 'before_work' && { sourceTicketId: source.photo.ticketId }) }
    } catch {
      return fallback
    }
  }
}
