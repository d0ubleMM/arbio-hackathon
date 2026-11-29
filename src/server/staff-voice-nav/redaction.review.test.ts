import { Hono } from 'hono'
import { describe, expect, test, vi } from 'vitest'
import {
  asId,
  type BuildingId,
  type CaseId,
  type GuestId,
  type IsoTime,
  type MessageId,
  type ReservationId,
  type StaffId,
  type TicketId,
  type UnitId,
} from '../../core/contracts/ids'
import type { PolicyRules } from '../../core/contracts/policy'
import type { Directory } from '../../core/contracts/reference'
import type { RedactedText, SecretResolver } from '../../core/contracts/security'
import type { WorldState } from '../../core/contracts/state'
import type { StaffInboxView } from '../../core/contracts/views'
import { createRedactor } from '../security/redactor'
import { createStaffVoiceNavController } from './controller'
import { createStaffVoiceNavDemoFixture } from './demo-fixture'
import { containsSensitivePlaceholder, createInboxRedactor } from './redaction'
import { createStaffVoiceNavRoutes, type StaffVoiceRouteDeps } from './routes'
import type { NavigatorInput, NavigatorOutput, StaffVoiceNavigator } from './types'

function makeSecurityFixture() {
  const now = '2026-11-28T15:00:00.000Z' as IsoTime
  const cOpen = asId<CaseId>('C-OPEN')
  const cResolved = asId<CaseId>('C-RESOLVED')
  const tOld = asId<TicketId>('T-OLD')

  const makeCase = (id: CaseId, resId: string, unitId: string, status: 'open' | 'resolved') => ({
    id,
    reservationId: asId<ReservationId>(resId),
    unitId: asId<UnitId>(unitId),
    buildingId: asId<BuildingId>('B-NORD'),
    channel: 'web' as const,
    language: 'en',
    status,
    owner: { kind: 'agent' as const },
    playbookId: 'hot_water',
    category: 'hot_water',
    facts: {},
    factHistory: [],
    guestSummary: ['Cold shower'],
    tone: 'calm' as const,
    wantsHuman: false,
    transcript: [],
    notes: [],
    issueKeys: [],
    media: [],
    selfHelp: [],
    ticketIds: [],
    questionIds: [],
    compensation: [],
    systemActions: [],
    verifications: [],
    signals: [],
    resolution: { reopenCount: 0 },
    guestContactCount: 1,
    openedAt: now,
    lastGuestActivityAt: now,
    lastSeq: 1,
    source: 'guest' as const,
  })

  const world: WorldState = {
    seq: 5,
    cases: {
      [cOpen]: makeCase(cOpen, 'RES-OPEN', 'U-1A', 'open'),
      [cResolved]: makeCase(cResolved, 'RES-RESOLVED', 'U-2B', 'resolved'),
    },
    tickets: {
      [tOld]: {
        id: tOld,
        caseIds: [cResolved],
        scope: { level: 'unit', unitId: asId<UnitId>('U-2B'), buildingId: asId<BuildingId>('B-NORD') },
        team: 'maintenance',
        category: 'hot_water',
        title: 'Follow up with Klaus Meier',
        guestLabel: 'Unit 2B',
        priority: 'normal',
        needsAccess: false,
        brief: { problem: [], tried: [], equipment: [], missingEquipment: [], evidence: [], access: { mode: 'unknown' }, likelyParts: [] },
        derivedFrom: { playbookId: 'hot_water', playbookVersion: 1, workRuleId: 'w1' },
        dedupeKey: 'u2b-hw',
        status: 'open',
        declinedBy: [],
        channelMessageIds: [],
        reports: [],
        remindersSent: 0,
        changes: [],
        createdAt: now,
        updatedAt: now,
      },
    },
    questions: {},
    knowledge: {},
    ruleProposals: {},
    issues: {
      'iss-lock-3b': {
        issueKey: 'iss-lock-3b',
        kind: 'device_offline',
        category: 'access',
        unitId: asId<UnitId>('U-3B'),
        buildingId: asId<BuildingId>('B-NORD'),
        reservationIds: [asId<ReservationId>('RES-ISSUE-ONLY')],
        priority: 'emergency',
        summary: 'Smart lock offline before Anna Schmidt arrives at Torstrasse 42; wifi ArbioNord!26',
        evidence: [],
        status: 'open',
        caseIds: [],
        detectedAt: now,
      },
    },
    devices: {},
    effects: {},
    approvedRules: [],
  }

  const inbox: StaffInboxView = {
    updatedAt: now,
    counts: { openCases: 1, waitingGuests: 0, openTickets: 1, questionsOpen: 0 },
    questions: [],
    cases: [
      {
        caseId: cOpen,
        unitLabel: 'Unit 1A',
        buildingName: 'Building Nord',
        category: 'hot_water',
        status: 'open',
        headline: 'Cold shower',
        handledBy: 'assistant',
        signals: [],
        openedAt: now,
        source: 'guest',
      },
    ],
    issues: [
      {
        issueKey: 'iss-lock-3b',
        kind: 'device_offline',
        category: 'access',
        priority: 'emergency',
        summary: world.issues['iss-lock-3b'].summary,
        unitLabel: 'Unit 3B',
        buildingName: 'Building Nord',
        status: 'open',
        caseIds: [],
      },
    ],
    tickets: [
      {
        ticketId: tOld,
        title: 'Follow up with Klaus Meier',
        team: 'maintenance',
        scope: { level: 'unit', unitId: asId<UnitId>('U-2B'), buildingId: asId<BuildingId>('B-NORD') },
        scopeLabel: 'Unit 2B',
        priority: 'normal',
        status: 'open',
        nextStep: 'Confirm Klaus Meier resolution',
        owner: 'staff',
        caseIds: [cResolved],
      },
    ],
    notices: [
      {
        id: 'N-1',
        kind: 'outside_message',
        text: 'Notice about Klaus Meier stay',
        at: now,
        caseId: cResolved,
      },
    ],
    ruleProposals: [],
  }

  const directory = {
    getReservation(id: ReservationId) {
      if (id === 'RES-OPEN') return { id, unitId: asId<UnitId>('U-1A'), guestId: asId<GuestId>('G-OPEN') }
      if (id === 'RES-ISSUE-ONLY') return { id, unitId: asId<UnitId>('U-3B'), guestId: asId<GuestId>('G-ANNA') }
      if (id === 'RES-RESOLVED') return { id, unitId: asId<UnitId>('U-2B'), guestId: asId<GuestId>('G-KLAUS') }
      if (id === 'RES-NO-CASE') return { id, unitId: asId<UnitId>('U-4D'), guestId: asId<GuestId>('G-SOFIA') }
      return undefined
    },
    listReservations() {
      return [
        { id: asId<ReservationId>('RES-OPEN'), unitId: asId<UnitId>('U-1A'), guestId: asId<GuestId>('G-OPEN') },
        { id: asId<ReservationId>('RES-ISSUE-ONLY'), unitId: asId<UnitId>('U-3B'), guestId: asId<GuestId>('G-ANNA') },
        { id: asId<ReservationId>('RES-RESOLVED'), unitId: asId<UnitId>('U-2B'), guestId: asId<GuestId>('G-KLAUS') },
        { id: asId<ReservationId>('RES-NO-CASE'), unitId: asId<UnitId>('U-4D'), guestId: asId<GuestId>('G-SOFIA') },
      ]
    },
    getGuest(id: GuestId) {
      if (id === 'G-OPEN') return { id, displayName: 'Ben Meyer', language: 'en' }
      if (id === 'G-ANNA') return { id, displayName: 'Anna Schmidt', email: 'anna@example.com', language: 'de' }
      if (id === 'G-KLAUS') return { id, displayName: 'Klaus Meier', language: 'de' }
      if (id === 'G-SOFIA') return { id, displayName: 'Sofia Lindner', language: 'de' }
      return undefined
    },
    getUnit(id: UnitId) {
      if (id === 'U-3B') {
        return {
          id,
          buildingId: asId<BuildingId>('B-NORD'),
          label: 'Unit 3B',
          attributes: {},
          secrets: ['wifi_password', 'door_code'],
          referenceMedia: [],
        }
      }
      return { id, buildingId: asId<BuildingId>('B-NORD'), label: String(id), attributes: {}, secrets: [], referenceMedia: [] }
    },
    getBuilding(id: BuildingId) {
      if (id === 'B-NORD') {
        return {
          id,
          name: 'Building Nord',
          address: { street: 'Torstrasse 42', postalCode: '10119', city: 'Berlin', country: 'DE' },
          timezone: 'Europe/Berlin',
          operatingLanguage: 'de',
        }
      }
      return undefined
    },
    listUnitsInBuilding: () => [],
    listLockDevices: () => [],
    listContractors: () => [],
    listParties: () => [{ id: 'p-staff-1', name: 'Sabine Koch', role: 'staff' as const, languages: ['de'] }],
  } as unknown as Directory

  const secrets: SecretResolver = {
    resolve(ref) {
      if (ref.unitId === 'U-3B' && ref.name === 'wifi_password') return 'ArbioNord!26'
      return undefined
    },
  }

  const realRedactor = createRedactor({ directory, secrets })
  const policyRules = {
    money: {
      staffSecondFactorAbove: { amountMinor: 10000, currency: 'EUR' },
      seniorApprovalAbove: { amountMinor: 20000, currency: 'EUR' },
    },
  } as unknown as PolicyRules

  return { world, inbox, directory, realRedactor, policyRules }
}

