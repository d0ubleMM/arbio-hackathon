import { describe, expect, test } from 'vitest'
import { asId, type BuildingId, type CaseId, type IsoTime, type QuestionId, type RuleProposalId, type TicketId, type UnitId } from '../../core/contracts/ids'
import type { StaffInboxView } from '../../core/contracts/views'
import { buildSpokenBrief, itemKey, parseItemKey, pickNextUrgent, pickPrevItem, rankInbox } from './ranking'

function sampleInbox(): StaffInboxView {
  const now = '2026-11-28T15:00:00.000Z' as IsoTime
  return {
    updatedAt: now,
    counts: { openCases: 3, waitingGuests: 5, openTickets: 2, questionsOpen: 3 },
    questions: [
      {
        questionId: asId<QuestionId>('Q_NEXT_SHIFT'),
        kind: 'knowledge',
        team: 'local_ops',
        urgency: 'next_shift',
        text: 'Where is the spare highchair stored?',
        why: 'Not in unit attributes.',
        context: ['Unit 1A asked for a highchair.'],
        waitingGuests: 1,
        waitingSince: '2026-11-28T14:00:00.000Z' as IsoTime,
        caseIds: [asId<CaseId>('C_NORMAL')],
        scopeHint: { level: 'unit', unitId: asId<UnitId>('U1A'), buildingId: asId<BuildingId>('B1') },
        scopeLabel: 'Unit 1A',
      },
      {
        questionId: asId<QuestionId>('Q_SINGLE_APPROVAL'),
        kind: 'approval',
        team: 'guest_experience',
        urgency: 'now',
        text: 'Approve €35 Wi-Fi outage credit for Unit 2A?',
        why: 'Above auto-approve threshold.',
        context: ['Wi-Fi down for 4 hours.'],
        proposal: { answer: 'Approve €35', basis: 'Precedent' },
        amount: { amountMinor: 3500, currency: 'EUR' },
        waitingGuests: 1,
        waitingSince: '2026-11-28T14:30:00.000Z' as IsoTime,
        caseIds: [asId<CaseId>('C_ESCALATED')],
        scopeHint: { level: 'unit', unitId: asId<UnitId>('U2A'), buildingId: asId<BuildingId>('B1') },
        scopeLabel: 'Unit 2A',
      },
      {
        questionId: asId<QuestionId>('Q_BUNDLED'),
        kind: 'approval',
        team: 'guest_experience',
        urgency: 'now',
        text: 'Approve €40 hot water credit for Building Mitte?',
        why: 'Boiler failed across 3 units.',
        context: ['3 guests waiting without hot water.'],
        proposal: { answer: 'Approve €40', basis: 'Building incident' },
        amount: { amountMinor: 4000, currency: 'EUR' },
        waitingGuests: 3,
        waitingSince: '2026-11-28T14:40:00.000Z' as IsoTime,
        caseIds: [asId<CaseId>('C_ESCALATED'), asId<CaseId>('C_NORMAL')],
        scopeHint: { level: 'building', buildingId: asId<BuildingId>('B1') },
        scopeLabel: 'Building Mitte',
      },
    ],
    cases: [
      {
        caseId: asId<CaseId>('C_SAFETY'),
        unitLabel: 'Unit 5C',
        buildingName: 'Building Mitte',
        category: 'gas_or_fire',
        status: 'handed_over',
        headline: 'Guest smells gas near boiler',
        handledBy: 'team',
        signals: ['negative_tone'],
        openedAt: '2026-11-28T14:55:00.000Z' as IsoTime,
        waitingSince: '2026-11-28T14:55:00.000Z' as IsoTime,
        handoverReason: 'safety',
        source: 'guest',
      },
      {
        caseId: asId<CaseId>('C_ESCALATED'),
        unitLabel: 'Unit 2A',
        buildingName: 'Building Mitte',
        category: 'wifi',
        status: 'handed_over',
        headline: 'Wi-Fi completely offline',
        handledBy: 'team',
        signals: ['repeat_contact', 'long_wait'],
        openedAt: '2026-11-28T13:00:00.000Z' as IsoTime,
        waitingSince: '2026-11-28T14:15:00.000Z' as IsoTime,
        handoverReason: 'guest_requested',
        source: 'guest',
      },
      {
        caseId: asId<CaseId>('C_NORMAL'),
        unitLabel: 'Unit 1A',
        buildingName: 'Building Mitte',
        category: 'item_request',
        status: 'waiting_guest',
        headline: 'Highchair request',
        handledBy: 'assistant',
        signals: [],
        openedAt: '2026-11-28T14:00:00.000Z' as IsoTime,
        source: 'guest',
      },
    ],
    issues: [
      {
        issueKey: 'iss_lock_offline',
        kind: 'device_offline',
        category: 'access',
        priority: 'emergency',
        summary: 'Smart lock offline 30 min before check-in',
        unitLabel: 'Unit 3B',
        buildingName: 'Building Nord',
        actBy: '2026-11-28T15:15:00.000Z' as IsoTime,
        status: 'open',
        caseIds: [],
      },
    ],
    tickets: [
      {
        ticketId: asId<TicketId>('T_HIGH'),
        title: 'Reset boiler valve',
        team: 'maintenance',
        scope: { level: 'building', buildingId: asId<BuildingId>('B1') },
        scopeLabel: 'Building Mitte',
        priority: 'high',
        status: 'open',
        nextStep: 'Staff to call backup plumber',
        owner: 'staff',
        dueBy: '2026-11-28T14:45:00.000Z' as IsoTime,
        caseIds: [asId<CaseId>('C_ESCALATED')],
      },
    ],
    notices: [
      {
        id: 'N_SEC',
        kind: 'security',
        text: 'Suspicious prompt injection attempt flagged',
        at: '2026-11-28T14:50:00.000Z' as IsoTime,
        caseId: asId<CaseId>('C_NORMAL'),
      },
    ],
    ruleProposals: [
      {
        ruleProposalId: asId<RuleProposalId>('R1'),
        text: 'Auto-approve €30 Wi-Fi credits going forward?',
        basedOnCount: 5,
        proposedAt: '2026-11-28T12:00:00.000Z' as IsoTime,
      },
    ],
  }
}

