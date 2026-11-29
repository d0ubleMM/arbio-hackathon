import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

// Lightweight stateful React hook runner so we can exercise useStaffVoiceNav in node without jsdom.
let hookCursor = 0
const stateSlots: unknown[] = []
const refSlots: Array<{ current: unknown }> = []
const callbackSlots: Array<{ deps?: unknown[]; fn: unknown }> = []
const effectSlots: Array<{ deps?: unknown[]; fn: () => void | (() => void); cleanup?: void | (() => void) }> = []
let pendingEffects: number[] = []
let onStateUpdate: (() => void) | null = null

function resetHookRunner() {
  hookCursor = 0
  stateSlots.length = 0
  refSlots.length = 0
  callbackSlots.length = 0
  effectSlots.length = 0
  pendingEffects = []
  onStateUpdate = null
}

function flushEffects() {
  const toRun = pendingEffects.splice(0)
  for (const idx of toRun) {
    const slot = effectSlots[idx]
    if (!slot) continue
    if (typeof slot.cleanup === 'function') slot.cleanup()
    slot.cleanup = slot.fn()
  }
}

function unmountHookRunner() {
  for (const slot of effectSlots) {
    if (slot && typeof slot.cleanup === 'function') {
      slot.cleanup()
      slot.cleanup = undefined
    }
  }
}

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next) return true
  if (prev.length !== next.length) return true
  return next.some((d, i) => !Object.is(d, prev[i]))
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const idx = hookCursor++
      if (!(idx in stateSlots)) {
        stateSlots[idx] = typeof initial === 'function' ? (initial as () => T)() : initial
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const value = typeof next === 'function' ? (next as (prev: T) => T)(stateSlots[idx] as T) : next
        if (!Object.is(stateSlots[idx], value)) {
          stateSlots[idx] = value
          onStateUpdate?.()
        }
      }
      return [stateSlots[idx] as T, setState] as const
    },
    useRef<T>(initial: T) {
      const idx = hookCursor++
      if (!(idx in refSlots)) {
        refSlots[idx] = { current: initial }
      }
      return refSlots[idx] as { current: T }
    },
    useCallback<T>(fn: T, deps: unknown[]) {
      const idx = hookCursor++
      const prev = callbackSlots[idx]
      if (!prev || depsChanged(prev.deps, deps)) {
        callbackSlots[idx] = { deps, fn }
      }
      return callbackSlots[idx].fn as T
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const idx = hookCursor++
      const prev = effectSlots[idx]
      if (!prev || depsChanged(prev.deps, deps)) {
        effectSlots[idx] = { deps, fn, cleanup: prev?.cleanup }
        pendingEffects.push(idx)
      }
    },
  }
})

import type {
  DisambiguationCandidate,
  StaffUiContext,
  StaffVoiceState,
  UiNavAction,
  VoiceNavResponse,
  ConfirmPendingResponse,
} from '../../web/src/staff-voice-nav/client'

interface UseStaffVoiceNavOptions {
  uiContext: StaffUiContext
  baseUrl?: string
  speakBriefs?: boolean
  localSttAvailable: boolean
  onUiAction?: (action: UiNavAction) => void
  onMutated?: (eventTypes: string[]) => void
}

interface UseStaffVoiceNavResult {
  state: StaffVoiceState
  startRecording: (input: 'key' | 'pointer') => Promise<void>
  stopRecording: (input: 'key' | 'pointer') => void
  cancelCapture: (input?: 'key' | 'pointer') => void
  submitText: (text: string) => Promise<VoiceNavResponse | undefined>
  confirmPending: (passcode?: string) => Promise<ConfirmPendingResponse | undefined>
  cancelPending: () => Promise<void>
  selectCandidate: (candidate: DisambiguationCandidate) => Promise<void>
  stopSpeaking: () => void
}

