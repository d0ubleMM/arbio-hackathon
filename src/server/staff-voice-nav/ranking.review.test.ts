import { describe, expect, test } from 'vitest'
import {
  asId,
  type BuildingId,
  type CaseId,
  type IsoTime,
  type QuestionId,
  type RuleProposalId,
  type TicketId,
  type UnitId,
} from '../../core/contracts/ids'
import type { StaffInboxView } from '../../core/contracts/views'
import { buildSpokenBrief, pickNextUrgent, pickPrevItem, rankInbox } from './ranking'

function makeMultiTeamInbox(): StaffInboxView {
  const now = '2026-11-28T15:00:00.000Z' as IsoTime
  const c2A = asId<CaseId>('C_2A')
  const c4B = asId<CaseId>('C_4B')
  const tBoiler = asId<TicketId>('T_BOILER')

  return {
    updatedAt: now,
    counts: { openCases: 2, waitingGuests: 2, openTickets: 1, questionsOpen: 2 },
    questions: [
      {
        questionId: asId<QuestionId>('Q_BOILER'),
        kind: 'approval',
        team: 'guest_experience',
        urgency: 'now',
        text: 'Approve €40 hot water credit for Building Mitte?',
        why: 'Boiler failed.',
        context: [],
        waitingGuests: 2,
        waitingSince: '2026-11-28T14:40:00.000Z' as IsoTime,
        caseIds: [c4B, c2A],
        scopeHint: { level: 'building', buildingId: asId<BuildingId>('B1') },
        scopeLabel: 'Building Mitte',
      },
      {
        questionId: asId<QuestionId>('Q_REFUND_BIG'),
        kind: 'approval',
        team: 'finance',
        urgency: 'now',
        text: 'Approve €250 refund for Unit 2A?',
        why: 'Above threshold.',
        context: [],
        waitingGuests: 1,
        waitingSince: '2026-11-28T14:30:00.000Z' as IsoTime,
        caseIds: [c2A],
        scopeHint: { level: 'unit', unitId: asId<UnitId>('U2A'), buildingId: asId<BuildingId>('B1') },
        scopeLabel: 'Unit 2A',
      },
    ],
    cases: [
      {
        caseId: c2A,
        unitLabel: 'Unit 2A',
        buildingName: 'Building Mitte',
        category: 'hot_water',
        status: 'waiting_staff',
        headline: 'No hot water and refund requested',
        handledBy: 'assistant',
        signals: [],
        openedAt: '2026-11-28T14:00:00.000Z' as IsoTime,
        waitingSince: '2026-11-28T14:15:00.000Z' as IsoTime,
        source: 'guest',
      },
      {
        caseId: c4B,
        unitLabel: 'Unit 4B',
        buildingName: 'Building Mitte',
        category: 'hot_water',
        status: 'waiting_staff',
        headline: 'No hot water since morning',
        handledBy: 'assistant',
        signals: ['long_wait'],
        openedAt: '2026-11-28T13:30:00.000Z' as IsoTime,
        waitingSince: '2026-11-28T14:00:00.000Z' as IsoTime,
        source: 'guest',
      },
    ],
    issues: [
      {
        issueKey: 'iss_boiler_high',
        kind: 'device_offline',
        category: 'heating',
        priority: 'high',
        summary: 'Boiler sensor offline in Building Mitte',
        unitLabel: 'Unit 4B',
        buildingName: 'Building Mitte',
        actBy: '2026-11-28T16:00:00.000Z' as IsoTime,
        status: 'open',
        caseIds: [c4B],
      },
    ],
    tickets: [
      {
        ticketId: tBoiler,
        title: 'Repair central boiler',
        team: 'maintenance',
        scope: { level: 'building', buildingId: asId<BuildingId>('B1') },
        scopeLabel: 'Building Mitte',
        priority: 'high',
        status: 'open',
        nextStep: 'Confirm plumber arrival',
        owner: 'staff',
        dueBy: '2026-11-28T15:30:00.000Z' as IsoTime,
        caseIds: [c4B],
      },
    ],
    notices: [
      {
        id: 'N_WAIT_4B',
        kind: 'long_wait',
        text: 'Unit 4B waiting 60 minutes without reply',
        at: '2026-11-28T14:50:00.000Z' as IsoTime,
        caseId: c4B,
      },
      {
        id: 'N_CONTRACTOR',
        kind: 'contractor_silent',
        text: 'Plumber has not confirmed dispatch',
        at: '2026-11-28T14:52:00.000Z' as IsoTime,
        ticketId: tBoiler,
      },
    ],
    ruleProposals: [
      {
        ruleProposalId: asId<RuleProposalId>('R_WIFI'),
        text: 'Auto-approve €30 Wi-Fi outage credit?',
        basedOnCount: 3,
        proposedAt: '2026-11-28T12:00:00.000Z' as IsoTime,
      },
    ],
  }
}

