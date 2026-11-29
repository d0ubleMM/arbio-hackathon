import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, vi } from 'vitest'
import { asId, type HandoverReason, type RedactedText, type ReservationId } from '@core/contracts'
import { createHarness } from '../http/test-support'
import { callLifecycle } from '../voice-handover/coordinator'
import { createBrowserCalls } from './browser'
import { AUDIO_TYPE } from './audio-relay'
import { startNativeHuman } from './native-human'

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const phone = '447700900100'
async function fixture(confirmHangup?: () => Promise<boolean>) {
  const { deps, staffCookie } = createHarness()
  deps.redactor = { generic: (s) => s as RedactedText, forReservation: () => (s) => s as RedactedText }
  const caseId = await deps.engine.openCase({
    reservationId: asId<ReservationId>('r_now'),
    channel: 'whatsapp',
    language: 'en',
  })
  const db = new DatabaseSync(':memory:')
  const ref = randomUUID()
  let live = true,
    guestNotes = false,
    sender = phone
  const transcribe = vi.fn(async (bytes: Uint8Array, mime: string) => {
    expect(mime).toBe('audio/wav')
    expect(Buffer.from(bytes).toString('ascii', 0, 4)).toBe('RIFF')
    expect(Buffer.from(bytes).readUInt32LE(24)).toBe(24_000)
    return 'Yes, please.'
  })
  const browser = createBrowserCalls({
    deps,
    db,
    boundSender: (id) => (id === caseId ? sender : undefined),
    transcribe,
    bridgeActive: (id) => live && id === ref,
  })
  const requests: { from: string | null; until: string | null; sentAt: number }[] = []
  const dispatch = browser.app.fetch.bind(browser.app)
  vi.spyOn(browser.app, 'fetch').mockImplementation((request, ...args) => {
    const path = new URL(request.url).pathname
    if (path.startsWith('/api/phone/web/') && path.endsWith('/call/turn')) {
      requests.push({
        from: request.headers.get('x-turn-capture-from'),
        until: request.headers.get('x-turn-capture-until'),
        sentAt: Date.now(),
      })
    }
    return dispatch(request, ...args)
  })
  let onAudio: ((chunk: Uint8Array) => void) | undefined, onClose: (() => void) | undefined
  const media = {
    clear: vi.fn(),
    write: vi.fn((_bytes: Uint8Array, _rate: number) => {}),
    close: vi.fn(() => onClose?.()),
    onAudio: (fn: typeof onAudio) => {
      onAudio = fn
    },
    onClose: (fn: typeof onClose) => {
      onClose = fn
    },
  }
  const staff = '/api/staff/cases/' + caseId + '/phone/browser'
  const cookie = await staffCookie()
  const callId = () => callLifecycle(deps.engine.eventsOfCase(caseId)).callId!
  const actor = { cookie, 'x-requested-with': 'backoffice' }
  const staffCommand = (path: string, data: unknown) => {
    const typedAt = String(Date.now())
    return browser.app.request('http://desk.invalid' + staff + path, {
      method: 'POST',
      headers: {
        ...actor,
        'content-type': 'application/json',
        ...(path === '/call/turn' && {
          'x-transcription-revision': browser.captureRevision(caseId) ?? '',
          'x-turn-capture-from': typedAt,
          'x-turn-capture-until': typedAt,
        }),
      },
      body: JSON.stringify(data),
    })
  }
  const connection = randomUUID(),
    received: Buffer[] = []
  let seq = 0,
    stream = '',
    cursor = 0,
    staffBytes = Buffer.alloc(0)
  async function staffPacket(suffix = '') {
    const payload = staffBytes
    staffBytes = Buffer.alloc(0)
    const response = await browser.app.request('http://desk.invalid' + staff + '/call/audio' + suffix, {
      method: 'POST',
      headers: {
        ...actor,
        'content-type': AUDIO_TYPE,
        'x-call-id': callId(),
        'x-audio-connection': connection,
        'x-audio-stream': stream,
        'x-audio-cursor': String(cursor),
        'x-audio-sequence': String(++seq),
      },
      body: payload,
    })
    if (response.headers.get('x-audio-finish') === '1') {
      await staffPacket('?flushed=1')
    } else if (response.ok) {
      const next = response.headers.get('x-audio-stream') ?? ''
      if (next !== stream) cursor = 0
      stream = next
      const high = Number(response.headers.get('x-audio-cursor'))
      if (high > cursor) {
        received.push(Buffer.from(await response.arrayBuffer()))
        cursor = high
      }
    }
    return response
  }
  const onNoAnswer = vi.fn()
  let cleanup: (() => Promise<void>) | undefined, timer: ReturnType<typeof setInterval> | undefined
  async function start(from = phone, handoverReason?: HandoverReason) {
    cleanup = await startNativeHuman({
      ref,
      caseId,
      sender: from,
      handoverReason,
      browser,
      media,
      confirmHangup,
      onNoAnswer,
      notes: () => guestNotes,
      active: () => live,
    })
  }
  async function join() {
    // A connected carrier keeps delivering silence while the browser claims its staff seat.
    const silence = setInterval(() => waveform(0), 20)
    try {
      expect((await staffCommand('/consent', { transcription: true })).ok).toBe(true)
      expect((await staffCommand('/call/join', { callId: callId() })).ok).toBe(true)
      await connectAudio()
    } finally {
      clearInterval(silence)
    }
  }
  async function connectAudio() {
    timer = setInterval(() => {
      void staffPacket()
    }, 75)
    await vi.waitFor(() => expect(stream).not.toBe(''))
    await sleep(100)
  }
  // Only known continuous positive cases opt in. All intentional outages stay on the real clock.
  let addSamples: ((samples: number) => void) | undefined
  let restoreClock: (() => void) | undefined
  function useContinuousHandset() {
    const wallBase = Date.now(),
      monotonicBase = performance.now()
    let mediaMs = 0
    const wallClock = vi.spyOn(Date, 'now').mockImplementation(() => wallBase + mediaMs)
    const monotonicClock = vi.spyOn(performance, 'now').mockImplementation(() => monotonicBase + mediaMs)
    addSamples = (samples) => {
      mediaMs += samples / 16
    }
    restoreClock = () => {
      wallClock.mockRestore()
      monotonicClock.mockRestore()
    }
  }
  const waveform = (value: number, samples = 320) => {
    const frame = Buffer.alloc(samples * 2)
    for (let i = 0; i < frame.length; i += 2) frame.writeInt16LE(value, i)
    addSamples?.(samples)
    onAudio?.(frame)
  }
  async function talk(frames: number, value: number) {
    const start = performance.now()
    for (let i = 0; i < frames; i++) {
      await sleep(Math.max(0, start + (i + 1) * 20 - performance.now()))
      waveform(value)
    }
  }
  async function close() {
    try {
      if (cleanup) await cleanup()
      clearInterval(timer)
      await browser.close()
      db.close()
    } finally {
      restoreClock?.()
    }
  }
  return {
    browser,
    caseId,
    ref,
    media,
    start,
    join,
    close,
    callId,
    staffCommand,
    staffPacket,
    onNoAnswer,
    received,
    transcribe,
    requests,
    waveform,
    useContinuousHandset,
    talk,
    connectAudio,
    leaveAudio: async () => {
      clearInterval(timer)
      const clears = media.clear.mock.calls.length
      expect((await staffPacket('?leave=1')).ok).toBe(true)
      await vi.waitFor(() => expect(media.clear.mock.calls.length).toBeGreaterThan(clears))
    },
    staffVoice: () => {
      staffBytes = Buffer.from([0x12, 0x34, 0xff, 0xf1])
    },
    notes: (yes: boolean) => {
      guestNotes = yes
      browser.setGuestConsent(ref, yes)
    },

    changeSender: () => {
      sender = '447700900101'
    },
    events: () => deps.engine.eventsOfCase(caseId).map((e) => e.payload),
    status: async () => {
      const response = await browser.app.request('/api/phone/web/' + browser.guestToken(ref))
      return ((await response.json()) as { state: string }).state
    },
    finish: () => cleanup!(),
    staffEnd: () => staffCommand('/call/return', { callId: callId() }),
  }
}

