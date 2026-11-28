import { describe, expect, it } from 'vitest'
import { asId, EventStoreRecoveryError } from '@core/contracts'
import type { CaseId, EffectId, EngineDeps, EventEnvelope, LiveDirectory, MessageId, NewEvent, ReservationId } from '@core/contracts'
import { createMemoryEventStore } from '@server/store'
import { createEngineWithIo } from './engine'
import { MAX_ROUNDS, MAX_STEPS_PER_CASE } from './loop'
import { countingIds, deferred, fakeCore, fakeIo, someReservation, testDeps } from './test-support'
import type { CoreHooks } from './test-support'

function guestMessage(caseId: CaseId, reservationId: ReservationId, text: string, n: number): NewEvent {
  return {
    actor: { kind: 'guest', reservationId },
    payload: { type: 'guest.message_received', caseId, messageId: asId<MessageId>(`msg_${text}_${n}`), text, via: 'chat', mediaIds: [] },
  }
}

function guestOutbound(caseId: CaseId, reservationId: ReservationId, effectId: string): NewEvent {
  return {
    actor: { kind: 'agent', component: 'decision' },
    payload: {
      type: 'outbound.requested',
      effectId: asId<EffectId>(effectId),
      to: { kind: 'guest', reservationId },
      channel: 'web',
      content: { kind: 'text', text: 'We are on it.' },
      relatesTo: { caseId },
    },
  }
}

function delivered(event: EventEnvelope): NewEvent[] {
  const payload = event.payload
  if (payload.type !== 'outbound.requested') return []
  return [{ actor: { kind: 'agent', component: 'effects' }, payload: { type: 'outbound.delivered', effectId: payload.effectId, providerMessageId: 'p1' } }]
}

function setup(hooks: Partial<CoreHooks> = {}, io = fakeIo()) {
  const test = testDeps({ core: fakeCore(hooks) })
  const engine = createEngineWithIo(test.deps, io)
  const reservation = someReservation(test.deps)
  return { ...test, engine, io, reservation }
}

function spyDirectory(deps: EngineDeps): { directory: LiveDirectory; applied: number[] } {
  const applied: number[] = []
  const target = deps.directory
  const directory = new Proxy(target, {
    get(object, property, receiver) {
      if (property === 'applyEvent') {
        return (event: EventEnvelope) => {
          applied.push(event.seq)
          object.applyEvent(event)
        }
      }
      return Reflect.get(object, property, receiver) as unknown
    },
  })
  return { directory, applied }
}

