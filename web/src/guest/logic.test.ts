import { describe, expect, it } from 'vitest'
import type { GuestStep } from '@core/contracts'
import { de, en } from '../app/strings'
import { guestCleanliness, guestHandedOver, guestHandedOverWaiting, guestOnTheWay, guestPlan, guestResolved, guestScheduled, guestWaitingTeam } from '../fixtures/guest'
import { changedStepIds, currentStep, findingAnswer, findingKey, findingVerdict, liveEntryInCard, liveEntryShown, whatsAppChatUrl, videoChatEntry, splitMessages, statusSubline, trackProgress, whoLine, withFindingAnswer } from './logic'

const now = new Date('2026-11-28T14:58:00.000Z')

describe('guest logic', () => {
  it('finds the current step, including a changed one', () => {
    expect(currentStep(guestOnTheWay.steps)?.id).toBe('work')
    expect(currentStep(guestScheduled.steps)?.state).toBe('changed')
    expect(currentStep(guestResolved.steps)).toBeUndefined()
  })

  it('says until when, never just "please wait"', () => {
    expect(statusSubline(guestOnTheWay, now, 'de')).toBe('Ankunft gegen 16:10')
    expect(statusSubline(guestWaitingTeam, now, 'de')).toBe('Antwort bis spätestens 10:40')
    expect(statusSubline(guestResolved, now, 'de')).toBeUndefined()
  })

  it('falls back to the window when the step has no detail', () => {
    const view = { ...guestOnTheWay, steps: [{ id: 'w', label: 'Techniker', state: 'current', window: { from: '2026-11-28T15:00:00.000Z', to: '2026-11-28T16:00:00.000Z' } } as GuestStep] }
    expect(statusSubline(view, now, 'de')).toBe('heute 16:00–17:00')
  })

  it('separates earlier messages', () => {
    const { earlier, recent } = splitMessages(guestOnTheWay.messages)
    expect(earlier.every((m) => m.historical)).toBe(true)
    expect(earlier.length).toBe(4)
    expect(recent.some((m) => m.historical)).toBe(false)
  })

  it('reports steps whose state changed, not the first render', () => {
    const before = new Map(guestPlan.steps.map((s) => [s.id, s.state] as const))
    expect(changedStepIds(new Map(), guestScheduled.steps)).toEqual([])
    expect(changedStepIds(before, guestScheduled.steps).sort()).toEqual(['heater', 'understood', 'work'])
    expect(changedStepIds(new Map(guestScheduled.steps.map((s) => [s.id, s.state] as const)), guestScheduled.steps)).toEqual([])
  })

  it('computes the filled share of the track', () => {
    expect(trackProgress(guestResolved.steps)).toBe(1)
    expect(trackProgress(guestOnTheWay.steps)).toBeCloseTo(2 / 4)
  })

  it('says a person took over only once a colleague really has the case', () => {
    expect(guestHandedOver.teamState).toBe('with_person')
    expect(whoLine(guestHandedOver)).toEqual({ team: true, name: 'guest.whoTeam', sub: 'guest.whoTeamSub' })
    expect(guestHandedOverWaiting.teamState).toBe('waiting')
    expect(whoLine(guestHandedOverWaiting)).toEqual({ team: true, name: 'guest.whoTeamWaiting', sub: 'guest.whoTeamWaitingSub' })
    // An older server without teamState: never claim that someone took over.
    const { teamState: _, ...unknown } = guestHandedOver
    expect(whoLine(unknown).sub).toBe('guest.whoTeamWaitingSub')
    expect(whoLine(guestOnTheWay)).toEqual({ team: false, name: 'guest.whoAssistant', sub: 'guest.whoAssistantSub' })
  })

  it('words the waiting state without a takeover, in both languages', () => {
    for (const strings of [de, en]) {
      expect(strings['guest.whoTeamWaitingSub']).toBeTruthy()
      expect(strings['guest.whoTeamWaitingSub']).not.toBe(strings['guest.whoTeamSub'])
    }
    expect(de['guest.whoTeamWaitingSub']).not.toMatch(/übernommen/)
    expect(en['guest.whoTeamWaitingSub']).not.toMatch(/taken over/)
  })

  it('records a finding answer in fixture mode, only for that finding', () => {
    const plan = guestCleanliness.plan
    const first = plan?.findings[0]
    expect(first).toBeDefined()
    const next = withFindingAnswer(guestCleanliness, first!.mediaId, first!.index, false)
    expect(next.plan?.findings[0]?.confirmed).toBe(false)
    expect(next.plan?.findings.slice(1).every((f) => f.confirmed === undefined)).toBe(true)
    expect(guestCleanliness.plan?.findings[0]?.confirmed).toBeUndefined()
    expect(withFindingAnswer(guestCleanliness, 'med-unknown', 0, true)).toEqual(guestCleanliness)
  })

  it('gives every fixture finding its index in the media analysis', () => {
    for (const view of [guestPlan, guestCleanliness]) for (const finding of view.plan?.findings ?? []) expect(Number.isInteger(finding.index)).toBe(true)
  })
})

