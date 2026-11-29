import { describe, expect, test, vi } from 'vitest'
import {
  StaffVoiceNavClient,
  type BriefAudioPlayer,
  type StaffUiContext,
} from '../../web/src/staff-voice-nav/client'

const ui: StaffUiContext = { activeTab: 'questions', language: 'en' }

const sampleTelemetry = {
  model: 'gemini-decision-1',
  latencyMs: 85,
  outputTokens: 0 as const,
  intent: 'answer_question_approve',
  intentProb: 0.95,
  intentMargin: 0.9,
  target: 'q:Q1',
  targetProb: 0.95,
  targetMargin: 0.9,
  hasFreeformProb: 0.04,
  cascadedToModelFast: false,
}

describe('StaffVoiceNavClient review — Correctness 9 edge cases', () => {
  test('confirmPending aborts an in-flight /command request so stale command cannot clobber committed state', async () => {
    let cmdCall = 0
    let secondCmdAborted = false
    let resolveSecondCmd!: (r: Response) => void
    const mutated: string[][] = []

    const client = new StaffVoiceNavClient(
      { onStateChange: () => {}, onMutated: (ev) => mutated.push(ev) },
      {
        fetch: async (url, init) => {
          if (String(url).endsWith('/command')) {
            cmdCall++
            if (cmdCall === 1) {
              return new Response(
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
              )
            }
            init?.signal?.addEventListener('abort', () => {
              secondCmdAborted = true
            })
            return new Promise<Response>((r) => {
              resolveSecondCmd = r
            })
          }
          return new Response(
            JSON.stringify({
              ok: true,
              pendingActionId: 'P1',
              status: 'committed',
              summary: 'Approved €40',
              committedEventTypes: ['question.answered'],
            }),
          )
        },
      },
    )

    await client.submitText('Approve Q1', ui)
    const inflightCmd = client.submitText('Open Q2', ui)

    await client.confirmPending()
    expect(secondCmdAborted).toBe(true)
    expect(mutated).toEqual([['question.answered']])
    expect(client.snapshot().status).toBe('idle')
    expect(client.snapshot().pending).toBeUndefined()

    // Late resolution of the aborted /command must be ignored
    resolveSecondCmd(
      new Response(
        JSON.stringify({
          kind: 'stage_confirmation',
          transcript: 'Open Q2',
          pendingActionId: 'P2',
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
          summary: 'Should be ignored',
          effectPreview: { actionLabel: 'Approve', affectedCases: 1 },
          requiresTapOnly: false,
          requiresSecondFactor: false,
          telemetry: sampleTelemetry,
        }),
      ),
    )
    await inflightCmd
    expect(client.snapshot().pending).toBeUndefined()
    expect(client.snapshot().message).toBe('Approved €40')
    client.dispose()
  })

  test('confirmPending handles empty-body HTTP 401 without throwing or misreporting network error', async () => {
    const onSessionLost = vi.fn()
    const client = new StaffVoiceNavClient(
      { onStateChange: () => {}, onSessionLost },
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
          return new Response(null, { status: 401 })
        },
      },
    )

    await client.submitText('Approve', ui)
    const res = await client.confirmPending()
    expect(res).toBeUndefined()
    expect(client.snapshot().status).toBe('idle')
    expect(client.snapshot().pending).toBeUndefined()
    expect(client.snapshot().transcript).toBe('')
    expect(onSessionLost).toHaveBeenCalledOnce()
    client.dispose()
  })

  test('late confirmPending network error after expiry does not resurrect awaiting_confirm', async () => {
    vi.useFakeTimers()
    try {
      let rejectConfirm!: (err: Error) => void
      const now = 1_700_000_000_000
      vi.setSystemTime(now)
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
                  expiresAt: new Date(now + 1000).toISOString(),
                  summary: 'Approve €40',
                  effectPreview: { actionLabel: 'Approve', affectedCases: 1 },
                  requiresTapOnly: false,
                  requiresSecondFactor: false,
                  telemetry: sampleTelemetry,
                }),
              )
            }
            return new Promise<Response>((_r, reject) => {
              rejectConfirm = reject
            })
          },
        },
      )

      await client.submitText('Approve', ui)
      const confirmP = client.confirmPending()
      vi.advanceTimersByTime(1000)
      expect(client.snapshot().status).toBe('committing')
      expect(client.snapshot().pending?.pendingActionId).toBe('P1')

      rejectConfirm(new Error('network down'))
      await confirmP
      expect(client.snapshot().status).toBe('idle')
      expect(client.snapshot().pending).toBeUndefined()
      client.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  test('aborted speakBrief returning 503 does not clobber speaking state of a newer speakBrief', async () => {
    let resolveSpeech1!: (r: Response) => void
    let call = 0
    const player: BriefAudioPlayer = { play: vi.fn(() => new Promise<void>(() => {})), stop: vi.fn() }
    const client = new StaffVoiceNavClient(
      { onStateChange: () => {} },
      {
        createAudioPlayer: () => player,
        fetch: async () => {
          call++
          if (call === 1) return new Promise<Response>((r) => { resolveSpeech1 = r })
          return new Response(new Blob([Uint8Array.of(1, 2)], { type: 'audio/wav' }), { status: 200 })
        },
      },
    )

    const s1 = client.speakBrief('First', 'en')
    const s2 = client.speakBrief('Second', 'en')
    await vi.waitFor(() => expect(call).toBe(2))
    await new Promise((r) => setTimeout(r, 10))
    expect(client.snapshot().speaking).toBe(true)

    resolveSpeech1(new Response(null, { status: 503 }))
    await s1
    expect(player.play).toHaveBeenCalledOnce()
    expect(client.snapshot().speaking).toBe(true)
    client.dispose()
    void s2
  })
})

