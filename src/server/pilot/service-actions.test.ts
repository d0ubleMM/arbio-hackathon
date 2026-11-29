import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { asId, isoTime, type StaffId } from '../../core/contracts/ids'
import { SERVICE_VOUCHER } from '../../core/contracts/service-recovery'
import type { NewEvent, VerificationService } from '../../core/contracts'
import { seedPolicyRules } from '../../../data/seed/policy'
import { VonageError } from '../../adapters/vonage/errors'
import type { PolicyRules } from '../../core/contracts/policy'
import { normalizeE164 } from '../directory'
import { deferred } from '../engine/test-support'
import { createPilotApp } from './app'
import { PILOT_DIRECT_COOKIE } from './login-transport'
import { loadPilotReference } from './reference'
import { openPilotStore } from './store'
import { mainCaseFact, pilotTicketActor } from './main-ownership'

const origin = 'http://127.0.0.1:8801'
const amount = { currency: 'EUR', amountMinor: 500 } as const

async function fixture(mode: 'vonage' | 'demo' = 'vonage', policyRules?: PolicyRules) {
  const dir = mkdtempSync(join(tmpdir(), 'pilot-voucher-'))
  let time = Date.parse('2026-11-28T14:00:00Z')
  const store = openPilotStore(':memory:', { clock: { now: () => new Date(time) } })
  onTestFinished(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const { reference } = loadPilotReference()
  const stay = reference.reservations.find(r => r.status === 'in_house' &&
    reference.guests.some(g => g.id === r.guestId && g.phoneE164 && normalizeE164(g.phoneE164)))!
  const phone = normalizeE164(reference.guests.find(g => g.id === stay.guestId)!.phoneE164!)!
  const unit = reference.units.find(u => u.id === stay.unitId)!
  const verification: VerificationService = {
    start: vi.fn(async () => ({ requestId: 'fixture-provider-private-id' })),
    check: vi.fn<VerificationService['check']>(async ({ code }) => code === '431089' ? { ok: true } : { ok: false, reason: 'wrong_code' }),
    cancel: vi.fn(async () => {}),
  }
  const { app } = createPilotApp({ origin, store, policyRules, passcode: 'test-staff-access-code', mediaDir: join(dir, 'media'),
    verifyProvider: { mode, recipient: id => id === stay.id ? phone : undefined, verification } })
  const caseId = await store.openCase({ reservationId: stay.id, unitId: unit.id, buildingId: unit.buildingId, language: 'en' })
  const token = store.tokens.issueGuestToken(stay.id).token
  const actor = { kind: 'system', component: 'service-fixture' } as const
  const qid = store.ids.next('question')
  const prepared: NewEvent[] = [
    { actor: { kind: 'guest', reservationId: stay.id }, payload: { type: 'guest.message_received', caseId, messageId: store.ids.next('message'),
      text: 'The tap is dripping.', via: 'live_session', mediaIds: [], voiceSource: 'call', serviceReply: false,
      voiceEmotion: { model: 'fixture', label: 'upset', confidence: 0.9 } } },
    { actor, payload: { type: 'compensation.proposed', caseId, ruleId: SERVICE_VOUCHER, kind: 'voucher', requested: amount,
      policy: { outcome: 'allow', ruleIds: [], reasons: [] } } },
    { actor, payload: { type: 'compensation.decided', caseId, ruleId: SERVICE_VOUCHER, approved: true, by: 'policy', amount } },
    { actor, payload: { type: 'question.asked', questionId: qid, caseIds: [caseId], kind: 'other', subject: { kind: 'free' },
      text: 'Offer the approved service voucher.', why: 'Current service recovery', bundleKey: 'service/deliver-voucher/' + caseId,
      team: 'guest_experience', urgency: 'now', scopeHint: { level: 'unit', unitId: unit.id, buildingId: unit.buildingId } } },
  ]
  await store.engine.submit(prepared)
  const staffId = asId<StaffId>('fixture-office-session')
  const staffCookie = PILOT_DIRECT_COOKIE + '=' + store.tokens.issueStaffSession(staffId).sessionId
  const guest = '/api/pilot/g/' + token + '/cases/' + caseId
  const staff = '/api/pilot/cases/' + caseId
  const headers = { cookie: staffCookie, origin, 'x-requested-with': 'backoffice' }
  const post = (url: string, body: unknown, extra: Record<string, string> = {}) => app.request(origin + url, {
    method: 'POST', headers: { origin, 'content-type': 'application/json', ...extra }, body: JSON.stringify(body),
  })
  const offer = () => post(staff + '/service/questions/' + qid, { action: 'offer' }, headers)
  const guestView = async () => (await app.request(origin + guest + '/pilot')).json()
  const advance = (ms: number) => { time += ms }
  return { app, store, caseId, staff, staffId, headers, guest, qid, post, offer, guestView, verification, phone, token, advance }
}

it('lets authorized staff complete a review of an unclear spoken checkout response', async () => {
  const f = await fixture()
  const questionId = f.store.ids.next('question')
  const stayCase = f.store.engine.world().cases[f.caseId]!
  await f.store.engine.submit([{ actor: { kind: 'system', component: 'checkout-review' }, payload: {
    type: 'question.asked', questionId, caseIds: [f.caseId], kind: 'other', subject: { kind: 'free' },
    text: 'Please check the follow-up reply.', why: 'Spoken reply needs staff review.', team: 'guest_experience',
    urgency: 'now', scopeHint: { level: 'unit', unitId: stayCase.unitId, buildingId: stayCase.buildingId },
    bundleKey: 'service/review/' + f.caseId + '/awaiting_response',
  } }])
  const path = f.staff + '/service/questions/' + questionId
  expect((await f.post(path, { action: 'done' })).status).toBe(401)
  expect((await f.post(path, { action: 'done' }, f.headers)).status).toBe(200)
  expect(f.store.engine.world().questions[questionId]?.answer?.value).toBe('done')
})

it('uses the configured voucher ceiling for the same staff delivery and guest view', async () => {
  const f = await fixture('vonage', { ...seedPolicyRules, money: { ...seedPolicyRules.money,
    serviceRecoveryVoucher: { currency: 'EUR', amountMinor: 100 },
  } })
  expect((await f.offer()).status).toBe(409)
  expect(await f.guestView()).not.toHaveProperty('serviceVoucher')
})

it('allows another SMS after a definite refusal while keeping the hourly attempt budget', async () => {
  const f = await fixture()
  expect((await f.offer()).status).toBe(200)
  vi.mocked(f.verification.start).mockRejectedValue(new VonageError({ kind: 'auth', retryable: false, operation: 'verify.start', status: 401 }))
  const start = () => f.post(f.guest + '/service/voucher/verification/start', {})
  for (let i = 0; i < 3; i++) expect((await start()).status).toBe(503)
  expect((await start()).status).toBe(429)
  expect(f.verification.start).toHaveBeenCalledTimes(3)
})

it('reserves the SMS cooldown if delivery was ambiguous', async () => {
  const f = await fixture()
  expect((await f.offer()).status).toBe(200)
  vi.mocked(f.verification.start).mockRejectedValueOnce(new VonageError({ kind: 'network', retryable: true, operation: 'verify.start' }))
  const start = () => f.post(f.guest + '/service/voucher/verification/start', {})
  expect((await start()).status).toBe(503)
  expect((await start()).status).toBe(429)
  expect(f.verification.start).toHaveBeenCalledTimes(1)
})

it('offers only the approved voucher through the real Pilot mount and accepts it once after booking verification', async () => {
  const f = await fixture()
  expect(await f.guestView()).not.toHaveProperty('serviceVoucher')
  const staffView = await f.app.request(origin + f.staff, { headers: f.headers })
  expect(await staffView.json()).toMatchObject({ questions: [expect.objectContaining({
    id: f.qid, service: { kind: 'voucher_delivery', actions: ['offer'], amount },
  })] })
  expect((await f.post(f.staff + '/service/questions/' + f.qid, { action: 'offer' })).status).toBe(401)
  expect((await f.post(f.staff + '/service/questions/' + f.qid, { action: 'offer', amount }, f.headers)).status).toBe(400)
  expect((await f.offer()).status).toBe(200)
  expect((await f.offer()).status).toBe(200)
  await f.store.engine.submit([{ actor: { kind: 'system', component: 'historical-verification-fixture' },
    payload: { type: 'verification.completed', caseId: f.caseId, purpose: 'accept_compensation', ok: true, attempts: 1 } }])
  expect(await f.guestView()).toMatchObject({ serviceVoucher: {
    amount, status: 'offered', canAccept: false, verificationAvailable: true,
  } })
  const voucher = f.guest + '/service/voucher'
  expect((await f.post(voucher, { accepted: true })).status).toBe(409)
  expect((await f.post(voucher + '/verification/start', {}, { origin: 'https://elsewhere.example' })).status).toBe(403)
  const started = await f.post(voucher + '/verification/start', {})
  expect(started.status).toBe(200)
  const challenge = await started.json() as { challengeId: string; expiresAt: string }
  expect(+new Date(challenge.expiresAt)).toBeGreaterThan(Date.now())
  expect(await (await f.post(voucher + '/verification/start', {})).json()).toEqual(challenge)
  expect(f.verification.start).toHaveBeenCalledWith({ toE164: f.phone, channel: 'sms', locale: 'en', brand: 'Arbio' })
  expect(f.verification.start).toHaveBeenCalledTimes(1)
  expect((await f.post(voucher + '/verification/check', { challengeId: challenge.challengeId, code: '100000' })).status).toBe(403)
  const checked = await f.post(voucher + '/verification/check', { challengeId: challenge.challengeId, code: '431089' })
  expect(checked.status).toBe(200)
  expect(await checked.json()).toMatchObject({ serviceVoucher: { amount, status: 'accepted' } })
  expect((await f.post(voucher + '/verification/check', { challengeId: challenge.challengeId, code: '431089' })).status).toBe(200)
  const ledger = f.store.engine.eventsOfCase(f.caseId)
  expect(ledger.filter(e => e.payload.type === 'compensation.answered')).toHaveLength(1)
  expect(ledger.filter(e => e.payload.type === 'compensation.offered')).toHaveLength(1)
  for (const secret of [f.phone, f.token, challenge.challengeId, 'fixture-provider-private-id', '431089'])
    expect(JSON.stringify(ledger)).not.toContain(secret)
})

it('allows decline in a demo and keeps its verifier out of voucher acceptance', async () => {
  const f = await fixture('demo')
  expect((await f.offer()).status).toBe(200)
  const voucher = f.guest + '/service/voucher'
  expect(await f.guestView()).toMatchObject({ serviceVoucher: { canAccept: false, verificationAvailable: false } })
  expect((await f.post(voucher + '/verification/start', {})).status).toBe(503)
  expect((await f.post(voucher, { accepted: true })).status).toBe(409)
  expect((await f.post(voucher, { accepted: false })).status).toBe(200)
  expect(await f.guestView()).toMatchObject({ serviceVoucher: { status: 'declined' } })
  expect(f.verification.start).not.toHaveBeenCalled()
})

it('keeps a newer challenge when an expired provider check returns late', async () => {
  const f = await fixture()
  const wall = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(wall)
  onTestFinished(() => clock.mockRestore())
  expect((await f.offer()).status).toBe(200)
  const voucher = f.guest + '/service/voucher/verification'
  const first = await (await f.post(voucher + '/start', {})).json() as { challengeId: string }
  const check = vi.mocked(f.verification.check)
  const started = deferred()
  const release = deferred()
  check.mockImplementationOnce(async () => {
    started.resolve()
    await release.promise
    return { ok: false, reason: 'expired' }
  })
  const delayed = f.post(voucher + '/check', { challengeId: first.challengeId, code: '431089' })
  await started.promise
  f.advance(6 * 60_000)
  clock.mockReturnValue(wall + 6 * 60_000)
  vi.mocked(f.verification.start).mockResolvedValueOnce({ requestId: 'fresh-provider-private-id' })
  const next = await f.post(voucher + '/start', {})
  expect(next.status).toBe(200)
  const second = await next.json() as { challengeId: string }
  expect(second.challengeId).not.toBe(first.challengeId)
  release.resolve()
  expect((await delayed).status).toBe(410)
  expect((await f.post(voucher + '/check', { challengeId: second.challengeId, code: '431089' })).status).toBe(200)
})

it('refuses to accept an offer when ownership transfers while the SMS check is pending', async () => {
  const f = await fixture()
  expect((await f.offer()).status).toBe(200)
  const voucher = f.guest + '/service/voucher'
  const start = await f.post(voucher + '/verification/start', {})
  const { challengeId } = await start.json() as { challengeId: string }
  const checking = deferred(), release = deferred()
  vi.mocked(f.verification.check).mockImplementationOnce(async () => {
    checking.resolve()
    await release.promise
    return { ok: true }
  })
  const pending = f.post(voucher + '/verification/check', { challengeId, code: '431089' })
  await checking.promise
  await f.store.engine.submit([{ actor: pilotTicketActor, payload: {
    type: 'facts.asserted', caseId: f.caseId, source: 'lookup',
    assertions: [{ key: mainCaseFact, value: 'main-case-fixture', provenance: 'system', at: isoTime(f.store.clock.now()) }],
  } }])
  release.resolve()
  expect((await pending).status).toBe(409)
  expect(f.store.engine.eventsOfCase(f.caseId).some(e => e.payload.type === 'compensation.answered')).toBe(false)
  expect(await f.guestView()).not.toHaveProperty('serviceVoucher')
})

it('limits the service task to the current active Pilot case owner', async () => {
  const f = await fixture()
  const owner = asId<StaffId>('fixture-new-case-owner')
  const session = f.store.tokens.issueStaffSession(owner).sessionId
  await f.store.engine.submit([{ actor: { kind: 'staff', staffId: owner }, payload: {
    type: 'case.taken_over', caseId: f.caseId, staffId: owner,
  } }])
  expect((await f.offer()).status).toBe(404)
  const detail = await f.app.request(origin + f.staff, { headers: f.headers })
  const { questions } = await detail.json() as { questions: { id: string; service?: unknown }[] }
  expect(questions.find(q => q.id === f.qid)).toMatchObject({ id: f.qid })
  expect(questions.find(q => q.id === f.qid)).not.toHaveProperty('service')
  const authorized = await f.post(f.staff + '/service/questions/' + f.qid, { action: 'offer' },
    { ...f.headers, cookie: PILOT_DIRECT_COOKIE + '=' + session })
  expect(authorized.status).toBe(200)
})
