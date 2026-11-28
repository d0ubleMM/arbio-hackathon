/** Client for the four demo-only endpoints (contract: src/core/contracts/sim.ts). */
import type {
  SimClockRequest,
  SimClockResponse,
  SimObservation,
  SimResetRequest,
  SimWorldEvent,
  SimWorldEventResponse,
} from './types.ts'
import { ROUTES } from './types.ts'

export interface SimApi {
  readonly target: string
  clock(req: SimClockRequest): Promise<SimClockResponse>
  event(ev: SimWorldEvent): Promise<SimWorldEventResponse>
  observe(): Promise<SimObservation>
  reset(req: SimResetRequest): Promise<SimClockResponse>
}

export function httpSimApi(base: string, opts: { timeoutMs?: number; headers?: Record<string, string> } = {}): SimApi {
  const root = base.replace(/\/+$/, '')
  // The real server rebuilds its state on reset (about 35 s) and answers events with model calls.
  const limit = (route: { path: string }) =>
    opts.timeoutMs ?? (route.path === ROUTES.reset.path ? 120_000 : route.path === ROUTES.event.path ? 90_000 : route.path === ROUTES.clock.path ? 60_000 : 15_000)
  async function call<T>(route: { method: string; path: string }, body?: unknown): Promise<T> {
    const res = await fetch(root + route.path, {
      method: route.method,
      headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(opts.headers ?? {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(limit(route)),
    })
    const text = await res.text()
    if (!res.ok) throw new Error(`${route.method} ${route.path} -> ${res.status} ${text.slice(0, 200)}`)
    return JSON.parse(text) as T
  }
  return {
    target: root,
    clock: (req) => call<SimClockResponse>(ROUTES.clock, req),
    event: (ev) => call<SimWorldEventResponse>(ROUTES.event, ev),
    observe: () => call<SimObservation>(ROUTES.observe),
    reset: (req) => call<SimClockResponse>(ROUTES.reset, req),
  }
}
