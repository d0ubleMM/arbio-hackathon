import { createHash, randomUUID } from 'node:crypto'
import {
  asId, isConfirmed, type CaseState, type CaseId, type Clock, type Directory, type LiveCleanlinessComparison, type LiveSessionSink,
  type MediaId, type MediaStore, type PerceptionModel, type Redactor, type ReferenceMedia, type MediaInput, type UploadValidator, type WorldState,
} from '@core/contracts'
import { liveCaseAccessible } from '@core/live-access'
import type { FrameScreen } from '../pilot/realtime-privacy'
import { prepareStoredPhoto } from './io/photo-metadata'

export interface CleaningComparisonDeps {
  directory: Directory
  clock: Clock
  redactor: Redactor
  screenFrame: FrameScreen
  perception: PerceptionModel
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

async function loadBaseline(reference: ReferenceMedia, media: MediaStore, validator: UploadValidator, active: () => boolean) {
  const id = reference.mediaId
  const meta = await media.getMeta(id)
  if (!active() || meta?.id !== id || meta.origin !== 'reference' || meta.kind !== 'photo' || meta.caseId !== undefined ||
      !Number.isSafeInteger(meta.bytes) || meta.bytes <= 0 || meta.bytes > 8 * 1024 * 1024) return
  const bytes = media.readRange
    ? await media.readRange(id, 0, meta.bytes, meta.sha256)
    : await media.read(id)
  if (!active() || !bytes || meta.bytes !== bytes.byteLength || createHash('sha256').update(bytes).digest('hex') !== meta.sha256) return
  const checked = validator.validate({ bytes, kind: 'photo', declaredMime: meta.mime })
  if (!checked.ok) return
  const photo = await prepareStoredPhoto(bytes, checked.mime)
  if (!active() || !photo) return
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
    const targetArea = complaintArea(original)
    const select = () => {
      if (!input.active()) return
      const c = world()?.cases[id]
      if (!c || c.playbookId !== 'cleanliness' || c.owner.kind !== 'agent' || c.status === 'handed_over' ||
          c.liveSession?.status !== 'started' || c.liveSession.sessionId !== input.sessionId ||
          c.reservationId !== original.reservationId || c.guestId !== original.guestId || c.unitId !== original.unitId ||
          complaintArea(c) !== targetArea || !liveCaseAccessible(c, deps.directory, deps.clock.now())) return
      const unit = deps.directory.getUnit(c.unitId)
      if (!unit || unit.id !== c.unitId) return
      if (input.referenceMediaId === undefined) return { reference: undefined }
      const eligible = unit.referenceMedia.filter(r =>
        r.cleaningComparisonApproved === true && (r.source === 'cleaning' || r.source === 'inspection') && !!r.room.trim() &&
        r.mediaId === input.referenceMediaId)
      if (eligible.length === 1) return { reference: eligible[0] }
    }

    try {
      const scope = select()
      if (!scope) return fallback
      const reference = scope.reference && { ...scope.reference }
      const active = () => {
        const current = select()
        if (!current) return false
        const r = current.reference
        return r?.mediaId === reference?.mediaId && r?.room === reference?.room &&
          r?.takenAt === reference?.takenAt && r?.source === reference?.source
      }
      if (!reference && !targetArea) return noMatchingReference(original.language)
      const current = validator.validate({ bytes: input.jpeg, kind: 'photo', declaredMime: 'image/jpeg' })
      if (!current.ok || current.mime !== 'image/jpeg') return fallback
      const preview = await prepareStoredPhoto(input.jpeg, current.mime)
      if (!preview || !active()) return fallback
      const redact = deps.redactor.forReservation(original.reservationId)
      let baseline: MediaInput | undefined
      if (reference) {
        const resolved = await loadBaseline(reference, media, validator, active)
        if (!active()) return fallback
        if (resolved) baseline = { ...resolved, room: redact(reference.room) }
      }
      if (!baseline && (reference || !targetArea)) return fallback
      const signal = AbortSignal.timeout(5_000)
      if (!await deps.screenFrame(preview.bytes, signal) || !active()) return fallback
      if (baseline && (!await deps.screenFrame(baseline.bytes, signal) || !active())) return fallback
      const result = await deps.perception.compareCleaningPair({
        ...(baseline && { reference: baseline }), ...(targetArea && { targetArea }),
        current: { ...preview, mediaId: asId<MediaId>('preview-' + randomUUID()) },
        referencePurpose: 'clean_reference', language: original.language, active,
      })
      if (!active()) return fallback
      const dirt = result.currentDirt
      const dirtText = targetArea && result.verdict !== 'clean' && (!baseline || result.sameArea === true) && dirt?.area === targetArea && redact(dirt.observation).trim().slice(0, 400)
      const currentDirt = targetArea && dirtText ? { currentDirt: { area: targetArea, observation: dirtText } } : {}
      const nextView = result.nextView && redact(result.nextView).trim().slice(0, 240)
      if (!baseline) return { ...noMatchingReference(original.language), ...(nextView && { nextView }), ...currentDirt }
      if (result.sameArea !== true || !['clean', 'dirty', 'unclear'].includes(result.verdict))
        return { ...fallback, ...(nextView && { nextView }), ...currentDirt }
      const observation = redact(result.observation).trim().slice(0, 400)
      if (!observation) return { ...fallback, ...(nextView && { nextView }), ...currentDirt }
      return { verdict: result.verdict, sameArea: true, observation, ...(nextView && { nextView }), ...currentDirt,
        referenceMediaId: baseline.mediaId, referencePurpose: 'clean_reference' }
    } catch {
      return fallback
    }
  }
}
