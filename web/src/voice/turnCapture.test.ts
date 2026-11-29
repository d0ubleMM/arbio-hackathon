import { expect, it, vi } from 'vitest'
import { openCallMicrophone } from './turnCapture'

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
