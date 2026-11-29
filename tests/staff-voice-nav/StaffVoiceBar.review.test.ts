import { createElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import type { StaffUiContext, StaffVoiceState, UiNavAction } from '../../web/src/staff-voice-nav/client'

interface UseStaffVoiceNavOptions {
  uiContext: StaffUiContext
  baseUrl?: string
  speakBriefs?: boolean
  localSttAvailable?: boolean
  onUiAction?: (action: UiNavAction) => void
  onMutated?: (eventTypes: string[]) => void
}

interface StaffVoiceBarProps {
  uiContext: StaffUiContext
  baseUrl?: string
  speakBriefs?: boolean
  localSttAvailable?: boolean
  onUiAction?: (action: UiNavAction) => void
  onMutated?: (eventTypes: string[]) => void
}

let mockVoiceState: StaffVoiceState = {
  status: 'idle',
  speaking: false,
  transcript: '',
  message: '',
}
let lastHookOptions: UseStaffVoiceNavOptions | undefined
const mockCancelPending = vi.fn(async () => {})
const mockConfirmPending = vi.fn()

vi.mock('../../web/src/staff-voice-nav/useStaffVoiceNav', () => ({
  useStaffVoiceNav: (opts: UseStaffVoiceNavOptions) => {
    lastHookOptions = opts
    return {
      state: mockVoiceState,
      startRecording: vi.fn(),
      stopRecording: vi.fn(),
      cancelCapture: vi.fn(),
      submitText: vi.fn(),
      confirmPending: mockConfirmPending,
      cancelPending: mockCancelPending,
      selectCandidate: vi.fn(),
      stopSpeaking: vi.fn(),
    }
  },
}))

vi.mock('../../web/src/staff-voice-nav/staffVoiceBar.css', () => ({}))

// Dynamic path avoids pulling JSX web/*.tsx files into the Node-only root tsconfig.
const barModulePath: string = '../../web/src/staff-voice-nav/StaffVoiceBar'
const { StaffVoiceBar } = (await import(barModulePath)) as {
  StaffVoiceBar: (props: StaffVoiceBarProps) => ReactElement
}

describe('StaffVoiceBar microphone availability', () => {
  test('keeps typed commands available and disables the microphone when local recognition is unavailable', () => {
    const html = renderToStaticMarkup(
      createElement(StaffVoiceBar, {
        uiContext: { activeTab: 'questions', language: 'en' },
        localSttAvailable: false,
      }),
    )
    expect(lastHookOptions?.localSttAvailable).toBe(false)
    expect(html).toContain('aria-label="Command"')
    expect(html).toMatch(/<button[^>]*class="staff-voice-mic[^"]*"[^>]*disabled/i)
    expect(html).not.toContain('Demo browser voice')
  })

  test('enables the microphone when local recognition is available', () => {
    const html = renderToStaticMarkup(
      createElement(StaffVoiceBar, {
        uiContext: { activeTab: 'questions', language: 'en' },
        localSttAvailable: true,
      }),
    )
    expect(lastHookOptions?.localSttAvailable).toBe(true)
    expect(html).not.toMatch(/<button[^>]*class="staff-voice-mic[^"]*"[^>]*disabled/i)
  })
})

const makePending2FA = (id: string): StaffVoiceState => ({
  status: 'awaiting_confirm',
  speaking: false,
  transcript: 'Approve',
  message: 'Approve €240 refund',
  pending: {
    pendingActionId: id,
    expiresAt: '2026-11-28T15:01:00.000Z',
    summary: 'Approve €240 refund',
    effectPreview: { actionLabel: 'Approve', affectedCases: 1, amount: { amountMinor: 24000, currency: 'EUR' } },
    requiresTapOnly: true,
    requiresSecondFactor: true,
  },
})

describe('StaffVoiceBar review — Security 12 (2FA passcode state hygiene & autoComplete="off")', () => {
  beforeEach(() => {
    mockVoiceState = { status: 'idle', speaking: false, transcript: '', message: '' }
    mockCancelPending.mockClear()
    mockConfirmPending.mockClear()
  })

  test('2FA passcode input sets autoComplete="off"', () => {
    mockVoiceState = makePending2FA('P-1')
    const html = renderToStaticMarkup(
      createElement(StaffVoiceBar, { uiContext: { activeTab: 'questions', language: 'en' } }),
    )

    expect(html).toContain('staff-voice-passcode')
    expect(html).toMatch(/autocomplete="off"/i)
  })


})

describe('StaffVoiceBar review — Correctness 12 (no empty disambiguation chooser)', () => {
  beforeEach(() => {
    mockVoiceState = { status: 'idle', speaking: false, transcript: '', message: '' }
  })

  test('does not render an empty chooser when disambiguation has zero candidates, and renders chips when candidates exist', () => {
    mockVoiceState = {
      status: 'disambiguating',
      speaking: false,
      transcript: 'switch',
      message: 'Which item did you mean?',
      disambiguation: {
        prompt: 'Which item did you mean?',
        candidates: [],
      },
    }
    const emptyHtml = renderToStaticMarkup(
      createElement(StaffVoiceBar, { uiContext: { activeTab: 'questions', language: 'en' } }),
    )
    expect(emptyHtml).not.toContain('staff-voice-disambig')
    expect(emptyHtml).not.toContain('staff-voice-choice-chip')

    mockVoiceState = {
      status: 'disambiguating',
      speaking: false,
      transcript: 'open',
      message: 'Which item did you mean?',
      disambiguation: {
        prompt: 'Which item did you mean?',
        candidates: [
          { key: 'q:Q1', kind: 'question', id: 'Q1', label: 'Unit 4B Boiler', probability: 0.55, suggestedCommand: 'open Q1' },
        ],
      },
    }
    const populatedHtml = renderToStaticMarkup(
      createElement(StaffVoiceBar, { uiContext: { activeTab: 'questions', language: 'en' } }),
    )
    expect(populatedHtml).toContain('staff-voice-disambig')
    expect(populatedHtml).toContain('Unit 4B Boiler')
  })
})
