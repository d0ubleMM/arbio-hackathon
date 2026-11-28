import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { Hono } from 'hono'
import { serveStatic } from '@hono/node-server/serve-static'
import type { AppEnv } from './types'

/** web/dist, relative to this file (src/server/http). */
export const DEFAULT_WEB_DIST = fileURLToPath(new URL('../../../web/dist', import.meta.url))

/** Paths the API owns. Everything else may be the web client. */
const API_PREFIXES = ['/api/', '/webhooks/', '/media/', '/live/', '/healthz']

export function isApiPath(path: string): boolean {
  return API_PREFIXES.some((prefix) => path === prefix.replace(/\/$/, '') || path.startsWith(prefix))
}

/** The last path segment has a file extension (an asset request that must not fall back to index.html). */
function looksLikeFile(path: string): boolean {
  const last = path.split('/').at(-1) ?? ''
  return /\.(?:[A-Za-z0-9]{1,8}|webmanifest)$/i.test(last)
}

/**
 * Serves the built web client when it exists: files as they are, and index.html for client-side routes
 * (/c/<token>, /staff/...). API paths never reach this.
 */
export function registerWebClient(app: Hono<AppEnv>, dir: string): boolean {
  if (!existsSync(dir)) return false
  const files = serveStatic<AppEnv>({ root: dir })
  const index = serveStatic<AppEnv>({ root: dir, path: 'index.html' })
  const none = async (): Promise<void> => undefined
  app.on(['GET', 'HEAD'], '*', async (c, next) => {
    if (isApiPath(c.req.path)) return next()
    c.set('route', 'static')
    c.header('Cache-Control', c.req.path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache')
    const file = await files(c, none)
    if (file !== undefined) return file
    if (looksLikeFile(c.req.path)) return next()
    const page = await index(c, none)
    return page ?? next()
  })
  return true
}
