import type { FactSpec, LanguageTag, MediaAnalysis, MediaFinding, MediaInput, MediaPurpose, MediaVerdict, NormalizedBox } from '@core/contracts'
import { extractFactsFromText, sanitizeFacts, type ExtractedFact } from './extract'
import { fold, round } from './text'

/**
 * Deterministic stand-in for looking at photos and videos. It cannot see; it reads what the caller knows
 * about the media (label, room, byte length) and the narration:
 * - a label with "fake" makes the recording suspicious, one with "unclear" leaves it unclear;
 * - "normal", "clean" or "ok" in a label means as expected, "minor" a small deviation;
 * - otherwise the media shows something significant, one finding per picture.
 * Pictures of finished work (purpose work_proof) are normal unless a label says otherwise.
 */

export interface MediaRequest {
  purpose: MediaPurpose
  submitted: MediaInput[]
  reference: MediaInput[]
  narration?: string
  specs: FactSpec[]
  language: LanguageTag
}

type LabelVerdict = MediaVerdict | 'default'

const FINDING_BY_PURPOSE: Record<MediaPurpose, { label: string; severity: MediaFinding['severity'] }> = {
  cleanliness: { label: 'dirt or leftovers from the previous stay', severity: 'hygiene' },
  damage: { label: 'visible damage', severity: 'defect' },
  device_error: { label: 'error shown on the device display', severity: 'defect' },
  general: { label: 'visible problem', severity: 'defect' },
  work_proof: { label: 'finished repair', severity: 'normal' },
}

const ERROR_CODE = /\b([A-Z]{1,3})[.\- ]?(\d{1,4})\b/

function labelVerdict(label: string | undefined): LabelVerdict {
  const folded = fold(label ?? '')
  if (folded.includes('fake')) return 'suspicious'
  if (folded.includes('unclear')) return 'unclear'
  if (/\b(normal|clean|sauber|ok|fine)\b/.test(folded)) return 'normal'
  if (/\b(minor|small|klein)\b/.test(folded)) return 'minor'
  return 'default'
}

/** The most serious verdict wins: suspicious before unclear before significant before minor before normal. */
const VERDICT_RANK: MediaVerdict[] = ['suspicious', 'unclear', 'significant', 'minor', 'normal']

function overallVerdict(purpose: MediaPurpose, verdicts: LabelVerdict[]): MediaVerdict {
  if (verdicts.length === 0) return 'unclear'
  const resolved = verdicts.map(verdict => (verdict === 'default' ? (purpose === 'work_proof' ? 'normal' : 'significant') : verdict))
  return VERDICT_RANK.find(rank => resolved.includes(rank)) ?? 'unclear'
}

/** A box inside the frame that depends only on the byte length, so the same picture always gets the same box. */
export function boxFor(byteLength: number): NormalizedBox {
  const x = ((byteLength * 7) % 50) / 100
  const y = ((byteLength * 13) % 50) / 100
  return { x: round(x, 2), y: round(y, 2), w: 0.3, h: 0.3 }
}

function findingLabel(purpose: MediaPurpose, media: MediaInput): string {
  const code = media.label === undefined ? null : ERROR_CODE.exec(media.label)
  if (purpose === 'device_error' && code !== null) return `error code ${code[1]}.${code[2]} on the display`
  return FINDING_BY_PURPOSE[purpose].label
}

function findingFor(purpose: MediaPurpose, media: MediaInput, verdict: LabelVerdict, hasReference: boolean): MediaFinding | undefined {
  if (verdict === 'unclear' || verdict === 'suspicious') return undefined
  const base = FINDING_BY_PURPOSE[purpose]
  const severity: MediaFinding['severity'] = verdict === 'normal' ? 'normal' : verdict === 'minor' ? 'minor' : base.severity
  const isVideo = media.mime.startsWith('video/')
  return {
    label: findingLabel(purpose, media),
    ...(media.room === undefined ? {} : { room: media.room }),
    severity,
    mediaId: media.mediaId,
    ...(isVideo ? { atSeconds: media.bytes.length % 10 } : {}),
    box: boxFor(media.bytes.length),
    // Normal wear is also in the reference; a real problem is new.
    alsoInReference: hasReference ? severity === 'normal' : null,
  }
}

function openPointsFor(verdict: MediaVerdict, submitted: number): string[] {
  if (submitted === 0) return ['No picture or video was submitted.']
  if (verdict === 'unclear') return ['The pictures do not show the problem clearly enough.']
  if (verdict === 'suspicious') return ['Whether this is a fresh recording of this apartment.']
  return []
}

function sameRoomOf(request: MediaRequest): boolean | null {
  if (request.reference.length === 0) return null
  const rooms = new Set(request.reference.map(media => media.room).filter((room): room is string => room !== undefined))
  const differs = request.submitted.some(media => /\b(other|different|andere[rsn]?)\b/.test(fold(media.label ?? '')))
  if (differs) return false
  return rooms.size === 0 || request.submitted.every(media => media.room === undefined || rooms.has(media.room))
}

/** Enum facts whose options include the verdict ("severity: minor | significant") take the verdict. */
function verdictFacts(specs: FactSpec[], verdict: MediaVerdict): ExtractedFact[] {
  return specs
    .filter(spec => spec.type === 'enum' && spec.source === 'media' && (spec.options ?? []).includes(verdict))
    .map(spec => ({ key: spec.key, value: verdict, confidence: 0.7 }))
}

/** A text fact about a display or error code takes the code from a label ("boiler display F.28"). */
function codeFacts(specs: FactSpec[], submitted: MediaInput[]): ExtractedFact[] {
  const code = submitted.map(media => (media.label === undefined ? null : ERROR_CODE.exec(media.label))).find(match => match !== null)
  if (code === undefined || code === null) return []
  return specs
    .filter(spec => spec.type === 'text' && /\b(display|error|code)\b/i.test(`${spec.key} ${spec.description}`))
    .map(spec => ({ key: spec.key, value: `${code[1]}.${code[2]}`, confidence: 0.75 }))
}

export function analyzeMockMedia(request: MediaRequest): MediaAnalysis {
  const hasReference = request.reference.length > 0
  const verdicts = request.submitted.map(media => labelVerdict(media.label))
  const verdict = overallVerdict(request.purpose, verdicts)
  const findings = request.submitted
    .map((media, index) => findingFor(request.purpose, media, verdicts[index], hasReference))
    .filter((finding): finding is MediaFinding => finding !== undefined)
  const described = [request.narration ?? '', ...request.submitted.map(media => media.label ?? '')].join('. ')
  const readable = verdict !== 'suspicious' && verdict !== 'unclear'
  const facts = readable
    ? [
        ...codeFacts(request.specs, request.submitted),
        ...verdictFacts(request.specs, verdict),
        ...extractFactsFromText({ text: described, language: request.language, specs: request.specs, known: [] }),
      ]
    : []
  return {
    verdict,
    sameRoom: sameRoomOf(request),
    findings,
    openPoints: openPointsFor(verdict, request.submitted.length),
    facts: sanitizeFacts(facts, request.specs),
    suspectedManipulation: verdict === 'suspicious',
  }
}