it('relays both voices through the real desk using its claimed staff seat and its wire encoding, even with notes declined', async () => {
  const f = await fixture()
  try {
    await f.start(phone, 'guest_distress')
    expect(f.events().find((e) => e.type === 'case.handed_over')).toMatchObject({ reason: 'guest_distress' })
    await f.talk(5, 0x4321)
    expect(f.media.write).not.toHaveBeenCalled()
    await f.join()
    f.staffVoice()
    await f.talk(10, 0x1234)
    await vi.waitFor(() =>
      expect(f.media.write).toHaveBeenCalledWith(Buffer.from([0x34, 0x12, 0xf1, 0xff]), 24_000),
    )
    await vi.waitFor(() =>
      expect(f.received.some((buf) => buf.includes(Buffer.from([0x12, 0x34, 0x12, 0x34])))).toBe(true),
    )
    expect(f.received.some((buf) => buf.includes(Buffer.from([0x43, 0x21])))).toBe(false)
    expect(f.transcribe).not.toHaveBeenCalled()
    await f.finish()
    expect(f.events().some((p) => p.type === 'ticket.created')).toBe(false)
  } finally {
    await f.close()
  }
})

it('files an explicitly agreed staff action only from consented speech after join, including a real staff-initiated finish', async () => {
  const f = await fixture()
  try {
    await f.start()
    await f.talk(6, 2000)
    await f.join()
    // Missed, unconsented audio before opt-in cannot invalidate the later confirmed work.
    await sleep(300)
    f.useContinuousHandset()
    f.notes(true)
    const offer = await f.staffCommand('/call/turn', {
      key: randomUUID(),
      callId: f.callId(),
      text: 'I will send the cleaning team.',
    })
    expect(offer.ok).toBe(true)
    await f.talk(20, 0)
    await f.talk(6, 1600)
    await f.talk(34, 0)
    await vi.waitFor(() =>
      expect(f.events().some((p) => p.type === 'guest.message_received' && p.via === 'voice')).toBe(true),
    )
    expect(f.transcribe).toHaveBeenCalledOnce()
    expect(Number(f.requests[0]!.until)).toBeGreaterThan(Number(f.requests[0]!.from))
    const end = await f.staffEnd()
    expect(end.status, await end.text()).toBe(200)
    await vi.waitFor(() => expect(f.events().filter((p) => p.type === 'ticket.created')).toHaveLength(1))
    expect(f.events().filter((p) => p.type === 'case.taken_over')).toHaveLength(1)
  } finally {
    await f.close()
  }
})