describe('Correctness 6: pickNextUrgent sequential traversal and pickPrevItem stale focus', () => {
  test('pickNextUrgent walks through all ranked items without ping-ponging between indices 0 and 1, then wraps', () => {
    const ranked = rankInbox(makeMultiTeamInbox())
    expect(ranked.length).toBeGreaterThanOrEqual(5)

    const visited: string[] = []
    let currentKey: string | undefined
    for (let i = 0; i < ranked.length; i++) {
      const next = pickNextUrgent(ranked, currentKey)
      expect(next).toBeDefined()
      visited.push(next!.key)
      currentKey = next!.key
    }

    expect(visited).toEqual(ranked.map((r) => r.key))

    // Wrapping past the last item returns ranked[0]
    expect(pickNextUrgent(ranked, currentKey)?.key).toBe(ranked[0].key)

    // Stale focus falls back to ranked[0]
    expect(pickNextUrgent(ranked, 'q:STALE_KEY')?.key).toBe(ranked[0].key)
  })

  test('pickPrevItem returns ranked[0] instead of lowest-priority item when currentKey is stale', () => {
    const ranked = rankInbox(makeMultiTeamInbox())
    expect(ranked.length).toBeGreaterThanOrEqual(4)
    expect(ranked[ranked.length - 1].kind).toBe('rule')

    // Stale key with no usable history -> ranked[0], NOT ranked[last]
    expect(pickPrevItem(ranked, 'q:REMOVED_ITEM')?.key).toBe(ranked[0].key)
    expect(pickPrevItem(ranked, 'q:REMOVED_ITEM', ['q:ALSO_GONE'])?.key).toBe(ranked[0].key)

    // Valid key at index 2 without recentKeys steps to index 1
    expect(pickPrevItem(ranked, ranked[2].key)?.key).toBe(ranked[1].key)
  })
})

describe('Correctness 14: rankInbox order-independent multi-team membership, linked notices/issues, and code-point tie-break', () => {
  test('teamFilter is independent of inbox.questions order and retains multi-team cases under every linked team', () => {
    const inboxA = makeMultiTeamInbox()
    const inboxB: StaffInboxView = {
      ...inboxA,
      questions: [...inboxA.questions].reverse(),
    }

    const financeA = rankInbox(inboxA, { teamFilter: 'finance' })
    const financeB = rankInbox(inboxB, { teamFilter: 'finance' })
    expect(financeA.map((r) => r.key)).toEqual(financeB.map((r) => r.key))
    expect(financeA.map((r) => r.key)).toContain('c:C_2A')
    expect(financeA.map((r) => r.team)).toEqual(financeB.map((r) => r.team))

    // C_4B is linked to guest_experience (Q_BOILER) AND maintenance (T_BOILER) -> appears under both!
    const maintKeys = rankInbox(inboxA, { teamFilter: 'maintenance' }).map((r) => r.key)
    const gxKeys = rankInbox(inboxA, { teamFilter: 'guest_experience' }).map((r) => r.key)
    expect(maintKeys).toContain('c:C_4B')
    expect(gxKeys).toContain('c:C_4B')
  })

  test('propagates linked team membership to non-Tier-0 notices (via caseId & ticketId) and non-Tier-0 issues (via caseIds)', () => {
    const inbox = makeMultiTeamInbox()

    const gxKeys = rankInbox(inbox, { teamFilter: 'guest_experience' }).map((r) => r.key)
    expect(gxKeys).toContain('n:N_WAIT_4B')
    expect(gxKeys).toContain('i:iss_boiler_high')

    const maintKeys = rankInbox(inbox, { teamFilter: 'maintenance' }).map((r) => r.key)
    expect(maintKeys).toContain('n:N_WAIT_4B')
    expect(maintKeys).toContain('n:N_CONTRACTOR')
    expect(maintKeys).toContain('i:iss_boiler_high')

    // Unrelated team filter does not include those non-Tier-0 notices/issues
    const financeKeys = rankInbox(inbox, { teamFilter: 'finance' }).map((r) => r.key)
    expect(financeKeys).not.toContain('n:N_WAIT_4B')
    expect(financeKeys).not.toContain('n:N_CONTRACTOR')
    expect(financeKeys).not.toContain('i:iss_boiler_high')
  })

  test('breaks exact tier+score ties using deterministic ASCII code-point order (uppercase before lowercase)', () => {
    const now = '2026-11-28T15:00:00.000Z' as IsoTime
    const inbox: StaffInboxView = {
      updatedAt: now,
      counts: { openCases: 0, waitingGuests: 0, openTickets: 0, questionsOpen: 0 },
      questions: [],
      cases: [],
      issues: [],
      tickets: [],
      notices: [],
      ruleProposals: [
        { ruleProposalId: asId<RuleProposalId>('a_rule'), text: 'Rule a', basedOnCount: 2, proposedAt: now },
        { ruleProposalId: asId<RuleProposalId>('B_rule'), text: 'Rule B', basedOnCount: 2, proposedAt: now },
      ],
    }
    const ranked = rankInbox(inbox)
    // In code-point order, 'r:B_rule' ('B' = 66) sorts before 'r:a_rule' ('a' = 97); localeCompare in en-US sorts 'a' before 'B'.
    expect(ranked.map((r) => r.key)).toEqual(['r:B_rule', 'r:a_rule'])
  })
})

