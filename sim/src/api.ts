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
  const timeoutMs = opts.timeoutMs ?? 10_000
  async function call<T>(route: { method: string; path: string }, body?: unknown): Promise<T> {
    const res = await fetch(root + route.path, {
      method: route.method,
      headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(opts.headers ?? {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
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