describe('engine loop: appending and folding', () => {
  it('stores submitted events in order and folds them into the world', async () => {
    const { engine, reservation } = setup()
    await engine.start()
    const caseId = await engine.openCase({ reservationId: reservation.id, channel: 'web' })
    const stored = await engine.submit([guestMessage(caseId, reservation.id, 'a', 1), guestMessage(caseId, reservation.id, 'b', 2)])
    expect(stored.map((event) => event.seq)).toEqual([2, 3])
    expect(engine.world().seq).toBe(3)
    expect(engine.world().cases[caseId]?.guestContactCount).toBe(2)
    expect(engine.eventsOfCase(caseId).map((event) => event.payload.type)).toEqual(['case.opened', 'guest.message_received', 'guest.message_received'])
  })

  it('serialises concurrent submits: the second run starts only after the first is quiet', async () => {
    const gate = deferred()
    const order: string[] = []
    const io = fakeIo({
      perceive: async (event) => {
        if (event.payload.type === 'guest.message_received') {
          order.push(`perceive:${event.payload.text}:start`)
          if (event.payload.text === 'first') await gate.promise
          order.push(`perceive:${event.payload.text}:end`)
        }
        return []
      },
    })
    const { engine, reservation } = setup({}, io)
    await engine.start()
    const caseId = await engine.openCase({ reservationId: reservation.id, channel: 'web' })
    const first = engine.submit([guestMessage(caseId, reservation.id, 'first', 1)])
    const second = engine.submit([guestMessage(caseId, reservation.id, 'second', 2)])
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(order).toEqual(['perceive:first:start'])
    gate.resolve()
    const [a, b] = await Promise.all([first, second])
    expect(order).toEqual(['perceive:first:start', 'perceive:first:end', 'perceive:second:start', 'perceive:second:end'])
    expect(a[0]?.seq).toBeLessThan(b[0]?.seq ?? 0)
  })

  it('applies every event to the directory before any reactor or perception sees it', async () => {
    const test = testDeps()
    const spy = spyDirectory(test.deps)
    const seenBeforeReact: boolean[] = []
    const check = (event: EventEnvelope): NewEvent[] => {
      seenBeforeReact.push(spy.applied.includes(event.seq))
      return []
    }
    const deps: EngineDeps = { ...test.deps, directory: spy.directory, core: fakeCore({ knowledgeReact: (_w, e) => check(e), reconcilerReact: (_w, e) => check(e) }) }
    const io = fakeIo({ perceive: async (event) => check(event) })
    const engine = createEngineWithIo(deps, io)
    await engine.start()
    const reservation = someReservation(deps)
    const caseId = await engine.openCase({ reservationId: reservation.id, channel: 'web' })
    await engine.submit([guestMessage(caseId, reservation.id, 'x', 1)])
    expect(spy.applied).toEqual([1, 2])
    expect(seenBeforeReact.length).toBe(6)
    expect(seenBeforeReact.every(Boolean)).toBe(true)
  })

  it('hands each reactor the world right after its event, and the batch functions the world after the batch', async () => {
    const reactSeqs: number[] = []
    const reconcileSeqs: number[] = []
    const { engine, reservation } = setup({
      decisionReact: (world, event) => {
        reactSeqs.push(world.seq - event.seq)
        return []
      },
      reconcile: (world) => {
        reconcileSeqs.push(world.seq)
        return []
      },
    })
    await engine.start()
    const caseId = await engine.openCase({ reservationId: reservation.id, channel: 'web' })
    await engine.submit([guestMessage(caseId, reservation.id, 'a', 1), guestMessage(caseId, reservation.id, 'b', 2)])
    expect(reactSeqs).toEqual([0, 0, 0])
    expect(reconcileSeqs).toEqual([1, 3])
  })

  it('feeds what reactors produce back until the run is quiet, and attributes it to its cause', async () => {
    const { engine, reservation } = setup({
      knowledgeReact: (_world, event) =>
        event.payload.type === 'guest.message_received' && event.payload.text === 'ping'
          ? [guestMessage(event.payload.caseId, reservation.id, 'pong', 9)]
          : [],
    })
    await engine.start()
    const caseId = await engine.openCase({ reservationId: reservation.id, channel: 'web' })
    const stored = await engine.submit([guestMessage(caseId, reservation.id, 'ping', 1)])
    expect(stored.map((event) => (event.payload.type === 'guest.message_received' ? event.payload.text : event.payload.type))).toEqual(['ping', 'pong'])
    expect(stored[1]?.causedBy).toBe(stored[0]?.id)
  })

  it('collects signals for every case the batch touched, then reconcile, rule proposals and the proactive scan', async () => {
    const calls: string[] = []
    const { engine, reservation } = setup({
      evaluate: (_world, caseId) => {
        calls.push(`signals:${caseId}`)
        return []
      },
      reconcile: () => {
        calls.push('reconcile')
        return []
      },
      proposeRules: () => {
        calls.push('rules')
        return []
      },
      scan: () => {
        calls.push('scan')
        return []
      },
    })
    await engine.start()
    const caseId = await engine.openCase({ reservationId: reservation.id, channel: 'web' })
    expect(calls).toEqual([`signals:${caseId}`, 'reconcile', 'rules', 'scan'])
  })
})

