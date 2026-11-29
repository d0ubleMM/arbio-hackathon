import type { TimeWindow } from './contracts'

export function quoteWindowAvailable(window: TimeWindow, now: number): boolean {
  const start = Date.parse(window.from)
  return start > now && Date.parse(window.to) >= start
}
