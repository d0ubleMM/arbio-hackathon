import type { HttpDeps, RateLimiter, RouteName, StaffId } from '@core/contracts'

/** What a request handler knows besides the request: set by the middleware in app.ts. */
export interface AppVariables {
  /** The ROUTES name that handled the request, or a coarse label, for the request log. */
  route: RouteName | 'mount' | 'static' | 'unmatched' | 'sim'
  clientAddress: string
  staffId: StaffId
}

export interface AppEnv {
  Variables: AppVariables
}

/** Options that are not part of HttpDeps: test knobs and what the composition root adds. */
export interface AppOptions {
  crewJobLink?:(member:import('@core/contracts').ContractorId,ticket:import('@core/contracts').TicketId)=>string|undefined
  repairVisual?: import('../pilot/repair-visual').RepairVisualReader
  /** Interval of the keep-alive event on server-sent event streams. Default 20 s. */
  pingMs?: number
  /** Directory of the built web client. Default web/dist, served only if it exists. */
  webDistDir?: string
  /** Extra CSP sources, e.g. for a video provider's SDK. Only https:/wss: schemes or https origins. */
  csp?: { script?: string[]; connect?: string[] }
  /** The limiter of the back-office login. Default: its own slow bucket on real time (see LOGIN_RATE in app.ts). */
  loginLimiter?: RateLimiter
}

export interface RouteContext {
  deps: HttpDeps
  options: Required<Pick<AppOptions, 'pingMs'>>
  /** Login attempts only: apart from the shared bucket, so that neither can use up or push out the other. */
  loginLimiter: RateLimiter
}
