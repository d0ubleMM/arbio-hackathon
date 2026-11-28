import { Hono } from 'hono'
import type { Context } from 'hono'
import { z } from 'zod'
import { SIM_ROUTES } from '@core/contracts'
import type { HttpApp, SimDeps, SimEventKind, SimWorldEvent, SimWorldEventResponse } from '@core/contracts'
import { deliverEvent } from './events'
import { importSnapshot } from './import'
import type { SimContext } from './lookup'
import { buildObservation } from './observe'
import { loadSituationIndex, type SituationIndex } from './situations'

export interface SimRouteOptions {
  /** Situation refs; default: read once from data/arbio-pack/data/situations.json. */
  situations?: SituationIndex
}

const MAX_BODY_BYTES = 64_000

const SIM_EVENT_KINDS = [
  'guest_message',
  'phone_call',
  'email',
  'technician_note',
  'device_event',
  'arrival',
  'cleaning',
  'checkout',
  'partner_update',
  'new_booking',
  'automation',
  'outside_world',
  'review',
] as const satisfies readonly SimEventKind[]

const instant = z
  .string()
  .max(40)
  .refine((value) => !Number.isNaN(Date.parse(value)), 'not a time')
const refId = z.string().min(1).max(64)

const eventSchema = z.object({
  id: z.string().regex(/^S\d{2}#\d{1,3}$/),
  situationId: z.string().regex(/^S\d{2}$/),
  at: instant,
  kind: z.enum(SIM_EVENT_KINDS),
  by: z.string().min(1).max(120),
  text: z.string().max(2000),
  refs: z.object({
    reservationResourceId: refId.optional(),
    unitResourceId: refId.optional(),
    smartLockResourceId: refId.optional(),
    attachments: z.array(z.string().max(300)).max(10).optional(),
  }),
})

const clockSchema = z.object({ now: instant })
const resetSchema = z.object({ now: instant.optional() })

/** Paths as in the contract, and the same paths relative to /api/dev/sim for a router that strips its mount prefix. */
function pathsOf(path: string): string[] {
  const prefix = '/api/dev/sim'
  return path.startsWith(prefix) ? [path, path.slice(prefix.length)] : [path]
}

/** One mutating call at a time, in arrival order. */
function createQueue(): <T>(work: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve()
  return <T>(work: () => Promise<T>): Promise<T> => {
    const next = tail.then(work, work)
    tail = next.catch(() => undefined)
    return next
  }
}

async function readBody(c: Context): Promise<{ ok: true; value: unknown } | { ok: false; status: 400 | 413 }> {
  const declared = Number(c.req.header('content-length') ?? '0')
  if (declared > MAX_BODY_BYTES) return { ok: false, status: 413 }
  const text = await c.req.text()
  if (text.length > MAX_BODY_BYTES) return { ok: false, status: 413 }
  if (text.trim() === '') return { ok: true, value: {} }
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false, status: 400 }
  }
}

/** The four SIM_ROUTES endpoints of the day replayer. Demo only: mount only when demo mode is on. */
export function createSimRoutes(deps: SimDeps, options: SimRouteOptions = {}): HttpApp {
  const ctx: SimContext = { deps, situations: options.situations ?? loadSituationIndex(deps.logger) }
  const delivered = new Map<string, string[]>()
  const serial = createQueue()
  const app = new Hono()
  const nowIso = (): string => deps.clock.now().toISOString()

  app.use('*', async (c, next) => {
    await next()
    c.header('cache-control', 'no-store')
  })

  for (const path of pathsOf(SIM_ROUTES.clock.path)) {
    app.post(path, async (c) => {
      const body = await readBody(c)
      const parsed = body.ok ? clockSchema.safeParse(body.value) : undefined
      if (parsed === undefined || !parsed.success) return c.json({ ok: false, now: nowIso() }, body.ok ? 400 : body.status)
      const target = Date.parse(parsed.data.now)
      return serial(async () => {
        if (target < deps.clock.now().getTime()) return c.json({ ok: false, now: nowIso() }, 409)
        deps.clock.set(new Date(target))
        await deps.engine.tick()
        return c.json({ ok: true, now: nowIso() })
      })
    })
  }

  for (const path of pathsOf(SIM_ROUTES.event.path)) {
    app.post(path, async (c) => {
      const body = await readBody(c)
      const parsed = body.ok ? eventSchema.safeParse(body.value) : undefined
      if (parsed === undefined || !parsed.success) {
        const invalid: SimWorldEventResponse = { ok: false, reason: 'invalid event', caseIds: [] }
        return c.json(invalid, body.ok ? 400 : body.status)
      }
      const event: SimWorldEvent = parsed.data
      return serial(async () => {
        const earlier = delivered.get(event.id)
        if (earlier !== undefined) return c.json<SimWorldEventResponse>({ ok: true, reason: 'already delivered', caseIds: [...earlier] })
        const response = await deliverEvent(ctx, event)
        if (response.ok) delivered.set(event.id, [...response.caseIds])
        return c.json(response)
      })
    })
  }

  for (const path of pathsOf(SIM_ROUTES.observe.path)) {
    app.get(path, (c) => c.json(buildObservation(ctx)))
  }

  for (const path of pathsOf(SIM_ROUTES.reset.path)) {
    app.post(path, async (c) => {
      const body = await readBody(c)
      const parsed = body.ok ? resetSchema.safeParse(body.value) : undefined
      if (parsed === undefined || !parsed.success) return c.json({ ok: false, now: nowIso() }, body.ok ? 400 : body.status)
      const start = new Date(Date.parse(parsed.data.now ?? deps.directory.snapshotAt()))
      return serial(async () => {
        await deps.reset(start)
        delivered.clear()
        await importSnapshot(deps)
        return c.json({ ok: true, now: nowIso() })
      })
    })
  }

  app.onError((error, c) => {
    deps.logger.error('sim: request failed', { path: new URL(c.req.url).pathname, error: error instanceof Error ? error.name : 'unknown' })
    return c.json({ ok: false, reason: 'server error', caseIds: [] }, 500)
  })

  return app
}