it('discards speech across withdrawal and reconsent, and ends the native seat when its sender binding changes', async () => {
  const f = await fixture()
  try {
    f.notes(true)
    await f.start()
    await f.join()
    await f.talk(12, 1700)
    f.notes(false)
    f.notes(true)
    await f.talk(37, 0)
    expect(f.transcribe).not.toHaveBeenCalled()
    f.changeSender()
    await vi.waitFor(() => expect(f.media.close).toHaveBeenCalled())
    expect(f.events().some((p) => p.type === 'ticket.created')).toBe(false)
  } finally {
    await f.close()
  }
})

it.each(['confirmed-before-close', 'closed-before-confirmed', 'unconfirmed-close'] as const)(
  'files the last spoken agreement only if the signed guest hangup arrives before a transport gap (%s)',
  async (order) => {
    let confirm!: (ended: boolean) => void
    const signal = new Promise<boolean>((resolve) => {
      confirm = resolve
    })
    const waitForHangup = vi.fn(() => signal)
    const f = await fixture(waitForHangup)
    try {
      if (order === 'confirmed-before-close') f.useContinuousHandset()
      f.notes(true)
      await f.start()
      await f.join()
      const offer = await f.staffCommand('/call/turn', {
        key: randomUUID(),
        callId: f.callId(),
        text: 'I will send the cleaning team.',
      })
      expect(offer.ok).toBe(true)
      await f.talk(16, 0)
      await f.talk(11, 1400)
      expect(f.transcribe).not.toHaveBeenCalled()
      if (order === 'confirmed-before-close') {
        confirm(true)
        await f.finish()
      } else {
        f.media.close()
        await vi.waitFor(() => expect(waitForHangup).toHaveBeenCalledOnce())
        expect(f.transcribe).not.toHaveBeenCalled()
        expect(f.events().filter((p) => p.type === 'ticket.created')).toHaveLength(0)
        // Even a misbehaving transport cannot append samples while the signature is pending.
        await f.talk(2, 4500)
        confirm(order === 'closed-before-confirmed')
        await f.finish()
      }
      const tickets = f.events().filter((p) => p.type === 'ticket.created')
      if (order !== 'confirmed-before-close') {
        expect(await f.status()).toBe('review')
        expect(tickets).toHaveLength(0)
        expect(f.transcribe).not.toHaveBeenCalled()
      } else {
        expect(tickets).toMatchObject([{ caseIds: [f.caseId], team: 'cleaning' }])
        expect(f.transcribe).toHaveBeenCalledOnce()
        const wave = Buffer.from(f.transcribe.mock.calls[0]![0])
        let peak = 0
        for (let i = 44; i < wave.length; i += 2) peak = Math.max(peak, Math.abs(wave.readInt16LE(i)))
        expect(peak).toBe(1400)
      }
    } finally {
      confirm(false)
      await f.close()
    }
  },
)