// Dynamic path avoids pulling DOM-dependent web/ files into the Node-only root tsconfig.
const hookModulePath: string = '../../web/src/staff-voice-nav/useStaffVoiceNav'
const { useStaffVoiceNav } = (await import(hookModulePath)) as {
  useStaffVoiceNav: (options: UseStaffVoiceNavOptions) => UseStaffVoiceNavResult
}

type Listener = (event: unknown) => void

function createFakeWindow() {
  const listeners = new Map<string, Set<Listener>>()
  const win = {
    addEventListener(type: string, fn: Listener) {
      let set = listeners.get(type)
      if (!set) {
        set = new Set()
        listeners.set(type, set)
      }
      set.add(fn)
    },
    removeEventListener(type: string, fn: Listener) {
      listeners.get(type)?.delete(fn)
    },
    dispatch(type: string, event: Record<string, unknown> = {}) {
      for (const fn of [...(listeners.get(type) ?? [])]) {
        fn(event)
      }
    },
    listenerCount(type: string) {
      return listeners.get(type)?.size ?? 0
    },
  }
  return win
}

interface FakeTrack {
  stop: ReturnType<typeof vi.fn>
}

interface FakeStream {
  tracks: FakeTrack[]
  getTracks: () => FakeTrack[]
}

function createFakeStream(): FakeStream {
  const tracks: FakeTrack[] = [{ stop: vi.fn() }]
  return {
    tracks,
    getTracks: () => tracks,
  }
}

class FakeMediaRecorder {
  static instances: FakeMediaRecorder[] = []
  static isTypeSupported = () => true
  static autoFinishStop = true

  readonly stream: FakeStream
  readonly mimeType: string
  state: 'inactive' | 'recording' = 'inactive'
  ondataavailable: ((event: { data: Blob }) => void) | null = null
  onstop: (() => void) | null = null
  startSpy = vi.fn()
  stopSpy = vi.fn()

  constructor(stream: FakeStream, opts?: { mimeType?: string }) {
    this.stream = stream
    this.mimeType = opts?.mimeType ?? 'audio/webm'
    FakeMediaRecorder.instances.push(this)
  }

  start() {
    this.state = 'recording'
    this.startSpy()
  }

  stop() {
    this.stopSpy()
    this.state = 'inactive'
    if (FakeMediaRecorder.autoFinishStop) {
      this.finishStop()
    }
  }

  finishStop(chunkBytes: number[] = [1, 2, 3]) {
    if (chunkBytes.length > 0) {
      this.ondataavailable?.({ data: new Blob([Uint8Array.from(chunkBytes)], { type: this.mimeType }) })
    }
    this.onstop?.()
  }
}

function renderHook(initialOptions: UseStaffVoiceNavOptions) {
  let opts = initialOptions
  let current!: ReturnType<typeof useStaffVoiceNav>

  const render = (nextOpts?: UseStaffVoiceNavOptions) => {
    if (nextOpts) opts = nextOpts
    hookCursor = 0
    current = useStaffVoiceNav(opts)
    flushEffects()
    return current
  }

  onStateUpdate = () => {
    hookCursor = 0
    current = useStaffVoiceNav(opts)
    flushEffects()
  }

  render()

  return {
    get current() {
      return current
    },
    rerender(nextOpts: UseStaffVoiceNavOptions) {
      return render(nextOpts)
    },
    unmount() {
      onStateUpdate = null
      unmountHookRunner()
    },
  }
}

