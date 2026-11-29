import { randomUUID } from 'node:crypto'
import { expect, it, onTestFinished } from 'vitest'
import { reconcilerApi } from '../../core/reconciler'
import type { RedactedText } from '../../core/contracts/security'
import { createEngine } from '../engine'
import { fakeCore, inHouseReservation, testDeps } from '../engine/test-support'
import { createApp } from '../http/app'
import { createHarness, json } from '../http/test-support'
import { createTokenService } from '../security'
import { createVoiceCallRoutes } from './routes'

it.each(['main', 'call'] as const)('files both typed and spoken promises after %s takeover only on owner approval', async entry => {
  const h = createHarness()
  const { deps } = testDeps({ core: { ...fakeCore(), reconciler: reconcilerApi } })
  let engine = createEngine(deps)
  onTestFinished(() => engine.stop())
  await engine.start()
  const mount = () => {
    const http = { ...h.deps, engine, directory: deps.directory, ids: deps.ids }
    const voice = createVoiceCallRoutes(http, deps.security.redactor)
    return createApp({ ...http, mount: [{ path: '/api/staff/cases/:caseId/call', app: voice }] })
  }
  let app = mount()
  const caseId = await engine.openCase({ reservationId: inHouseReservation(deps).id, channel: 'web' })
  const staff = '/api/staff/cases/' + caseId
  const owner = await h.staffCookie()
  const colleague = await h.staffCookie() // Same account, distinct call owner.
  const post = (path: string, data: unknown, cookie = owner) =>
    app.fetch(json('POST', staff + path, data, { cookie, 'x-requested-with': 'backoffice' }))
  if (entry === 'main') {
    expect((await post('/takeover', {})).status).toBe(200)
  } else {
    const [handover] = await engine.submit([{ actor: { kind: 'agent', component: 'signals' },
      payload: { type: 'case.handed_over', caseId, reason: 'guest_requested', summary: [] } }])
    expect((await post('/call/join', { callId: handover.id })).status).toBe(200)
  }
  const call = await app.fetch(json('GET', staff + '/call', undefined, { cookie: owner }))
  expect(call.status).toBe(200)
  const { callId } = await call.json() as { callId: string }

  expect((await post('/messages', { text: 'Contact the local team.' }, colleague)).status).toBe(409)
  expect((await post('/messages', { text: 'Please send maintenance.' })).status).toBe(200)
  expect((await post('/call/turn', { key: randomUUID(), callId, text: 'Send a cleaner.' })).status).toBe(200)
  expect((await post('/call/return', { callId }, colleague)).status).toBe(409)
  const handback = await post('/call/return', { callId })
  expect(handback.status).toBe(200)
  const { proposal } = await handback.json() as { proposal: { revision: string; steps: { evidence: string }[] } }
  expect(proposal.steps.map(s => s.evidence)).toEqual(['Please send maintenance.', 'Send a cleaner.'])
  const jobs = () => Object.values(engine.world().tickets).filter(t => t.category === 'staff_voice_follow_up')
  expect(jobs()).toHaveLength(0)
  const approval = { callId, revision: proposal.revision }
  expect((await post('/call/approve', approval, colleague)).status).toBe(409)
  expect((await post('/call/approve', approval)).status).toBe(200)
  const ids = jobs().map(job => job.id).sort()
  await engine.stop()
  engine = createEngine(deps)
  await engine.start()
  app = mount()
  expect((await post('/call/approve', approval)).status).toBe(200)
  expect(jobs().map(t => t.team).sort()).toEqual(['cleaning', 'maintenance'])
  expect(jobs().map(job => job.id).sort()).toEqual(ids)
  for (const job of jobs()) {
    expect(job.caseIds).toEqual([caseId])
    expect(['open', 'dispatching', 'dispatched']).toContain(job.status)
  }
  expect(engine.world().cases[caseId].owner.kind).toBe('agent')
})

it.each(['open', 'resolved', 'contact withdrawn', 'ordinary voice opt-out'] as const)('scopes a browser voice reply to a linked WhatsApp follow-up (%s)', async scenario => {
  const h = createHarness()
  const { deps } = testDeps()
  const engine = createEngine(deps)
  onTestFinished(() => engine.stop())
  await engine.start()
  const booking = inHouseReservation(deps)
  const caseId = await engine.openCase({ reservationId: booking.id, channel: 'whatsapp' })
  if (scenario === 'resolved') await engine.submit([{
    actor: { kind: 'system', component: 'voice-fixture' },
    payload: { type: 'case.resolved', caseId, confirmedBy: 'staff' },
  }])
  await engine.submit([{
    actor: { kind: 'agent', component: 'decision' },
    payload: {
      type: 'agent.message_sent', caseId, messageId: deps.ids.next('message'), kind: 'info',
      text: 'Would you like a callback?' as RedactedText,
      serviceFollowUp: { phase: 'callback_offered' },
    },
  }])
  const followUp = engine.world().cases[caseId].serviceFollowUp!
  let serviceContactAllowed = scenario !== 'ordinary voice opt-out'
  const directory = {
    ...deps.directory,
    getReservation(id: typeof booking.id) {
      const stay = deps.directory.getReservation(id)
      return stay?.id === booking.id ? { ...stay, serviceContactAllowed } : stay
    },
  }
  const tokens = createTokenService({ appSecret: 'fixture'.repeat(6), staffPasscode: '2468', clock: deps.clock, directory })
  const app = createVoiceCallRoutes({
    ...h.deps, tokens, directory,
    engine: { ...engine, submit(events, when, options) {
      if (scenario === 'contact withdrawn') serviceContactAllowed = false
      return engine.submit(events, when, options)
    } },
    guestWhatsApp: { available: () => true, invite: () => undefined, pendingCallback: id => id === booking.id },
  }, deps.security.redactor, { transcribe: async () => scenario === 'ordinary voice opt-out' ? 'The tap still drips.' : 'Please call me back.' })
  const token = tokens.issueGuestToken(booking.id).token
  const key = randomUUID()
  const send = () => app.request('/api/g/' + token + '/cases/' + caseId + '/call/turn', {
    method: 'POST', headers: { 'content-type': 'audio/wav', 'x-turn-id': key },
    body: Uint8Array.of(1, 2),
  })
  const response = await send()
  if (scenario === 'contact withdrawn') {
    expect(response.status).toBe(409)
    expect(engine.eventsOfCase(caseId).filter(e => e.payload.type === 'guest.message_received')).toHaveLength(0)
    expect(engine.world().cases[caseId].serviceFollowUp).toEqual(followUp)
    return
  }
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ phase: 'assistant' })
  expect((await send()).status).toBe(200)
  const events = engine.eventsOfCase(caseId)
  if (scenario === 'ordinary voice opt-out') {
    expect(events.filter(e => e.payload.type === 'guest.message_received')).toMatchObject([{
      payload: { text: 'The tap still drips.', serviceReply: false, via: 'voice' },
    }])
    expect(engine.world().cases[caseId].serviceFollowUp).toEqual(followUp)
    return
  }
  expect(events.filter(e => e.payload.type === 'guest.message_received')).toMatchObject([{
    actor: { kind: 'guest', reservationId: booking.id },
    payload: { serviceReply: { phase: 'callback_offered', at: followUp.at, nativeCallbackPending: true }, via: 'voice' },
  }])
  expect(events.filter(e => e.payload.type === 'case.handed_over' || e.payload.type === 'human.requested')).toHaveLength(0)
  expect(engine.world().cases[caseId].serviceFollowUp?.phase).toBe('callback_requested')
  expect(events.filter(e => e.payload.type === 'ticket.created')).toHaveLength(0)
})