it('cannot open a native guest seat for another handset', async () => {
  const f = await fixture()
  try {
    await expect(f.start('447700900101')).rejects.toThrow('Native handoff unavailable')
    expect(f.media.close).toHaveBeenCalledOnce()
    expect(f.callId()).toBeUndefined()
    expect(f.transcribe).not.toHaveBeenCalled()
  } finally {
    await f.close()
  }
})

it('releases the native guest room after five seconds when no signed hangup arrives', async () => {
  let confirm!: (yes: boolean) => void
  const signal = new Promise<boolean>((resolve) => {
    confirm = resolve
  })
  const waitForHangup = vi.fn(() => signal)
  const f = await fixture(waitForHangup)
  try {
    await f.start()
    vi.useFakeTimers()
    f.media.close()
    await vi.advanceTimersByTimeAsync(4999)
    expect(waitForHangup).toHaveBeenCalledOnce()
    expect(await f.status()).toBe('waiting')
    await vi.advanceTimersByTimeAsync(1)
    await f.finish()
    confirm(true)
    await f.finish()
    expect(await f.status()).toBe('unrecorded')
    expect(f.transcribe).not.toHaveBeenCalled()
  } finally {
    vi.useRealTimers()
    await f.close()
  }
})

it('holds automatic filing if the staff member leaves after the media lease expires before signed completion', async () => {
  const realNow = Date.now.bind(Date)
  let elapsed = 0
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + elapsed)
  let confirm!: (yes: boolean) => void
  const wait = new Promise<boolean>((resolve) => {
    confirm = resolve
  })
  const f = await fixture(() => wait)
  try {
    f.notes(true)
    await f.start()
    await f.join()
    const offer = await f.staffCommand('/call/turn', {
      key: randomUUID(),
      callId: f.callId(),
      text: 'I will send the cleaning team.',
    })
    expect(offer.ok).toBe(true)
    await f.talk(8, 1600)
    await f.talk(34, 0)
    await vi.waitFor(() =>
      expect(f.events().some((p) => p.type === 'guest.message_received' && p.via === 'voice')).toBe(true),
    )
    f.media.close()
    elapsed += 3400
    const end = await f.staffEnd()
    expect(end.ok).toBe(true)
    expect(f.events().filter((p) => p.type === 'ticket.created')).toHaveLength(0)
    expect(await f.status()).toBe('review')
  } finally {
    confirm(false)
    await f.close()
    clock.mockRestore()
  }
})