describe('engine loop: the agent turn', () => {
  it('lets the agent take its turn once the run is quiet, with the decision model and the redactor', async () => {
    const stepped: { caseId: CaseId; worldSeq: number }[] = []
    const test = testDeps()
    const core = fakeCore({
      step: async (world, caseId, _deps, model, redactor) => {
        expect(model).toBe(test.deps.models.decision)
        expect(redactor).toBe(test.deps.security.redactor)
        stepped.push({ caseId, worldSeq: world.seq })
        return []
      },
    })
    const engine = createEngineWithIo({ ...test.deps, core }, fakeIo())
    await engine.start()
    const reservation = someReservation(test.deps)
    const caseId = await engine.openCase({ reservationId: reservation.id, channel: 'web' })
    await engine.submit([guestMessage(caseId, reservation.id, 'help', 1)])
    expect(stepped).toEqual([{ caseId, worldSeq: 2 }])
  })

  it('gives no turn on a bare guest or imported case, only once its message or history is there; a proactive case starts at once', async () => {
    const stepped: CaseId[] = []
    const { engine, reservation, deps } = setup({
      step: async (_world, caseId) => {
        stepped.push(caseId)
        return []
      },
    })
    await engine.start()
    const guestCase = await engine.openCase({ reservationId: reservation.id, channel: 'web' })
    const imported = await engine.openCase({ reservationId: reservation.id, channel: 'channel_manager', source: 'import' })
    expect(stepped).toEqual([])

    await engine.submit([
      {
        actor: { kind: 'agent', component: 'import' },
        payload: { type: 'case.history_imported', caseId: imported, source: 'channel_manager', messages: [{ at: asId('2026-11-28T06:48:00.000Z'), from: 'guest', text: 'No heating since the night.', attachments: [] }] },
      },
    ])
    expect(stepped).toEqual([imported])
    await engine.submit([guestMessage(guestCase, reservation.id, 'the tap drips', 1)])
    expect(stepped).toEqual([imported, guestCase])

    const unit = deps.directory.getUnit(reservation.unitId)
    if (unit === undefined) throw new Error('unit missing')
    const proactive = asId<CaseId>('cas_proactive')
    await engine.submit([
      {
        actor: { kind: 'agent', component: 'proactive' },
        payload: { type: 'case.opened', caseId: proactive, reservationId: reservation.id, unitId: unit.id, buildingId: unit.buildingId, channel: 'system', language: 'en', source: 'proactive', issueKey: 'lock_battery_low|x' },
      },
    ])
    expect(stepped).toEqual([imported, guestCase, proactive])
  })

  it('does not take another turn because of its own output, and stops at the per-run limit', async () => {
    let steps = 0
    const { engine, reservation } = setup({
      step: async (_world, caseId) => {
        steps += 1
        return [{ actor: { kind: 'agent', component: 'decision' }, payload: { type: 'agent.message_sent', caseId, messageId: asId<MessageId>(`m${steps}`), kind: 'status', text: 'Still on it.' } }]
      },
    })
    await engine.start()
    const caseId = await engine.openCase({ reservationId: reservation.id, channel: 'web' })
    await engine.submit([guestMessage(caseId, reservation.id, 'hello', 1)])
    expect(steps).toBe(1)

    let loops = 0
    const echo = setup({
      step: async (_world, caseId) => {
        loops += 1
        return [guestMessage(caseId, echo.reservation.id, 'echo', loops)]
      },
    })
    await echo.engine.start()
    const echoCase = await echo.engine.openCase({ reservationId: echo.reservation.id, channel: 'web' })
    await echo.engine.submit([guestMessage(echoCase, echo.reservation.id, 'start', 0)])
    expect(loops).toBe(MAX_STEPS_PER_CASE)
    expect(echo.logger.lines.some((line) => line.message.includes('turn limit'))).toBe(true)
  })
})

