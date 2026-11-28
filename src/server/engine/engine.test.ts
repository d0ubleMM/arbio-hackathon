import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { CaseId, EffectId, MediaId, NewEvent, QuestionId } from '@core/contracts'
import { createEngineWithIo } from './engine'
import { cancelledReservation, fakeCore, fakeIo, someReservation, testDeps } from './test-support'
import type { CoreHooks, IoHooks } from './test-support'

function setup(hooks: Partial<CoreHooks> = {}, ioHooks: IoHooks = {}) {
  const test = testDeps({ core: fakeCore(hooks) })
  const io = fakeIo(ioHooks)
  const engine = createEngineWithIo(test.deps, io)
  const reservation = someReservation(test.deps)
  return { ...test, engine, io, reservation }
}

describe('openCase', () => {
  it('opens a case for the reservation in the guest language, as a guest case by default', async () => {
    const { engine, reservation, deps } = setup()
    await engine.start()
    const caseId = await engine.openCase({ reservationId: reservation.id, channel: 'web' })
    const opened = engine.world().cases[caseId]
    const guest = deps.directory.getGuest(reservation.guestId)
    expect(opened?.reservationId).toBe(reservation.id)
    expect(opened?.unitId).toBe(reservation.unitId)
    expect(opened?.buildingId).toBe(deps.directory.getUnit(reservation.unitId)?.buildingId)
    expect(opened?.language).toBe(guest?.language ?? 'en')
    expect(opened?.source).toBe('guest')
    expect(engine.eventsOfCase(caseId)[0]?.actor).toEqual({ kind: 'guest', reservationId: reservation.id })
  })

  it('takes a given language and source; imported cases are opened by the import component', async () => {
    const { engine, reservation } = setup()
    await engine.start()
    const caseId = await engine.openCase({ reservationId: reservation.id, channel: 'channel_manager', language: 'de-AT', source: 'import' })
    expect(engine.world().cases[caseId]?.language).toBe('de-AT')
    expect(engine.world().cases[caseId]?.source).toBe('import')
    expect(engine.eventsOfCase(caseId)[0]?.actor).toEqual({ kind: 'agent', component: 'import' })
  })

  it('refuses an unknown or cancelled reservation', async () => {
    const { engine, deps } = setup()
    await engine.start()
    await expect(engine.openCase({ reservationId: asId('rsv-unknown'), channel: 'web' })).rejects.toThrow('unknown reservation')
    const cancelled = cancelledReservation(deps)
    if (cancelled !== undefined) await expect(engine.openCase({ reservationId: cancelled.id, channel: 'web' })).rejects.toThrow('cancelled')
    expect(engine.world().seq).toBe(0)
  })
})

describe('guest media', () => {
  it('stores the upload through the I/O half and runs the loop with its event', async () => {
    const mediaId = asId<MediaId>('med_1')
    let perceived = ''
    const { engine, reservation, io } = setup(
      {},
      {
        storeGuestMedia: async (input) => ({
          ok: true,
          mediaId,
          events: [
            {
              actor: { kind: 'guest', reservationId: reservation.id },
              payload: { type: 'guest.media_received', caseId: input.caseId, mediaId, kind: 'photo', origin: 'guest', mime: 'image/jpeg', bytes: 3, sha256: 'abc', capturedLive: false },
            },
          ],
        }),
        perceive: async (event) => {
          if (event.payload.type === 'guest.media_received') perceived = event.payload.mediaId
          return []
        },
      },
    )
    await engine.start()
    const caseId = await engine.openCase({ reservationId: reservation.id, channel: 'web' })
    const result = await engine.ingestGuestMedia({ caseId, bytes: new Uint8Array([1, 2, 3]), declaredMime: 'image/jpeg', kind: 'photo', capturedLive: false })
    expect(result).toEqual({ ok: true, mediaId })
    expect(perceived).toBe(mediaId)
    expect(engine.world().cases[caseId]?.media.map((media) => media.mediaId)).toEqual([mediaId])
    expect(io.calls.filter((call) => call.method === 'storeGuestMedia').length).toBe(1)
  })

  it('removes only its newly staged file when the ledger refuses its receipt', async () => {
    const {engine, reservation, deps} = setup({}, {storeGuestMedia: async input => {
      const meta = await deps.media.put({...input, origin:'guest', mime:'image/jpeg'})
      return {ok:true, mediaId:meta.id, events:[{actor:{kind:'guest', reservationId:reservation.id}, payload:{
        type:'guest.media_received', caseId:input.caseId, mediaId:meta.id, kind:'photo', origin:'guest',
        mime:meta.mime, bytes:meta.bytes, sha256:meta.sha256, capturedLive:false,
      }}]}
    }})
    await engine.start()
    const caseId = await engine.openCase({reservationId:reservation.id,channel:'web'})
    const original = deps.store.append.bind(deps.store)
    deps.store.append = (events, at) => events.some(e => e.payload.type === 'guest.media_received') ? Promise.reject(Error('test store failure')) : original(events, at)
    const removed: MediaId[] = []
    const unlink = deps.media.delete.bind(deps.media)
    deps.media.delete = async id => {removed.push(id); await unlink(id)}
    const input = {caseId, kind:'photo' as const, declaredMime:'image/jpeg', bytes:Uint8Array.of(1), capturedLive:false}
    expect((await engine.ingestGuestMedia(input)).ok).toBe(false)
    expect(removed).toHaveLength(1)
    expect(await deps.media.read(removed[0]!)).toBeUndefined()
    await engine.stop()
  })
  it('passes a refusal through and refuses an unknown case without touching I/O', async () => {
    const { engine, reservation, io } = setup({}, { storeGuestMedia: async () => ({ ok: false, reason: 'type_mismatch' }) })
    await engine.start()
    const caseId = await engine.openCase({ reservationId: reservation.id, channel: 'web' })
    const input = { caseId, bytes: new Uint8Array([1]), declaredMime: 'image/png', kind: 'photo' as const, capturedLive: false }
    expect(await engine.ingestGuestMedia(input)).toEqual({ ok: false, reason: 'type_mismatch' })
    expect(await engine.ingestGuestMedia({ ...input, caseId: asId<CaseId>('cas_none') })).toEqual({ ok: false, reason: 'unknown_case' })
    expect(io.calls.filter((call) => call.method === 'storeGuestMedia').length).toBe(1)
  })
})

