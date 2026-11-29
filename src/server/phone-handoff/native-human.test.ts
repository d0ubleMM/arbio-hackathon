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
  const staffCommand = (path: string, data: unknown) =>
    browser.app.request('http://desk.invalid' + staff + path, {
      method: 'POST',
      headers: {
        ...actor,
        'content-type': 'application/json',
        ...(path === '/call/turn' && { 'x-transcription-revision': browser.captureRevision(caseId) ?? '' }),
      },
      body: JSON.stringify(data),
    })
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
    expect((await staffCommand('/consent', { transcription: true })).ok).toBe(true)
    expect((await staffCommand('/call/join', { callId: callId() })).ok).toBe(true)
    await connectAudio()
  }
  async function connectAudio() {
    timer = setInterval(() => {
      void staffPacket()
    }, 75)
    await vi.waitFor(() => expect(stream).not.toBe(''))
    await sleep(100)
  }
  const waveform = (value: number) => {
    const frame = Buffer.alloc(640)
    for (let i = 0; i < frame.length; i += 2) frame.writeInt16LE(value, i)
    onAudio?.(frame)
  }
  async function talk(frames: number, value: number) {
    for (let i = 0; i < frames; i++) {
      waveform(value)
      await sleep(20)
    }
  }
  async function close() {
    if (cleanup) await cleanup()
    clearInterval(timer)
    await browser.close()
    db.close()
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
    f.notes(true)
    await f.start()
    await f.talk(6, 2000)
    await f.join()
    const offer = await f.staffCommand('/call/turn', {
      key: randomUUID(),
      callId: f.callId(),
      text: 'I will send the cleaning team.',
    })
    expect(offer.ok).toBe(true)
    await f.talk(6, 1600)
    await f.talk(34, 0)
    await vi.waitFor(() =>
      expect(f.events().some((p) => p.type === 'guest.message_received' && p.via === 'voice')).toBe(true),
    )
    expect(f.transcribe).toHaveBeenCalledOnce()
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
      f.notes(true)
      await f.start()
      await f.join()
      const offer = await f.staffCommand('/call/turn', {
        key: randomUUID(),
        callId: f.callId(),
        text: 'I will send the cleaning team.',
      })
      expect(offer.ok).toBe(true)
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
