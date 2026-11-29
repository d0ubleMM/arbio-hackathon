export type InboxTab = 'questions' | 'cases' | 'issues' | 'tickets' | 'notices' | 'rules'
export type NavItemKind = 'question' | 'case' | 'issue' | 'ticket' | 'notice' | 'rule'
export type Team =
  | 'maintenance'
  | 'cleaning'
  | 'local_ops'
  | 'guest_comms'
  | 'guest_experience'
  | 'central_ops'
  | 'finance'
export type TeamFilter = Team | 'all'

export interface StaffUiContext {
  activeTab: InboxTab
  teamFilter?: TeamFilter
  focused?: { kind: NavItemKind; id: string }
  recentItemKeys?: string[]
  visibleIds?: Partial<Record<InboxTab, string[]>>
  pendingActionId?: string
  language: string
}

export interface DecisionTelemetry {
  model: string
  latencyMs: number
  outputTokens: 0
  intent: string
  intentProb: number
  intentMargin: number
  target: string
  targetProb: number
  targetMargin: number
  hasFreeformProb: number
  cascadedToModelFast: boolean
}

export type UiNavAction =
  | { type: 'focus_item'; itemKind: NavItemKind; id: string; key: string; history?: 'back' }
  | { type: 'switch_tab'; tab: InboxTab }
  | { type: 'filter_team'; team: TeamFilter }
  | { type: 'close_detail' }
  | { type: 'read_brief'; text: string; itemKind?: NavItemKind; id?: string }

export interface EffectPreview {
  actionLabel: string
  affectedCases: number
  amount?: { amountMinor: number; currency: 'EUR' }
  storeScope?: 'case' | 'unit' | 'building' | 'global'
  scopeLabel?: string
  storeAs?: 'fact' | 'precedent' | 'none'
  approvalTotal?: { amountMinor: number; currency: 'EUR' }
  draftText?: string
  note?: string
}

export interface DisambiguationCandidate {
  key: string
  kind: NavItemKind | 'intent'
  id: string
  label: string
  probability: number
  suggestedCommand: string
}

export type VoiceNavResponse =
  | { kind: 'ui_action'; transcript: string; action: UiNavAction; telemetry: DecisionTelemetry }
  | {
      kind: 'stage_confirmation'
      transcript: string
      pendingActionId: string
      expiresAt: string
      summary: string
      effectPreview: EffectPreview
      requiresTapOnly: boolean
      requiresSecondFactor: boolean
      telemetry: DecisionTelemetry
    }
  | {
      kind: 'committed'
      transcript: string
      pendingActionId: string
      summary: string
      committedEventTypes: string[]
      telemetry: DecisionTelemetry
    }
  | {
      kind: 'disambiguate'
      transcript: string
      prompt: string
      candidates: DisambiguationCandidate[]
      telemetry: DecisionTelemetry
    }
  | {
      kind: 'no_op'
      transcript: string
      reason: string
      message: string
      telemetry?: DecisionTelemetry
    }

export type ConfirmPendingResponse =
  | {
      ok: true
      pendingActionId: string
      status: 'committed' | 'cancelled'
      summary: string
      committedEventTypes: string[]
    }
  | {
      ok: false
      reason: string
      message: string
    }

function readConfirmResult(raw: string): ConfirmPendingResponse | undefined {
  try {
    const body = JSON.parse(raw)
    if (body?.ok === false && typeof body.reason === 'string' && typeof body.message === 'string') return body
    if (body?.ok === true && typeof body.pendingActionId === 'string' && typeof body.summary === 'string' &&
        (body.status === 'committed' || body.status === 'cancelled') &&
        Array.isArray(body.committedEventTypes) && body.committedEventTypes.every((item: unknown) => typeof item === 'string')) {
      return body
    }
  } catch {
    // Gateways and rate limits may reply without a navigator receipt.
  }
  return undefined
}

