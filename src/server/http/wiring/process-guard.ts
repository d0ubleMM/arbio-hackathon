import type { EventEmitter } from 'node:events'
import type { Logger } from '@core/contracts'

/**
 * Keeps the server serving when something throws where nothing catches it (a listener on a socket, a timer, a
 * promise nobody awaits). Without these handlers Node ends the process on the first such error, and with it
 * every running live session and every open stream. The error's name and code are logged, never its message:
 * a message may quote what a client sent.
 *
 * Call it only once the server is listening or about to: an error that prevents the start must still end the
 * process (see main() in src/server/index.ts, which handles the listen error itself).
 */
export function keepServing(logger: Logger, target: EventEmitter = process): void {
  const describe = (error: unknown): { error: string; code?: string } => {
    if (!(error instanceof Error)) return { error: 'unknown' }
    const code: unknown = 'code' in error ? error.code : undefined
    return typeof code === 'string' ? { error: error.name, code } : { error: error.name }
  }
  target.on('uncaughtException', (error: unknown) => logger.error('process.uncaught_exception', describe(error)))
  target.on('unhandledRejection', (reason: unknown) => logger.error('process.unhandled_rejection', describe(reason)))
}