describe('inbox priority ranking', () => {
  test('orders Tier 0 critical items, then bundled now questions, single now questions, escalated cases, tickets, next_shift, and rules', () => {
    const ranked = rankInbox(sampleInbox())
    const tiersByKey = new Map(ranked.map((r) => [r.key, r.tier]))

    expect(tiersByKey.get('n:N_SEC')).toBe(0)
    expect(tiersByKey.get('c:C_SAFETY')).toBe(0)
    expect(tiersByKey.get('i:iss_lock_offline')).toBe(0)
    expect(tiersByKey.get('q:Q_BUNDLED')).toBe(1)
    expect(tiersByKey.get('q:Q_SINGLE_APPROVAL')).toBe(2)
    expect(tiersByKey.get('c:C_ESCALATED')).toBe(3)
    expect(tiersByKey.get('t:T_HIGH')).toBe(4)
    expect(tiersByKey.get('q:Q_NEXT_SHIFT')).toBe(5)
    expect(tiersByKey.get('r:R1')).toBe(6)

    // Verify strict monotonic tier ordering
    for (let i = 1; i < ranked.length; i++) {
      expect(ranked[i].tier).toBeGreaterThanOrEqual(ranked[i - 1].tier)
    }
  })

  test('team filter narrows to matching team while retaining Tier 0 safety/security items', () => {
    const ranked = rankInbox(sampleInbox(), { teamFilter: 'maintenance' })
    const keys = ranked.map((r) => r.key)
    expect(keys).toContain('t:T_HIGH')
    expect(keys).toContain('n:N_SEC')
    expect(keys).toContain('c:C_SAFETY')
    expect(keys).not.toContain('q:Q_SINGLE_APPROVAL')
    expect(keys).not.toContain('q:Q_NEXT_SHIFT')
  })

  test('itemKey / parseItemKey round-trip and pickNextUrgent / pickPrevItem behave cleanly', () => {
    expect(parseItemKey(itemKey('issue', 'iss_1'))).toEqual({ kind: 'issue', id: 'iss_1' })
    expect(parseItemKey('badkey')).toBeUndefined()

    const ranked = rankInbox(sampleInbox())
    const first = pickNextUrgent(ranked)
    expect(first?.key).toBe(ranked[0].key)
    const second = pickNextUrgent(ranked, first?.key)
    expect(second?.key).toBe(ranked[1].key)

    const prev = pickPrevItem(ranked, ranked[2].key, [ranked[0].key, ranked[4].key])
    expect(prev?.key).toBe(ranked[4].key)
  })

  test('buildSpokenBrief produces concise localized DE and EN summaries for focused questions', () => {
    const inbox = sampleInbox()
    const ranked = rankInbox(inbox)
    const en = buildSpokenBrief(inbox, ranked, { kind: 'question', id: 'Q_BUNDLED' }, 'en')
    expect(en.text).toContain('3 guests waiting')
    expect(en.text).toContain('40 euros')
    expect(en.text).toContain('Approve €40')

    const de = buildSpokenBrief(inbox, ranked, { kind: 'question', id: 'Q_BUNDLED' }, 'de-DE')
    expect(de.text).toContain('3 Gäste warten')
    expect(de.text).toContain('40 Euro')
    expect(de.text).toContain('Vorschlag')
  })
})
