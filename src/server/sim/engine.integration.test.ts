/**
 * The replayer endpoints against the real engine (createEngine with mock adapters and the engine's fake core
 * modules), so that the wiring holds beyond the fake engine of test-support.ts.
 */
import { describe, expect, it } from 'vitest'
import { asId, SIM_ROUTES } from '@core/contracts'
import type { HttpApp, ReservationId, ResolvedOutbound, SimDeps, SimObservation, SimWorldEventResponse } from '@core/contracts'
import { createMockMessaging } from '@adapters/mock'
import { seedReference } from '@data/seed'
import { createEngine } from '@server/engine'
import { testDeps } from '@server/engine/test-support'
import { importSnapshot } from './import'
import { createSimRoutes } from './routes'
import { packEvents, silentLogger } from './test-support'
import { loadSituationIndex } from './situations'

function textOf(content: ResolvedOutbound): string {
  return content.kind === 'image' ? (content.caption ?? '') : content.text
}

async function realRig(): Promise<{ deps: SimDeps; app: HttpApp }> {
  const base = testDeps()
  const messaging = createMockMessaging({ clock: base.clock })
  const engineDeps = { ...base.deps, channels: { ...base.deps.channels, contractor: messaging } }
  const engine = createEngine(engineDeps)
  await engine.start()
  const deps: SimDeps = {
    engine,
    directory: engineDeps.directory,
    clock: base.clock,
    core: engineDeps.core,
    contractorChannel: messaging,
    outbox: () =>
      messaging.sent().map((sent) => ({
        at: sent.at,
        to: sent.toE164,
        kind: sent.content.kind,
        text: textOf(sent.content),
        quickReplies: sent.content.kind === 'interactive' ? sent.content.quickReplies.map((reply) => reply.id) : [],
      })),
    async reset(now) {
      await engineDeps.store.clear()
      await engineDeps.media.clear()
      messaging.clear()
      engineDeps.directory.reset()
      base.clock.reset(now ?? new Date(Date.parse(engineDeps.directory.snapshotAt())))
      await engine.reset()
    },
    logger: silentLogger,
  }
  return { deps, app: createSimRoutes(deps, { situations: loadSituationIndex(silentLogger) }) }
}

function post(app: HttpApp, path: string, body: unknown): Promise<Response> {
  return Promise.resolve(app.fetch(new Request(`http://sim.test${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })))
}

describe('with the real engine', () => {
  it('imports the snapshot, replays the whole day and resets', async () => {
    const { deps, app } = await realRig()
    const imported = await importSnapshot(deps)
    expect(imported.casesOpened).toBeGreaterThanOrEqual(12)
    for (const reservationId of ['rsv-3eeb36b503f1', 'rsv-02979f46a940', 'rsv-03585cf0370c', 'rsv-c3c3c18f9dec', 'rsv-4008fed7aa7f']) {
      expect(deps.core.state.casesOfReservation(deps.engine.world(), asId<ReservationId>(reservationId)), reservationId).toHaveLength(1)
    }

    for (const event of packEvents()) {
      expect((await post(app, SIM_ROUTES.clock.path, { now: event.at })).status).toBe(200)
      const response = (await (await post(app, SIM_ROUTES.event.path, event)).json()) as SimWorldEventResponse
      expect(response.ok, `${event.id}: ${response.reason ?? ''}`).toBe(true)
    }

    const observation = (await (await app.fetch(new Request(`http://sim.test${SIM_ROUTES.observe.path}`))).json()) as SimObservation
    expect(observation.cases.length).toBeGreaterThanOrEqual(imported.casesOpened)
    expect(observation.cases.filter((c) => c.situationId !== undefined).length).toBeGreaterThanOrEqual(12)
    const json = JSON.stringify(observation)
    for (const secret of seedReference.secrets) {
      if (secret.value.length >= 4) expect(json, secret.name).not.toContain(secret.value)
    }
    expect(json).not.toMatch(/\+\d{6,}/)

    const reset = await post(app, SIM_ROUTES.reset.path, {})
    expect(await reset.json()).toEqual({ ok: true, now: '2026-11-28T09:00:00.000Z' })
    expect(Object.keys(deps.engine.world().cases)).toHaveLength(imported.casesOpened)
  })
})