describe('engine loop: side effects', () => {
  it('performs every requested effect exactly once, across rounds and runs', async () => {
    const io = fakeIo({ perform: async (event) => delivered(event) })
    let requested = false
    const { engine, reservation } = setup(
      {
        decisionReact: (_world, event) => {
          if (event.payload.type !== 'case.opened' || requested) return []
          requested = true
          return [guestOutbound(event.payload.caseId, reservation.id, 'eff_once')]
        },
        // Reconcile runs after every batch; it must not cause a second delivery.
        reconcile: () => [],
      },
      io,
    )
    await engine.start()
    const caseId = await engine.openCase({ reservationId: reservation.id, channel: 'web' })
    await engine.submit([guestMessage(caseId, reservation.id, 'more', 1)])
    await engine.tick()
    expect(io.performed.map((event) => event.payload.type)).toEqual(['outbound.requested'])
    expect(engine.world().effects[asId<EffectId>('eff_once')]?.status).toBe('delivered')
  })

  it('performs effects only after the run is quiet and the agent has had its turn', async () => {
    const order: string[] = []
    const io = fakeIo({
      perform: async (event) => {
        order.push('perform')
        return delivered(event)
      },
    })
    const { engine, reservation } = setup(
      {
        decisionReact: (_world, event) => (event.payload.type === 'guest.message_received' ? [guestOutbound(event.payload.caseId, reservation.id, 'eff_a')] : []),
        step: async () => {
          order.push('step')
          return []
        },
      },
      io,
    )
    await engine.start()
    const caseId = await engine.openCase({ reservationId: reservation.id, channel: 'web' })
    await engine.submit([guestMessage(caseId, reservation.id, 'hi', 1)])
    expect(order).toEqual(['step', 'perform'])
  })

  it('performs effects that were still pending when the server stopped, and not the finished ones', async () => {
    const ids = countingIds('pre')
    const store = createMemoryEventStore({ ids })
    const test = testDeps({ store })
    const reservation = someReservation(test.deps)
    const unit = test.deps.directory.getUnit(reservation.unitId)
    if (unit === undefined) throw new Error('unit missing')
    const caseId = asId<CaseId>('case_pending')
    const at = test.deps.clock.now().toISOString() as EventEnvelope['at']
    await store.append(
      [
        {
          actor: { kind: 'guest', reservationId: reservation.id },
          payload: { type: 'case.opened', caseId, reservationId: reservation.id, unitId: unit.id, buildingId: unit.buildingId, channel: 'web', language: 'en', source: 'guest' },
        },
        guestOutbound(caseId, reservation.id, 'eff_done'),
        { actor: { kind: 'agent', component: 'effects' }, payload: { type: 'outbound.delivered', effectId: asId<EffectId>('eff_done') } },
        guestOutbound(caseId, reservation.id, 'eff_pending'),
        {
          actor: { kind: 'guest', reservationId: reservation.id },
          payload: { type: 'verification.requested', caseId, purpose: 'reveal_access_secret', channel: 'sms', effectId: asId<EffectId>('eff_verify') },
        },
      ],
      at,
    )
    const io = fakeIo({ perform: async (event) => delivered(event) })
    const engine = createEngineWithIo(test.deps, io)
    await engine.start()
    const performed = io.performed.map((event) => ('effectId' in event.payload ? event.payload.effectId : ''))
    expect(performed).toEqual(['eff_pending', 'eff_verify'])
    expect(engine.world().effects[asId<EffectId>('eff_pending')]?.status).toBe('delivered')

    await engine.tick()
    expect(io.performed.length).toBe(2)
  })

  it('never performs a side effect whose actor is a guest, contractor or staff member, except the engine-filed code request', async () => {
    const io = fakeIo({ perform: async (event) => delivered(event) })
    const { engine, reservation, logger } = setup({}, io)
    await engine.start()
    const caseId = await engine.openCase({ reservationId: reservation.id, channel: 'web' })
    const forged = guestOutbound(caseId, reservation.id, 'eff_forged')
    const policy = { outcome: 'allow' as const, ruleIds: [], reasons: [] }
    await engine.submit([
      { ...forged, actor: { kind: 'guest', reservationId: reservation.id } },
      {
        actor: { kind: 'contractor', contractorId: asId('ctr_1') },
        payload: { type: 'system_action.requested', caseId, action: 'resend_access_code', ruleId: 'r1', effectId: asId<EffectId>('eff_action'), policy },
      },
      { ...guestOutbound(caseId, reservation.id, 'eff_staff'), actor: { kind: 'staff', staffId: asId('stf_1') } },
    ])
    expect(io.performed).toEqual([])
    expect(logger.errors().filter((line) => line.message.includes('may not request it')).length).toBe(3)

    expect(await engine.startVerification({ caseId, purpose: 'reveal_access_secret' })).toEqual({ ok: true })
    expect(io.performed.map((event) => event.payload.type)).toEqual(['verification.requested'])
  })

  it('performs an effect once even if perform throws', async () => {
    const io = fakeIo({
      perform: async () => {
        throw new Error('provider down')
      },
    })
    const { engine, reservation, logger } = setup(
      { decisionReact: (_world, event) => (event.payload.type === 'case.opened' ? [guestOutbound(event.payload.caseId, reservation.id, 'eff_boom')] : []) },
      io,
    )
    await engine.start()
    const caseId = await engine.openCase({ reservationId: reservation.id, channel: 'web' })
    await engine.submit([guestMessage(caseId, reservation.id, 'again', 1)])
    expect(io.performed.length).toBe(1)
    expect(logger.errors().some((line) => line.message.includes('perform failed'))).toBe(true)
  })
})