export interface PendingConfirmationView {
  pendingActionId: string
  expiresAt: string
  summary: string
  effectPreview: EffectPreview
  requiresTapOnly: boolean
  requiresSecondFactor: boolean
}

export type StaffVoiceStatus =
  | 'idle'
  | 'listening'
  | 'evaluating'
  | 'awaiting_confirm'
  | 'disambiguating'
  | 'committing'
  | 'error'

export interface StaffVoiceState {
  status: StaffVoiceStatus
  speaking: boolean
  transcript: string
  message: string
  pending?: PendingConfirmationView
  disambiguation?: { prompt: string; candidates: DisambiguationCandidate[] }
  telemetry?: DecisionTelemetry
}

export interface StaffVoiceCallbacks {
  onStateChange(state: StaffVoiceState): void
  onUiAction?(action: UiNavAction): void
  onMutated?(eventTypes: string[]): void
  onSessionLost?(status: 401 | 403): void
}

export interface BriefAudioPlayer {
  play(blob: Blob): Promise<void>
  stop(): void
}

export interface StaffVoiceClientOptions {
  baseUrl?: string
  fetch?: typeof fetch
  speakBriefs?: boolean
  createAudioPlayer?: () => BriefAudioPlayer
  now?: () => number
}

export class StaffVoiceNavClient {
  private state: StaffVoiceState = {
    status: 'idle',
    speaking: false,
    transcript: '',
    message: '',
  }
  private readonly baseUrl: string
  private readonly fetchFn: typeof fetch
  private readonly now: () => number
  private speakBriefs: boolean
  private disposed = false
  private commandAbort: AbortController | null = null
  private confirmAbort: AbortController | null = null
  private speechAbort: AbortController | null = null
  private player: BriefAudioPlayer | null = null
  private expireTimer: ReturnType<typeof setTimeout> | null = null
  private pendingDeadline: number | undefined

  constructor(
    private readonly callbacks: StaffVoiceCallbacks,
    private readonly options: StaffVoiceClientOptions = {},
  ) {
    this.baseUrl = (options.baseUrl ?? '').replace(/\/$/, '')
    this.fetchFn = options.fetch ?? ((input, init) => fetch(input, init))
    this.speakBriefs = options.speakBriefs ?? false
    this.now = options.now ?? (() => Date.now())
  }

  snapshot(): StaffVoiceState {
    return this.state
  }

  setSpeakBriefs(enabled: boolean): void {
    this.speakBriefs = enabled
    if (!enabled) this.stopSpeaking()
  }

  private emit(patch: Partial<StaffVoiceState>): void {
    if (this.disposed) return
    this.state = { ...this.state, ...patch }
    this.callbacks.onStateChange(this.state)
  }

  private clearExpiryTimer(): void {
    this.pendingDeadline = undefined
    if (this.expireTimer !== null) {
      clearTimeout(this.expireTimer)
      this.expireTimer = null
    }
  }

  private scheduleExpiry(expiresAt: string, serverDate: string | null): void {
    this.clearExpiryTimer()
    const serverNow = Date.parse(serverDate ?? '')
    const reference = Number.isFinite(serverNow) ? serverNow : this.now()
    const delay = Math.max(0, Date.parse(expiresAt) - reference)
    if (!Number.isFinite(delay)) return
    this.pendingDeadline = this.now() + delay
    this.expireTimer = setTimeout(() => {
      if (this.disposed) return
      if (this.state.pending?.expiresAt === expiresAt && !this.confirmAbort) {
        this.emit({
          status: 'idle',
          pending: undefined,
          disambiguation: undefined,
          message: 'Confirmation timed out.',
        })
      }
    }, delay)
  }

  /** Barge-in: immediately stops any spoken briefing and marks client as listening. */
  beginListening(): boolean {
    if (this.disposed || this.confirmAbort || this.commandAbort) return false
    this.stopSpeaking()
    this.emit({ status: 'listening', message: '' })
    return true
  }

