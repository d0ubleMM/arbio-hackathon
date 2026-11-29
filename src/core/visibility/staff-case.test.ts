import { describe, expect, it } from 'vitest'
import { asId, type StaffId } from '@core/contracts'
import { visibilityApi } from './index'
import { S01_TICKET_CHANGE_REASON, s01Until } from './s01-story'
import { AGENT, S01, S02, TOMAS, Story, fixedClock, viewDeps } from './test-support'

/** S01 as the back office sees it: everything, with provenance and reasons. */

function s01Staff() {
  const { story, ids } = s01Until('scheduled')
  story.add('2026-11-28T10:50:00.000Z', { type: 'case.handed_over', caseId: ids.caseId, reason: 'guest_distress', summary: ['Toddler, 15 °C, second F.28 in 17 days'] }, AGENT)
  story.add('2026-11-28T10:51:00.000Z', { type: 'case.taken_over', caseId: ids.caseId, staffId: TOMAS }, { kind: 'staff', staffId: TOMAS })
  story.add('2026-11-28T10:52:00.000Z', { type: 'staff.message_sent', caseId: ids.caseId, staffId: TOMAS, messageId: story.ids.next('message'), text: 'Two more heaters are on the way.' }, { kind: 'staff', staffId: TOMAS })
  const other = story.openCase(S02, '2026-11-28T10:53:00.000Z')
  return { story, ids, other }
}

describe('staff case view (S01)', () => {
  it('S01: guest, place, summary with the handover, facts with provenance', () => {
    const { story, ids } = s01Staff()
    const view = visibilityApi.staffCase(story.world(), ids.caseId, story.events, viewDeps(fixedClock('2026-11-28T11:00:00.000Z')))
    expect(view).toMatchObject({ guestName: 'Anna Zielińska', unitLabel: 'Lindenhof Loft 31', buildingName: 'Lindenhof (Back building)', unitId: S01.unitId, handledBy: 'team', status: 'handed_over', category: 'heating' })
    expect(view.summary).toEqual([
      'No heating and no hot water since the night; the boiler shows F.28 again after one reset.',
      'Your son is 2 years old and it is 15 °C.',
      'Handover (guest_distress):',
      'Toddler, 15 °C, second F.28 in 17 days',
    ])
    // Values in words from the playbook (heating.scope 'unit'); free text stays as it was written.
    expect(view.facts.find((f) => f.key === 'heating.scope')).toMatchObject({ label: 'Heating system', value: 'The apartment’s own heating', provenance: 'system' })
    expect(view.facts.find((f) => f.key === 'heating.error_code')).toMatchObject({ value: 'F.28', provenance: 'inferred' })
  })

  it('S01: every fact has a plain-word label from the playbook, never a raw key where the playbook has words', () => {
    const { story, ids } = s01Staff()
    const facts = visibilityApi.staffCase(story.world(), ids.caseId, story.events, viewDeps()).facts
    const byKey = Object.fromEntries(facts.map((f) => [f.key, f]))
    expect(byKey['heating.status']).toMatchObject({ label: 'Heating', provenance: 'inferred' })
    expect(byKey['household.small_child']).toMatchObject({ label: 'Small child in the apartment', value: true })
    expect(byKey['heating.status']?.value).not.toBe('all_cold')
    for (const fact of facts) {
      expect(fact.label).toBeDefined()
      expect(fact.label).not.toContain('{{')
    }
  })

  it('S01: messages keep who sent them, history and automatic replies included', () => {
    const { story, ids } = s01Staff()
    const view = visibilityApi.staffCase(story.world(), ids.caseId, story.events, viewDeps())
    const lena = view.messages.find((m) => m.sentBy === 'Lena Hartmann')
    expect(lena).toMatchObject({ from: 'staff', historical: true })
    expect(view.messages.filter((m) => m.from === 'automation').length).toBe(5)
    expect(view.messages.at(-1)).toMatchObject({ from: 'staff', sentBy: 'Tomás Ribeiro', text: 'Two more heaters are on the way.' })
    expect(view.messages.at(-1)?.historical).toBeUndefined()
  })

  it('S01: tickets, decisions and a readable timeline with reasons, only from events of this case', () => {
    const { story, ids } = s01Staff()
    const view = visibilityApi.staffCase(story.world(), ids.caseId, story.events, viewDeps(fixedClock('2026-11-28T11:00:00.000Z')))
    expect(view.tickets).toHaveLength(1)
    expect(view.tickets[0]).toMatchObject({ contractorName: 'Haustechnik Kowalczyk', status: 'scheduled', scopeLabel: 'Lindenhof Loft 31' })
    expect(view.decisions).toEqual([
      expect.objectContaining({ chosen: { type: 'propose_plan' }, allowedCount: 2, confidence: 0.88, model: 'mock/rules', executed: true }),
    ])
    const updated = view.timeline.find((e) => e.type === 'ticket.updated')
    expect(updated).toMatchObject({ actor: 'agent', reason: S01_TICKET_CHANGE_REASON })
    const decision = view.timeline.find((e) => e.type === 'decision.recorded')
    expect(decision?.text).toBe('Agent chose to propose the plan; policy: allow')
    expect(decision?.reason).toContain('Toddler in a cold flat')
    expect(view.timeline.find((e) => e.type === 'ticket.dispatched')?.text).toBe('Job sent to Haustechnik Kowalczyk')
    expect(view.timeline.find((e) => e.type === 'case.handed_over')?.reason).toBe('guest distress')
    expect(view.timeline.find((e) => e.type === 'case.taken_over')?.text).toBe('Tomás Ribeiro took over')
    // The other guest's case (S02) is in the log but not in this timeline.
    expect(view.timeline.filter((e) => e.type === 'case.opened')).toHaveLength(1)
    expect(view.timeline.map((e) => e.seq)).toEqual([...view.timeline.map((e) => e.seq)].sort((a, b) => a - b))
  })

  it('S01: every event type in the story has a readable line, not just its type', () => {
    const { story, ids } = s01Until('resolved')
    const view = visibilityApi.staffCase(story.world(), ids.caseId, story.events, viewDeps())
    for (const entry of view.timeline) expect(entry.text).not.toBe(entry.type.replace(/[_.]+/g, ' '))
  })

  it('resolves session-hash takeovers in Verlauf to the staff actor name instead of leaking a 64-char hex hash', () => {
    const { story, ids } = s01Until('scheduled')
    const sessionHash = asId<StaffId>('e2f6ad1a5cebee29864905a9c4739e08888e6c87309e714d6447e0f53580e40a')
    const unknownHash = asId<StaffId>('0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef')
    story.add('2026-11-28T10:51:00.000Z', { type: 'case.taken_over', caseId: ids.caseId, staffId: sessionHash }, { kind: 'staff', staffId: TOMAS })
    story.add('2026-11-28T10:52:00.000Z', { type: 'case.taken_over', caseId: ids.caseId, staffId: unknownHash }, { kind: 'staff', staffId: unknownHash })
    const view = visibilityApi.staffCase(story.world(), ids.caseId, story.events, viewDeps())
    const taken = view.timeline.filter((e) => e.type === 'case.taken_over').map((e) => e.text)
    expect(taken).toEqual(['Tomás Ribeiro took over', 'Back office took over'])
    for (const entry of view.timeline) {
      expect(entry.text).not.toMatch(/[0-9a-f]{64}/)
    }
  })

  it('throws for a case that does not exist', () => {
    const story = new Story()
    expect(() => visibilityApi.staffCase(story.world(), story.ids.next('case'), [], viewDeps())).toThrow(/case not found/)
  })
})
