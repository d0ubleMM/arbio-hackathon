import { describe, expect, test, vi } from 'vitest'
import {
  StaffVoiceNavClient,
  type BriefAudioPlayer,
  type StaffUiContext,
  type StaffVoiceState,
  type UiNavAction,
} from '../../web/src/staff-voice-nav/client'

const ui: StaffUiContext = { activeTab: 'questions', language: 'en' }

describe('StaffVoiceNavClient', () => {
  test('applies ui_action, plays read_brief audio, and aborts playback immediately on barge-in', async () => {
    const actions: UiNavAction[] = []
    const states: StaffVoiceState[] = []
    let started = false
    let stopped = false
    const player: BriefAudioPlayer = {
      play: () => {
        started = true
        return new Promise<void>(() => {})
      },
      stop: () => {
        stopped = true
      },
    }

    const mockFetch = vi.fn<typeof fetch>(async (url) => {
      if (String(url).endsWith('/command')) {
        return new Response(
          JSON.stringify({
            kind: 'ui_action',
            transcript: 'Read brief',
            action: { type: 'read_brief', text: '3 guests waiting on hot water.' },
            telemetry: {
              model: 'gemini-decision-1',
              latencyMs: 112,
              outputTokens: 0,
              intent: 'read_brief',
              intentProb: 0.96,
              intentMargin: 0.91,
              target: 'current',
              targetProb: 0.94,
              targetMargin: 0.89,
              hasFreeformProb: 0.04,
              cascadedToModelFast: false,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(new Blob([Uint8Array.of(1, 2, 3)], { type: 'audio/wav' }), { status: 200 })
    })

    const client = new StaffVoiceNavClient(
      { onStateChange: (s) => states.push(s), onUiAction: (a) => actions.push(a) },
      { fetch: mockFetch, createAudioPlayer: () => player },
    )

    await client.submitText('Read brief', ui)
    expect(actions).toEqual([{ type: 'read_brief', text: '3 guests waiting on hot water.' }])
    await vi.waitFor(() => expect(started).toBe(true))
    expect(client.snapshot().speaking).toBe(true)

    // Barge-in when staff presses Push-to-Talk
    client.beginListening()
    expect(stopped).toBe(true)
    expect(client.snapshot().speaking).toBe(false)
    expect(client.snapshot().status).toBe('listening')
    client.dispose()
  })

  test('stages confirmation, sends passcode on confirmPending, and emits onMutated', async () => {
    const mutated: string[][] = []
    const mockFetch = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith('/command')) {
        return new Response(
          JSON.stringify({
            kind: 'stage_confirmation',
            transcript: 'Approve',
            pendingActionId: 'P1',
            expiresAt: new Date(Date.now() + 30_000).toISOString(),
            summary: 'Approve €180 refund',
            effectPreview: { actionLabel: 'Approve', affectedCases: 1, amount: { amountMinor: 18000, currency: 'EUR' } },
            requiresTapOnly: true,
            requiresSecondFactor: true,
            telemetry: {
              model: 'gemini-decision-1',
              latencyMs: 130,
              outputTokens: 0,
              intent: 'answer_question_approve',
              intentProb: 0.95,
              intentMargin: 0.88,
              target: 'q:Q1',
              targetProb: 0.94,
              targetMargin: 0.87,
              hasFreeformProb: 0.05,
              cascadedToModelFast: false,
            },
          }),
          { status: 200 },
        )
      }
      const body = JSON.parse(String(init?.body))
      if (body.secondFactorPasscode !== '654321') {
        return new Response(JSON.stringify({ ok: false, reason: 'invalid_passcode', message: 'Bad passcode' }), {
          status: 422,
        })
      }
      return new Response(
        JSON.stringify({
          ok: true,
          pendingActionId: 'P1',
          status: 'committed',
          summary: 'Approve €180 refund',
          committedEventTypes: ['question.answered'],
        }),
        { status: 200 },
      )
    })

    const client = new StaffVoiceNavClient(
      { onStateChange: () => {}, onMutated: (ev) => mutated.push(ev) },
      { fetch: mockFetch },
    )

    await client.submitText('Approve', ui)
    expect(client.snapshot().status).toBe('awaiting_confirm')
    expect(client.snapshot().pending?.requiresSecondFactor).toBe(true)

    // Wrong passcode keeps confirmation open
    await client.confirmPending('111111')
    expect(client.snapshot().status).toBe('awaiting_confirm')
    expect(client.snapshot().pending?.pendingActionId).toBe('P1')

    // Valid passcode commits and notifies inbox
    await client.confirmPending('654321')
    expect(client.snapshot().status).toBe('idle')
    expect(client.snapshot().pending).toBeUndefined()
    expect(mutated).toEqual([['question.answered']])
    client.dispose()
  })

  test('disambiguation chip focuses selected item immediately', async () => {
    const actions: UiNavAction[] = []
    const client = new StaffVoiceNavClient({ onStateChange: () => {}, onUiAction: (a) => actions.push(a) })
    await client.selectCandidate(
      { key: 'q:Q2', kind: 'question', id: 'Q2', label: 'Unit 2A refund', probability: 0.49, suggestedCommand: 'open Q2' },
      ui,
    )
    expect(actions).toEqual([{ type: 'focus_item', itemKind: 'question', id: 'Q2', key: 'q:Q2' }])
    client.dispose()
  })

  const sampleTelemetry = {
    model: 'gemini-decision-1',
    latencyMs: 90,
    outputTokens: 0 as const,
    intent: 'focus_item',
    intentProb: 0.95,
    intentMargin: 0.9,
    target: 'q:Q1',
    targetProb: 0.95,
    targetMargin: 0.9,
    hasFreeformProb: 0.04,
    cascadedToModelFast: false,
  }

  test('ignores stale out-of-order submitText and submitAudio responses and responses after dispose', async () => {
    const actions: UiNavAction[] = []
    let resolveReq1!: (res: Response) => void
    let resolveReq2!: (res: Response) => void
    let reqNum = 0
    const mockFetch = vi.fn<typeof fetch>(async () => {
      reqNum++
      if (reqNum === 1) return new Promise<Response>((r) => { resolveReq1 = r })
      return new Promise<Response>((r) => { resolveReq2 = r })
    })

    const client = new StaffVoiceNavClient(
      { onStateChange: () => {}, onUiAction: (a) => actions.push(a) },
      { fetch: mockFetch },
    )

    const p1 = client.submitText('Open Q1', ui)
    const p2 = client.submitAudio(new Blob([Uint8Array.of(1, 2, 3)], { type: 'audio/webm' }), ui)

    resolveReq2(
      new Response(
        JSON.stringify({
          kind: 'ui_action',
          transcript: 'Open Q2',
          action: { type: 'focus_item', itemKind: 'question', id: 'Q2', key: 'q:Q2' },
          telemetry: sampleTelemetry,
        }),
      ),
    )
    await p2

    // Stale req1 resolves late even though aborted
    resolveReq1(
      new Response(
        JSON.stringify({
          kind: 'ui_action',
          transcript: 'Open Q1',
          action: { type: 'focus_item', itemKind: 'question', id: 'Q1', key: 'q:Q1' },
          telemetry: sampleTelemetry,
        }),
      ),
    )
    await p1

    expect(actions).toEqual([{ type: 'focus_item', itemKind: 'question', id: 'Q2', key: 'q:Q2' }])
    expect(client.snapshot().transcript).toBe('Open Q2')

    // Response arriving after dispose() must not emit state changes or callbacks
    let resolveAfterDispose!: (res: Response) => void
    const stateAfterDispose: StaffVoiceState[] = []
    const client2 = new StaffVoiceNavClient(
      { onStateChange: (s) => stateAfterDispose.push(s), onUiAction: (a) => actions.push(a) },
      { fetch: () => new Promise<Response>((r) => { resolveAfterDispose = r }) },
    )
    const p3 = client2.submitText('Open Q3', ui)
    const countAtDispose = stateAfterDispose.length
    client2.dispose()
    resolveAfterDispose(
      new Response(
        JSON.stringify({
          kind: 'ui_action',
          transcript: 'Open Q3',
          action: { type: 'focus_item', itemKind: 'question', id: 'Q3', key: 'q:Q3' },
          telemetry: sampleTelemetry,
        }),
      ),
    )
    await p3
    expect(stateAfterDispose.length).toBe(countAtDispose)
    expect(actions).toHaveLength(1)
    client.dispose()
  })

  test('cancelPending and confirmPending abort in-flight /command requests', async () => {
    let resolveCmd!: (res: Response) => void
    let cmdAborted = false
    const client = new StaffVoiceNavClient(
      { onStateChange: () => {} },
      {
        fetch: async (_url, init) => {
          init?.signal?.addEventListener('abort', () => {
            cmdAborted = true
          })
          return new Promise<Response>((r) => {
            resolveCmd = r
          })
        },
      },
    )

    const cmdP = client.submitText('Approve Q1', ui)
    await client.cancelPending()
    expect(cmdAborted).toBe(true)

    resolveCmd(
      new Response(
        JSON.stringify({
          kind: 'stage_confirmation',
          transcript: 'Approve Q1',
          pendingActionId: 'P1',
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
          summary: 'Approve €40',
          effectPreview: { actionLabel: 'Approve', affectedCases: 1 },
          requiresTapOnly: false,
          requiresSecondFactor: false,
          telemetry: sampleTelemetry,
        }),
      ),
    )
    await cmdP
    expect(client.snapshot().status).toBe('idle')
    expect(client.snapshot().pending).toBeUndefined()
    client.dispose()
  })

  test('waits for a dispatched confirmation before allowing more commands or cancellation', async () => {
    let finishCommit!: (response: Response) => void
    const mutated: string[][] = []
    const fetchFn = vi.fn<typeof fetch>(async (url) => {
      if (String(url).endsWith('/command')) {
        return Response.json({
          kind: 'stage_confirmation', pendingActionId: 'P1', transcript: 'Approve',
          expiresAt: new Date(Date.now() + 30_000).toISOString(), summary: 'Approve',
          effectPreview: { actionLabel: 'Approve', affectedCases: 1 },
          requiresSecondFactor: false, requiresTapOnly: false, telemetry: sampleTelemetry,
        })
      }
      return new Promise<Response>((resolve) => { finishCommit = resolve })
    })
    const client = new StaffVoiceNavClient({ onStateChange: () => {}, onMutated: (events) => mutated.push(events) }, { fetch: fetchFn })

    await client.submitText('Approve', ui)
    const confirming = client.confirmPending()
    await client.confirmPending()
    await client.cancelPending()
    await client.submitText('Stage another approval', ui)
    await client.submitAudio(new Blob([Uint8Array.of(1)]), ui)
    expect(client.beginListening()).toBe(false)
    expect(fetchFn).toHaveBeenCalledTimes(2)
    expect(client.snapshot().pending?.pendingActionId).toBe('P1')
    expect(client.snapshot().status).toBe('committing')

    finishCommit(Response.json({ ok: true, pendingActionId: 'P1', status: 'committed', summary: 'Committed', committedEventTypes: ['question.answered'] }))
    await confirming
    expect(client.snapshot().pending).toBeUndefined()
    expect(mutated).toEqual([['question.answered']])
    client.dispose()
  })

  test('clears private state and disposes when a session is denied', async () => {
    const onSessionLost = vi.fn()
    const fetchFn = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({
        kind: 'stage_confirmation', pendingActionId: 'P1', transcript: 'Approve',
        expiresAt: new Date(Date.now() + 30_000).toISOString(), summary: 'Approve',
        effectPreview: { actionLabel: 'Approve', affectedCases: 1 },
        requiresSecondFactor: false, requiresTapOnly: false, telemetry: sampleTelemetry,
      }))
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
    const client = new StaffVoiceNavClient({ onStateChange: () => {}, onSessionLost }, { fetch: fetchFn })

    await client.submitText('Approve', ui)
    expect(client.snapshot().pending?.pendingActionId).toBe('P1')
    await client.confirmPending()
    expect(client.snapshot()).toEqual({ status: 'idle', speaking: false, transcript: '', message: '', pending: undefined, disambiguation: undefined, telemetry: undefined })
    expect(onSessionLost).toHaveBeenCalledExactlyOnceWith(401)
    await client.submitText('Try again', ui)
    expect(fetchFn).toHaveBeenCalledTimes(2)
    client.dispose()
  })

  test('does not play or forward any fallback text on an unavailable speech service', async () => {
    const createAudioPlayer = vi.fn()
    const client = new StaffVoiceNavClient({ onStateChange: () => {} }, {
      createAudioPlayer,
      fetch: async () => Response.json({ safeText: 'Do not forward' }, { status: 503 }),
    })
    await client.speakBrief('A staff-only brief', 'en')
    expect(createAudioPlayer).not.toHaveBeenCalled()
    expect(client.snapshot().speaking).toBe(false)
    client.dispose()
  })

  test('keeps confirmation expiry relative to the server when the browser clock is ahead', async () => {
    const serverNow = Date.UTC(2026, 10, 28, 15)
    const client = new StaffVoiceNavClient({ onStateChange: () => {} }, {
      now: () => serverNow + 300_000,
      fetch: vi.fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json({
          kind: 'stage_confirmation', pendingActionId: 'P1', transcript: 'Approve',
          expiresAt: new Date(serverNow + 30_000).toISOString(), summary: 'Approve',
          effectPreview: { actionLabel: 'Approve', affectedCases: 1 },
          requiresSecondFactor: false, requiresTapOnly: false, telemetry: sampleTelemetry,
        }, { headers: { date: new Date(serverNow).toUTCString() } }))
        .mockResolvedValueOnce(Response.json({
          ok: true, pendingActionId: 'P1', status: 'committed', summary: 'Committed', committedEventTypes: [],
        })),
    })
    await client.submitText('Approve', ui)
    await expect(client.confirmPending()).resolves.toMatchObject({ status: 'committed' })
    client.dispose()
  })

  test.each([null, JSON.stringify({ error: { code: 'rate_limited' } })])('retains confirmation when a 429 has no navigator receipt (%s)', async (body) => {
    const client = new StaffVoiceNavClient(
      { onStateChange: () => {} },
      {
        fetch: async (url) => {
          if (String(url).endsWith('/command')) {
            return new Response(
              JSON.stringify({
                kind: 'stage_confirmation',
                transcript: 'Approve',
                pendingActionId: 'P1',
                expiresAt: new Date(Date.now() + 30_000).toISOString(),
                summary: 'Approve €40',
                effectPreview: { actionLabel: 'Approve', affectedCases: 1 },
                requiresTapOnly: false,
                requiresSecondFactor: false,
                telemetry: sampleTelemetry,
              }),
            )
          }
          return new Response(body, { status: 429, headers: { 'retry-after': '5' } })
        },
      },
    )

    await client.submitText('Approve', ui)
    const res = await client.confirmPending()
    expect(res).toBeUndefined()
    expect(client.snapshot().status).toBe('awaiting_confirm')
    expect(client.snapshot().message).toContain('Rate limited')
    client.dispose()
  })

  test.each([
    { receipt: { ok: false, reason: 'not_found', message: 'The action is unavailable.' }, status: 404, events: [] },
    { receipt: { ok: true, status: 'committed', pendingActionId: 'P1', summary: 'Already saved.', committedEventTypes: ['case.taken_over'] }, status: 200, events: ['case.taken_over'] },
  ])('reconciles an ambiguous cancel receipt with the current view ($status)', async ({ receipt, status, events }) => {
    const onMutated = vi.fn()
    const client = new StaffVoiceNavClient({ onStateChange: () => {}, onMutated }, {
      fetch: vi.fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json({
          kind: 'stage_confirmation', pendingActionId: 'P1', transcript: 'Take over',
          expiresAt: new Date(Date.now() + 30_000).toISOString(), summary: 'Take over',
          effectPreview: { actionLabel: 'Take over', affectedCases: 1 },
          requiresSecondFactor: false, requiresTapOnly: false, telemetry: sampleTelemetry,
        }))
        .mockResolvedValueOnce(Response.json(receipt, { status })),
    })
    await client.submitText('Take over', ui)
    await client.cancelPending()
    expect(client.snapshot().pending).toBeUndefined()
    expect(onMutated).toHaveBeenCalledExactlyOnceWith(events)
    client.dispose()
  })

  test.each([
    { kind: 'unknown' },
    { kind: 'stage_confirmation', expiresAt: new Date(Date.now() + 30_000).toISOString(),
      summary: 'Approve', effectPreview: { actionLabel: 'Approve', affectedCases: 1 } },
  ])('fails closed on a missing or malformed command response (%j)', async (payload) => {
    const client = new StaffVoiceNavClient({ onStateChange: () => {} }, { fetch: async () => Response.json(payload) })
    await client.submitText('Approve', ui)
    expect(client.snapshot().status).toBe('error')
    expect(client.snapshot().pending).toBeUndefined()
    client.dispose()
  })

  test.each([200, 502, 0])('refreshes the active view if confirmation outcome is unknown (%s)', async (status) => {
    const onMutated = vi.fn()
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({
      kind: 'stage_confirmation', pendingActionId: 'P1', transcript: 'Take over',
      expiresAt: new Date(Date.now() + 30_000).toISOString(), summary: 'Take over',
      effectPreview: { actionLabel: 'Take over', affectedCases: 1 },
      requiresSecondFactor: false, requiresTapOnly: false, telemetry: sampleTelemetry,
    }))
    if (status === 0) fetch.mockRejectedValueOnce(new TypeError('Network unavailable'))
    else fetch.mockResolvedValueOnce(Response.json({ error: { code: 'unknown' } }, { status }))
    const client = new StaffVoiceNavClient({ onStateChange: () => {}, onMutated }, { fetch })

    await client.submitText('Take over', ui)
    await client.confirmPending()
    expect(client.snapshot().pending?.pendingActionId).toBe('P1')
    expect(onMutated).toHaveBeenCalledExactlyOnceWith([])
    client.dispose()
  })

  test('keeps status awaiting_confirm on no_op(unclear) and empty disambiguate when pending exists', async () => {
    let call = 0
    const client = new StaffVoiceNavClient(
      { onStateChange: () => {} },
      {
        fetch: async () => {
          call++
          if (call === 1) {
            return new Response(
              JSON.stringify({
                kind: 'stage_confirmation',
                transcript: 'Approve',
                pendingActionId: 'P1',
                expiresAt: new Date(Date.now() + 30_000).toISOString(),
                summary: 'Approve €40',
                effectPreview: { actionLabel: 'Approve', affectedCases: 1 },
                requiresTapOnly: false,
                requiresSecondFactor: false,
                telemetry: sampleTelemetry,
              }),
            )
          }
          if (call === 2) {
            return new Response(JSON.stringify({ kind: 'no_op', transcript: 'hmm', reason: 'unclear', message: 'Not sure.' }))
          }
          return new Response(
            JSON.stringify({
              kind: 'disambiguate',
              transcript: 'open',
              prompt: 'Which item did you mean?',
              candidates: [],
              telemetry: sampleTelemetry,
            }),
          )
        },
      },
    )

    await client.submitText('Approve', ui)
    await client.submitText('hmm', ui)
    expect(client.snapshot().pending?.pendingActionId).toBe('P1')
    expect(client.snapshot().status).toBe('awaiting_confirm')

    // Empty disambiguate must not get stuck in 'disambiguating' with zero chips
    await client.submitText('open', ui)
    expect(client.snapshot().status).toBe('awaiting_confirm')
    expect(client.snapshot().disambiguation).toBeUndefined()
    expect(client.snapshot().message).toBe('Which item did you mean?')
    client.dispose()
  })

  test('aborted speakBrief does not clobber speaking state of a newer speakBrief', async () => {
    let resolveSpeech1!: (r: Response) => void
    let speechCall = 0
    const player: BriefAudioPlayer = { play: () => new Promise<void>(() => {}), stop: () => {} }
    const client = new StaffVoiceNavClient(
      { onStateChange: () => {} },
      {
        createAudioPlayer: () => player,
        fetch: async () => {
          speechCall++
          if (speechCall === 1) return new Promise<Response>((r) => { resolveSpeech1 = r })
          return new Response(new Blob([Uint8Array.of(1, 2)], { type: 'audio/wav' }), { status: 200 })
        },
      },
    )

    const s1 = client.speakBrief('First brief', 'en')
    const s2 = client.speakBrief('Second brief', 'en')
    await vi.waitFor(() => expect(speechCall).toBe(2))
    await new Promise((r) => setTimeout(r, 10))
    expect(client.snapshot().speaking).toBe(true)

    resolveSpeech1(new Response(new Blob([Uint8Array.of(1)], { type: 'audio/wav' }), { status: 200 }))
    await s1
    expect(client.snapshot().speaking).toBe(true)
    client.dispose()
    void s2
  })
})