describe('verification', () => {
  it('requests a code by SMS and performs the request', async () => {
    const { engine, reservation, io } = setup()
    await engine.start()
    const caseId = await engine.openCase({ reservationId: reservation.id, channel: 'web' })
    expect(await engine.startVerification({ caseId, purpose: 'reveal_access_secret' })).toEqual({ ok: true })
    const requested = engine.eventsOfCase(caseId).find((event) => event.payload.type === 'verification.requested')
    expect(requested?.payload).toMatchObject({ type: 'verification.requested', caseId, purpose: 'reveal_access_secret', channel: 'sms' })
    expect(io.performed.map((event) => event.id)).toEqual([requested?.id])
    expect(engine.world().cases[caseId]?.verifications[0]?.status).toBe('requested')
  })

  it('reports a failed delivery of the code', async () => {
    const { engine, reservation } = setup(
      {},
      {
        perform: async (event) =>
          event.payload.type === 'verification.requested'
            ? [{ actor: { kind: 'agent', component: 'effects' }, payload: { type: 'outbound.failed', effectId: event.payload.effectId, reason: 'no_phone', retryable: false } }]
            : [],
      },
    )
    await engine.start()
    const caseId = await engine.openCase({ reservationId: reservation.id, channel: 'web' })
    expect(await engine.startVerification({ caseId, purpose: 'change_reservation' })).toEqual({ ok: false })
    expect(await engine.startVerification({ caseId: asId<CaseId>('cas_none'), purpose: 'change_reservation' })).toEqual({ ok: false })
  })

  it('withholds entry verification success when its input batch cannot be stored', async () => {
    const {engine,deps,reservation} = setup({},{
      checkVerification:async input => ({ok:true,events:[
        {actor:{kind:'agent',component:'effects'},payload:{type:'verification.completed',caseId:input.caseId,purpose:input.purpose,ok:true,attempts:1}},
        {actor:{kind:'agent',component:'effects'},payload:{type:'facts.asserted',caseId:input.caseId,source:'lookup',assertions:[]}},
      ]}),
    })
    await engine.start()
    const caseId = await engine.openCase({reservationId:reservation.id,channel:'web'})
    const append = deps.store.append.bind(deps.store)
    deps.store.append = (events,at) => { if (events.length > 1) throw Error('fixture transaction rejected'); return append(events,at) }
    const seq = engine.world().seq
    expect(await engine.checkVerification({caseId,purpose:'entry_consent',code:'123456'})).toEqual({ok:false,reason:'check_failed'})
    expect(engine.world().seq).toBe(seq)
  })

  it('checks a code through the I/O half and stores the outcome', async () => {
    const { engine, reservation } = setup(
      {},
      {
        checkVerification: async (input) => ({
          ok: true,
          events: [{ actor: { kind: 'agent', component: 'effects' }, payload: { type: 'verification.completed', caseId: input.caseId, purpose: input.purpose, ok: true, attempts: 1 } }],
        }),
      },
    )
    await engine.start()
    const caseId = await engine.openCase({ reservationId: reservation.id, channel: 'web' })
    await engine.startVerification({ caseId, purpose: 'reveal_access_secret' })
    expect(await engine.checkVerification({ caseId, purpose: 'reveal_access_secret', code: '123456' })).toEqual({ ok: true })
    expect(engine.world().cases[caseId]?.verifications[0]?.status).toBe('passed')
  })

  it('passes the reason of a failed check through', async () => {
    const { engine, reservation } = setup({}, { checkVerification: async () => ({ ok: false, reason: 'wrong_code', events: [] }) })
    await engine.start()
    const caseId = await engine.openCase({ reservationId: reservation.id, channel: 'web' })
    expect(await engine.checkVerification({ caseId, purpose: 'reveal_access_secret', code: '000000' })).toEqual({ ok: false, reason: 'wrong_code' })
  })
})