it('holds an earlier agreement for human review if the staff audio disconnects in the middle of another guest turn', async () => {
  const f = await fixture()
  try {
    f.notes(true)
    await f.start()
    await f.join()
    expect(
      (
        await f.staffCommand('/call/turn', {
          key: randomUUID(),
          callId: f.callId(),
          text: 'I will send the cleaning team.',
        })
      ).ok,
    ).toBe(true)
    await f.talk(8, 1600)
    await f.talk(34, 0)
    await vi.waitFor(() =>
      expect(f.events().some((p) => p.type === 'guest.message_received' && p.via === 'voice')).toBe(true),
    )
    await f.talk(8, 1700)
    await f.leaveAudio()
    await f.connectAudio()
    const end = await f.staffEnd()
    expect(end.ok).toBe(true)
    expect(f.events().filter((p) => p.type === 'ticket.created')).toHaveLength(0)
    expect(await f.status()).toBe('review')
  } finally {
    await f.close()
  }
})

it('closes an unanswered transfer at 45 seconds and leaves the case with reception for a chat follow-up', async () => {
  const f = await fixture()
  vi.useFakeTimers()
  try {
    await f.start()
    await vi.advanceTimersByTimeAsync(44_999)
    expect(f.onNoAnswer).not.toHaveBeenCalled()
    expect(f.media.close).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await f.finish()
    expect(f.onNoAnswer).toHaveBeenCalledOnce()
    expect(f.onNoAnswer.mock.invocationCallOrder[0]).toBeLessThan(f.media.close.mock.invocationCallOrder[0]!)
    expect(await f.status()).toBe('unrecorded')
    expect(f.events()).toContainEqual(expect.objectContaining({ type: 'case.handed_over' }))
    expect(
      f.events().filter((e) => e.type === 'case.returned_to_agent' || e.type === 'ticket.created'),
    ).toHaveLength(0)
  } finally {
    vi.useRealTimers()
    await f.close()
  }
})

it('keeps a late receptionist on the same call past the initial answer deadline once audio connects', async () => {
  vi.useFakeTimers()
  const f = await fixture()
  try {
    await f.start()
    await vi.advanceTimersByTimeAsync(44_700)
    expect((await f.staffCommand('/consent', { transcription: false })).ok).toBe(true)
    expect((await f.staffCommand('/call/join', { callId: f.callId() })).ok).toBe(true)
    await vi.advanceTimersByTimeAsync(90)
    await vi.advanceTimersByTimeAsync(209) // the staff audio seat opens one millisecond before timeout
    expect((await f.staffPacket()).headers.get('x-audio-peer')).toBe('1')
    await vi.advanceTimersByTimeAsync(500)
    expect(f.media.close).not.toHaveBeenCalled()
    expect(f.onNoAnswer).not.toHaveBeenCalled()
    expect(await f.status()).toBe('waiting')
  } finally {
    vi.useRealTimers()
    await f.close()
  }
})

it('never announces no answer if the guest ended the call while waiting', async () => {
  const f = await fixture()
  vi.useFakeTimers()
  try {
    await f.start()
    await vi.advanceTimersByTimeAsync(44_500)
    await f.finish()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(f.onNoAnswer).not.toHaveBeenCalled()
    expect(f.media.close).toHaveBeenCalledOnce()
  } finally {
    vi.useRealTimers()
    await f.close()
  }
})