describe('engine loop: mirroring and subscribers', () => {
  it('mirrors everything stored in a run once and does not mirror what mirroring produced', async () => {
    const io = fakeIo({
      mirror: async (batch) =>
        batch.some((event) => event.payload.type === 'case.opened')
          ? [{ actor: { kind: 'system', component: 'tickets' }, payload: { type: 'security.flagged', kind: 'model_output_rejected', detail: 'mirror_marker' } }]
          : [],
    })
    const { engine, reservation } = setup({}, io)
    await engine.start()
    const caseId = await engine.openCase({ reservationId: reservation.id, channel: 'web' })
    expect(io.mirrored.length).toBe(1)
    expect(io.mirrored[0]?.map((event) => event.payload.type)).toEqual(['case.opened'])
    expect(engine.world().seq).toBe(2)

    await engine.submit([guestMessage(caseId, reservation.id, 'later', 1)])
    expect(io.mirrored.length).toBe(2)
    expect(io.mirrored[1]?.map((event) => event.payload.type)).toEqual(['guest.message_received'])
  })

  it('notifies subscribers once per run with all of its events and the final world', async () => {
    const { engine, reservation } = setup({
      knowledgeReact: (_world, event) =>
        event.payload.type === 'guest.message_received' && event.payload.text === 'ping' ? [guestMessage(event.payload.caseId, reservation.id, 'pong', 2)] : [],
    })
    await engine.start()
    const caseId = await engine.openCase({ reservationId: reservation.id, channel: 'web' })
    const seen: { types: string[]; seq: number }[] = []
    const unsubscribe = engine.subscribe((batch, world) => seen.push({ types: batch.map((event) => event.payload.type), seq: world.seq }))
    await engine.submit([guestMessage(caseId, reservation.id, 'ping', 1)])
    expect(seen).toEqual([{ types: ['guest.message_received', 'guest.message_received'], seq: 3 }])
    unsubscribe()
    await engine.submit([guestMessage(caseId, reservation.id, 'quiet', 3)])
    expect(seen.length).toBe(1)
  })

  it('survives a throwing subscriber and a throwing core function', async () => {
    const { engine, reservation, logger } = setup({
      knowledgeReact: () => {
        throw new Error('knowledge broke')
      },
      reconcile: () => {
        throw new Error('reconcile broke')
      },
    })
    await engine.start()
    engine.subscribe(() => {
      throw new Error('subscriber broke')
    })
    const later: number[] = []
    engine.subscribe((_batch, world) => later.push(world.seq))
    const caseId = await engine.openCase({ reservationId: reservation.id, channel: 'web' })
    const stored = await engine.submit([guestMessage(caseId, reservation.id, 'still works', 1)])
    expect(stored.length).toBe(1)
    expect(later).toEqual([1, 2])
    const messages = logger.errors().map((line) => line.message)
    expect(messages).toContain('engine: knowledge.react failed')
    expect(messages).toContain('engine: reconciler.reconcile failed')
    expect(messages).toContain('engine: subscriber failed')
  })

  it('keeps the valid events of a batch when the store rejects one of them', async () => {
    const { engine, reservation, logger } = setup()
    await engine.start()
    const caseId = await engine.openCase({ reservationId: reservation.id, channel: 'web' })
    const broken = { actor: { kind: 'guest', reservationId: reservation.id }, payload: { text: 'no type' } } as unknown as NewEvent
    const stored = await engine.submit([guestMessage(caseId, reservation.id, 'ok', 1), broken, guestMessage(caseId, reservation.id, 'ok2', 2)])
    expect(stored.length).toBe(2)
    expect(logger.errors().some((line) => line.message.includes('rejected by the store'))).toBe(true)
  })
})

