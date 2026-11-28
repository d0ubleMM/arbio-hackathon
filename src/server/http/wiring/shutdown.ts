import type { Logger } from '@core/contracts'

/** How long a stop waits for the live sessions to finish before it goes on without them. */
export const LIVE_CLOSE_TIMEOUT_MS = 10_000

export interface StopOrder {
  /** The live inspection service, if the feature is on: close() ends every session and delivers its result. */
  live?: { close(): Promise<void> } | undefined
  engine: { stop(): Promise<void> }
  logger: Logger
  liveCloseTimeoutMs?: number
}

/**
 * The first part of a stop, in the order that matters: live sessions end first, then the engine stops.
 *
 * Ending a session stops a running room recording at the provider, tells the guest's page that the session is
 * over and hands the result (facts, stills, transcript) to the engine. The engine refuses new work and closes
 * its store once it is stopped, so a result that arrives later is lost; and a room that is only closed keeps
 * recording. A session service that fails or does not answer in time is logged and does not hold the stop up.
 */
export async function stopEngineAfterLive(order: StopOrder): Promise<void> {
  const { live, engine, logger } = order
  if (live !== undefined) {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), order.liveCloseTimeoutMs ?? LIVE_CLOSE_TIMEOUT_MS)
    })
    try {
      const outcome = await Promise.race([live.close().then(() => 'closed' as const), timeout])
      if (outcome === 'timeout') logger.warn('stop.live_sessions_timeout')
      else logger.info('stop.live_sessions_closed')
    } catch (error) {
      logger.error('stop.live_sessions_failed', { error: error instanceof Error ? error.name : 'unknown' })
    } finally {
      clearTimeout(timer)
    }
  }
  await engine.stop()
}
