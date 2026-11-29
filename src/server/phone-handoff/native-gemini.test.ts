import { describe, expect, it, vi } from 'vitest'
import {
  asId,
  type CaseId,
  type Engine,
  type LiveClientMessage,
  type LiveInspectionService,
  type LiveServerMessage,
  type LiveSocket,
} from '@core/contracts'
import { createEngineWithIo } from '../engine/engine'
import { fakeIo, inHouseReservation, testDeps } from '../engine/test-support'
import { startNativeGemini } from './native-gemini'
import type { NativeMedia } from './native-media'

const issue = asId<CaseId>('case-no-heating')
type Audio = LiveClientMessage | Uint8Array
const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

function fixture() {
  let allowed = true,
    failAttach = false
  let socket!: LiveSocket
  let inbound: ((data: Uint8Array) => void) | undefined
  let hungUp = () => {}
  const messages: Audio[] = []
  const order: string[] = []
  const flushPlayback = vi.fn<(stillAuthorized?: () => boolean) => Promise<void>>(async () => {})
  const media: NativeMedia = {
    flushPlayback,
    write: vi.fn(() => {
      order.push('audio')
    }),
    clear: vi.fn(() => {
      order.push('clear')
    }),
    close: vi.fn(() => {
      order.push('close')
      hungUp()
    }),
    onAudio: (cb) => {
      inbound = cb
    },
    onClose: (cb) => {
      hungUp = cb
    },
    onDigit: () => {},
  }
  const started = { ok: true as const, sessionId: 'owned-live', sessionToken: 'private-test' }
  const engine = { startLiveSession: vi.fn<Engine['startLiveSession']>(async () => started) }
  const service = {
    attach: vi.fn((_token: string, live: LiveSocket) => {
      socket = live
      if (failAttach) return false
      live.onMessage((packet) => {
        messages.push(packet)
        if (!(packet instanceof Uint8Array) && packet.type === 'hello')
          live.send({ type: 'audio_format', encoding: 'pcm16', sampleRate: 24000, channels: 1 })
      })
      live.onClose(() => {
        order.push('provider-detached')
      })
      return true
    }),
    end: vi.fn(async () => {
      order.push('provider-ended')
    }),
  }
  const onHandoff = vi.fn(() => {
    order.push('handoff')
  })
  const onEnd = vi.fn()
  const open = () =>
    startNativeGemini({ caseId: issue, active: () => allowed, engine, service, media, onHandoff, onEnd })
  return {
    open,
    started,
    engine,
    service,
    media,
    flushPlayback,
    messages,
    order,
    onEnd,
    onHandoff,
    audio: (b: Uint8Array) => inbound?.(b),
    send: (m: LiveServerMessage | Uint8Array) => socket.send(m),
    hangup: () => hungUp(),
    revoke: () => {
      allowed = false
    },
    rejectAttach: () => {
      failAttach = true
    },
  }
}