describe('Security 1: inbox redaction boundary & demo redactor', () => {
  test('handleCommand redacts guest names, addresses, and secrets from proactive issues, tickets, notices, and resolved cases', async () => {
    const { world, inbox, directory, realRedactor, policyRules } = makeSecurityFixture()
    const seen: NavigatorInput[] = []
    const navigator: StaffVoiceNavigator = {
      model: 'stub-decision-1',
      async evaluate(input): Promise<NavigatorOutput> {
        seen.push(input)
        return {
          model: 'stub-decision-1',
          latencyMs: 5,
          intent: { key: 'unclear', probability: 0.9, confidence: 0.9, margin: 0.8, topCandidates: [] },
          target: { key: 'current', probability: 0.9, confidence: 0.9, margin: 0.8, topCandidates: [] },
          tab: { key: 'none', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
          teamFilter: { key: 'none', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
          rememberScope: { key: 'unspecified', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
          hasFreeformPayload: { probability: 0.05, confidence: 0.95 },
          modifiesAmount: { probability: 0.05, confidence: 0.95 },
        }
      },
    }

    const controller = createStaffVoiceNavController({
      engine: { world: () => world, submit: async () => [], interpretStaffAnswer: vi.fn() },
      visibility: { staffInbox: () => inbox },
      directory,
      playbooks: {} as never,
      policyRules,
      clock: { now: () => new Date('2026-11-28T15:00:00.000Z') },
      ids: { next: () => asId<MessageId>('M1') as never },
      redactor: realRedactor,
      navigator,
    })

    await controller.handleCommand({
      staffId: asId<StaffId>('S1'),
      utterance: 'Check lock issue for Anna Schmidt and resolved case for Klaus Meier, wifi ArbioNord!26',
      uiContext: { activeTab: 'issues', language: 'en' },
    })

    expect(seen).toHaveLength(1)
    expect(seen[0].utterance).not.toContain('Anna Schmidt')
    expect(seen[0].utterance).not.toContain('Klaus Meier')
    expect(seen[0].utterance).not.toContain('ArbioNord!26')

    const issueOpt = seen[0].targetOptions.find((o) => o.key === 'i:iss-lock-3b')
    expect(issueOpt?.label).not.toContain('Anna Schmidt')
    expect(issueOpt?.label).not.toContain('Torstrasse 42')
    expect(issueOpt?.label).not.toContain('ArbioNord!26')

    const ticketOpt = seen[0].targetOptions.find((o) => o.key === 't:T-OLD')
    expect(ticketOpt?.label).not.toContain('Klaus Meier')

    const noticeOpt = seen[0].targetOptions.find((o) => o.key === 'n:N-1')
    expect(noticeOpt?.label).not.toContain('Klaus Meier')
  })

  test('createInboxRedactor covers directory reservations without a case and scrubs staff names even on an empty world', () => {
    const { directory, realRedactor } = makeSecurityFixture()
    const emptyWorld: WorldState = {
      seq: 0,
      cases: {},
      tickets: {},
      questions: {},
      knowledge: {},
      ruleProposals: {},
      issues: {},
      devices: {},
      effects: {},
      approvedRules: [],
    }

    const redactWithDir = createInboxRedactor(emptyWorld, realRedactor, undefined, { directory })
    const scrubbedDir = redactWithDir('Upcoming guest Sofia Lindner and staff Sabine Koch')
    expect(scrubbedDir).not.toContain('Sofia Lindner')
    expect(scrubbedDir).not.toContain('Sabine Koch')

    const redactEmptyWorld = createInboxRedactor(emptyWorld, realRedactor)
    const scrubbedEmpty = redactEmptyWorld('Assigned to Sabine Koch')
    expect(scrubbedEmpty).not.toContain('Sabine Koch')
  })

  test('POST /brief-speech scrubs proactive-issue, resolved-case, and staff names and suppresses protected placeholders before Gradium TTS', async () => {
    const { world, inbox, directory, realRedactor, policyRules } = makeSecurityFixture()
    const upstreamFetch = vi.fn<typeof fetch>(async () => {
      return new Response(Uint8Array.of(1, 2, 3), { headers: { 'content-type': 'audio/wav' } })
    })

    const deps: StaffVoiceRouteDeps = {
      engine: { world: () => world, submit: async () => [], interpretStaffAnswer: vi.fn() },
      core: { visibility: { staffInbox: () => inbox } },
      directory,
      playbooks: {} as never,
      policyRules,
      clock: { now: () => new Date('2026-11-28T15:00:00.000Z') },
      ids: { next: () => asId<MessageId>('M1') as never },
      rateLimiter: { take: () => ({ ok: true }) },
      logger: { info() {}, warn() {}, error() {} },
      config: { gradium: { apiKey: 'stub-gradium-key' } },
      tokens: {
        verifyStaffSession: (id) => (id === 'valid-sess' ? { staffId: asId<StaffId>('S1') } : undefined),
      },
    }

    const app = new Hono().route('/', createStaffVoiceNavRoutes(deps, realRedactor, { fetch: upstreamFetch }))
    const res = await app.request('/api/staff/voice-nav/brief-speech', {
      method: 'POST',
      headers: {
        cookie: 'arbio_staff=valid-sess',
        'x-requested-with': 'backoffice',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        text: 'Anna Schmidt arriving at Unit 3B, wifi ArbioNord!26, assigned to Sabine Koch',
        language: 'en',
        format: 'wav',
      }),
    })

    expect(res.status).toBe(200)
    expect(upstreamFetch).toHaveBeenCalledTimes(1)
    const sent = JSON.parse(String(upstreamFetch.mock.calls[0][1]?.body)) as { text: string }
    expect(sent.text).not.toContain('Anna Schmidt')
    expect(sent.text).not.toContain('ArbioNord!26')
    expect(sent.text).not.toContain('Sabine Koch')
    expect(sent.text).not.toContain('[GUEST_NAME]')
    expect(sent.text).not.toContain('[STAFF_NAME]')
    expect(sent.text).not.toContain('[SECRET]')
  })

  test('containsSensitivePlaceholder detects [STAFF_NAME], [CLEANER_NAME], and [OWNER_NAME]', () => {
    expect(containsSensitivePlaceholder('Assigned to [STAFF_NAME]' as RedactedText)).toBe(true)
    expect(containsSensitivePlaceholder('Cleaned by [CLEANER_NAME]' as RedactedText)).toBe(true)
    expect(containsSensitivePlaceholder('Owner [OWNER_NAME] approved' as RedactedText)).toBe(true)
  })

  test('demo-fixture redactor scrubs door code, PIN, wifi password, and Elena Rossi while preserving euro amounts', () => {
    const demo = createStaffVoiceNavDemoFixture()
    const codes = demo.redactor.generic('The door code is 8492, PIN 4711, wifi password is ArbioDemo!26, credit €40')
    expect(codes).not.toContain('8492')
    expect(codes).not.toContain('4711')
    expect(codes).not.toContain('ArbioDemo!26')
    expect(codes).toContain('€40')

    const nameAtStart = demo.redactor.generic('Elena Rossi reported cold water')
    expect(nameAtStart).not.toContain('Elena Rossi')
  })
})
