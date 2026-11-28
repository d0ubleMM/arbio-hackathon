import type { Context, Hono } from 'hono'
import { ROUTES } from '@core/contracts'
import type { RouteName } from '@core/contracts'
import type { AppEnv } from './types'

export type Handler = (c: Context<AppEnv>) => Response | Promise<Response>

/** Registers the handler for one ROUTES entry and names it for the request log. */
export function on(app: Hono<AppEnv>, name: RouteName, handler: Handler): void {
  const { method, path } = ROUTES[name]
  app.on(method, path, (c) => {
    c.set('route', name)
    return handler(c)
  })
}
