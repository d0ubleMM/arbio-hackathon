import { describe, expect, it, vi } from 'vitest'
import { CasePlayback, type PlaybackStatus, type VoiceMessage } from '../../web/src/voice/playback'

function setup(oggSupported = true) {
  const status = vi.fn<(value: PlaybackStatus) => void>()
  const audio = new class extends EventTarget {
    src = ''
    error: { code: number } | null = null
    canPlayType = () => oggSupported ? 'probably' : ''
    play = vi.fn(async () => {})
    pause = vi.fn()
    load = vi.fn()
    removeAttribute = () => { this.src = '' }
  }()
  const player = new CasePlayback('guest/token', 'case one', status, () => audio)
  return { audio, player, status }
}

const message = (id: string, from: VoiceMessage['from'] = 'assistant'): VoiceMessage => ({
  id, from, text: 'This text stays out of the URL',
})
const base = '/api/g/guest%2Ftoken/cases/case%20one/messages/'

describe('guest voice playback', () => {
  it('opens silently, ignores guest and team content, and reads successive new replies once', () => {
    const { player, audio } = setup()
    const history = [message('old'), message('hello', 'guest'), message('human', 'team')]
    player.update(history)
    expect(audio.play).not.toHaveBeenCalled()
    player.setAutomatic(true)
    expect(audio.src).toMatch(/^data:/)
    const current = [...history, message('first?'), message('second')]
    player.update(current)
    player.update(current)
    expect(audio.src).toBe(base + 'first%3F/speech')
    audio.dispatchEvent(new Event('ended'))
    expect(audio.src).toBe(base + 'second/speech')
    audio.dispatchEvent(new Event('ended'))
    player.update(current)
    expect(audio.play).toHaveBeenCalledTimes(3) // activation, first, second
  })

  it('interrupts queued speech immediately and ignores callbacks from stopped audio', () => {
    const { player, audio, status } = setup()
    player.setAutomatic(true)
    player.update([message('one'), message('two')])
    player.stop()
    expect(audio.pause).toHaveBeenCalled()
    expect(audio.src).toBe('')
    audio.dispatchEvent(new Event('ended'))
    expect(status).toHaveBeenLastCalledWith('idle')
    expect(audio.play).toHaveBeenCalledTimes(2)
    player.replay('two')
    expect(audio.src).toBe(base + 'two/speech')
  })

  it('requests WAV directly on incompatible browsers and retries it once on decoding errors', () => {
    for (const supportsOgg of [true, false]) {
      const { player, audio, status } = setup(supportsOgg)
      player.update([message('last')])
      player.replay('last')
      if (supportsOgg) {
        expect(audio.src).toBe(base + 'last/speech')
        audio.error = { code: 3 }
        audio.dispatchEvent(new Event('error'))
      }
      expect(audio.src).toBe(base + 'last/speech?format=wav')
      audio.error = { code: 4 }
      audio.dispatchEvent(new Event('error'))
      expect(status).toHaveBeenLastCalledWith('unavailable')
      expect(audio.play).toHaveBeenCalledTimes(supportsOgg ? 2 : 1)
    }
  })

  it('exposes autoplay denial and permits an explicit retry', async () => {
    const { player, audio, status } = setup()
    audio.play.mockRejectedValueOnce(new DOMException('denied', 'NotAllowedError'))
    player.update([message('last')])
    player.replay('last')
    await vi.waitFor(() => expect(status).toHaveBeenLastCalledWith('blocked'))
    player.replay('last')
    expect(audio.src).toBe(base + 'last/speech')
  })
})
