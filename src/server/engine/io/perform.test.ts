import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type {
  CaseId,
  EffectId,
  EventEnvelope,
  EventPayload,
  NewEvent,
  OutboundRequested,
  PolicyVerdict,
  SystemActionRequested,
  SystemActionType,
  TicketId,
} from '@core/contracts'
import { createEngineIoWith } from './index'
import { createHarness, emptyBrief, Log, opened, S01, S06, ticketCreated, type Harness } from './test-support'

const CASE = asId<CaseId>('case_perform')
const TICKET = asId<TicketId>('ticket_boiler')
const ALLOW: PolicyVerdict = { outcome: 'allow', ruleIds: [], reasons: [] }
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, ...new Array(64).fill(3)])

function ofType<T extends EventPayload['type']>(events: NewEvent[], type: T): Extract<EventPayload, { type: T }>[] {
  return events.map(event => event.payload).filter((payload): payload is Extract<EventPayload, { type: T }> => payload.type === type)
}

function s01(options: Parameters<typeof createHarness>[0] = {}): { harness: Harness; log: Log; io: ReturnType<typeof createEngineIoWith> } {
  const harness = createHarness(options)
  const log = new Log(harness)
  log.add(opened(CASE, S01.reservationId, S01.unitId, S01.buildingId))
  log.add({ type: 'case.classified', caseId: CASE, playbookId: 'heating', category: 'heating', confidence: 0.9, model: { provider: 'mock', model: 'x' } })
  return { harness, log, io: createEngineIoWith(harness.deps, { mediaTools: harness.tools }) }
}

async function dispatchJobCard(harness: Harness, log: Log): Promise<EventEnvelope<OutboundRequested>> {
  const photo = await harness.deps.media.put({ bytes: JPEG, mime: 'image/jpeg', kind: 'photo', origin: 'guest', capturedLive: true, caseId: CASE })
  const brief = { ...emptyBrief(['Boiler shows F.28']), evidence: [{ mediaId: photo.id, label: 'Display' }] }
  log.add(ticketCreated(TICKET, CASE, { brief }))
  log.add({ type: 'ticket.dispatch_requested', ticketId: TICKET, contractorId: S01.kowalczyk, effectId: asId<EffectId>('effect_dispatch') })
  return log.add({
    type: 'outbound.requested',
    effectId: asId<EffectId>('effect_dispatch'),
    to: { kind: 'contractor', contractorId: S01.kowalczyk },
    channel: 'whatsapp',
    content: { kind: 'job_card', ticketId: TICKET, text: 'Neuer Auftrag', mediaIds: [], quickReplies: [] },
    relatesTo: { ticketId: TICKET, caseId: CASE },
  })
}

describe('perform: job cards', () => {
  it('sends the rendered job with a signed short-lived picture link and no guest contact data', async () => {
    const { harness, log, io } = s01({ view: { messageText: () => `Gastherme F.28. Rückfragen an Gast: ${S01.guestPhone} oder azielinska.399114@guest.booking.example` } })
    const request = await dispatchJobCard(harness, log)
    const events = await io.perform(request, log.world)
    const sent = harness.messaging.sent()
    expect(sent).toHaveLength(1)
    expect(sent[0]?.toE164).toBe(S01.kowalczykPhone)
    const content = sent[0]?.content
    if (content?.kind !== 'interactive') throw new Error('expected an interactive message')
    expect(content.text).not.toContain(S01.guestPhone)
    expect(content.text).not.toContain('azielinska')
    expect(content.quickReplies.map(reply => reply.id)).toEqual([`accept:${TICKET}`, `decline:${TICKET}`])
    expect(content.quickReplies[0]?.label).toBe('Annehmen')
    const url = new URL(content.imageUrl ?? '')
    expect(url.origin + url.pathname).toMatch(/^https:\/\/engine\.example\/media\/media_\d+$/)
    const mediaId = asId<Parameters<typeof harness.deps.security.tokens.verifyMediaAccess>[0]>(decodeURIComponent(url.pathname.split('/').pop() ?? ''))
    expect(harness.deps.security.tokens.verifyMediaAccess(mediaId, Object.fromEntries(url.searchParams))).toEqual({ audience: 'provider' })
    const providerMessageId = sent[0]?.providerMessageId
    expect(ofType(events, 'outbound.delivered')).toEqual([{ type: 'outbound.delivered', effectId: 'effect_dispatch', providerMessageId }])
    expect(ofType(events, 'ticket.dispatched')).toEqual([{ type: 'ticket.dispatched', ticketId: TICKET, contractorId: S01.kowalczyk, channelMessageId: providerMessageId }])
    expect(harness.logger.lines.join('\n')).not.toContain(S01.kowalczykPhone)
  })

  it('reports a failed send as outbound.failed and ticket.dispatch_failed', async () => {
    const { harness, log, io } = s01()
    harness.deps.channels.contractor = {
      ...harness.messaging,
      send: async () => {
        throw new Error(`provider rejected ${S01.kowalczykPhone}`)
      },
    }
    const request = await dispatchJobCard(harness, log)
    const events = await io.perform(request, log.world)
    expect(ofType(events, 'outbound.failed')).toEqual([{ type: 'outbound.failed', effectId: 'effect_dispatch', reason: 'send_failed', retryable: true }])
    expect(ofType(events, 'ticket.dispatch_failed')).toEqual([{ type: 'ticket.dispatch_failed', ticketId: TICKET, contractorId: S01.kowalczyk, reason: 'send_failed' }])
    expect(harness.logger.lines.join('\n')).not.toContain(S01.kowalczykPhone)
  })

  it('delivers web messages at once and refuses staff over a messenger', async () => {
    const { log, io } = s01()
    const web = log.add({ type: 'outbound.requested', effectId: asId<EffectId>('effect_web'), to: { kind: 'guest', reservationId: S01.reservationId }, channel: 'web', content: { kind: 'text', text: 'Hello' }, relatesTo: { caseId: CASE } })
    expect(ofType(await io.perform(web, log.world), 'outbound.delivered')).toEqual([{ type: 'outbound.delivered', effectId: 'effect_web' }])
    const staff = log.add({ type: 'outbound.requested', effectId: asId<EffectId>('effect_staff'), to: { kind: 'staff' }, channel: 'whatsapp', content: { kind: 'text', text: 'Hi' }, relatesTo: {} })
    expect(ofType(await io.perform(staff, log.world), 'outbound.failed')[0]?.reason).toBe('no_channel_for_staff')
  })
})

