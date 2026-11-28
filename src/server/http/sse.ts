import type { Context } from 'hono'
import { streamSSE, type SSEStreamingApi } from 'hono/streaming'
import type { Engine, EventEnvelope, Logger, WorldState } from '@core/contracts'
import type { AppEnv } from './types'

export interface ViewStreamOptions {
  engine: Engine
  logger: Logger
  event: 'view' | 'inbox'
  pingMs: number
  /** Renders the audience view. Throwing ends the stream (e.g. the case is gone after a demo reset). */
  render(world: WorldState): unknown
  /** Whether a batch can have changed what this stream shows. */
  touches(batch: EventEnvelope[], world: WorldState): boolean
  /**
   * Whether the access the stream was opened with is still valid (staff session not logged out or expired,
   * guest link still valid). Checked before every view and on every ping; once false the stream ends without
   * sending anything more, and the client's reconnect gets the 401.
   */
  stillAllowed?: () => boolean
}

/**
 * Server-sent events: the current view at once, then again after every engine batch that changes it, and a
 * ping as keep-alive. The engine subscription ends when the client goes away.
 */
export function viewStream(c: Context<AppEnv>, options: ViewStreamOptions): Response {
  c.header('Cache-Control', 'no-store')
  c.header('X-Accel-Buffering', 'no')
  // Errors are caught inside: Hono's own error path would write the error message into the stream.
  return streamSSE(c, async (stream) => {
    try {
      await run(stream)
    } catch (error) {
      options.logger.warn('http.stream_failed', { error: error instanceof Error ? error.name : 'unknown' })
    }
  })

  async function run(stream: SSEStreamingApi): Promise<void> {
    let last = ''
    let writing: Promise<void> = Promise.resolve()
    let finish: () => void = () => undefined
    const finished = new Promise<void>((resolve) => {
      finish = resolve
    })
    const enqueue = (event: string, data: string): void => {
      writing = writing.then(() => (stream.closed || stream.aborted ? undefined : stream.writeSSE({ event, data })))
    }
    const allowed = (): boolean => {
      if (options.stillAllowed === undefined || options.stillAllowed()) return true
      finish()
      return false
    }
    const push = (world: WorldState): void => {
      if (!allowed()) return
      let data: string
      try {
        data = JSON.stringify(options.render(world))
      } catch {
        finish()
        return
      }
      if (data === last) return
      last = data
      enqueue(options.event, data)
    }

    stream.onAbort(() => finish())
    c.req.raw.signal.addEventListener('abort', () => finish(), { once: true })
    push(options.engine.world())
    const unsubscribe = options.engine.subscribe((batch, world) => {
      if (options.touches(batch, world)) push(world)
    })
    const ping = setInterval(() => {
      if (allowed()) enqueue('ping', '{}')
    }, options.pingMs)
    try {
      await finished
    } finally {
      unsubscribe()
      clearInterval(ping)
      await writing.catch(() => undefined)
    }
  }
}