describe('engine loop: the round bound', () => {
  it('stops a run that never goes quiet after the bound, logs the cases and does not throw', async () => {
    let n = 0
    const { engine, reservation, logger } = setup({
      knowledgeReact: (_world, event) => {
        if (event.payload.type !== 'guest.message_received') return []
        n += 1
        return [guestMessage(event.payload.caseId, reservation.id, 'again', n)]
      },
    })
    await engine.start()
    const caseId = await engine.openCase({ reservationId: reservation.id, channel: 'web' })
    const stored = await engine.submit([guestMessage(caseId, reservation.id, 'start', 0)])
    expect(stored.length).toBe(MAX_ROUNDS)
    const bound = logger.errors().find((line) => line.message.includes('round bound'))
    expect(bound?.fields?.['caseIds']).toBe(caseId)

    // The engine still works afterwards.
    const next = await engine.submit([])
    expect(next).toEqual([])
  })
})

describe('engine: start, reset, stop', () => {
  it('rebuilds the world and the case index from the store on start', async () => {
    const first = setup()
    await first.engine.start()
    const caseId = await first.engine.openCase({ reservationId: first.reservation.id, channel: 'web' })
    await first.engine.submit([guestMessage(caseId, first.reservation.id, 'a', 1)])

    const again = createEngineWithIo(first.deps, fakeIo())
    await again.start()
    expect(again.world().seq).toBe(2)
    expect(again.eventsOfCase(caseId).length).toBe(2)
  })

  it('guards and commits an opt-in command as a single batch, preserving ordinary submission behavior', async () => {
    const { engine, deps, reservation, io } = setup()
    const id = await engine.openCase({ reservationId: reservation.id, channel: 'web' })
    const pair = [guestMessage(id, reservation.id, 'first', 1), guestMessage(id, reservation.id, 'second', 2)]
    const storeAppend = deps.store.append.bind(deps.store)
    const calls: number[] = []
    deps.store.append = async (events, at) => {
      calls.push(events.length)
      if (events.length === 2) throw Error('Fixture transaction rejected')
      return storeAppend(events, at)
    }
    expect(await engine.submit(pair, () => false, { atomic: true })).toEqual([])
    expect(calls).toEqual([])
    await expect(engine.submit(pair, () => true, { atomic: true })).rejects.toThrow(/atomic event batch/)
    expect(calls).toEqual([2])
    expect(await deps.store.lastSeq()).toBe(1)
    expect(io.performed).toEqual([])
    await engine.submit(pair)
    expect(calls).toEqual([2, 2, 1, 1])
    expect(await deps.store.lastSeq()).toBe(3)
  })

  it('recovers a committed batch before the next command without splitting or duplicating it', async () => {
    const io = fakeIo({ perform: async event => delivered(event) })
    const { engine, deps, reservation } = setup({
      decisionReact: (_world, event) => event.payload.type === 'guest.message_received' && event.payload.text === 'one'
        ? [guestOutbound(event.payload.caseId, reservation.id, 'eff_recovered_guest')] : [],
    }, io)
    await engine.start()
    const id = await engine.openCase({ reservationId: reservation.id, channel: 'web' })
    const append = deps.store.append.bind(deps.store)
    let calls = 0
    deps.store.append = async (batch, at) => {
      const events = await append(batch, at)
      if (++calls === 1) throw new EventStoreRecoveryError('Ambiguous acknowledgement')
      return events
    }
    await expect(engine.submit([guestMessage(id, reservation.id, 'one', 1), guestMessage(id, reservation.id, 'two', 2)])).rejects.toThrow(EventStoreRecoveryError)
    expect(calls).toBe(1)
    expect(() => engine.world()).toThrow(/recover/)
    await engine.submit([guestMessage(id, reservation.id, 'three', 3)])
    const log = engine.eventsOfCase(id)
    expect(log.filter(e => e.payload.type === 'guest.message_received')).toHaveLength(3)
    expect(log.filter(e => e.payload.type === 'outbound.requested')).toHaveLength(1)
    expect(io.performed).toHaveLength(1)
    const acknowledged = log.find(e => e.payload.type === 'guest.message_received')!
    expect(io.mirrored.flat().filter(e => e.id === acknowledged.id)).toHaveLength(1)
    expect(io.calls.filter(c => c.method === 'perceive' && c.seq === acknowledged.seq)).toHaveLength(1)
    expect(await deps.store.lastSeq()).toBe(6)
  })

  it('continues a partially acknowledged ordinary split with its prefix and suffix exactly once', async () => {
    const { engine, deps, reservation, io } = setup()
    const id = await engine.openCase({ reservationId: reservation.id, channel: 'web' })
    const append = deps.store.append.bind(deps.store)
    let lost = 0
    deps.store.append = async (batch, at) => {
      if (batch.length > 1) throw Error('Split required by fixture')
      const result = await append(batch, at)
      const payload = batch[0]?.payload
      if (payload?.type === 'guest.message_received' && ['two', 'three'].includes(payload.text) && lost < 2) {
        lost++
        throw new EventStoreRecoveryError('Lost single acknowledgement')
      }
      return result
    }
    const messages = ['one', 'two', 'three', 'four'].map((text, n) => guestMessage(id, reservation.id, text, n))
    await expect(engine.submit(messages)).rejects.toThrow(EventStoreRecoveryError)
    await expect(engine.tick()).rejects.toThrow(EventStoreRecoveryError)
    await engine.tick()
    const entries = engine.eventsOfCase(id).filter(e => e.payload.type === 'guest.message_received')
    expect(entries.map(e => e.seq)).toEqual([2, 3, 4, 5])
    for (const entry of entries) expect(io.mirrored.flat().filter(row => row.id === entry.id)).toHaveLength(1)
  })

  it('blocks queued writes and stale reads after partial reset until a reset succeeds', async () => {
    const { engine, deps, reservation } = setup()
    await engine.start()
    await engine.openCase({ reservationId: reservation.id, channel: 'web' })
    const reset = engine.reset(async () => {
      await deps.store.clear()
      throw Error('Media unavailable')
    })
    const next = engine.openCase({ reservationId: reservation.id, channel: 'web' })
    const errors = await Promise.allSettled([reset, next])
    expect(errors.map(r => r.status)).toEqual(['rejected', 'rejected'])
    expect(() => engine.world()).toThrow()
    await expect(engine.reset()).rejects.toThrow(/incomplete/)
    await engine.reset(() => deps.store.clear())
    expect(engine.world().seq).toBe(0)
    await expect(engine.openCase({ reservationId: reservation.id, channel: 'web' })).resolves.toBeDefined()
  })

  it('serializes clearing demo storage with queued guest activity before replay', async () => {
    const { engine, reservation, deps } = setup()
    await engine.start()
    const first = engine.openCase({ reservationId: reservation.id, channel: 'web' })
    const reset = engine.reset(async () => {
      expect(await deps.store.lastSeq()).toBeGreaterThan(0)
      await deps.store.clear()
    })
    const second = engine.openCase({ reservationId: reservation.id, channel: 'web' })
    const [before, , after] = await Promise.all([first, reset, second])
    expect(engine.world().cases[before]).toBeUndefined()
    expect(engine.world().cases[after]).toBeDefined()
  })

  it('reset forgets the world, the index and the performed effects, then replays the store', async () => {
    const io = fakeIo({ perform: async (event) => delivered(event) })
    const { engine, reservation, deps } = setup(
      { decisionReact: (_world, event) => (event.payload.type === 'case.opened' ? [guestOutbound(event.payload.caseId, reservation.id, 'eff_r')] : []) },
      io,
    )
    await engine.start()
    const caseId = await engine.openCase({ reservationId: reservation.id, channel: 'web' })
    expect(engine.world().seq).toBe(3)

    await deps.store.clear()
    deps.directory.reset()
    await engine.reset()
    expect(engine.world().seq).toBe(0)
    expect(engine.world().cases[caseId]).toBeUndefined()
    expect(engine.eventsOfCase(caseId)).toEqual([])

    await engine.openCase({ reservationId: reservation.id, channel: 'web' })
    expect(engine.world().seq).toBe(3)
    expect(io.performed.length).toBe(2)
  })

  it('starts the directory from the snapshot on replay, so that a reset leaves no booking of the old log behind', async () => {
    const { engine, reservation, deps } = setup()
    await engine.start()
    const booking = { ...reservation, id: asId<ReservationId>('rsv-new-booking'), status: 'upcoming' as const }
    await engine.submit([{ actor: { kind: 'system', component: 'sim' }, payload: { type: 'reservation.upserted', reservation: booking, source: 'sim' } }])
    expect(deps.directory.getReservation(booking.id)).toBeDefined()

    await deps.store.clear()
    await engine.reset()
    expect(deps.directory.getReservation(booking.id)).toBeUndefined()

    // A replay of a log that still holds the booking applies it exactly once.
    await engine.submit([{ actor: { kind: 'system', component: 'sim' }, payload: { type: 'reservation.upserted', reservation: booking, source: 'sim' } }])
    await engine.reset()
    expect(deps.directory.getReservation(booking.id)).toBeDefined()
    expect(engine.world().seq).toBe(1)
  })

  it('stop waits for queued work, closes the sinks and refuses new work', async () => {
    const test = testDeps()
    let flushed = 0
    let closed = 0
    let storeClosed = 0
    const deps: EngineDeps = {
      ...test.deps,
      sinks: { ...test.deps.sinks, analytics: { write: async () => undefined, flush: async () => void (flushed += 1), close: async () => void (closed += 1) } },
      store: { ...test.deps.store, close: async () => void (storeClosed += 1) },
    }
    const engine = createEngineWithIo(deps, fakeIo())
    await engine.start()
    const reservation = someReservation(deps)
    const opened = engine.openCase({ reservationId: reservation.id, channel: 'web' })
    await engine.stop()
    await expect(opened).resolves.toBeTypeOf('string')
    expect(engine.world().seq).toBe(1)
    expect([flushed, closed, storeClosed]).toEqual([1, 1, 1])
    await expect(engine.submit([])).rejects.toThrow('stopped')
  })
})
