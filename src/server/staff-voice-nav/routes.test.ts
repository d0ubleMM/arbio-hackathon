import { Hono } from 'hono'
import { describe, expect, test, vi } from 'vitest'
import {
  asId,
  isoTime,
  type BuildingId,
  type CaseId,
  type IsoTime,
  type MessageId,
  type QuestionId,
  type ReservationId,
  type StaffId,
  type UnitId,
} from '../../core/contracts/ids'
import type { PolicyRules } from '../../core/contracts/policy'
import type { RedactedText, Redactor } from '../../core/contracts/security'
import type { WorldState } from '../../core/contracts/state'
import type { StaffInboxView } from '../../core/contracts/views'
import { createStaffVoiceNavRoutes, type StaffVoiceRouteDeps } from './routes'

function routeFixture() {
  const qId = asId<QuestionId>('Q_BIG')
  const cId = asId<CaseId>('C_1')
  const submitted: unknown[] = []

  const world: WorldState = {
    seq: 10,
    cases: {
      [cId]: {
        id: cId,
        reservationId: asId<ReservationId>('R_1'),
        unitId: asId<UnitId>('U_1'),
        buildingId: asId<BuildingId>('B_1'),
        channel: 'web',
        language: 'en',
        status: 'waiting_staff',
        owner: { kind: 'agent' },
        playbookId: 'hot_water',
        category: 'hot_water',
        facts: {},
        factHistory: [],
        guestSummary: [],
        tone: 'calm',
        wantsHuman: false,
        transcript: [],
        notes: [],
        issueKeys: [],
        media: [],
        selfHelp: [],
        ticketIds: [],
        questionIds: [qId],
        compensation: [],
        systemActions: [],
        verifications: [],
        signals: [],
        resolution: { reopenCount: 0 },
        guestContactCount: 1,
        openedAt: '2026-11-28T14:00:00.000Z' as IsoTime,
        lastGuestActivityAt: '2026-11-28T14:00:00.000Z' as IsoTime,
        lastSeq: 10,
        source: 'guest',
      },
    },
    tickets: {},
    questions: {
      [qId]: {
        id: qId,
        caseIds: [cId],
        kind: 'approval',
        subject: { kind: 'compensation', ruleId: 'comp_refund' },
        team: 'finance',
        urgency: 'now',
        text: 'Approve €180 refund for Unit 1A?',
        why: 'High payout.',
        bundleKey: 'q_big',
        amount: { amountMinor: 18000, currency: 'EUR' },
        scopeHint: { level: 'unit', unitId: asId<UnitId>('U_1'), buildingId: asId<BuildingId>('B_1') },
        status: 'open',
        askedAt: '2026-11-28T14:30:00.000Z' as IsoTime,
      },
    },
    knowledge: {},
    ruleProposals: {},
    issues: {},
    devices: {},
    effects: {},
    approvedRules: [],
  }

  const inbox: StaffInboxView = {
    updatedAt: '2026-11-28T15:00:00.000Z' as IsoTime,
    counts: { openCases: 1, waitingGuests: 1, openTickets: 0, questionsOpen: 1 },
    questions: [
      {
        questionId: qId,
        kind: 'approval',
        team: 'finance',
        urgency: 'now',
        text: 'Approve €180 refund for Unit 1A?',
        why: 'High payout.',
        context: [],
        amount: { amountMinor: 18000, currency: 'EUR' },
        waitingGuests: 1,
        waitingSince: '2026-11-28T14:30:00.000Z' as IsoTime,
        caseIds: [cId],
        scopeHint: { level: 'unit', unitId: asId<UnitId>('U_1'), buildingId: asId<BuildingId>('B_1') },
        scopeLabel: 'Unit 1A',
      },
    ],
    cases: [
      {
        caseId: cId,
        unitLabel: 'Unit 1A',
        buildingName: 'Building A',
        category: 'hot_water',
        status: 'waiting_staff',
        headline: 'Cold shower',
        handledBy: 'assistant',
        signals: [],
        openedAt: '2026-11-28T14:00:00.000Z' as IsoTime,
        source: 'guest',
      },
    ],
    issues: [],
    tickets: [],
    notices: [],
    ruleProposals: [],
  }

  const rateTake = vi.fn(() => ({ ok: true, retryAfterSeconds: 3 }))
  const transcribe = vi.fn(async () => 'Next urgent')
  const upstreamFetch = vi.fn<typeof fetch>(async () => {
    return new Response(Uint8Array.of(9, 8, 7), { headers: { 'content-type': 'audio/wav' } })
  })

  const deps: StaffVoiceRouteDeps = {
    engine: {
      world: () => world,
      submit: async (events: import('@core/contracts').NewEvent[], when?: (latest: WorldState) => boolean) => {
        if (when && !when(world)) return []
        submitted.push(events)
        return events.map((event, index) => ({ ...event, id: asId<import('@core/contracts').EventId>('saved-' + index), seq: index + 1, at: isoTime(new Date()) }))
      },
      interpretStaffAnswer: vi.fn(),
    } as unknown as StaffVoiceRouteDeps['engine'],
    core: { visibility: { staffInbox: () => inbox } as unknown as StaffVoiceRouteDeps['core']['visibility'] },
    directory: { getUnit: () => undefined, getBuilding: () => undefined } as never,
    playbooks: {} as never,
    policyRules: {
      money: {
        staffSecondFactorAbove: { amountMinor: 10000, currency: 'EUR' },
        seniorApprovalAbove: { amountMinor: 25000, currency: 'EUR' },
      },
    } as unknown as PolicyRules,
    clock: { now: () => new Date('2026-11-28T15:00:00.000Z') },
    ids: { next: () => asId<MessageId>('M1') as never },
    rateLimiter: { take: rateTake },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    config: { demoMode: true, gradium: { apiKey: 'gradium-test' } } as unknown as StaffVoiceRouteDeps['config'],
    tokens: {
      verifyStaffSession: (sessionId) => (sessionId === 'valid-sess' ? { staffId: asId<StaffId>('S1') } : undefined),
    },
  }

  const redactor: Redactor = {
    forReservation: () => (text) => text.replace(/SecretGuest/g, '[GUEST_NAME]') as RedactedText,
    generic: (text) => text as RedactedText,
  }

  const app = new Hono().route(
    '/',
    createStaffVoiceNavRoutes(deps, redactor, { transcribe, fetch: upstreamFetch, verifySecondFactor: (code) => code === 'arbio-2fa-ok' }),
  )

  const staffHeaders = {
    cookie: 'arbio_staff=valid-sess',
    'x-requested-with': 'backoffice',
  }

  return { app, staffHeaders, submitted, rateTake, transcribe, upstreamFetch }
}

