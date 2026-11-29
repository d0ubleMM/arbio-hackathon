import type { CallCaptureWindow } from '../../core/contracts/events'

const sessionLifetimeMs = 2 * 60 * 60 * 1000

/** Captured before transcription. The full utterance already existed when its HTTP request arrived. */
export function readCaptureWindow(headers: Headers, receivedAt: number): CallCaptureWindow | undefined {
  const rawFrom = headers.get('x-turn-capture-from')
  const rawUntil = headers.get('x-turn-capture-until')
  if (!rawFrom || !rawUntil || !/^\d{1,15}$/.test(rawFrom) || !/^\d{1,15}$/.test(rawUntil)) return
  const from = Number(rawFrom)
  const until = Number(rawUntil)
  if (from <= 0 || from > until || from > receivedAt || receivedAt - from > sessionLifetimeMs) return
  return { from, until: Math.min(until, receivedAt) }
}

/** Arrival, transcript completion and ledger sequence cannot establish the order of spoken words. */
export function inCaptureOrder<T extends { captureWindow?: CallCaptureWindow }>(turns: T[]): T[] {
  const timed: { turn: T; window: CallCaptureWindow }[] = []
  for (const turn of turns) {
    const window = turn.captureWindow
    if (!window || !Number.isSafeInteger(window.from) || !Number.isSafeInteger(window.until) ||
        window.from <= 0 || window.until < window.from) return []
    timed.push({ turn, window })
  }
  timed.sort((a, b) => a.window.from - b.window.from)
  for (let i = 1; i < timed.length; i++) {
    if (timed[i - 1].window.until >= timed[i].window.from) return []
  }
  return timed.map(entry => entry.turn)
}