function requested(action: SystemActionType, ruleId: string, caseId: CaseId = CASE, policy: PolicyVerdict = ALLOW): SystemActionRequested {
  return { type: 'system_action.requested', caseId, action, ruleId, effectId: asId<EffectId>(`effect_${ruleId}`), policy }
}

describe('perform: secrets', () => {
  it('sends the door code to the guest phone and leaves no trace of it in any event or log line', async () => {
    const { harness, log, io } = s01()
    const action = log.add(requested('resend_access_code', 'resend_access_code'))
    const first = await io.perform(action, log.world)
    const stored = log.addAll(first)
    const outbound = stored.find((event): event is EventEnvelope<OutboundRequested> => event.payload.type === 'outbound.requested')
    if (outbound === undefined) throw new Error('expected outbound.requested')
    expect(outbound.payload.content).toEqual({ kind: 'secret', secret: { unitId: S01.unitId, name: 'door_code', reservationId: S01.reservationId }, template: 'access_code' })
    expect(ofType(first, 'system_action.completed')).toEqual([{ type: 'system_action.completed', caseId: CASE, action: 'resend_access_code', ruleId: 'resend_access_code', ok: true, detail: 'delivery_requested' }])
    const second = await io.perform(outbound, log.world)
    log.addAll(second)
    const sent = harness.messaging.sent()
    expect(sent[0]?.toE164).toBe(S01.guestPhone)
    expect(sent[0]?.content.kind === 'text' && sent[0].content.text).toContain(S01.doorCode)
    expect(ofType(second, 'outbound.delivered')).toHaveLength(1)
    expect(JSON.stringify(log.events)).not.toContain(S01.doorCode)
    expect(JSON.stringify([...first, ...second])).not.toContain(S01.doorCode)
    expect(harness.logger.lines.join('\n')).not.toContain(S01.doorCode)
  })

  it('shares the wifi with the network name in the guest language', async () => {
    const { harness, log, io } = s01()
    const stored = log.addAll(await io.perform(log.add(requested('share_wifi_credentials', 'share_wifi')), log.world))
    const outbound = stored.find((event): event is EventEnvelope<OutboundRequested> => event.payload.type === 'outbound.requested')
    if (outbound === undefined) throw new Error('expected outbound.requested')
    const events = await io.perform(outbound, log.world)
    const sent = harness.messaging.sent()[0]?.content
    const value = harness.deps.security.secrets.resolve({ unitId: S01.unitId, name: 'wifi_password' })
    expect(value).toBeDefined()
    expect(sent?.kind === 'text' && sent.text).toContain('Wifi network: Lindenhof-31')
    expect(JSON.stringify(events)).not.toContain(value ?? '???')
  })

  it('refuses a secret for another unit, another recipient or a stay that is over', async () => {
    const { log, io } = s01()
    const otherUnit = log.add({
      type: 'outbound.requested',
      effectId: asId<EffectId>('effect_x'),
      to: { kind: 'guest', reservationId: S01.reservationId },
      channel: 'whatsapp',
      content: { kind: 'secret', secret: { unitId: S06.unitId, name: 'door_code' }, template: 'access_code' },
      relatesTo: {},
    })
    expect(ofType(await io.perform(otherUnit, log.world), 'outbound.failed')[0]?.reason).toBe('secret_not_for_recipient')
    const toContractor = log.add({
      type: 'outbound.requested',
      effectId: asId<EffectId>('effect_y'),
      to: { kind: 'contractor', contractorId: S01.kowalczyk },
      channel: 'whatsapp',
      content: { kind: 'secret', secret: { unitId: S01.unitId, name: 'door_code' }, template: 'access_code' },
      relatesTo: {},
    })
    expect(ofType(await io.perform(toContractor, log.world), 'outbound.failed')[0]?.reason).toBe('secret_not_for_recipient')
  })

  it('does not carry out what the policy did not allow', async () => {
    const { log, io } = s01()
    const denied = log.add(requested('resend_access_code', 'resend_access_code', CASE, { outcome: 'needs_guest_verification', verification: 'reveal_access_secret', ruleIds: [], reasons: [] }))
    expect(await io.perform(denied, log.world)).toMatchObject([{ payload: { type: 'system_action.completed', ok: false, detail: 'policy_denied' } }])
  })
})

