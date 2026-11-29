import { Hono } from 'hono'
import { describe, expect, test } from 'vitest'
import { createStaffVoiceNavDemoFixture } from './demo-fixture'
import { createStaffVoiceNavRoutes } from './routes'

describe('createStaffVoiceNavDemoFixture', () => {
  test('seeds multi-case inbox and folds bundled question approval, staff message, and reset cleanly', async () => {
    const demo = createStaffVoiceNavDemoFixture({ secondFactorPasscode: 'demo-2fa' })
    const app = new Hono().route(
      '/',
      createStaffVoiceNavRoutes(
        {
          ...demo,
          logger: { info() {}, warn() {}, error() {} },
          config: { demoMode: true },
        },
        demo.redactor,
      ),
    )

    const headers = {
      cookie: `arbio_staff=${demo.staffSession}`,
      'x-requested-with': 'backoffice',
      'content-type': 'application/json',
    }

    expect(demo.snapshot().inbox.counts.questionsOpen).toBe(3)

    // Stage bundled Q-BOILER approval
    const stageRes = await app.request('/api/staff/voice-nav/command', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        text: 'Accept proposal and remember for this building',
        uiContext: { activeTab: 'questions', focused: { kind: 'question', id: 'Q-BOILER' }, language: 'en' },
      }),
    })
    expect(stageRes.status).toBe(200)
    const staged = (await stageRes.json()) as { kind: string; pendingActionId: string }
    expect(staged.kind).toBe('stage_confirmation')

    // Confirm -> unblocks both C-4B and C-4C
    const confirmRes = await app.request('/api/staff/voice-nav/confirm', {
      method: 'POST',
      headers,
      body: JSON.stringify({ pendingActionId: staged.pendingActionId, decision: 'confirm' }),
    })
    expect(confirmRes.status).toBe(200)

    const after = demo.snapshot()
    expect(after.inbox.counts.questionsOpen).toBe(2)
    expect(after.caseDetails['C-4B'].status).toBe('open')
    expect(after.caseDetails['C-4C'].status).toBe('open')
    expect(after.caseDetails['C-4B'].transcript.at(-1)?.text).toContain('€40')

    demo.reset()
    expect(demo.snapshot().inbox.counts.questionsOpen).toBe(3)
  })
})