it('requires staff review after a gap in continuous guest PCM', async () => {
  const f = await fixture()
  try {
    f.notes(true)
    await f.start()
    await f.join()
    expect(
      (
        await f.staffCommand('/call/turn', {
          key: randomUUID(),
          callId: f.callId(),
          text: 'I will send the cleaning team.',
        })
      ).ok,
    ).toBe(true)
    await f.talk(8, 1850)
    await sleep(240)
    await f.talk(34, 0)
    await vi.waitFor(() => expect(f.requests).toHaveLength(1))
    expect(f.requests[0]).toMatchObject({ from: null, until: null })
    expect((await f.staffEnd()).ok).toBe(true)
    expect(await f.status()).toBe('review')
    expect(f.events().filter((e) => e.type === 'ticket.created')).toHaveLength(0)
  } finally {
    await f.close()
  }
})

it('keeps capture windows on queued speech so delayed earlier affirmations cannot confirm a later cleaning offer', async () => {
  const f = await fixture()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  f.transcribe.mockImplementationOnce(async () => {
    await gate
    return 'Yes, please.'
  })
  try {
    f.useContinuousHandset()
    f.notes(true)
    await f.start()
    await f.join()
    await f.talk(8, 1500)
    await f.talk(34, 0)
    await vi.waitFor(() => expect(f.transcribe).toHaveBeenCalledOnce())
    await f.talk(12, 0)
    await f.talk(8, 1800)
    await f.talk(34, 0)
    const offeredAt = Date.now()
    expect(
      (
        await f.staffCommand('/call/turn', {
          key: randomUUID(),
          callId: f.callId(),
          text: 'I will send the cleaning team.',
        })
      ).ok,
    ).toBe(true)
    expect(f.requests).toHaveLength(1)
    await f.talk(5, 0)
    release()
    await vi.waitFor(() =>
      expect(f.events().filter((e) => e.type === 'guest.message_received' && e.via === 'voice')).toHaveLength(
        2,
      ),
    )
    expect(f.requests).toHaveLength(2)
    for (const frame of f.requests) {
      expect(Number(frame.from)).toBeGreaterThan(0)
      expect(Number(frame.until)).toBeGreaterThan(Number(frame.from))
      expect(Number(frame.until)).toBeLessThan(offeredAt)
    }
    expect(Number(f.requests[1]!.from)).toBeGreaterThan(Number(f.requests[0]!.until))
    expect(f.requests[1]!.sentAt).toBeGreaterThan(offeredAt)
    expect((await f.staffEnd()).ok).toBe(true)
    expect(f.events().filter((e) => e.type === 'ticket.created')).toHaveLength(0)
    expect(await f.status()).toBe('review')
  } finally {
    release()
    await f.close()
  }
})

it('plays a quiet ring only to the waiting handset and clears it as the authenticated desk audio connects', async () => {
  vi.useFakeTimers()
  const f = await fixture()
  try {
    f.notes(true)
    await f.start()
    await vi.advanceTimersByTimeAsync(7_600)
    expect(f.media.write).toHaveBeenCalledTimes(2)
    const [samples, rate] = f.media.write.mock.calls[0]!
    expect(rate).toBe(16_000)
    const pcm = Buffer.from(samples)
    expect(pcm.byteLength).toBe(7680)
    let peak = 0
    for (let offset = 0; offset < pcm.length; offset += 2)
      peak = Math.max(peak, Math.abs(pcm.readInt16LE(offset)))
    expect(peak).toBeGreaterThan(0)
    expect(peak).toBeLessThan(700)
    expect(f.transcribe).not.toHaveBeenCalled()
    const clears = f.media.clear.mock.calls.length
    await f.staffCommand('/consent', { transcription: true })
    await f.staffCommand('/call/join', { callId: f.callId() })
    await vi.advanceTimersByTimeAsync(90)
    await f.staffPacket()
    await vi.advanceTimersByTimeAsync(180)
    expect(f.media.clear.mock.calls.length).toBeGreaterThan(clears)
    await vi.advanceTimersByTimeAsync(4_200)
    expect(f.media.write).toHaveBeenCalledTimes(2)
    expect(f.received).toHaveLength(0)
    expect(f.transcribe).not.toHaveBeenCalled()
  } finally {
    vi.useRealTimers()
    await f.close()
  }
})