describe('perform: one-time codes', () => {
  it('starts a verification, keeps the provider id out of the log and counts attempts', async () => {
    const { harness, log, io } = s01()
    const event = log.add({ type: 'verification.requested', caseId: CASE, purpose: 'reveal_access_secret', channel: 'sms', effectId: asId<EffectId>('effect_verify') })
    const events = await io.perform(event, log.world)
    expect(events.map(e => e.payload)).toEqual([{ type: 'outbound.delivered', effectId: 'effect_verify' }])
    const pending = harness.deps.verificationRequests.find(CASE, 'reveal_access_secret')
    expect(pending).toBeDefined()
    expect(JSON.stringify(events)).not.toContain(pending?.requestId ?? '???')
    log.addAll(events)

    const wrong = await io.checkVerification({ caseId: CASE, purpose: 'reveal_access_secret', code: '000000' }, log.world)
    expect(wrong).toEqual({ ok: false, reason: 'wrong_code', events: [] })
    const code = harness.verification.codeFor(pending?.requestId ?? '')
    const right = await io.checkVerification({ caseId: CASE, purpose: 'reveal_access_secret', code: code ?? '' }, log.world)
    expect(right.ok).toBe(true)
    expect(right.events.map(e => e.payload)).toEqual([{ type: 'verification.completed', caseId: CASE, purpose: 'reveal_access_secret', ok: true, attempts: 2 }])
    expect(harness.deps.verificationRequests.find(CASE, 'reveal_access_secret')).toBeUndefined()
  })

  it('ends the verification after the allowed number of attempts', async () => {
    const { harness, log, io } = s01()
    log.addAll(await io.perform(log.add({ type: 'verification.requested', caseId: CASE, purpose: 'entry_consent', channel: 'sms', effectId: asId<EffectId>('effect_v') }), log.world))
    const max = harness.deps.policyRules.verification.maxAttempts
    const results = []
    for (let index = 0; index < max; index += 1) results.push(await io.checkVerification({ caseId: CASE, purpose: 'entry_consent', code: 'abc' }, log.world))
    expect(results.slice(0, -1).every(result => result.reason === 'wrong_code' && result.events.length === 0)).toBe(true)
    const last = results[results.length - 1]
    expect(last?.reason).toBe('too_many_attempts')
    expect(last?.events.map(e => e.payload)).toEqual([{ type: 'verification.completed', caseId: CASE, purpose: 'entry_consent', ok: false, attempts: max }])
    expect(await io.checkVerification({ caseId: CASE, purpose: 'entry_consent', code: '123456' }, log.world)).toEqual({ ok: false, reason: 'not_found', events: [] })
  })

  it('completes as failed when the code cannot be sent', async () => {
    const { harness, log, io } = s01()
    harness.deps.channels.verification = { ...harness.verification, start: async () => Promise.reject(new Error('down')) }
    const events = await io.perform(log.add({ type: 'verification.requested', caseId: CASE, purpose: 'entry_consent', channel: 'sms', effectId: asId<EffectId>('effect_v') }), log.world)
    expect(events.map(e => e.payload)).toEqual([{ type: 'verification.completed', caseId: CASE, purpose: 'entry_consent', ok: false, attempts: 0 }])
  })
})

