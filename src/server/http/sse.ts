import type { Context } from 'hono'
import { streamSSE, type SSEStreamingApi } from 'hono/streaming'
import type { Engine, EventEnvelope, Logger, WorldState } from '@core/contracts'
import type { AppEnv } from './types'

/**
 * A bound on the streams that are open at the same time for one key (a reservation's link, a staff session).
 * Every open stream stays subscribed to the engine and renders its view again on each batch, so without a
 * bound one link could make every event cost hundreds of renders. Opening one more than the bound ends the
 * oldest: the newest tab or phone always gets its stream, and a client that hoards streams keeps `max` of them.
 */
export interface StreamSlots {
  /** Registers an open stream; `end` is called if it has to give way. Returns the function that frees the slot. */
  open(key: string, end: () => void): () => void
  /** Streams open right now for the key. */
  count(key: string): number
}

export function createStreamSlots(max: number): StreamSlots {
  if (!Number.isInteger(max) || max < 1) throw new RangeError('max must be a positive whole number')
  // Per key the streams in the order they were opened.
  const open = new Map<string, Set<() => void>>()
  return {
    open(key, end) {
      const streams = open.get(key) ?? new Set<() => void>()
      open.set(key, streams)
      while (streams.size >= max) {
        const oldest = streams.values().next().value
        if (oldest === undefined) break
        streams.delete(oldest)
        oldest()
      }
      streams.add(end)
      return () => {
        streams.delete(end)
        if (streams.size === 0 && open.get(key) === streams) open.delete(key)
      }
    },
    count: (key) => open.get(key)?.size ?? 0,
  }
}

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
  /** Counts this stream against a bound on concurrent streams; see StreamSlots. */
  slot?: { slots: StreamSlots; key: string }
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
    const release = options.slot?.slots.open(options.slot.key, () => finish())
    let unsubscribe: () => void = () => undefined
    let ping: ReturnType<typeof setInterval> | undefined
    try {
      push(options.engine.world())
      unsubscribe = options.engine.subscribe((batch, world) => {
        if (options.touches(batch, world)) push(world)
      })
      ping = setInterval(() => {
        if (allowed()) enqueue('ping', '{}')
      }, options.pingMs)
      await finished
    } finally {
      release?.()
      unsubscribe()
      clearInterval(ping)
      await writing.catch(() => undefined)
    }
  }
}
