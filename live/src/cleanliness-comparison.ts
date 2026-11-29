import { createHash } from 'node:crypto'
import type { LiveCleanlinessComparison, LiveSessionBrief, LiveSessionSink } from './types.ts'

const MAX_COMPARISONS = 3
const MAX_FRAME_AGE_MS = 3000


export function comparisonReferences(brief: LiveSessionBrief) {
  return brief.reference.filter(reference => reference.cleaningComparisonApproved === true)
}

export interface ComparisonReply {
  accepted: boolean
  instruction: string
  verdict?: LiveCleanlinessComparison['verdict']
  sameArea?: boolean
  observation?: string
  nextView?: string
  currentDirt?: LiveCleanlinessComparison['currentDirt']
}

function ask(instruction: string): ComparisonReply {
  return { accepted: false, instruction }
}

/** Owns only structured observations and a digest. A preview is used in memory for a single comparison. */
export class CleanlinessComparison {
  result?: LiveCleanlinessComparison
  busy = false
  private attempts = 0
  private seen = new Set<string>()
  private verifiedAt = -Infinity

  verifiedVisitSince(sceneStart: number): boolean {
    return Number.isFinite(this.verifiedAt) && this.verifiedAt >= sceneStart && this.result?.referencePurpose === 'before_work' &&
      !!this.result.sourceTicketId && this.result.sameArea && (this.result.verdict === 'dirty' || this.result.verdict === 'clean')
  }

  async compare(input: {
    brief: LiveSessionBrief
    reviewWork?: boolean
    sessionId: string
    slot?: number
    frame: { jpegBase64: string; at: number } | null
    now: number
    active: () => boolean
    sink: LiveSessionSink
    redact: (text: string) => string
  }): Promise<ComparisonReply> {
    const { brief, frame, slot, sink, active } = input
    if ((brief.category !== 'cleanliness' && !input.reviewWork) || !active()) return ask('Pause until the guest enables the camera for this call.')
    if (this.busy) return ask('Wait for the current comparison.')
    if (this.attempts >= MAX_COMPARISONS) return ask('Explain what remains uncertain and offer the team a look. Do not retry.')
    const references = input.reviewWork ? [] : comparisonReferences(brief)
    const reference = slot === undefined ? undefined : references[slot - 1]
    const de = brief.language.startsWith('de')
    const widerView = de ? 'Zeig bitte die ganze Fläche und einen festen Punkt daneben aus demselben Blickwinkel bei gutem Licht.' :
      'Show the whole surface and a fixed feature beside it from the same angle, in good light.'
    if (slot !== undefined && (!Number.isSafeInteger(slot) || !reference)) return ask('Choose a listed matching reference slot or omit it if none fits.')
    if (!frame || input.now - frame.at > MAX_FRAME_AGE_MS || input.now < frame.at) return ask('Ask the guest to show the surface on camera now and wait for a fresh view.')
    const jpeg = Buffer.from(frame.jpegBase64, 'base64')
    if (jpeg.length < 5 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8 || jpeg[2] !== 0xff) return ask('Wait for a fresh, readable camera image.')
    const digest = createHash('sha256').update(jpeg).digest('hex')
    if (this.seen.has(digest)) return ask('Ask for a changed view and wait for the new image before retrying.')
    this.seen.add(digest)
    this.attempts++
    this.busy = true
    this.verifiedAt = -Infinity
    try {
      let checked: LiveCleanlinessComparison
      if (!sink.compareCleanliness) {
        checked = { verdict: 'unclear', sameArea: false, observation: de ? 'Für diese Ansicht liegt kein passendes Vergleichsbild vor.' : 'No matching reference is available for this view.', nextView: widerView }
      } else {
        checked = await sink.compareCleanliness({ caseRef: brief.caseRef, sessionId: input.sessionId, ...(reference && { referenceMediaId: reference.mediaRef }), jpeg, active })
      }
      if (!active()) return ask('The camera view or access changed. Discard this result.')
      if ((input.reviewWork && checked.verdict !== 'unclear' && (checked.referencePurpose !== 'before_work' || !checked.sourceTicketId)) ||
          (!reference && checked.referenceMediaId && checked.referencePurpose !== 'before_work') ||
          (reference && checked.referenceMediaId && checked.referenceMediaId !== reference.mediaRef) ||
          (checked.verdict !== 'unclear' && (!checked.sameArea || !checked.referenceMediaId || !checked.referencePurpose))) {
        checked = { verdict: 'unclear', sameArea: false, observation: de ? 'Die Stelle ließ sich auf dem Vergleichsbild nicht sicher zuordnen.' : 'The same area could not be verified against its reference.', nextView: widerView }
      }
      const { nextView: suggestedView, currentDirt: reportedDirt, ...comparison } = checked
      const observation = input.redact(checked.observation).slice(0, 300)
      const nextView = suggestedView && input.redact(suggestedView).slice(0, 240)
      const dirtObservation = reportedDirt && input.redact(reportedDirt.observation).trim().slice(0, 240)
      const currentDirt = dirtObservation && reportedDirt ? { currentDirt: { area: reportedDirt.area, observation: dirtObservation } } : {}
      this.result = { ...comparison, observation, ...(nextView ? { nextView } : {}), ...currentDirt }
      this.verifiedAt = frame.at
      const retry = this.attempts < MAX_COMPARISONS
      return {
        accepted: true, verdict: checked.verdict, sameArea: checked.sameArea, observation, ...currentDirt,
        ...(checked.verdict === 'unclear' && retry ? { nextView: nextView || widerView } : {}),
        instruction: checked.verdict === 'unclear'
          ? retry ? 'Explain the uncertainty in the guest’s language. Give one precise camera instruction and wait for a changed view.' :
            'Explain the uncertainty in the guest’s language and offer a human review. Do not retry.'
          : 'Describe only the visible result for the compared area in the guest’s language. Avoid claims about the entire room or job completion.',
      }
    } catch {
      if (active()) {
        this.result = { verdict: 'unclear', sameArea: false, observation: de ? 'Der Vergleich war gerade nicht möglich.' : 'The comparison could not be completed.', nextView: widerView }
        return { accepted: false, verdict: 'unclear', instruction: this.attempts < MAX_COMPARISONS
          ? 'Explain that the comparison failed and ask the guest for a better-lit view of the same surface.'
          : 'Explain that the comparison failed and offer human review.' }
      }
      return ask('The camera view or access changed. Discard this result.')
    } finally {
      this.busy = false
    }
  }
}
