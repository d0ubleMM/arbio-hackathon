export interface VoiceMessage {
  id: string
  from: 'assistant' | 'guest' | 'team'
  text: string
}

export type PlaybackStatus = 'idle' | 'playing' | 'blocked' | 'unavailable'
export type CaseHandler = 'assistant' | 'team'

export interface SpeechAudio {
  src: string
  readonly error: { code: number } | null
  play(): Promise<void>
  pause(): void
  load(): void
  removeAttribute(key: string): void
  canPlayType(mime: string): string
  addEventListener(event: 'ended' | 'error', listener: () => void): void
  removeEventListener(event: 'ended' | 'error', listener: () => void): void
}

// Two milliseconds of local silence unlock the same audio element during the tap on mobile Safari.
const activationAudio = 'data:audio/wav;base64,UklGRkQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YSAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=='

/** Case-local playback. Only the projected assistant message id is sent to the server. */
export class CasePlayback {
  private readonly seen = new Set<string>()
  private readonly pending: string[] = []
  private handler: CaseHandler = 'assistant'
  private latestReply?: string
  private automatic = false
  private busy = false
  private generation = 0
  private audio?: SpeechAudio
  private detach?: () => void

  constructor(
    token: string,
    caseId: string,
    private readonly status: (value: PlaybackStatus) => void,
    private readonly createAudio: () => SpeechAudio,
    private readonly caseApiBase = '/api/g/' + encodeURIComponent(token) + '/cases/' + encodeURIComponent(caseId),
  ) {}

  update(messages: readonly VoiceMessage[], handledBy: CaseHandler = 'assistant'): string | undefined {
    if (handledBy === 'team' && this.handler !== 'team') {
      this.stop()
      this.latestReply = undefined
    }
    this.handler = handledBy
    const lastKnown = messages.findLastIndex(message => this.seen.has(message.id))
    for (const [index, message] of messages.entries()) {
      if (this.seen.has(message.id)) continue
      if (handledBy === 'assistant' && message.from === 'assistant' && !message.text.trim()) continue
      this.seen.add(message.id)
      if (handledBy === 'team') continue
      if (index <= lastKnown) continue // Older history delivered with a refreshed snapshot.
      if (message.from === 'guest' && (this.busy || this.pending.length)) this.stop()
      if (message.from === 'assistant') {
        this.latestReply = message.id
        if (this.automatic) this.pending.push(message.id)
      }
    }
    this.advance()
    return this.latestReply
  }

  setAutomatic(enabled: boolean) {
    if (enabled && this.handler === 'team') return
    this.automatic = enabled
    if (!enabled) this.stop()
    else if (!this.busy) {
      const audio = this.audio ??= this.createAudio()
      audio.src = activationAudio
      void audio.play().catch(() => {}) // A blocked real reply will surface the manual playback button.
    }
  }

  replay(id: string) {
    if (this.handler === 'team' || this.latestReply !== id) return
    this.stop()
    this.pending.push(id)
    this.advance()
  }

  stop() {
    ++this.generation
    this.pending.length = 0
    this.busy = false
    this.detach?.()
    if (this.audio) {
      this.audio.pause()
      this.audio.removeAttribute('src')
      this.audio.load() // also cancels an in-flight streaming request
    }
    this.status('idle')
  }

  private advance() {
    if (this.busy || !this.pending.length) return
    const id = this.pending.shift()!
    this.busy = true
    this.status('playing')
    const audio = this.audio ??= this.createAudio()
    const url = this.caseApiBase + '/messages/' + encodeURIComponent(id) + '/speech'

    const play = (wav: boolean) => {
      this.detach?.()
      const request = ++this.generation
      const fail = (reason?: unknown) => {
        if (request !== this.generation) return
        if (reason instanceof Error && reason.name === 'NotAllowedError') {
          this.stop()
          this.status('blocked')
        } else if (!wav && (audio.error?.code === 3 || audio.error?.code === 4 ||
          (reason instanceof Error && reason.name === 'NotSupportedError'))) {
          play(true)
        } else {
          this.stop()
          this.status('unavailable')
        }
      }
      const ended = () => {
        if (request !== this.generation) return
        ++this.generation
        this.detach?.()
        this.busy = false
        this.status('idle')
        this.advance()
      }
      const failed = () => fail()
      audio.addEventListener('ended', ended)
      audio.addEventListener('error', failed)
      this.detach = () => {
        audio.removeEventListener('ended', ended)
        audio.removeEventListener('error', failed)
        this.detach = undefined
      }
      audio.src = wav ? url + '?format=wav' : url
      void audio.play().catch(fail)
    }
    play(!audio.canPlayType('audio/ogg; codecs="opus"'))
  }
}