describe('native telephone reception', () => {
  it('passes the telephone profile and ongoing case authorization through the case engine; web inspection keeps its normal profile', async () => {
    const f = fixture()
    const create = vi.fn<LiveInspectionService['create']>(async () => ({
      ...f.started,
      expiresAt: '2026-11-29T11:00:00Z',
    }))
    const service = { ...f.service, create }
    const { deps } = testDeps({ liveFeature: true, live: service })
    const engine = createEngineWithIo(deps, fakeIo())
    await engine.start()
    try {
      const reservationId = inHouseReservation(deps).id
      const caseId = await engine.openCase({ reservationId, channel: 'web' })
      let active = true
      const close = await startNativeGemini({
        caseId,
        active: () => active,
        engine,
        service,
        media: f.media,
        onHandoff: f.onHandoff,
        onEnd: f.onEnd,
      })
      const [brief, opts] = create.mock.calls[0]!
      expect(brief.caseRef).toBe(caseId)
      expect(opts?.audioOnly).toBe(true)
      expect(opts?.active?.()).toBe(true)
      active = false
      expect(opts?.active?.()).toBe(false)
      await close()
      const otherCase = await engine.openCase({ reservationId, channel: 'web' })
      expect((await engine.startLiveSession({ caseId: otherCase })).ok).toBe(true)
      expect(create.mock.calls[1]![1]).not.toHaveProperty('audioOnly')
    } finally {
      await engine.stop()
    }
  })

  it('negotiates separate AI audio consent and duplex PCM, flushes a barge-in and ends only the room this caller owns', async () => {
    const f = fixture()
    const guest = new Uint8Array([4, 0, 11, 255]),
      assistant = new Uint8Array([40, 0, 80, 0])
    f.audio(guest)
    const close = await f.open()
    expect(f.engine.startLiveSession).toHaveBeenCalledWith({
      caseId: issue,
      onlyIfIdle: true,
      audioOnly: true,
      authorized: expect.any(Function),
    })
    expect(f.messages).toEqual([
      {
        type: 'hello',
        sessionToken: f.started.sessionToken,
        consent: { recording: false, geminiLive: true },
        capabilities: { camera: false, microphone: true },
      },
      { type: 'audio_format', encoding: 'pcm16', sampleRate: 16000, channels: 1 },
    ])
    f.audio(guest)
    f.send(assistant)
    f.send({ type: 'audio_flush' })
    expect(f.messages.at(-1)).toEqual(guest)
    expect(f.media.write).toHaveBeenCalledWith(assistant, 24000)
    expect(f.order).toEqual(['audio', 'clear'])
    f.send({ type: 'caption', speaker: 'assistant', final: true, text: 'I will call a person now.' })
    f.send({ type: 'caption', speaker: 'guest', final: false, text: 'I need a human.' })
    expect(f.onHandoff).not.toHaveBeenCalled()
    f.send({
      type: 'caption',
      speaker: 'guest',
      final: true,
      text: 'Ich möchte mit einem Menschen sprechen.',
    })
    f.audio(guest)
    f.send(assistant)
    await flush()
    await close()
    expect(f.order.slice(-5)).toEqual(['clear', 'provider-detached', 'provider-ended', 'handoff', 'close'])
    expect(f.onHandoff).toHaveBeenCalledExactlyOnceWith('guest_requested')
    expect(f.media.write).toHaveBeenCalledTimes(1)
    expect(f.messages).toHaveLength(3)
    expect(f.service.end).toHaveBeenCalledExactlyOnceWith(f.started.sessionId, 'needs_human')
    expect(f.flushPlayback).not.toHaveBeenCalled()
    expect(f.onEnd).not.toHaveBeenCalled()
  })

  it('lets the last spoken reply finish on the phone while the model has already disconnected', async () => {
    const f = fixture()
    let played!: () => void
    f.flushPlayback.mockImplementation((permitted) => {
      expect(permitted?.()).toBe(true)
      return new Promise<void>((resolve) => { played = resolve })
    })
    await f.open()
    f.send(new Uint8Array([4, 0, 2, 0]))
    f.send({ type: 'ended', reason: 'complete' })
    f.audio(new Uint8Array([8, 0]))
    f.send(new Uint8Array([6, 0]))
    await flush()
    expect(f.order).toEqual(['audio', 'provider-detached', 'provider-ended'])
    expect(f.messages).toHaveLength(2)
    expect(f.onEnd).not.toHaveBeenCalled()
    played()
    await flush()
    expect(f.onEnd).toHaveBeenCalledOnce()
    expect(f.media.clear).not.toHaveBeenCalled()
    expect(f.media.close).toHaveBeenCalledOnce()
  })

  it.each(['cleanup', 'hangup', 'revoked'] as const)('stops a pending goodbye after %s without completing the stale call', async (how) => {
    const f = fixture()
    let played!: () => void
    let permitted: (() => boolean) | undefined
    f.flushPlayback.mockImplementation((guard) => {
      permitted = guard
      return new Promise<void>((resolve) => { played = resolve })
    })
    const cleanup = await f.open()
    f.send({ type: 'ended', reason: 'complete' })
    if (how === 'hangup') f.hangup()
    if (how === 'cleanup') await cleanup()
    if (how === 'revoked') f.revoke()
    else expect(f.media.clear).toHaveBeenCalledOnce()
    expect(permitted?.()).toBe(false)
    played()
    await flush()
    expect(f.onEnd).not.toHaveBeenCalled()
    expect(f.onHandoff).not.toHaveBeenCalled()
    expect(f.media.clear).toHaveBeenCalledOnce()
    if (how !== 'hangup') expect(f.media.close).toHaveBeenCalledOnce()
  })

  it.each([
    [{ type: 'caption', speaker: 'guest', final: true, text: 'Im Flur riecht es nach Gas.' }, 'safety'],
    [{ type: 'ended', reason: 'needs_human' }, 'low_confidence'],
    [{ type: 'ended', reason: 'error' }, 'model_failure'],
    [{ type: 'error', code: 'consent_required', message: 'fixture' }, 'model_failure'],
  ] as const)('hands the caller back once on %j', async (message, reason) => {
    const f = fixture()
    await f.open()
    f.send({ type: 'caption', speaker: 'guest', final: true, text: 'Kein Gasgeruch und kein Notfall.' })
    expect(f.onHandoff).not.toHaveBeenCalled()
    f.send(message)
    f.send(message)
    f.hangup()
    await flush()
    expect(f.onHandoff).toHaveBeenCalledExactlyOnceWith(reason)
    expect(f.onEnd).not.toHaveBeenCalled()
  })

  it.each([
    'Es brennt und ich komme nicht raus.',
    'I smell gas and I don’t know what to do.',
    "I smell gas and I don't know what to do.",
    'Ich kann die Tür nicht öffnen und es brennt.',
    'There is no smoke in the hall, but I smell gas in the kitchen.',
    'Ich rieche Gas und weiß nicht, woher der Geruch kommt.',
    'There is a strong smell of gas and no smoke in the hallway.',
    'The heater is not working and my room smells of gas.',
    'Die Heizung geht nicht aus und riecht nach Gas.',
    'Ich bin draußen, weil es nach Gas riecht.',
  ])('transfers an affirmative hazard with surrounding context: %s', async (text) => {
    const f = fixture()
    await f.open()
    f.send({ type: 'caption', speaker: 'guest', final: true, text })
    await flush()
    expect(f.onHandoff).toHaveBeenCalledExactlyOnceWith('safety')
  })

  it.each([
    'No smoke and no fire.',
    'I don’t smell gas and there is no smoke in the hall.',
    'Es brennt nicht und es riecht nicht nach Gas.',
    "I don't see smoke in the hall or smell gas.",
    'The heater is not working and my room does not smell of gas.',
    'Die Heizung geht nicht aus und riecht nicht nach Gas.',
    'Ich bin beruhigt, weil es nicht nach Gas riecht.',
  ])('keeps listening when the guest denies a hazard: %s', async (text) => {
    const f = fixture()
    const cleanup = await f.open()
    f.send({ type: 'caption', speaker: 'guest', final: true, text })
    await flush()
    expect(f.onHandoff).not.toHaveBeenCalled()
    expect(f.media.close).not.toHaveBeenCalled()
    await cleanup()
  })

  it('does not transfer a normal completion or a withdrawn authorization; a delayed start is released after hangup', async () => {
    const normal = fixture()
    await normal.open()
    normal.send({ type: 'ended', reason: 'complete' })
    await flush()
    expect(normal.onEnd).toHaveBeenCalledTimes(1)
    expect(normal.onHandoff).not.toHaveBeenCalled()

    const revoked = fixture()
    await revoked.open()
    revoked.revoke()
    revoked.send(new Uint8Array(4))
    expect(revoked.media.write).not.toHaveBeenCalled()
    expect(revoked.engine.startLiveSession.mock.calls[0]![0].authorized!()).toBe(false)
    expect(revoked.onHandoff).not.toHaveBeenCalled()

    const slow = fixture()
    let result!: (r: typeof slow.started) => void
    slow.engine.startLiveSession.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          result = resolve
        }),
    )
    const connecting = slow.open()
    slow.hangup()
    await connecting
    result(slow.started)
    await flush()
    expect(slow.service.attach).not.toHaveBeenCalled()
    expect(slow.service.end).toHaveBeenCalledExactlyOnceWith(slow.started.sessionId, 'guest_ended')
    expect(slow.onEnd).toHaveBeenCalledTimes(1)
  })

  it('falls back on a busy case or rejected attach without stopping someone else’s session', async () => {
    const busy = fixture()
    busy.engine.startLiveSession.mockResolvedValueOnce({ ok: false, reason: 'already_active' })
    await busy.open()
    await flush()
    expect(busy.onHandoff).toHaveBeenCalledExactlyOnceWith('model_failure')
    expect(busy.service.end).not.toHaveBeenCalled()
    const denied = fixture()
    denied.rejectAttach()
    await denied.open()
    await flush()
    expect(denied.onHandoff).toHaveBeenCalledExactlyOnceWith('model_failure')
    expect(denied.messages).toHaveLength(0)
  })
})
