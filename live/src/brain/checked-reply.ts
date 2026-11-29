import type { ReplacementRemedy } from '../../../src/core/contracts/common.ts'
import { guardIssueReply } from '../../../src/core/service-recovery/paid-offers.ts'
import { matchesSpokenCaption } from '../../../src/shared/spoken-caption.ts'

export type HearReply = (pcm: Buffer, language: string, signal: AbortSignal) => Promise<string>

/** Provider captions and audio arrive independently. Check both before playing a turn. */
export async function checkReply(caption: string, chunks: Buffer[], language: string, redact: (s: string) => string,
  hear: HearReply | undefined, signal: AbortSignal, remedy?: ReplacementRemedy): Promise<{text: string; play: boolean}> {
  const safe = guardIssueReply(caption, language, remedy)
  const text = redact(safe.text)
  if (!text || text !== caption || safe.blocked || !chunks.length || !hear || signal.aborted) return { text, play: false }
  try {
    const spoken = await hear(Buffer.concat(chunks), language, signal)
    const actual = guardIssueReply(spoken, language, remedy)
    if (actual.blocked) return { text, play: false }
    return { text, play: matchesSpokenCaption(text, spoken, language) && redact(spoken) === spoken && !signal.aborted }
  } catch {
    return { text, play: false }
  }
}
