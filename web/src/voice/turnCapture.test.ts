import { expect, it, vi } from 'vitest'
import { audioCaptureInterval, captureClock, openCallMicrophone, serverCaptureInterval,
  staffMicrophoneSeat, VoiceSegments, type CaptureInterval } from './turnCapture'

it('releases a late microphone permission grant when the call ended during opening', async () => {
  let grant!: (stream: MediaStream) => void
  const permission = new Promise<MediaStream>(resolve => { grant = resolve })
  const stop = vi.fn()
  const close = vi.fn(async () => {})
  const addModule = vi.fn()
  const onTurn = vi.fn()
  const signal = new AbortController()
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: () => permission } })
  vi.stubGlobal('AudioContext', class {
    resume = async () => {}
    close = close
    audioWorklet = { addModule }
  })
  try {
    const opening = openCallMicrophone(onTurn, () => {}, undefined, undefined, signal.signal)
    signal.abort()
    expect(close).toHaveBeenCalled()
    grant({ getTracks: () => [{ stop }] } as unknown as MediaStream)
    await expect(opening).rejects.toMatchObject({name:'AbortError'})
    expect(stop).toHaveBeenCalledOnce()
    expect(addModule).not.toHaveBeenCalled()
    expect(onTurn).not.toHaveBeenCalled()
  } finally {
    vi.unstubAllGlobals()
  }
})


it('requires a new microphone join after the same tab receives a different staff owner for the same call', () => {
  const first = { ownsCall: true, callId: 'call-one', ownerId: 'session-A' }
  const second = { ...first, ownerId: 'session-B' }
  const microphone = staffMicrophoneSeat(first)!
  expect(microphone.current(first)).toBe(true)
  expect(microphone.current(second)).toBe(false)
  expect(microphone.ownerId).toBe('session-A')
  expect(microphone.current({ ...first, callId: 'call-two' })).toBe(false)
  expect(microphone.current({ ...first, ownsCall: false })).toBe(false)
  expect(staffMicrophoneSeat(second)?.current(second)).toBe(true)
  expect(staffMicrophoneSeat({ ...first, ownerId: undefined })).toBeUndefined()
})


it('timestamps voiced samples before the silence tail and includes request and input uncertainty', () => {
  let now = 1000
  const mono = vi.spyOn(performance, 'now').mockImplementation(() => now)
  try {
    const anchor = captureClock(100000, 990)
    const intervals: (CaptureInterval | undefined)[] = []
    const segmenter = new VoiceSegments((_wave, interval) => intervals.push(interval))
    const context = { state: 'running', sampleRate: 24000, currentTime: 0 }
    const track = { getSettings: () => ({ latency: 0.015 }) } as unknown as MediaStreamTrack
    for (let i = 0; i < 27; i++) {
      const samples = new Float32Array(960).fill(i >= 5 && i < 11 ? 0.2 : 0)
      context.currentTime = (i + 1) * 0.04
      now = 1000 + context.currentTime * 1000
      segmenter.push(samples, audioCaptureInterval(context as AudioContext, i * samples.length, samples.length, track))
    }
    // Speech was at 100200–100440 on the request-start clock. The trailing 640 ms completed the WAV.
    expect(intervals).toHaveLength(1)
    expect(serverCaptureInterval(anchor, intervals[0])).toEqual({ from: 100177, until: 100458 })
    expect(serverCaptureInterval(anchor, { from: now, until: now })).toEqual({ from: 101079, until: 101091 })
  } finally {
    mono.mockRestore()
  }
})

it('keeps the WAV usable when a voiced frame or a fresh server clock cannot be timed', () => {
  const now = vi.spyOn(performance, 'now').mockReturnValue(1000)
  try {
    const emit = vi.fn()
    const segments = new VoiceSegments(emit)
    for (let i = 0; i < 5; i++)
      segments.push(new Float32Array(960).fill(0.2), i === 2 ? undefined : { from: i * 40, until: (i + 1) * 40 })
    segments.flush()
    expect(emit).toHaveBeenCalledWith(expect.any(Blob), undefined)
    const clock = captureClock(100000, 990)
    now.mockReturnValue(40000)
    expect(serverCaptureInterval(clock, { from: 40000, until: 40000 })).toBeUndefined()
    expect(captureClock(140000, 35000)).toBeUndefined()
  } finally {
    now.mockRestore()
  }
})