describe('useStaffVoiceNav review — Correctness 8 (push-to-talk & getUserMedia races + unmount cleanup)', () => {
  const origWindow = (globalThis as Record<string, unknown>).window
  const origNavigator = globalThis.navigator
  const origMediaRecorder = (globalThis as Record<string, unknown>).MediaRecorder
  const origFetch = globalThis.fetch

  let fakeWindow: ReturnType<typeof createFakeWindow>
  let fetchSpy: ReturnType<typeof vi.fn<typeof fetch>>

  beforeEach(() => {
    resetHookRunner()
    FakeMediaRecorder.instances = []
    FakeMediaRecorder.autoFinishStop = true
    fakeWindow = createFakeWindow()
    fetchSpy = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ kind: 'no_op', transcript: 'ok', reason: 'cancelled', message: 'ok' }), {
        status: 200,
      }),
    )

    ;(globalThis as unknown as { window: unknown }).window = fakeWindow
    vi.stubGlobal('document', createFakeWindow())
    ;(globalThis as Record<string, unknown>).MediaRecorder = FakeMediaRecorder
    globalThis.fetch = fetchSpy
  })

  afterEach(() => {
    unmountHookRunner()
    resetHookRunner()
    vi.unstubAllGlobals()
    ;(globalThis as unknown as { window: unknown }).window = origWindow
    Object.defineProperty(globalThis, 'navigator', { value: origNavigator, configurable: true, writable: true })
    ;(globalThis as Record<string, unknown>).MediaRecorder = origMediaRecorder
    globalThis.fetch = origFetch
  })

  function setGetUserMedia(fn: ReturnType<typeof vi.fn>) {
    Object.defineProperty(globalThis, 'navigator', {
      value: { mediaDevices: { getUserMedia: fn } },
      configurable: true,
      writable: true,
    })
  }

  test('early release while getUserMedia is pending cancels listening and stops tracks when stream resolves', async () => {
    let resolveStream!: (stream: FakeStream) => void
    const getUserMedia = vi.fn(() => new Promise<FakeStream>((r) => { resolveStream = r }))
    setGetUserMedia(getUserMedia)

    const hook = renderHook({
      uiContext: { activeTab: 'questions', language: 'en' },
      localSttAvailable: true,
    })

    const startP = hook.current.startRecording('key')
    expect(hook.current.state.status).toBe('listening')

    // Release via Space keyup BEFORE getUserMedia resolves
    let preventDefaultCalled = false
    fakeWindow.dispatch('keyup', {
      code: 'Space',
      preventDefault: () => { preventDefaultCalled = true },
    })
    expect(preventDefaultCalled).toBe(true)
    expect(hook.current.state.status).toBe('idle')

    const stream = createFakeStream()
    resolveStream(stream)
    await startP

    expect(stream.tracks[0].stop).toHaveBeenCalledTimes(1)
    expect(FakeMediaRecorder.instances).toHaveLength(0)
    expect(hook.current.state.status).toBe('idle')
    expect(fetchSpy).not.toHaveBeenCalled()
    hook.unmount()
  })

  test('repeated startRecording while getUserMedia is pending does not open a second MediaStream', async () => {
    let resolveStream!: (stream: FakeStream) => void
    const getUserMedia = vi.fn(() => new Promise<FakeStream>((r) => { resolveStream = r }))
    setGetUserMedia(getUserMedia)

    const hook = renderHook({
      uiContext: { activeTab: 'questions', language: 'en' },
      localSttAvailable: true,
    })

    const p1 = hook.current.startRecording('key')
    const p2 = hook.current.startRecording('key')

    expect(getUserMedia).toHaveBeenCalledTimes(1)

    const stream = createFakeStream()
    resolveStream(stream)
    await Promise.all([p1, p2])

    expect(FakeMediaRecorder.instances).toHaveLength(1)
    hook.unmount()
  })

  test('unmount stops active MediaRecorder, releases stream tracks, and does not submit audio', async () => {
    const stream = createFakeStream()
    setGetUserMedia(vi.fn(async () => stream))

    const hook = renderHook({
      uiContext: { activeTab: 'questions', language: 'en' },
      localSttAvailable: true,
    })

    await hook.current.startRecording('key')
    expect(FakeMediaRecorder.instances).toHaveLength(1)
    const recorder = FakeMediaRecorder.instances[0]
    expect(recorder.startSpy).toHaveBeenCalledTimes(1)

    hook.unmount()

    expect(recorder.stopSpy).toHaveBeenCalledTimes(1)
    expect(stream.tracks[0].stop).toHaveBeenCalledTimes(1)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  test('unmount while getUserMedia is pending stops tracks on late resolution without starting recorder', async () => {
    let resolveStream!: (stream: FakeStream) => void
    setGetUserMedia(vi.fn(() => new Promise<FakeStream>((r) => { resolveStream = r })))

    const hook = renderHook({
      uiContext: { activeTab: 'questions', language: 'en' },
      localSttAvailable: true,
    })

    const startP = hook.current.startRecording('key')
    hook.unmount()

    const stream = createFakeStream()
    resolveStream(stream)
    await startP

    expect(stream.tracks[0].stop).toHaveBeenCalledTimes(1)
    expect(FakeMediaRecorder.instances).toHaveLength(0)
  })

  test('does not access browser speech when local recognition is unavailable', async () => {
    const getUserMedia = vi.fn()
    setGetUserMedia(getUserMedia)
    for (const api of ['SpeechRecognition', 'webkitSpeechRecognition', 'speechSynthesis']) {
      Object.defineProperty(fakeWindow, api, { get() { throw new Error(`Unexpected access to ${api}`) } })
    }
    const hook = renderHook({ uiContext: { activeTab: 'questions', language: 'en' }, localSttAvailable: false })

    await hook.current.startRecording('key')

    expect(getUserMedia).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(hook.current.state.status).toBe('idle')
    hook.unmount()
  })

  test('stop-then-restart race does not start a second capture while stopping or clobber a newer recording', async () => {
    FakeMediaRecorder.autoFinishStop = false
    const stream1 = createFakeStream()
    const stream2 = createFakeStream()
    const getUserMedia = vi.fn()
      .mockResolvedValueOnce(stream1)
      .mockResolvedValueOnce(stream2)
    setGetUserMedia(getUserMedia)

    const hook = renderHook({
      uiContext: { activeTab: 'questions', language: 'en' },
      localSttAvailable: true,
    })

    await hook.current.startRecording('key')
    const rec1 = FakeMediaRecorder.instances[0]

    // Begin stopping recording 1 (onstop has not fired yet)
    hook.current.stopRecording('key')

    // Attempt to start a second recording while recording 1 is still stopping
    await hook.current.startRecording('key')
    expect(getUserMedia).toHaveBeenCalledTimes(1)

    // Now finish stopping recording 1
    rec1.finishStop([1, 2, 3])
    await vi.waitFor(() => expect(hook.current.state.status).toBe('idle'))

    // After stop settles, starting recording 2 succeeds cleanly
    await hook.current.startRecording('key')
    expect(getUserMedia).toHaveBeenCalledTimes(2)
    expect(hook.current.state.status).toBe('listening')
    hook.unmount()
  })

  test('window blur while holding Space stops active recording so mic does not stay open', async () => {
    const stream = createFakeStream()
    setGetUserMedia(vi.fn(async () => stream))

    const hook = renderHook({
      uiContext: { activeTab: 'questions', language: 'en' },
      localSttAvailable: true,
    })

    await hook.current.startRecording('key')
    const recorder = FakeMediaRecorder.instances[0]
    expect(hook.current.state.status).toBe('listening')

    fakeWindow.dispatch('blur')

    expect(recorder.stopSpy).toHaveBeenCalledTimes(1)
    expect(stream.tracks[0].stop).toHaveBeenCalledTimes(1)
    expect(hook.current.state.status).toBe('idle')
    hook.unmount()
  })
})

