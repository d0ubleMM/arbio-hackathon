import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { CaseId, MediaId, ViewDeps } from '@core/contracts'
import { seedReference } from '@data/seed'
import { createDirectory } from '@server/directory'
import { visibilityApi } from './index'
import { S01_TICKET_CHANGE_REASON, s01Until } from './s01-story'
import { AGENT, KOWALCZYK, RECONCILER, S05, S09, Story, at, boilerBrief, fixedClock, viewDeps } from './test-support'

/** Fields the web client needs: the latest change of a ticket, and the pictures of a cleanliness question. */

describe('ticket rows: the latest change in plain words', () => {
  it('S01: with the log, the row says what changed and why', () => {
    const { story, ids } = s01Until('scheduled')
    const inbox = visibilityApi.staffInbox(story.world(), viewDeps(fixedClock('2026-11-28T11:00:00.000Z')), story.events)
    expect(inbox.tickets.find((t) => t.ticketId === ids.ticketId)?.lastChange).toEqual({
      at: '2026-11-28T10:41:00.000Z',
      text: 'Changed: job brief updated',
      reason: S01_TICKET_CHANGE_REASON,
    })
  })

  it('S01: a new time window and deadline are named with their day', () => {
    const { story, ids } = s01Until('scheduled')
    story.add('2026-11-28T12:00:00.000Z', {
      type: 'ticket.updated',
      ticketId: ids.ticketId,
      changes: { window: { from: at('2026-11-29T07:00:00.000Z'), to: at('2026-11-29T09:00:00.000Z') }, dueBy: at('2026-11-29T09:00:00.000Z'), priority: 'high' },
      reason: 'Kowalczyk cannot come today; the guest agreed to tomorrow morning',
    }, RECONCILER)
    const view = visibilityApi.staffCase(story.world(), ids.caseId, story.events, viewDeps(fixedClock('2026-11-28T12:05:00.000Z')))
    expect(view.tickets[0]?.lastChange).toEqual({
      at: '2026-11-28T12:00:00.000Z',
      text: 'Changed: new time window tomorrow 08:00–10:00, due by tomorrow 10:00, priority High',
      reason: 'Kowalczyk cannot come today; the guest agreed to tomorrow morning',
    })
  })

  it('S01: without the log, the row still has the time and the reason', () => {
    const { story, ids } = s01Until('scheduled')
    const row = visibilityApi.staffInbox(story.world(), viewDeps(fixedClock('2026-11-28T11:00:00.000Z'))).tickets.find((t) => t.ticketId === ids.ticketId)
    expect(row?.lastChange).toEqual({ at: '2026-11-28T10:41:00.000Z', text: 'Ticket details changed', reason: S01_TICKET_CHANGE_REASON })
  })

  it('S01 dispatched: a ticket that never changed has no last change', () => {
    const { story, ids } = s01Until('dispatched')
    const row = visibilityApi.staffInbox(story.world(), viewDeps(), story.events).tickets.find((t) => t.ticketId === ids.ticketId)
    expect(row).toBeDefined()
    expect(row?.lastChange).toBeUndefined()
  })

  it('S05/S09: a merge is recognised with and without the log', () => {
    const story = new Story()
    const tobias = story.openCase(S05, '2026-11-28T08:30:00.000Z', { history: false })
    const henrik = story.openCase(S09, '2026-11-28T08:35:00.000Z', { history: false })
    const ticket = (caseId: CaseId) => {
      const ticketId = story.ids.next('ticket')
      story.add('2026-11-28T08:40:00.000Z', {
        type: 'ticket.created',
        ticketId,
        caseIds: [caseId],
        scope: { level: 'unit', unitId: S05.unitId, buildingId: S05.buildingId },
        team: 'maintenance',
        category: 'appliance',
        title: 'Waschmaschine Kanalblick defekt',
        guestLabel: 'A technician looks at the washing machine',
        priority: 'normal',
        needsAccess: true,
        brief: boilerBrief(),
        derivedFrom: { playbookId: 'appliance', playbookVersion: 1, workRuleId: 'repair_washer' },
        dedupeKey: `${ticketId}`,
      }, RECONCILER)
      return ticketId
    }
    const survivor = ticket(tobias)
    const absorbed = ticket(henrik)
    story.add('2026-11-28T08:50:00.000Z', { type: 'ticket.merged', survivorTicketId: survivor, mergedTicketIds: [absorbed], scope: { level: 'building', buildingId: S05.buildingId }, reason: 'Same laundry room for both flats' }, RECONCILER)
    const expected = { at: '2026-11-28T08:50:00.000Z', text: 'Merged with 1 other ticket, now for Kanalblick', reason: 'Same laundry room for both flats' }
    const deps = viewDeps(fixedClock('2026-11-28T09:00:00.000Z'))
    expect(visibilityApi.staffInbox(story.world(), deps, story.events).tickets.find((t) => t.ticketId === survivor)?.lastChange).toEqual(expected)
    expect(visibilityApi.staffInbox(story.world(), deps).tickets.find((t) => t.ticketId === survivor)?.lastChange).toEqual(expected)
  })
})