describe('Correctness 17: buildSpokenBrief singular/plural grammar and team-filtered queue counts', () => {
  test('inflects singular counts grammatically in EN and DE for non-question focused items', () => {
    const base = makeMultiTeamInbox()
    const singleInbox: StaffInboxView = {
      ...base,
      counts: { openCases: 1, waitingGuests: 1, openTickets: 0, questionsOpen: 1 },
    }
    const ranked = rankInbox(singleInbox)

    const en = buildSpokenBrief(singleInbox, ranked, { kind: 'case', id: 'C_4B' }, 'en')
    expect(en.text).toContain('1 open decision, 1 waiting guest.')
    expect(en.text).not.toContain('1 open decisions')
    expect(en.text).not.toContain('1 waiting guests')

    const de = buildSpokenBrief(singleInbox, ranked, { kind: 'case', id: 'C_4B' }, 'de-DE')
    expect(de.text).toContain('1 offene Entscheidung, 1 wartender Gast.')
    expect(de.text).not.toContain('1 offene Entscheidungen')
    expect(de.text).not.toContain('1 wartende Gäste')

    // Plural still works
    const enPlural = buildSpokenBrief(base, rankInbox(base), { kind: 'case', id: 'C_4B' }, 'en')
    expect(enPlural.text).toContain('2 open decisions, 2 waiting guests.')
    const dePlural = buildSpokenBrief(base, rankInbox(base), { kind: 'case', id: 'C_4B' }, 'de')
    expect(dePlural.text).toContain('2 offene Entscheidungen, 2 wartende Gäste.')
  })

  test('uses filtered queue counts when ranked is team-filtered and does not claim inbox is clear on an empty team filter', () => {
    const inbox = makeMultiTeamInbox()

    // Maintenance filter has 0 questions and 1 waiting guest (C_4B), whereas unfiltered inbox has 2 questions and 2 waiting guests
    const maintRanked = rankInbox(inbox, { teamFilter: 'maintenance' })
    const maintEn = buildSpokenBrief(inbox, maintRanked, { kind: 'case', id: 'C_4B' }, 'en')
    expect(maintEn.text).toContain('0 open decisions, 1 waiting guest.')

    const maintDe = buildSpokenBrief(inbox, maintRanked, { kind: 'case', id: 'C_4B' }, 'de')
    expect(maintDe.text).toContain('0 offene Entscheidungen, 1 wartender Gast.')

    // Empty team filter (e.g. cleaning) when other teams have open work must NOT say "The inbox is clear"
    const cleaningRanked = rankInbox(inbox, { teamFilter: 'cleaning' })
    expect(cleaningRanked).toHaveLength(0)
    const emptyFilterEn = buildSpokenBrief(inbox, cleaningRanked, undefined, 'en')
    expect(emptyFilterEn.text).not.toContain('The inbox is clear')
    expect(emptyFilterEn.text.toLowerCase()).toContain('filter')

    const emptyFilterDe = buildSpokenBrief(inbox, cleaningRanked, undefined, 'de')
    expect(emptyFilterDe.text).not.toContain('Der Posteingang ist leer')
    expect(emptyFilterDe.text.toLowerCase()).toContain('filter')
  })
})
