import { describe, expect, it, vi } from 'vitest'
import { CasePlayback, type PlaybackStatus, type VoiceMessage } from '../../web/src/voice/playback'

function setup(oggSupported = true, caseApiBase?: string) {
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
  const player = new CasePlayback('guest/token', 'case one', status, () => audio, caseApiBase)
  return { audio, player, status }
}

const message = (id: string, from: VoiceMessage['from'] = 'assistant'): VoiceMessage => ({
  id, from, text: 'This text stays out of the URL',
})
const base = '/api/g/guest%2Ftoken/cases/case%20one/messages/'

describe('guest voice playback', () => {
  it('plays pilot speech from the same scoped case as the guest conversation', () => {
    const caseApiBase = '/api/pilot/g/grant/cases/case-1'
    const { player, audio } = setup(true, caseApiBase)
    player.update([message('reply/1')])
    player.replay('reply/1')
    expect(audio.src).toBe(caseApiBase + '/messages/reply%2F1/speech')
  })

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

  it('interrupts on a new guest turn and reads only replies after it, even in a mixed or replayed snapshot', () => {
    const { player, audio } = setup()
    const active = [message('speaking'), message('queued')]
    player.setAutomatic(true)
    player.update(active)
    expect(audio.src).toBe(base + 'speaking/speech')

    const latest = [...active, message('stale-in-batch'), message('interrupt', 'guest'), message('answer'), message('next')]
    player.update(latest)
    expect(audio.pause).toHaveBeenCalledTimes(1)
    expect(audio.src).toBe(base + 'answer/speech')
    player.update(active)
    player.update([message('older-guest', 'guest'), ...latest])
    expect(audio.pause).toHaveBeenCalledTimes(1)
    audio.dispatchEvent(new Event('ended'))
    expect(audio.src).toBe(base + 'next/speech')
    player.update([...latest, message('guest-alone', 'guest')])
    expect(audio.src).toBe('')
    expect(audio.pause).toHaveBeenCalledTimes(2)
    expect(audio.play).toHaveBeenCalledTimes(4) // activation, speaking, answer, next
    player.replay('guest-alone')
    expect(audio.src).toBe('')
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

  it('stops when staff take over, then resumes auto-read only for fresh assistant turns', async () => {
    const { player, audio, status } = setup()
    player.setAutomatic(true)
    const active = [message('speaking'), message('queued')]
    let rejectInterrupted!: (reason: Error) => void
    audio.play.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectInterrupted = reject }))
    player.update(active, 'assistant')
    expect(audio.src).toBe(base + 'speaking/speech')

    const pending = { ...message('handover-notice'), text: '' }
    const during = [...active, message('staff', 'team'), pending]
    expect(player.update(during, 'team')).toBeUndefined()
    rejectInterrupted(new DOMException('stale', 'NotSupportedError'))
    await Promise.resolve()
    expect(status).toHaveBeenLastCalledWith('idle')
    expect(audio.src).toBe('')
    expect(audio.pause).toHaveBeenCalledOnce()
    player.setAutomatic(true)
    player.replay('handover-notice')
    player.update(during, 'team')
    expect(audio.play).toHaveBeenCalledTimes(2)

    const after = [...active, message('staff', 'team'), message('handover-notice')]
    expect(player.update(after, 'assistant')).toBeUndefined()
    player.replay('queued')
    player.replay('handover-notice')
    expect(audio.play).toHaveBeenCalledTimes(2)
    expect(player.update([...after, message('new')], 'assistant')).toBe('new')
    expect(audio.src).toBe(base + 'new/speech')
    expect(audio.play).toHaveBeenCalledTimes(3)
  })

  it('opens an already human-led case silently and keeps auto-read opt-in after the team leaves', () => {
    const { player, audio } = setup()
    const history = [message('old')]
    expect(player.update(history, 'team')).toBeUndefined()
    player.setAutomatic(true)
    player.replay('old')
    expect(player.update([...history, message('fresh')], 'assistant')).toBe('fresh')
    expect(audio.play).not.toHaveBeenCalled()
    player.replay('fresh')
    expect(audio.src).toBe(base + 'fresh/speech')
  })
})