describe('StaffVoiceNavClient provider boundary', () => {
  test.each([null, JSON.stringify({ safeText: 'Staff briefing' })])('a 503 keeps server speech silent (%s)', async (body) => {
    const createAudioPlayer = vi.fn()
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(body, {
      status: 503, headers: { 'content-type': 'application/json' },
    }))
    const client = new StaffVoiceNavClient({ onStateChange: () => {} }, { fetch, createAudioPlayer })

    await client.speakBrief('Private fixture briefing', 'en')

    expect(fetch).toHaveBeenCalledOnce()
    expect(fetch.mock.calls[0][0]).toBe('/api/staff/voice-nav/brief-speech')
    expect(createAudioPlayer).not.toHaveBeenCalled()
    expect(client.snapshot().speaking).toBe(false)
    client.dispose()
  })
})

describe('StaffVoiceNavClient review — Correctness 12 (empty disambiguate must not enter disambiguating state)', () => {
  test('disambiguate with empty candidates stays idle, clears disambiguation, and falls back to helpful message when prompt is blank', async () => {
    let call = 0
    const client = new StaffVoiceNavClient(
      { onStateChange: () => {} },
      {
        fetch: async () => {
          call++
          if (call === 1) {
            return new Response(
              JSON.stringify({
                kind: 'disambiguate',
                transcript: 'open',
                prompt: 'Which item did you mean?',
                candidates: [
                  { key: 'q:Q1', kind: 'question', id: 'Q1', label: 'Unit 4B', probability: 0.52, suggestedCommand: 'open Q1' },
                ],
                telemetry: sampleTelemetry,
              }),
            )
          }
          if (call === 2) {
            return new Response(
              JSON.stringify({
                kind: 'disambiguate',
                transcript: 'switch',
                prompt: 'Which item did you mean?',
                candidates: [],
                telemetry: sampleTelemetry,
              }),
            )
          }
          return new Response(
            JSON.stringify({
              kind: 'disambiguate',
              transcript: 'huh',
              prompt: '   ',
              candidates: [],
              telemetry: sampleTelemetry,
            }),
          )
        },
      },
    )

    await client.submitText('open', ui)
    expect(client.snapshot().status).toBe('disambiguating')
    expect(client.snapshot().disambiguation?.candidates).toHaveLength(1)

    // Empty disambiguate clears any previous chooser and returns to idle (not disambiguating)
    await client.submitText('switch', ui)
    expect(client.snapshot().status).toBe('idle')
    expect(client.snapshot().disambiguation).toBeUndefined()
    expect(client.snapshot().message).toBe('Which item did you mean?')

    // Blank prompt falls back cleanly
    await client.submitText('huh', ui)
    expect(client.snapshot().status).toBe('idle')
    expect(client.snapshot().disambiguation).toBeUndefined()
    expect(client.snapshot().message.length).toBeGreaterThan(0)
    client.dispose()
  })
})
