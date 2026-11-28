import type { SimApi } from '../src/api.ts'
import { applyEvent, freshState, type MockState } from '../src/mock-server.ts'
import { toIso } from '../src/engine.ts'
import type { SimObservation } from '../src/types.ts'

/** In-memory SimApi on top of the mock reactions, recording every call. */
export function memoryApi(): SimApi & { calls: string[]; state: () => MockState } {
  let s = freshState()
  const calls: string[] = []
  return {
    target: 'memory',
    calls,
    state: () => s,
    async clock({ now }) {
      calls.push(`clock ${now}`)
      const t = Date.parse(now)
      if (t < s.now) return { ok: false, now: toIso(s.now) }
      s.now = t
      return { ok: true, now }
    },
    async event(ev) {
      calls.push(`event ${ev.id}`)
      return applyEvent(s, ev)
    },
    async observe() {
      return structuredClone({ ...s.obs, now: toIso(s.now) })
    },
    async reset({ now }) {
      calls.push('reset')
      s = freshState(now)
      return { ok: true, now: toIso(s.now) }
    },
  }
}

export function emptyObs(now = '2026-11-28T10:00:00+01:00'): SimObservation {
  return { now, contacted: [], cases: [], tickets: [], questions: [], guestMessages: [] }
}