  cancelListening(): void {
    this.emit({
      status: this.state.pending ? 'awaiting_confirm' : this.state.disambiguation ? 'disambiguating' : 'idle',
    })
  }

  stopSpeaking(): void {
    this.speechAbort?.abort()
    this.speechAbort = null
    this.player?.stop()
    this.player = null
    if (this.state.speaking) this.emit({ speaking: false })
  }

  private abortRequests(): void {
    this.commandAbort?.abort()
    this.commandAbort = null
    this.confirmAbort?.abort()
    this.confirmAbort = null
    this.stopSpeaking()
    this.clearExpiryTimer()
  }

  dispose(): void {
    this.disposed = true
    this.abortRequests()
  }

  async speakBrief(text: string, language: string): Promise<void> {
    if (this.disposed || !text.trim() || !this.options.createAudioPlayer) return
    this.stopSpeaking()
    const abort = new AbortController()
    this.speechAbort = abort
    this.emit({ speaking: true })
    try {
      const res = await this.fetchFn(`${this.baseUrl}/api/staff/voice-nav/brief-speech`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          'x-requested-with': 'backoffice',
        },
        body: JSON.stringify({ text, language, format: 'wav' }),
        signal: abort.signal,
      })
      if (this.disposed || abort.signal.aborted || this.speechAbort !== abort) {
        return
      }
      if (this.handleSessionLost(res) || !res.ok) return
      const blob = await res.blob()
      if (this.disposed || abort.signal.aborted || this.speechAbort !== abort) {
        return
      }
      const player = this.options.createAudioPlayer()
      this.player = player
      await player.play(blob)
    } catch {
      // Aborted or unavailable — stay silent cleanly.
    } finally {
      if (this.speechAbort === abort) {
        this.speechAbort = null
        this.player = null
        if (this.state.speaking) {
          this.emit({ speaking: false })
        }
      }
    }
  }

  private handleSessionLost(response: Response): boolean {
    if (response.status !== 401 && response.status !== 403) return false
    this.emit({
      status: 'idle',
      speaking: false,
      transcript: '',
      message: '',
      pending: undefined,
      disambiguation: undefined,
      telemetry: undefined,
    })
    if (response.status === 401) this.dispose()
    else this.abortRequests()
    this.callbacks.onSessionLost?.(response.status)
    return true
  }

  private enrichContext({ pendingActionId: _stale, ...uiContext }: StaffUiContext): StaffUiContext {
    const pending = this.state.pending
    return pending ? { ...uiContext, pendingActionId: pending.pendingActionId } : uiContext
  }

  async submitText(text: string, uiContext: StaffUiContext): Promise<VoiceNavResponse | undefined> {
    const trimmed = text.trim()
    if (!trimmed || this.disposed || this.confirmAbort) return undefined
    this.stopSpeaking()
    this.commandAbort?.abort()
    const abort = new AbortController()
    this.commandAbort = abort
    this.emit({ status: 'evaluating', transcript: '', disambiguation: undefined, message: '' })

    try {
      const res = await this.fetchFn(`${this.baseUrl}/api/staff/voice-nav/command`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          'x-requested-with': 'backoffice',
        },
        body: JSON.stringify({ text: trimmed, uiContext: this.enrichContext(uiContext) }),
        signal: abort.signal,
      })
      if (this.disposed || abort.signal.aborted || this.commandAbort !== abort || this.handleSessionLost(res)) return undefined
      if (!res.ok) {
        this.emit({
          status: 'error',
          message: res.status === 429 ? 'Rate limited. Try again shortly.' : `Command failed (${res.status}).`,
        })
        return undefined
      }
      const payload = (await res.json()) as VoiceNavResponse
      if (this.disposed || abort.signal.aborted || this.commandAbort !== abort) return undefined
      this.applyResolution(payload, uiContext.language, res.headers.get('date'))
      return payload
    } catch {
      if (!this.disposed && !abort.signal.aborted && this.commandAbort === abort) {
        this.emit({ status: 'error', message: 'Voice command request failed.' })
      }
      return undefined
    } finally {
      if (this.commandAbort === abort) {
        this.commandAbort = null
      }
    }
  }

  async submitAudio(audio: Blob, uiContext: StaffUiContext): Promise<VoiceNavResponse | undefined> {
    if (this.disposed || this.confirmAbort) return undefined
    if (audio.size === 0) {
      this.cancelListening()
      return undefined
    }
    this.stopSpeaking()
    this.commandAbort?.abort()
    const abort = new AbortController()
    this.commandAbort = abort
    this.emit({ status: 'evaluating', transcript: '', disambiguation: undefined, message: '' })

    const form = new FormData()
    form.append('audio', audio, 'command.wav')
    form.append('uiContext', JSON.stringify(this.enrichContext(uiContext)))

    try {
      const res = await this.fetchFn(`${this.baseUrl}/api/staff/voice-nav/command`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'x-requested-with': 'backoffice',
        },
        body: form,
        signal: abort.signal,
      })
      if (this.disposed || abort.signal.aborted || this.commandAbort !== abort || this.handleSessionLost(res)) return undefined
      if (!res.ok) {
        this.emit({
          status: 'error',
          message:
            res.status === 503
              ? 'Local speech recognition is unavailable. Type a command instead.'
              : `Voice command failed (${res.status}).`,
        })
        return undefined
      }
      const payload = (await res.json()) as VoiceNavResponse
      if (this.disposed || abort.signal.aborted || this.commandAbort !== abort) return undefined
      this.applyResolution(payload, uiContext.language, res.headers.get('date'))
      return payload
    } catch {
      if (!this.disposed && !abort.signal.aborted && this.commandAbort === abort) {
        this.emit({ status: 'error', message: 'Voice upload failed.' })
      }
      return undefined
    } finally {
      if (this.commandAbort === abort) {
        this.commandAbort = null
      }
    }
  }

  private invalidCommandResponse(): void {
    this.emit({
      status: this.state.pending ? 'awaiting_confirm' : 'error',
      disambiguation: undefined,
      message: 'Voice command returned an invalid response.',
    })
  }

  private applyResolution(res: VoiceNavResponse, language: string, serverDate: string | null): void {
    switch (res.kind) {
      case 'ui_action':
        this.emit({
          status: this.state.pending ? 'awaiting_confirm' : 'idle',
          transcript: res.transcript,
          telemetry: res.telemetry,
          disambiguation: undefined,
          message: res.action.type === 'read_brief' ? res.action.text : '',
        })
        this.callbacks.onUiAction?.(res.action)
        if (res.action.type === 'read_brief') {
          void this.speakBrief(res.action.text, language)
        }
        break

      case 'stage_confirmation':
        if (typeof res.pendingActionId !== 'string' || !res.pendingActionId ||
            !Number.isFinite(Date.parse(res.expiresAt)) ||
            typeof res.summary !== 'string' || !res.effectPreview ||
            typeof res.effectPreview.actionLabel !== 'string') {
          this.invalidCommandResponse()
          break
        }
        this.confirmAbort?.abort()
        this.confirmAbort = null
        this.scheduleExpiry(res.expiresAt, serverDate)
        this.emit({
          status: 'awaiting_confirm',
          transcript: res.transcript,
          telemetry: res.telemetry,
          disambiguation: undefined,
          message: res.summary,
          pending: {
            pendingActionId: res.pendingActionId,
            expiresAt: res.expiresAt,
            summary: res.summary,
            effectPreview: res.effectPreview,
            requiresTapOnly: res.requiresTapOnly,
            requiresSecondFactor: res.requiresSecondFactor,
          },
        })
        if (this.speakBriefs) {
          void this.speakBrief(res.summary, language)
        }
        break

      case 'committed':
        this.confirmAbort?.abort()
        this.confirmAbort = null
        this.clearExpiryTimer()
        this.emit({
          status: 'idle',
          transcript: res.transcript,
          telemetry: res.telemetry,
          pending: undefined,
          disambiguation: undefined,
          message: res.summary,
        })
        this.callbacks.onMutated?.(res.committedEventTypes)
        break

      case 'disambiguate':
        if (this.state.pending || !res.candidates || res.candidates.length === 0) {
          const fallbackMsg = language.toLowerCase().startsWith('de')
            ? 'Nicht eindeutig — bitte Befehl konkretisieren.'
            : 'Not sure — please rephrase your command.'
          this.emit({
            status: this.state.pending ? 'awaiting_confirm' : 'idle',
            transcript: res.transcript,
            telemetry: res.telemetry,
            disambiguation: undefined,
            message: res.prompt.trim() || fallbackMsg,
          })
        } else {
          this.emit({
            status: 'disambiguating',
            transcript: res.transcript,
            telemetry: res.telemetry,
            message: res.prompt,
            disambiguation: { prompt: res.prompt, candidates: res.candidates },
          })
        }
        break

      case 'no_op': {
        const clearPending = res.reason === 'cancelled' || res.reason === 'stale_pending'
        if (clearPending) {
          this.confirmAbort?.abort()
          this.confirmAbort = null
          this.clearExpiryTimer()
        }
        const nextPending = clearPending ? undefined : this.state.pending
        this.emit({
          status: nextPending ? 'awaiting_confirm' : 'idle',
          transcript: res.transcript,
          telemetry: res.telemetry ?? this.state.telemetry,
          pending: nextPending,
          disambiguation: undefined,
          message: res.message,
        })
        break
      }
      default:
        this.invalidCommandResponse()
    }
  }

  async confirmPending(secondFactorPasscode?: string): Promise<ConfirmPendingResponse | undefined> {
    const pending = this.state.pending
    if (!pending || this.confirmAbort || this.disposed) return undefined
    if (pending.requiresSecondFactor && !secondFactorPasscode) return undefined
    if ((this.pendingDeadline ?? Date.parse(pending.expiresAt)) <= this.now()) return undefined
    this.stopSpeaking()
    this.commandAbort?.abort()
    this.commandAbort = null
    const abort = new AbortController()
    this.confirmAbort = abort
    this.emit({ status: 'committing', disambiguation: undefined })
    try {
      const res = await this.fetchFn(`${this.baseUrl}/api/staff/voice-nav/confirm`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          'x-requested-with': 'backoffice',
        },
        body: JSON.stringify({
          pendingActionId: pending.pendingActionId,
          decision: 'confirm',
          ...(secondFactorPasscode ? { secondFactorPasscode } : {}),
        }),
        signal: abort.signal,
      })
      if (
        this.disposed ||
        abort.signal.aborted ||
        this.confirmAbort !== abort ||
        this.state.pending?.pendingActionId !== pending.pendingActionId
      ) {
        return undefined
      }
      if (this.handleSessionLost(res)) return undefined
      const rawText = await res.text()
      if (
        this.disposed ||
        abort.signal.aborted ||
        this.confirmAbort !== abort ||
        this.state.pending?.pendingActionId !== pending.pendingActionId
      ) {
        return undefined
      }
      const payload = readConfirmResult(rawText)
      if (!payload || (payload.ok && (!res.ok || payload.pendingActionId !== pending.pendingActionId))) {
        const retryAfter = res.headers.get('retry-after')
        const message =
          res.status === 429
            ? retryAfter
              ? `Rate limited. Try again in ${retryAfter}s.`
              : 'Rate limited. Try again shortly.'
            : `Confirmation failed (${res.status}).`
        this.emit({
          status: this.state.pending?.pendingActionId === pending.pendingActionId ? 'awaiting_confirm' : 'idle',
          message,
        })
        if (res.ok || res.status >= 500) this.callbacks.onMutated?.([])
        return undefined
      }
      if (payload.ok) {
        this.clearExpiryTimer()
        this.emit({
          status: 'idle',
          pending: undefined,
          message: payload.summary,
        })
        if (payload.status === 'committed') this.callbacks.onMutated?.(payload.committedEventTypes)
      } else {
        const keepPending =
          payload.reason === 'invalid_passcode' || payload.reason === 'second_factor_required'
        if (!keepPending) {
          this.clearExpiryTimer()
        }
        this.emit({
          status: keepPending ? 'awaiting_confirm' : 'idle',
          pending: keepPending ? pending : undefined,
          message: payload.message,
        })
        if (!keepPending) this.callbacks.onMutated?.([])
      }
      return payload
    } catch {
      if (
        !this.disposed &&
        !abort.signal.aborted &&
        this.confirmAbort === abort &&
        this.state.pending?.pendingActionId === pending.pendingActionId
      ) {
        this.emit({ status: 'awaiting_confirm', message: 'Could not reach server to confirm.' })
        this.callbacks.onMutated?.([])
      }
      return undefined
    } finally {
      if (this.confirmAbort === abort) {
        this.confirmAbort = null
        if (this.state.pending && (this.pendingDeadline ?? Date.parse(pending.expiresAt)) <= this.now()) {
          this.clearExpiryTimer()
          this.emit({ status: 'idle', pending: undefined, message: 'Confirmation timed out.' })
        }
      }
    }
  }

  async cancelPending(): Promise<void> {
    if (this.disposed || this.confirmAbort) return
    const pending = this.state.pending
    this.stopSpeaking()
    this.commandAbort?.abort()
    this.commandAbort = null
    this.clearExpiryTimer()
    if (!pending) {
      this.emit({ status: 'idle', disambiguation: undefined, message: '' })
      return
    }
    const abort = new AbortController()
    this.confirmAbort = abort
    this.emit({ status: 'committing', pending: undefined, disambiguation: undefined, message: '' })
    try {
      const response = await this.fetchFn(`${this.baseUrl}/api/staff/voice-nav/confirm`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          'x-requested-with': 'backoffice',
        },
        body: JSON.stringify({
          pendingActionId: pending.pendingActionId,
          decision: 'cancel',
        }),
        signal: abort.signal,
      })
      if (abort.signal.aborted || this.handleSessionLost(response)) return
      const result = readConfirmResult(await response.text())
      if (abort.signal.aborted) return
      if (response.ok && result?.ok && result.pendingActionId === pending.pendingActionId) {
        this.emit({ status: 'idle', message: result.summary })
        if (result.status === 'committed') this.callbacks.onMutated?.(result.committedEventTypes)
      } else {
        this.emit({ status: 'idle', message: result && !result.ok ? result.message : 'Confirmation dismissed.' })
        this.callbacks.onMutated?.([])
      }
    } catch {
      if (!abort.signal.aborted) {
        this.emit({ status: 'idle', message: 'Confirmation dismissed.' })
        this.callbacks.onMutated?.([])
      }
    } finally {
      if (this.confirmAbort === abort) this.confirmAbort = null
    }
  }

  async selectCandidate(candidate: DisambiguationCandidate, uiContext: StaffUiContext): Promise<void> {
    if (this.disposed || this.confirmAbort || this.state.pending) return
    if (candidate.kind !== 'intent') {
      this.emit({
        status: this.state.pending ? 'awaiting_confirm' : 'idle',
        disambiguation: undefined,
        message: '',
      })
      this.callbacks.onUiAction?.({
        type: 'focus_item',
        itemKind: candidate.kind,
        id: candidate.id,
        key: candidate.key,
      })
      return
    }
    await this.submitText(candidate.suggestedCommand, uiContext)
  }
}
