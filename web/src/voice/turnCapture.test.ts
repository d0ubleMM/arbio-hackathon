import { expect, it, vi } from 'vitest'
import { openCallMicrophone, staffMicrophoneSeat } from './turnCapture'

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
