import { useEffect, useRef, useState } from 'react'

import type { ApiResult } from './client'
import { isAccessError } from './scope'

export type StreamStatus = 'idle' | 'connecting' | 'live' | 'reconnecting'

export interface EventStreamOptions<T> {
  /** null disables the stream (fixture mode, not logged in, no case yet). */
  url: string | null
  /** SSE event name that carries the view ("view" for guest cases, "inbox" for the staff inbox). */
  event: string
  onView: (view: T) => void
  readView: (signal: AbortSignal) => Promise<ApiResult<T>>
  /** Called when the server answers with an error the client cannot fix by reconnecting (e.g. logged out). */
  onFatal?: () => void
}

/** Delay before reconnect attempt n (0-based): 1 s, 2 s, 4 s, ... capped at 20 s, with a little jitter. */
export function reconnectDelay(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(20_000, 1000 * 2 ** Math.min(attempt, 5))
  return Math.round(base * (0.85 + random() * 0.3))
}

/**
 * Subscribes to a server-sent event stream and hands every parsed view to onView. Reconnects with backoff
 * when the connection drops, and immediately when the page becomes visible again (phones suspend streams
 * in the background).
 */
export function useEventStream<T>({ url, event, onView, readView, onFatal }: EventStreamOptions<T>): StreamStatus {
  const [status, setStatus] = useState<StreamStatus>('idle')
  // The handlers of the latest render, with the URL they were rendered for: once the page moved to another
  // URL (another guest or case), a frame still arriving on the old connection must not reach the new handlers.
  const handlers = useRef({ url, onView, readView, onFatal })
  handlers.current = { url, onView, readView, onFatal }

  useEffect(() => {
    if (!url) {
      setStatus('idle')
      return
    }
    let source: EventSource | null = null
    let timer: ReturnType<typeof setTimeout> | undefined
    let attempt = 0
    let stopped = false

    let lastFrame = 0
    let reading: AbortController | undefined
    const refreshIfSilent = async () => {
      if (stopped || reading || document.visibilityState === 'hidden' || handlers.current.url !== url) return
      // Only a delivered view establishes freshness. A proxy can pass heartbeats while delaying case changes.
      if (lastFrame && Date.now() - lastFrame < 4_000) return
      const controller = new AbortController()
      reading = controller
      const deadline = setTimeout(() => controller.abort(), 8_000)
      try {
        const result = await handlers.current.readView(controller.signal)
        if (controller.signal.aborted || stopped || handlers.current.url !== url) return
        if (result.ok) {
          handlers.current.onView(result.data)
        } else if (isAccessError(result.error)) handlers.current.onFatal?.()
      } catch {
        // Navigating away or timing out cancels fetch. The next visible refresh retries network failures.
        if (!controller.signal.aborted && !stopped && handlers.current.url === url) setStatus('reconnecting')
      } finally {
        clearTimeout(deadline)
        reading = undefined
      }
    }

    const connect = () => {
      if (stopped || typeof EventSource === 'undefined') return
      clearTimeout(timer)
      source?.close()
      setStatus(attempt === 0 ? 'connecting' : 'reconnecting')
      const current = new EventSource(url, { withCredentials: true })
      source = current
      current.addEventListener('open', () => {
        if (stopped || source !== current) return
        attempt = 0
      })
      current.addEventListener(event, (message) => {
        if (stopped || source !== current || handlers.current.url !== url) return
        try {
          handlers.current.onView(JSON.parse((message as MessageEvent<string>).data) as T)
          lastFrame = Date.now()
          setStatus('live')
        } catch {
          // A malformed frame is ignored; the next one replaces it.
        }
      })
      current.addEventListener('error', () => {
        if (stopped || source !== current) return
        current.close()
        lastFrame = 0
        setStatus('reconnecting')
        // After many failures in a row the session is probably gone; let the page re-check once.
        if (attempt >= 6 && handlers.current.url === url) handlers.current.onFatal?.()
        timer = setTimeout(connect, reconnectDelay(attempt++))
      })
    }

    const onVisible = () => {
      if (document.visibilityState !== 'visible' || stopped) return
      void refreshIfSilent()
      if (!source || source.readyState === EventSource.CLOSED) {
        attempt = 0
        connect()
      }
    }

    connect()
    const poll = setInterval(() => void refreshIfSilent(), 5_000)
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('online', onVisible)
    return () => {
      stopped = true
      clearInterval(poll)
      reading?.abort()
      clearTimeout(timer)
      source?.close()
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('online', onVisible)
    }
  }, [url, event])

  return status
}

/** Keeps the newer of two views; streams and POST responses can arrive out of order. */
export function newerView<T extends { updatedAt: string }>(current: T | undefined, next: T): T {
  if (!current) return next
  return next.updatedAt >= current.updatedAt ? next : current
}
