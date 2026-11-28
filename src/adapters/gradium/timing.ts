import { FRAME_SECONDS } from './constants'

/**
 * One recognised word or segment with times in seconds from the start of the audio, already corrected for
 * the recogniser's delay. Lets a narration be lined up with the frames of a video.
 */
export interface TimedSegment {
  text: string
  startSeconds?: number
  stopSeconds?: number
}

/**
 * Gradium's timestamps run ahead of the audio by about delay_in_frames x 80 ms; this subtracts that and
 * rounds to milliseconds. Never below zero.
 */
export function correctTimestamp(rawSeconds: number | undefined, delayInFrames: number): number | undefined {
  if (rawSeconds === undefined || !Number.isFinite(rawSeconds)) return undefined
  const corrected = rawSeconds - delayInFrames * FRAME_SECONDS
  return Math.max(0, Math.round(corrected * 1000) / 1000)
}

/** Collects text / end_text pairs into segments. */
export class SegmentCollector {
  private readonly items: TimedSegment[] = []

  constructor(private readonly delayInFrames: number) {}

  /** Returns the new segment, or undefined for empty text. */
  text(text: string, startSeconds: number | undefined): TimedSegment | undefined {
    const word = text.trim()
    if (word === '') return undefined
    const segment: TimedSegment = { text: word }
    const start = correctTimestamp(startSeconds, this.delayInFrames)
    if (start !== undefined) segment.startSeconds = start
    this.items.push(segment)
    return segment
  }

  /** Closes the last open segment. Returns it, or undefined if there is none. */
  endText(stopSeconds: number | undefined): TimedSegment | undefined {
    const last = this.items[this.items.length - 1]
    if (last === undefined || last.stopSeconds !== undefined) return undefined
    const stop = correctTimestamp(stopSeconds, this.delayInFrames)
    if (stop === undefined) return undefined
    last.stopSeconds = Math.max(stop, last.startSeconds ?? 0)
    return last
  }

  segments(): TimedSegment[] {
    return this.items.map((segment) => ({ ...segment }))
  }

  words(): string[] {
    return this.items.map((segment) => segment.text)
  }

  clear(): void {
    this.items.length = 0
  }
}