describe('live video call', () => {
  it('opens only a WhatsApp conversation, with optional prepared text', () => {
    const chat = 'https://wa.me/447700900100'
    expect(whatsAppChatUrl(chat)).toBe(chat)
    expect(whatsAppChatUrl(chat + '?text=Please%20send%20a%20video%20link')).toBe(chat + '?text=Please%20send%20a%20video%20link')
    for (const other of [undefined, '/live/?token=fixture', 'https://example.invalid', 'https://wa.me/', 'https://wa.me/share',
      'https://user@wa.me/447700900100', chat + '?token=fixture', chat + '#fixture']) expect(whatsAppChatUrl(other)).toBeUndefined()
  })

  it('offers a separate join step only for the same WhatsApp sandbox chat', () => {
    const chat = 'https://wa.me/447700900100'
    const url = chat + '?text=START%20fixture%0AVideo'
    const sandboxJoinUrl = chat + '?text=Join%20fixture'
    const entry = { step: 'pair' as const, url, sandboxJoinUrl }
    expect(videoChatEntry(entry)).toEqual(entry)
    expect(videoChatEntry({ step: 'request', url })).toEqual({ step: 'request', url })
    expect(videoChatEntry({ step: 'pair', url })).toEqual({ step: 'pair', url })
    for (const invalid of [chat, 'https://example.invalid', 'https://wa.me/447700900101?text=Join', url]) {
      expect(videoChatEntry({ ...entry, sandboxJoinUrl: invalid })).toBeUndefined()
    }
    expect(videoChatEntry({ ...entry, step: 'request' })).toBeUndefined()
  })

  it('offers the call on every open case, once: not in the card when the your-turn card already has it', () => {
    expect(liveEntryShown(guestOnTheWay)).toBe(true)
    expect(liveEntryShown(guestResolved)).toBe(false)
    expect(liveEntryInCard(guestOnTheWay)).toBe(true)
    expect(liveEntryInCard({ ...guestOnTheWay, pendingAsk: { kind: 'live_session', prompt: 'p', openPoints: [] } })).toBe(false)
    expect(liveEntryInCard({ ...guestOnTheWay, canStartLiveSession: true, pendingAsk: { kind: 'media', purpose: 'device_error', prompt: 'p', maxVideoSeconds: 45 } })).toBe(false)
    expect(liveEntryInCard({ ...guestOnTheWay, canStartLiveSession: false, pendingAsk: { kind: 'media', purpose: 'device_error', prompt: 'p', maxVideoSeconds: 45 } })).toBe(true)
  })

  it('has the entry and its texts in German and English, without dashes as punctuation', () => {
    for (const key of ['guest.liveCall', 'guest.liveCallSub', 'guest.liveDemo', 'guest.liveUnavailable', 'guest.camera', 'guest.mediaTitle', 'guest.voiceHint', 'guest.voiceToggle'] as const) {
      for (const text of [de[key], en[key]]) {
        expect(text).not.toMatch(/[\u2013\u2014]| - /)
      }
    }
    expect(de['guest.liveCall']).toBe('KI-Videochat starten')
    expect(en['guest.liveCall']).toBe('Start AI video chat')
    expect(de['guest.liveWhatsApp']).toBe('Video über WhatsApp anfragen')
    expect(en['guest.liveWhatsApp']).toBe('Request video on WhatsApp')
  })
})

describe('"Ist es das?" on the plan card', () => {
  const finding = guestCleanliness.plan!.findings[1]!

  it('sends the verdict as the guest answer of kind finding, with the media index, not the card position', () => {
    const moved = { ...finding, index: 7 }
    expect(findingAnswer(moved, true)).toEqual({ kind: 'finding', mediaId: finding.mediaId, index: 7, confirmed: true })
    expect(findingAnswer(finding, false)).toEqual({ kind: 'finding', mediaId: finding.mediaId, index: finding.index, confirmed: false })
  })

  it('shows the answer the server recorded, and the guest\'s own while it is on its way or being changed', () => {
    expect(findingVerdict({ ...finding, confirmed: undefined }, {})).toBeUndefined()
    expect(findingVerdict({ ...finding, confirmed: true }, {})).toBe('yes')
    expect(findingVerdict({ ...finding, confirmed: false }, {})).toBe('no')
    expect(findingVerdict({ ...finding, confirmed: true }, { [findingKey(finding)]: 'no' })).toBe('no')
    expect(findingVerdict({ ...finding, confirmed: true }, { [findingKey(finding)]: null })).toBeUndefined()
    expect(findingVerdict({ ...finding, confirmed: undefined }, { [findingKey({ ...finding, index: finding.index + 1 })]: 'yes' })).toBeUndefined()
  })
})