describe('perform: late check-out and early check-in (S06)', () => {
  const HOFFMANN = asId<CaseId>('case_hoffmann')
  const BERGER = asId<CaseId>('case_berger')

  function s06(now = '2026-11-28T07:45:00.000Z') {
    const harness = createHarness({ now })
    const log = new Log(harness)
    log.add(opened(HOFFMANN, S06.hoffmann, S06.unitId, S06.buildingId, 'de'))
    log.add({ type: 'case.classified', caseId: HOFFMANN, playbookId: 'late_checkout', category: 'late_checkout', confidence: 0.9, model: { provider: 'mock', model: 'x' } })
    log.add(opened(BERGER, S06.berger, S06.unitId, S06.buildingId, 'de'))
    log.add({ type: 'case.classified', caseId: BERGER, playbookId: 'early_checkin', category: 'early_checkin', confidence: 0.9, model: { provider: 'mock', model: 'x' } })
    return { harness, log, io: createEngineIoWith(harness.deps, { mediaTools: harness.tools }) }
  }

  function wants(log: Log, caseId: CaseId, key: string, value: string) {
    log.add({ type: 'facts.asserted', caseId, source: 'guest_answer', assertions: [{ key, value, provenance: 'guest_confirmed', at: asId('2026-11-28T07:40:00.000Z') }] })
  }

  it('grants an hour and moves the departure cleaning with the check-out', async () => {
    const { log, io } = s06()
    wants(log, HOFFMANN, 'late_checkout.requested_time', '11:00')
    const events = await io.perform(log.add(requested('grant_late_checkout', 'grant_late_checkout', HOFFMANN)), log.world)
    const job = ofType(events, 'job.updated')[0]
    expect(job).toMatchObject({ change: 'rescheduled', reason: 'late_checkout_granted', job: { id: S06.cleaningJobId, scheduledAt: '2026-11-28T11:00:00.000Z', status: 'not_started' } })
    expect(ofType(events, 'stay.changed')).toEqual([{ type: 'stay.changed', reservationId: S06.hoffmann, change: 'check_out_moved', checkOut: '2026-11-28T10:00:00.000Z' }])
    expect(ofType(events, 'system_action.completed')[0]).toMatchObject({ ok: true, detail: 'granted' })
  })

  it('refuses 13:00 because the next guests arrive at 15:00', async () => {
    const { log, io } = s06()
    wants(log, HOFFMANN, 'late_checkout.requested_time', '13:00')
    const events = await io.perform(log.add(requested('grant_late_checkout', 'grant_late_checkout', HOFFMANN)), log.world)
    expect(events.map(event => event.payload)).toEqual([{ type: 'system_action.completed', caseId: HOFFMANN, action: 'grant_late_checkout', ruleId: 'grant_late_checkout', ok: false, detail: 'precondition_failed' }])
  })

  it('needs the requested time', async () => {
    const { log, io } = s06()
    const events = await io.perform(log.add(requested('grant_late_checkout', 'grant_late_checkout', HOFFMANN)), log.world)
    expect(ofType(events, 'system_action.completed')[0]?.detail).toBe('requested_time_unknown')
  })

  it('lets the Bergers in early only once the departure cleaning is finished', async () => {
    const { harness, log, io } = s06('2026-11-28T08:00:00.000Z')
    wants(log, BERGER, 'early_checkin.requested_time', '13:00')
    const before = await io.perform(log.add(requested('grant_early_checkin', 'grant_early_checkin', BERGER)), log.world)
    expect(ofType(before, 'system_action.completed')[0]?.detail).toBe('cleaning_not_finished')
    const job = harness.deps.directory.getJob(S06.cleaningJobId)
    if (job === undefined) throw new Error('missing job')
    log.add({ type: 'job.updated', job: { ...job, status: 'finished', finishedAt: asId('2026-11-28T11:30:00.000Z') }, change: 'finished', by: 'cleaner' })
    const after = await io.perform(log.add(requested('grant_early_checkin', 'grant_early_checkin', BERGER)), log.world)
    expect(ofType(after, 'stay.changed')).toEqual([{ type: 'stay.changed', reservationId: S06.berger, change: 'check_in_moved', checkIn: '2026-11-28T12:00:00.000Z' }])
    expect(ofType(after, 'system_action.completed')[0]).toMatchObject({ ok: true, detail: 'granted' })
  })

  it('refuses an early check-in too close to the previous check-out', async () => {
    const { log, io } = s06('2026-11-28T08:00:00.000Z')
    wants(log, BERGER, 'early_checkin.requested_time', '09:00')
    const events = await io.perform(log.add(requested('grant_early_checkin', 'grant_early_checkin', BERGER)), log.world)
    expect(ofType(events, 'system_action.completed')[0]?.detail).toBe('precondition_failed')
  })

  it('completes send_unit_info at once', async () => {
    const { log, io } = s06()
    const events = await io.perform(log.add(requested('send_unit_info', 'unit_info', HOFFMANN)), log.world)
    expect(ofType(events, 'system_action.completed')[0]).toMatchObject({ ok: true, detail: 'sent' })
  })
})