describe('Staff voice navigator Hono routes', () => {
  test('enforces staff auth, CSRF header, cross-site blocking, and security headers', async () => {
    const f = routeFixture()

    expect((await f.app.request('/api/staff/voice-nav/ranked')).status).toBe(401)
    expect(
      (
        await f.app.request('/api/staff/voice-nav/ranked', {
          headers: { cookie: 'arbio_staff=valid-sess', 'sec-fetch-site': 'cross-site' },
        })
      ).status,
    ).toBe(403)

    // Missing CSRF header on POST -> 403
    expect(
      (
        await f.app.request('/api/staff/voice-nav/command', {
          method: 'POST',
          headers: { cookie: 'arbio_staff=valid-sess', 'content-type': 'application/json' },
          body: JSON.stringify({ text: 'Next urgent', uiContext: { activeTab: 'questions', language: 'en' } }),
        })
      ).status,
    ).toBe(403)

    const ok = await f.app.request('/api/staff/voice-nav/ranked?team=finance', {
      headers: { cookie: 'arbio_staff=valid-sess' },
    })
    expect(ok.status).toBe(200)
    expect(ok.headers.get('cache-control')).toContain('no-store')
    expect(ok.headers.get('x-content-type-options')).toBe('nosniff')
    const data = (await ok.json()) as { ranked: { key: string }[] }
    expect(data.ranked[0].key).toBe('q:Q_BIG')
  })

  test('accepts audio uploads via local STT and returns ui_action', async () => {
    const f = routeFixture()
    const res = await f.app.request('/api/staff/voice-nav/command', {
      method: 'POST',
      headers: {
        ...f.staffHeaders,
        'content-type': 'audio/wav',
        'x-ui-context': JSON.stringify({ activeTab: 'questions', language: 'en' }),
      },
      body: Uint8Array.of(1, 2, 3, 4),
    })
    expect(res.status).toBe(200)
    expect(f.transcribe).toHaveBeenCalledTimes(1)
    const body = (await res.json()) as { kind: string; action?: { type: string; id: string } }
    expect(body.kind).toBe('ui_action')
    expect(body.action).toMatchObject({ type: 'focus_item', id: 'Q_BIG' })
  })

  test('verifies an independent authenticator code for high-value approvals', async () => {
    const f = routeFixture()

    const stagedRes = await f.app.request('/api/staff/voice-nav/command', {
      method: 'POST',
      headers: { ...f.staffHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'Approve',
        uiContext: { activeTab: 'questions', focused: { kind: 'question', id: 'Q_BIG' }, language: 'en' },
      }),
    })
    expect(stagedRes.status).toBe(200)
    const staged = (await stagedRes.json()) as { pendingActionId: string; requiresSecondFactor: boolean }
    expect(staged.requiresSecondFactor).toBe(true)

    const badCode = await f.app.request('/api/staff/voice-nav/confirm', {
      method: 'POST',
      headers: { ...f.staffHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        pendingActionId: staged.pendingActionId,
        decision: 'confirm',
        secondFactorPasscode: 'wrong-code',
      }),
    })
    expect(badCode.status).toBe(422)
    expect(f.submitted).toHaveLength(0)

    const goodCode = await f.app.request('/api/staff/voice-nav/confirm', {
      method: 'POST',
      headers: { ...f.staffHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        pendingActionId: staged.pendingActionId,
        decision: 'confirm',
        secondFactorPasscode: 'arbio-2fa-ok',
      }),
    })
    expect(goodCode.status).toBe(200)
    expect(f.submitted).toHaveLength(1)
  })

  test('brief-speech suppresses protected PII placeholders before calling Gradium TTS and enforces rate limits', async () => {
    const f = routeFixture()

    const ttsRes = await f.app.request('/api/staff/voice-nav/brief-speech', {
      method: 'POST',
      headers: { ...f.staffHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Refund for SecretGuest approved', language: 'en', format: 'wav' }),
    })
    expect(ttsRes.status).toBe(200)
    expect(ttsRes.headers.get('content-type')).toBe('audio/wav')
    const sentToGradium = JSON.parse(String(f.upstreamFetch.mock.calls[0][1]?.body))
    expect(sentToGradium.text).not.toContain('SecretGuest')
    expect(sentToGradium.text).not.toContain('[GUEST_NAME]')

    f.rateTake.mockReturnValue({ ok: false, retryAfterSeconds: 3 })
    const limited = await f.app.request('/api/staff/voice-nav/command', {
      method: 'POST',
      headers: { ...f.staffHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Next urgent', uiContext: { activeTab: 'questions', language: 'en' } }),
    })
    expect(limited.status).toBe(429)
    expect(limited.headers.get('retry-after')).toBe('3')
  })
})
