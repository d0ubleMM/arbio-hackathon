import type { Clock, Logger, SettableClock } from '@core/contracts'

/** The real time. */
export const systemClock: Clock = {
  now: () => new Date(),
}

/** The replayer's clock, plus the one way back: a reset of the whole system. */
export interface ResettableClock extends SettableClock {
  /** Jumps to the given instant, earlier or later (demo reset only). */
  reset(now: Date): void
}

const stderrLogger: Logger = {
  info: (message, fields) => void process.stderr.write(`${JSON.stringify({ level: 'info', message, ...fields })}\n`),
  warn: (message, fields) => void process.stderr.write(`${JSON.stringify({ level: 'warn', message, ...fields })}\n`),
  error: (message, fields) => void process.stderr.write(`${JSON.stringify({ level: 'error', message, ...fields })}\n`),
}

function validTime(date: Date): number | undefined {
  const time = date.getTime()
  return Number.isFinite(time) ? time : undefined
}

/**
 * A clock that only moves forward through set(): an earlier or invalid time is ignored and logged, so that a
 * late or repeated replayer call can never turn time back. now() returns a fresh Date each time, so a caller
 * cannot move the clock by mutating what it got.
 */
export function createSettableClock(start: Date, options: { logger?: Logger } = {}): ResettableClock {
  const logger = options.logger ?? stderrLogger
  const initial = validTime(start)
  if (initial === undefined) throw new RangeError('the settable clock needs a valid start time')
  let current = initial

  return {
    now: () => new Date(current),
    set(now: Date): void {
      const next = validTime(now)
      if (next === undefined) {
        logger.warn('clock: invalid time ignored')
        return
      }
      if (next < current) {
        logger.warn('clock: earlier time ignored', { current: new Date(current).toISOString(), requested: now.toISOString() })
        return
      }
      current = next
    },
    reset(now: Date): void {
      const next = validTime(now)
      if (next === undefined) {
        logger.warn('clock: invalid reset time ignored')
        return
      }
      current = next
    },
  }
}