describe('staff answers and contractor messages', () => {
  it('restates a staff answer without storing anything', async () => {
    const { engine, io } = setup(
      {},
      { interpretStaffAnswer: async (input) => ({ answerText: input.text ?? '', understoodAs: 'Understood: the key is in the box', suggestedStore: { as: 'fact', scopeLevel: 'unit' } }) },
    )
    await engine.start()
    const draft = await engine.interpretStaffAnswer({ questionId: asId<QuestionId>('qst_1'), text: 'key box' })
    expect(draft.understoodAs).toBe('Understood: the key is in the box')
    expect(engine.world().seq).toBe(0)
    expect(io.calls.some((call) => call.method === 'interpretStaffAnswer')).toBe(true)
  })

  it('turns contractor messages into events and runs the loop with them', async () => {
    const { engine } = setup(
      {},
      {
        intakeContractorMessages: async (messages) =>
          messages.map((message) => ({ actor: { kind: 'system', component: 'intake' }, payload: { type: 'security.flagged', kind: 'unknown_sender', detail: `msg_${message.providerMessageId}` } })),
      },
    )
    await engine.start()
    await engine.handleContractorMessages([{ providerMessageId: 'p1', fromE164: '+490000000', at: asId('2026-11-28T09:00:00.000Z'), text: 'hi' }])
    expect(engine.world().seq).toBe(1)
  })
})

describe('tick', () => {
  it('runs reconciler ticks, signals for every open case and the proactive scan, then the loop', async () => {
    const calls: string[] = []
    const flag = (detail: string): NewEvent => ({ actor: { kind: 'agent', component: 'reconciler' }, payload: { type: 'security.flagged', kind: 'rate_limited', detail } })
    const { engine, reservation, logger } = setup({
      reconcilerTick: () => {
        calls.push('tick')
        return [flag('tick')]
      },
      evaluate: (world, caseId) => {
        if (world.cases[caseId]?.status === 'resolved') throw new Error('resolved cases are not evaluated on tick')
        calls.push(`signals:${caseId}`)
        return []
      },
      scan: () => {
        calls.push('scan')
        return []
      },
    })
    await engine.start()
    const open = await engine.openCase({ reservationId: reservation.id, channel: 'web' })
    const resolvedCase = await engine.openCase({ reservationId: reservation.id, channel: 'web' })
    await engine.submit([{ actor: { kind: 'staff', staffId: asId('stf_1') }, payload: { type: 'case.resolved', caseId: resolvedCase, confirmedBy: 'staff' } }])
    calls.length = 0
    logger.lines.length = 0
    await engine.tick()
    expect(calls.slice(0, 3)).toEqual(['tick', `signals:${open}`, 'scan'])
    expect(logger.errors()).toEqual([])
    expect(engine.world().seq).toBe(4)
  })
})

describe('live sessions', () => {
  it('refuses when the feature is off or no live service is configured', async () => {
    const off = setup()
    await off.engine.start()
    const caseId = await off.engine.openCase({ reservationId: off.reservation.id, channel: 'web' })
    expect(await off.engine.startLiveSession({ caseId })).toEqual({ ok: false, reason: 'feature_off' })

    const test = testDeps({ liveFeature: true })
    const engine = createEngineWithIo(test.deps, fakeIo())
    await engine.start()
    const other = await engine.openCase({ reservationId: someReservation(test.deps).id, channel: 'web' })
    expect(await engine.startLiveSession({ caseId: other })).toEqual({ ok: false, reason: 'not_available' })
  })
})

describe('effect ids', () => {
  it('mints a fresh effect id for every verification request', async () => {
    const { engine, reservation } = setup()
    await engine.start()
    const caseId = await engine.openCase({ reservationId: reservation.id, channel: 'web' })
    await engine.startVerification({ caseId, purpose: 'reveal_access_secret' })
    await engine.startVerification({ caseId, purpose: 'reveal_access_secret' })
    const effectIds = engine
      .eventsOfCase(caseId)
      .flatMap((event) => (event.payload.type === 'verification.requested' ? [event.payload.effectId] : ([] as EffectId[])))
    expect(new Set(effectIds).size).toBe(2)
  })
})
