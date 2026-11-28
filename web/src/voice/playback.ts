export interface VoiceMessage {
  id: string
  from: 'assistant' | 'guest' | 'team'
  text: string
}

export type PlaybackStatus = 'idle' | 'playing' | 'blocked' | 'unavailable'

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
  private readonly seen = new Map<string, VoiceMessage['from']>()
  private readonly pending: string[] = []
  private automatic = false
  private busy = false
  private generation = 0
  private audio?: SpeechAudio
  private detach?: () => void

  constructor(
    private readonly token: string,
    private readonly caseId: string,
    private readonly status: (value: PlaybackStatus) => void,
    private readonly createAudio: () => SpeechAudio,
  ) {}

  update(messages: readonly VoiceMessage[]) {
    const lastKnown = messages.findLastIndex(message => this.seen.has(message.id))
    for (const [index, message] of messages.entries()) {
      if (this.seen.has(message.id)) continue
      if (message.from === 'assistant' && !message.text.trim()) continue
      this.seen.set(message.id, message.from)
      if (index <= lastKnown) continue // Older history delivered with a refreshed snapshot.
      if (message.from === 'guest' && (this.busy || this.pending.length)) this.stop()
      if (message.from === 'assistant' && this.automatic) this.pending.push(message.id)
    }
    this.advance()
  }

  setAutomatic(enabled: boolean) {
    this.automatic = enabled
    if (!enabled) this.stop()
    else if (!this.busy) {
      const audio = this.audio ??= this.createAudio()
      audio.src = activationAudio
      void audio.play().catch(() => {}) // A blocked real reply will surface the manual playback button.
    }
  }

  replay(id: string) {
    if (this.seen.get(id) !== 'assistant') return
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
    const path = [this.token, this.caseId, id].map(encodeURIComponent)
    const url = `/api/g/${path[0]}/cases/${path[1]}/messages/${path[2]}/speech`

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
