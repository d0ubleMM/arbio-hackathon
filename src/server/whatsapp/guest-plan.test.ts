import { describe, expect, it } from 'vitest'
import type { GuestPlanCard, PlanId } from '../../core/contracts'
import { planPrompt, planReply, samePlanDraft, type PlanReply, type PlanReplyDraft } from './guest-plan'

const zone = 'Europe/Berlin'
const now = new Date('2026-11-28T16:00:00Z')
const slot = '2026-11-29T07:00:00.000Z/2026-11-29T11:00:00.000Z'
const slot2 = '2026-11-29T13:00:00.000Z/2026-11-29T17:00:00.000Z'
const plan: GuestPlanCard = {
  planId: 'plan-a' as PlanId,
  version: 1,
  status: 'awaiting_confirmation',
  understanding: ['Heizung ist ausgefallen.'],
  steps: [{ label: 'Techniker prüft die Heizung.' }],
  findings: [],
  asks: [
    {
      id: 'access',
      kind: 'entry_consent',
      question: 'Darf der Techniker hinein, wenn du nicht da bist?',
      options: [
        { id: 'guest_present', label: 'Nur wenn ich da bin' },
        { id: 'entry_consented', label: 'Ja, auch wenn ich nicht da bin' },
      ],
    },
    {
      id: 'presence_window',
      kind: 'presence_window',
      question: 'Wann passt es?',
      options: [
        { id: slot, label: 'Morgen 08:00–12:00' },
        { id: slot2, label: 'Morgen 14:00–18:00' },
      ],
    },
  ],
}
function mustPrompt(r: PlanReply) {
  expect(r.kind).toBe('prompt')
  if (r.kind !== 'prompt') throw Error('Expected plan prompt')
  return r
}
const start = () => mustPrompt(planPrompt(plan, 'de', now, undefined, zone))
const turn = (draft: PlanReplyDraft, text: string, at = now) => planReply(plan, 'de', at, draft, text, zone)
const timePrompt = () => mustPrompt(turn(start().draft, '2'))
const review = () => mustPrompt(turn(timePrompt().draft, '1'))

