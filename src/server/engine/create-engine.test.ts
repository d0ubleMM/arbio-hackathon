import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { CaseId, ReservationId } from '@core/contracts'
import { createEngine } from './create-engine'
import { fakeCore, testDeps } from './test-support'

describe('createEngine with its real I/O half', () => {
  it('takes over S01 (heating, Loft 31): the imported conversation is perceived and the agent gets its turn after the history, not before', async () => {
    const turns: { caseId: CaseId; types: string[] }[] = []
    const test = testDeps({
      core: fakeCore({
        step: async (world, caseId) => {
          turns.push({ caseId, types: Object.keys(world.cases[caseId]?.facts ?? {}) })
          return []
        },
      }),
    })
    const engine = createEngine(test.deps)
    await engine.start()
    const reservationId = asId<ReservationId>('rsv-3eeb36b503f1')
    const history = test.deps.directory.conversationHistory(reservationId)
    expect(history.length).toBeGreaterThan(0)
    const caseId = await engine.openCase({ reservationId, channel: 'channel_manager', source: 'import' })
    expect(turns).toEqual([])
    await engine.submit([
      {
        actor: { kind: 'agent', component: 'import' },
        payload: {
          type: 'case.history_imported',
          caseId,
          source: 'channel_manager',
          messages: history.map((message) => ({ at: message.at, from: message.from, text: message.text, attachments: [...message.attachments] })),
        },
      },
    ])
    const types = engine.eventsOfCase(caseId).map((event) => event.payload.type)
    expect(types.slice(0, 2)).toEqual(['case.opened', 'case.history_imported'])
    expect(types).toContain('case.classified')
    expect(engine.world().cases[caseId]?.category).toBe('heating')
    expect(turns.map((turn) => turn.caseId)).toEqual([caseId])
    expect(test.logger.errors()).toEqual([])
    await engine.stop()
  })
})