describe('question cards: the guest picture next to the flat reference picture (S05, Kanalblick Loft)', () => {
  const BATHROOM = asId<MediaId>('ref-kanalblick-loft-bathroom')
  const KITCHEN = asId<MediaId>('ref-kanalblick-loft-kitchen')

  /** Arbio's reference data, with two pictures of the Kanalblick Loft as the last cleaning left it. */
  function depsWithReferencePictures(now: string): ViewDeps {
    const units = seedReference.units.map((u) =>
      u.id === S05.unitId
        ? {
            ...u,
            referenceMedia: [
              { mediaId: KITCHEN, room: 'Kitchen', takenAt: at('2026-11-27T12:00:00.000Z'), source: 'cleaning' as const },
              { mediaId: BATHROOM, room: 'Bathroom', takenAt: at('2026-11-26T12:00:00.000Z'), source: 'cleaning' as const },
            ],
          }
        : u,
    )
    return { ...viewDeps(fixedClock(now)), directory: createDirectory({ ...seedReference, units }) }
  }

  function cleanlinessQuestion(findings: { label: string; room?: string; severity: 'hygiene' | 'minor'; box?: { x: number; y: number; w: number; h: number } }[]) {
    const story = new Story()
    const caseId = story.openCase(S05, '2026-11-28T09:00:00.000Z', { history: false })
    story.add('2026-11-28T09:00:30.000Z', { type: 'case.classified', caseId, playbookId: 'cleanliness', category: 'cleanliness', confidence: 0.9, model: { provider: 'mock', model: 'rules' } })
    const photo = story.ids.next('media')
    story.add('2026-11-28T09:01:00.000Z', { type: 'guest.media_received', caseId, mediaId: photo, kind: 'photo', origin: 'guest', mime: 'image/jpeg', bytes: 10, sha256: 'p', capturedLive: true })
    story.add('2026-11-28T09:02:00.000Z', {
      type: 'media.analyzed',
      caseId,
      mediaId: photo,
      purpose: 'cleanliness',
      verdict: 'significant',
      sameRoom: true,
      findings: findings.map((f) => ({ ...f, mediaId: photo, alsoInReference: false })),
      comparedWith: [BATHROOM],
      openPoints: [],
      model: { provider: 'mock', model: 'vision' },
    })
    story.add('2026-11-28T09:03:00.000Z', { type: 'question.asked', questionId: story.ids.next('question'), caseIds: [caseId], kind: 'approval', subject: { kind: 'free' }, team: 'guest_comms', urgency: 'now', text: 'Send the cleaning again?', why: 'Hygiene finding', bundleKey: 'clean', scopeHint: { level: 'global' } }, AGENT)
    const staff = visibilityApi.staffCase(story.world(), caseId, story.events, viewDeps())
    expect(staff.media.find(item => item.mediaId === photo)?.capturedLive).toBe(false)
    return { story, caseId, photo }
  }

  it('S05: the reference picture of the same room comes from the unit in the directory', () => {
    const box = { x: 0.2, y: 0.3, w: 0.2, h: 0.2 }
    const { story, photo } = cleanlinessQuestion([
      { label: 'Dust on the shelf', room: 'kitchen', severity: 'minor' },
      { label: 'Hair in the shower drain', room: 'bathroom', severity: 'hygiene', box },
    ])
    const card = visibilityApi.staffInbox(story.world(), depsWithReferencePictures('2026-11-28T09:05:00.000Z')).questions[0]
    // The hygiene finding outweighs the dust; its room decides which reference picture is shown.
    expect(card?.media).toEqual({ guestMediaId: photo, referenceMediaId: BATHROOM, box, label: 'Hair in the shower drain' })
  })

  it('S05: a finding the guest confirmed is shown first, one the guest rejected never', () => {
    const { story, caseId, photo } = cleanlinessQuestion([
      { label: 'Hair in the shower drain', room: 'bathroom', severity: 'hygiene' },
      { label: 'Crumbs on the counter', room: 'kitchen', severity: 'minor' },
    ])
    const guest = { kind: 'guest', reservationId: S05.reservationId } as const
    story.add('2026-11-28T09:04:00.000Z', { type: 'finding.confirmed', caseId, mediaId: photo, index: 0, confirmed: false }, guest)
    story.add('2026-11-28T09:04:10.000Z', { type: 'finding.confirmed', caseId, mediaId: photo, index: 1, confirmed: true }, guest)
    const card = visibilityApi.staffInbox(story.world(), depsWithReferencePictures('2026-11-28T09:05:00.000Z')).questions[0]
    expect(card?.media).toEqual({ guestMediaId: photo, referenceMediaId: KITCHEN, label: 'Crumbs on the counter' })
  })

  it('S01: a question about a heating case gets no pictures', () => {
    const { story, ids } = s01Until('dispatched')
    story.add('2026-11-28T09:20:00.000Z', { type: 'question.asked', questionId: story.ids.next('question'), caseIds: [ids.caseId], ticketId: ids.ticketId, kind: 'approval', subject: { kind: 'contractor_cost', ticketId: ids.ticketId }, team: 'local_ops', urgency: 'now', text: 'Approve the weekend call-out?', why: 'Above the limit', bundleKey: 'cost', scopeHint: { level: 'global' } }, AGENT)
    story.add('2026-11-28T09:21:00.000Z', { type: 'ticket.accepted', ticketId: ids.ticketId, contractorId: KOWALCZYK }, { kind: 'contractor', contractorId: KOWALCZYK })
    expect(visibilityApi.staffInbox(story.world(), viewDeps()).questions[0]?.media).toBeUndefined()
  })
})