describe('WhatsApp plan replies', () => {
  it('confirms a simple presented plan in one reply; a complex plan needs explicit choices and final confirmation', () => {
    const plain = { ...plan, asks: [] }
    const p = mustPrompt(planPrompt(plain, 'en', now, undefined, zone))
    expect(planReply(plain, 'en', now, p.draft, 'Yes.', zone)).toEqual({ kind: 'confirm', answers: {} })
    expect(turn(start().draft, 'Ja!')).toEqual(start())
    expect(timePrompt().draft.answers).toEqual(['entry_consented'])
    expect(turn(start().draft, 'Option 2.')).toEqual(timePrompt())
    expect(mustPrompt(turn(start().draft, 'Nein')).draft.step).toBe('correct')
    expect(review().text).toContain('Ja, auch wenn ich nicht da bin')
    expect(review().text).toContain('29.11.2026')
    expect(turn(review().draft, 'Ja')).toEqual({ kind: 'confirm', answers: { access: 'entry_consented', presence_window: slot } })
  })
  it('accepts an exact option label and keeps a refusal distinct from away-entry permission', () => {
    const t = mustPrompt(turn(start().draft, 'Nur wenn ich da bin'))
    const confirm = mustPrompt(turn(t.draft, '2'))
    expect(turn(confirm.draft, 'bestätigen')).toEqual({
      kind: 'confirm',
      answers: { access: 'guest_present', presence_window: slot2 },
    })
    expect(turn(start().draft, 'Ja, aber bitte nicht während meiner Abwesenheit.')).toEqual(start())
  })
  it('supports a specific local time inside an offer, returns outside times as corrections and never silently rounds', () => {
    const time = timePrompt()
    const exact = mustPrompt(turn(time.draft, 'morgen 09:10–10:25'))
    expect(turn(exact.draft, 'ja')).toEqual({
      kind: 'confirm',
      answers: { access: 'entry_consented', presence_window: '2026-11-29T08:10:00.000Z/2026-11-29T09:25:00.000Z' },
    })
    expect(turn(time.draft, '2026-11-29 12:15–13:00')).toMatchObject({ kind: 'correct', text: expect.stringContaining('12:15') })
    expect(turn(time.draft, '29.11.2026 09:10–10:25')).toEqual(exact)
    expect(turn(time.draft, '2026-11-29T09:10:00+01:00/2026-11-29T10:25:00+01:00')).toEqual(exact)
    for (const invalid of [
      'nachmittags',
      '31.11.2026 10–13',
      '2026-02-31T10:00Z/2026-03-03T13:00Z',
      'morgen 09:80–10:30',
      'morgen 12–8',
    ]) {
      expect(turn(time.draft, invalid)).toEqual(time)
    }
    const initialNoZone = mustPrompt(planPrompt(plan, 'de', now))
    const withoutZone = mustPrompt(planReply(plan, 'de', now, initialNoZone.draft, '1'))
    expect(planReply(plan, 'de', now, withoutZone.draft, 'tomorrow 09:00–10:00')).toEqual(withoutZone)
  })
  it('resolves tomorrow against the signed message time while checking expiry at processing time', () => {
    const sent = new Date('2026-11-28T23:58:00+01:00')
    const processed = new Date('2026-11-29T00:03:00+01:00')
    const draft = timePrompt().draft
    const selected = mustPrompt(planReply(plan, 'de', processed, draft, 'morgen 14–15', zone, sent))
    expect(selected.draft).toMatchObject({
      step: 'confirm', answers: ['entry_consented', '2026-11-29T13:00:00.000Z/2026-11-29T14:00:00.000Z'],
    })
    const afterWindow = new Date('2026-11-29T15:01:00+01:00')
    expect(mustPrompt(planReply(plan, 'de', afterWindow, draft, 'morgen 14–15', zone, sent)).draft.step).toBe('ask')
  })
  it('rejects nonexistent or repeated local wall times at daylight-saving transitions', () => {
    for (const [at, input] of [
      ['2026-03-28T10:00Z', 'morgen 02:15–03:30'],
      ['2026-10-24T10:00Z', 'morgen 02:15–03:30'],
    ]) {
      const date = new Date(at!)
      const p = mustPrompt(planPrompt(plan, 'de', date, undefined, zone))
      const times = mustPrompt(planReply(plan, 'de', date, p.draft, '1', zone))
      expect(planReply(plan, 'de', date, times.draft, input!, zone)).toEqual(times)
    }
  })
  it('can request a correction immediately or ask for it after rejecting the summary', () => {
    expect(turn(start().draft, 'Ändern: Der Heizkörper steht im Bad.')).toEqual({
      kind: 'correct',
      text: 'Der Heizkörper steht im Bad.',
    })
    const prompt = mustPrompt(turn(review().draft, 'nein'))
    expect(prompt.draft.step).toBe('correct')
    expect(turn(prompt.draft, 'Die Wartung passt am Dienstag.')).toEqual({
      kind: 'correct',
      text: 'Die Wartung passt am Dienstag.',
    })
    expect(turn(prompt.draft, 'ja')).toEqual(prompt)
  })
  it('requires the exact proposal and delivered step; does not consume a confirmation against changed content', () => {
    const previous = review().draft
    for (const newer of [
      { ...plan, version: 2 },
      { ...plan, steps: [] },
      { ...plan, asks: [plan.asks[1]!, plan.asks[0]!] },
    ]) {
      const p = mustPrompt(planReply(newer, 'de', now, previous, 'ja', zone))
      expect(p.draft.answers).toEqual([])
      expect(samePlanDraft(previous, p.draft)).toBe(false)
    }
    expect(turn({ ...previous, answers: ['invented', slot] }, 'ja')).toEqual(start())
    expect(planReply(plan, 'de', now, undefined, '2', zone)).toEqual(start())
    expect(samePlanDraft(previous, JSON.parse(JSON.stringify(previous)))).toBe(true)
    expect(samePlanDraft(start().draft, previous)).toBe(false)
    expect(planReply({ ...plan, status: 'confirmed' }, 'de', now, previous, 'ja', zone).kind).toBe('web')
  })
  it('rechecks expiry before confirmation without renumbering options or accepting an earlier step', () => {
    const at = new Date('2026-11-29T11:00:00Z')
    const stale = mustPrompt(turn(review().draft, 'ja', at))
    expect(stale.draft).toMatchObject({ step: 'ask', answers: ['entry_consented'] })
    expect(stale.text).toContain('2.')
    expect(stale.text).not.toContain('\n1.')
    expect(turn(stale.draft, '1', at)).toEqual(stale)
    const fresh = mustPrompt(turn(stale.draft, '2', at))
    expect(turn(fresh.draft, 'Ja', at)).toMatchObject({ kind: 'confirm', answers: { presence_window: slot2 } })
    expect(mustPrompt(turn(fresh.draft, 'Ja', new Date('2026-11-29T17:00:00Z'))).draft.step).toBe('correct')
  })
  it('keeps unsupported/ambiguous choices, rejected findings and oversize text in a chat correction path', () => {
    const small = {
      ...plan,
      asks: [
        {
          id: 'colour',
          kind: 'choice' as const,
          question: 'Pick a colour',
          options: [
            { id: 'a', label: 'Almond' },
            { id: 'b', label: 'Almond' },
          ],
        },
      ],
    }
    const current = mustPrompt(planPrompt(small, 'en', now))
    expect(planReply(small, 'en', now, current.draft, 'almond')).toEqual(current)
    expect(mustPrompt(planReply(small, 'en', now, current.draft, '2')).draft.answers).toEqual(['b'])
    for (const unusual of [
      { ...small, asks: [{ ...small.asks[0]!, options: [] }] },
      { ...plan, understanding: ['A'.repeat(4000)] },
      { ...plan, findings: [{ label: 'wrong part', index: 0, mediaId: 'm' as never, confirmed: false }] },
      { ...plan, asks: [{ ...plan.asks[0]!, options: [{ id: 'unknown', label: 'yes' }] }] },
      { ...plan, asks: [plan.asks[0]!, { ...plan.asks[0]!, id: 'second-access' }] },
    ]) {
      const p = mustPrompt(planPrompt(unusual, 'en', now))
      expect(p.draft.step).toBe('correct')
      expect(planReply(unusual, 'en', now, p.draft, 'Please arrange a different visit')).toEqual({
        kind: 'correct',
        text: 'Please arrange a different visit',
      })
    }
  })
})