class FakeElement {
  readonly tagName: string
  readonly role?: string
  readonly isContentEditable: boolean
  readonly parent: FakeElement | null

  constructor(
    tagName: string,
    opts?: { role?: string; isContentEditable?: boolean; parent?: FakeElement | null },
  ) {
    this.tagName = tagName.toUpperCase()
    this.role = opts?.role
    this.isContentEditable = Boolean(opts?.isContentEditable)
    this.parent = opts?.parent ?? null
  }

  private matchesSimple(sel: string): boolean {
    const trimmed = sel.trim()
    if (trimmed === '[role]') return this.role !== undefined
    if (trimmed.startsWith('[role="') && trimmed.endsWith('"]')) {
      return this.role === trimmed.slice(7, -2)
    }
    if (trimmed === '[contenteditable="true"]' || trimmed === '[contenteditable=""]') {
      return this.isContentEditable
    }
    return this.tagName === trimmed.toUpperCase()
  }

  closest(selector: string): FakeElement | null {
    const parts = selector.split(',')
    let cur: FakeElement | null = this
    while (cur) {
      if (parts.some((p) => cur!.matchesSimple(p))) return cur
      cur = cur.parent
    }
    return null
  }
}

describe('useStaffVoiceNav review — Correctness 10 (global keydown shortcuts on buttons, repeat Enter, Escape in input)', () => {
  const origWindow = (globalThis as Record<string, unknown>).window
  const origNavigator = globalThis.navigator
  const origMediaRecorder = (globalThis as Record<string, unknown>).MediaRecorder
  const origFetch = globalThis.fetch
  const origHTMLElement = (globalThis as Record<string, unknown>).HTMLElement
  const origElement = (globalThis as Record<string, unknown>).Element

  let fakeWindow: ReturnType<typeof createFakeWindow>
  let confirmCalls: number
  let cancelCalls: number
  let getUserMediaSpy: ReturnType<typeof vi.fn>

  beforeEach(() => {
    resetHookRunner()
    FakeMediaRecorder.instances = []
    fakeWindow = createFakeWindow()
    confirmCalls = 0
    cancelCalls = 0
    getUserMediaSpy = vi.fn(async () => createFakeStream())

    ;(globalThis as Record<string, unknown>).Element = FakeElement
    ;(globalThis as Record<string, unknown>).HTMLElement = FakeElement
    ;(globalThis as unknown as { window: unknown }).window = fakeWindow
    vi.stubGlobal('document', createFakeWindow())
    ;(globalThis as Record<string, unknown>).MediaRecorder = FakeMediaRecorder
    Object.defineProperty(globalThis, 'navigator', {
      value: { mediaDevices: { getUserMedia: getUserMediaSpy } },
      configurable: true,
      writable: true,
    })

    globalThis.fetch = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith('/command')) {
        return new Response(
          JSON.stringify({
            kind: 'stage_confirmation',
            transcript: 'Approve',
            pendingActionId: 'P-1',
            expiresAt: new Date(Date.now() + 30_000).toISOString(),
            summary: 'Approve €40',
            effectPreview: { actionLabel: 'Approve', affectedCases: 1 },
            requiresTapOnly: false,
            requiresSecondFactor: false,
            telemetry: {
              model: 'gemini-decision-1',
              latencyMs: 50,
              outputTokens: 0,
              intent: 'answer_question_approve',
              intentProb: 0.95,
              intentMargin: 0.9,
              target: 'q:Q1',
              targetProb: 0.95,
              targetMargin: 0.9,
              hasFreeformProb: 0.02,
              cascadedToModelFast: false,
            },
          }),
        )
      }
      const body = JSON.parse(String(init?.body))
      if (body.decision === 'cancel') {
        cancelCalls++
        return new Response(
          JSON.stringify({ ok: true, pendingActionId: 'P-1', status: 'cancelled', summary: 'Cancelled', committedEventTypes: [] }),
        )
      }
      confirmCalls++
      return new Response(
        JSON.stringify({
          ok: true,
          pendingActionId: 'P-1',
          status: 'committed',
          summary: 'Approved €40',
          committedEventTypes: ['question.answered'],
        }),
      )
    })
  })

  afterEach(() => {
    unmountHookRunner()
    resetHookRunner()
    vi.unstubAllGlobals()
    ;(globalThis as unknown as { window: unknown }).window = origWindow
    Object.defineProperty(globalThis, 'navigator', { value: origNavigator, configurable: true, writable: true })
    ;(globalThis as Record<string, unknown>).MediaRecorder = origMediaRecorder
    globalThis.fetch = origFetch
    ;(globalThis as Record<string, unknown>).HTMLElement = origHTMLElement
    ;(globalThis as Record<string, unknown>).Element = origElement
  })

  test('pressing Enter on a focused button (e.g. Cancel) or its child does NOT commit pending mutation', async () => {
    const hook = renderHook({
      uiContext: { activeTab: 'questions', language: 'en' },
      localSttAvailable: true,
    })

    await hook.current.submitText('Approve')
    expect(hook.current.state.status).toBe('awaiting_confirm')

    const cancelBtn = new FakeElement('button')
    const btnSpan = new FakeElement('span', { parent: cancelBtn })
    const tabEl = new FakeElement('div', { role: 'tab' })
    const linkEl = new FakeElement('a')

    for (const target of [cancelBtn, btnSpan, tabEl, linkEl]) {
      const preventDefault = vi.fn()
      fakeWindow.dispatch('keydown', { key: 'Enter', code: 'Enter', repeat: false, target, preventDefault })
      expect(preventDefault).not.toHaveBeenCalled()
    }

    expect(confirmCalls).toBe(0)
    expect(hook.current.state.status).toBe('awaiting_confirm')
    hook.unmount()
  })

  test('pressing Space on a focused button or interactive control does NOT start recording', async () => {
    const hook = renderHook({
      uiContext: { activeTab: 'questions', language: 'en' },
      localSttAvailable: true,
    })

    const btn = new FakeElement('button')
    const roleBtn = new FakeElement('div', { role: 'button' })
    const nested = new FakeElement('span', { parent: btn })

    for (const target of [btn, roleBtn, nested]) {
      const preventDefault = vi.fn()
      fakeWindow.dispatch('keydown', { key: ' ', code: 'Space', repeat: false, target, preventDefault })
      expect(preventDefault).not.toHaveBeenCalled()
    }

    expect(getUserMediaSpy).not.toHaveBeenCalled()
    expect(hook.current.state.status).toBe('idle')
    hook.unmount()
  })

  test('Enter on the body does not confirm, including repeated keypresses', async () => {
    const hook = renderHook({
      uiContext: { activeTab: 'questions', language: 'en' },
      localSttAvailable: true,
    })

    await hook.current.submitText('Approve')
    expect(hook.current.state.status).toBe('awaiting_confirm')

    const body = new FakeElement('body')
    const repeatPrevent = vi.fn()
    fakeWindow.dispatch('keydown', { key: 'Enter', code: 'Enter', repeat: true, target: body, preventDefault: repeatPrevent })
    expect(repeatPrevent).not.toHaveBeenCalled()
    expect(confirmCalls).toBe(0)

    const freshPrevent = vi.fn()
    fakeWindow.dispatch('keydown', { key: 'Enter', code: 'Enter', repeat: false, target: body, preventDefault: freshPrevent })
    expect(freshPrevent).not.toHaveBeenCalled()
    expect(confirmCalls).toBe(0)
    expect(hook.current.state.status).toBe('awaiting_confirm')
    hook.unmount()
  })

  test('pressing Escape inside a focused 2FA passcode input cancels pending confirmation', async () => {
    const hook = renderHook({
      uiContext: { activeTab: 'questions', language: 'en' },
      localSttAvailable: true,
    })

    await hook.current.submitText('Approve')
    expect(hook.current.state.status).toBe('awaiting_confirm')

    const passcodeInput = new FakeElement('input')
    fakeWindow.dispatch('keydown', { key: 'Escape', code: 'Escape', repeat: false, target: passcodeInput, preventDefault: vi.fn() })

    await vi.waitFor(() => expect(hook.current.state.status).toBe('idle'))
    expect(cancelCalls).toBe(1)
    expect(hook.current.state.pending).toBeUndefined()
    hook.unmount()
  })
})