it('carries the oldest gateway packet across partial 20ms frames and closes a final word at the last PCM receipt', async () => {
  const f = await fixture()
  try {
    await f.start()
    await f.join()
    f.notes(true)
    const samples = [80, 160, 80, 480, 320, 160, 80, 560, 320, 320, 128]
    let first = 0,
      last = 0
    for (const count of samples) {
      await sleep(count / 16)
      last = Date.now()
      if (!first) first = last
      f.waveform(1800, count)
    }
    await sleep(80)
    await f.finish()
    expect(f.requests).toHaveLength(1)
    const { from, until, sentAt } = f.requests[0]!
    expect(Number(from)).toBeGreaterThanOrEqual(first - 6)
    expect(Number(from)).toBeLessThanOrEqual(first + 1)
    expect(Number(until)).toBeGreaterThanOrEqual(last)
    expect(Number(until)).toBeLessThanOrEqual(last + 4)
    expect(sentAt - Number(until)).toBeGreaterThanOrEqual(70)
  } finally {
    await f.close()
  }
})

it('holds the case for review when multiple individually small gaps add up inside the consented guest stream', async () => {
  const f = await fixture()
  try {
    await f.start()
    await f.join()
    f.notes(true)
    await f.staffCommand('/call/turn', {
      key: randomUUID(),
      callId: f.callId(),
      text: 'I will send the cleaning team.',
    })
    await f.talk(16, 0)
    for (let packet = 0; packet < 9; packet++) {
      await sleep(55) // Only 20ms of audio delivered every 55ms, never a single 160ms outage.
      f.waveform(1800)
    }
    await f.talk(34, 0)
    await vi.waitFor(() => expect(f.requests).toHaveLength(1))
    expect(f.requests[0]).toMatchObject({ from: null, until: null })
    expect((await f.staffEnd()).ok).toBe(true)
    expect(await f.status()).toBe('review')
    expect(f.events().filter((e) => e.type === 'ticket.created')).toHaveLength(0)
  } finally {
    await f.close()
  }
})

it('watches for an entirely missing consented stream but ignores missing media before consent', async () => {
  const f = await fixture()
  const incomplete = vi.spyOn(f.browser, 'markBridgeIncomplete')
  try {
    await f.start()
    await f.join()
    for (let packet = 0; packet < 20; packet++) f.waveform(1000)
    await sleep(300)
    expect(incomplete).not.toHaveBeenCalled()
    f.notes(true)
    // Reception has an authenticated peer and a valid notes revision, but no more PCM arrives.
    await vi.waitFor(() => expect(incomplete).toHaveBeenCalledWith(f.ref), { timeout: 800 })
    expect(f.transcribe).not.toHaveBeenCalled()
    await f.finish()
    expect(await f.status()).toBe('review')
  } finally {
    await f.close()
  }
})

it('widens the beginning of a word to cover all observed burst audio, including its interior frames', async () => {
  const f = await fixture()
  try {
    await f.start()
    await f.join()
    f.notes(true)
    const started = Date.now()
    // Six 20ms packets arrive in one event-loop turn, within the 160ms jitter allowance.
    for (let packet = 0; packet < 6; packet++) f.waveform(1800)
    await f.finish()
    expect(f.requests).toHaveLength(1)
    expect(Number(f.requests[0]!.from)).toBeGreaterThan(started - 155)
    expect(Number(f.requests[0]!.from)).toBeLessThanOrEqual(started - 105)
    expect(Number(f.requests[0]!.until)).toBeGreaterThanOrEqual(started)
  } finally {
    await f.close()
  }
})
