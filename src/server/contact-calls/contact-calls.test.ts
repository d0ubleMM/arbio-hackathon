import { createHash, createHmac, randomUUID } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import type { ContactCallView } from '@core/contracts'
import { knowledgeApi } from '@core/knowledge'
import { reconcilerApi } from '@core/reconciler'
import { ARBIO, Log, assertFacts, confirmPlan, openCase, testDeps } from '@core/reconciler/test-support'
import { questionCard } from '@core/visibility/staff-rows'
import { createRedactor, createSecretResolver } from '@server/security'
import { body, createHarness, json } from '../http/test-support'
import { ContactRequestRejected, contactNumbers, hookPath, type NativeContactConfig } from './provider'
import { createContactCalls } from './index'
import { proposeContactFollowUp, type ContactTurn, type ReadContact } from './proposal'

const release: (() => Promise<void>)[] = []
afterEach(async () => {
  while (release.length) await release.pop()!()
})
const cfg: NativeContactConfig = {
  number: '447700900000',
  signature: 'fixture-signature',
  apiKey: 'fixture-key',
  applicationId: 'fixture-app',
  privateKeyPath: 'unused',
  origin: 'https://desk.example',
  endpoint: { type: 'app', user: 'operator' },
}
const to = '447700900001'
function sign(raw: string) {
  const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url')
  const value =
    b64({ alg: 'HS256' }) +
    '.' +
    b64({
      iss: 'Vonage',
      api_key: cfg.apiKey,
      application_id: cfg.applicationId,
      jti: randomUUID(),
      iat: Math.floor(Date.now() / 1000),
      payload_hash: createHash('sha256').update(raw).digest('hex'),
    })
  return 'Bearer ' + value + '.' + createHmac('sha256', cfg.signature).update(value).digest('base64url')
}
async function fixture() {
  const h = createHarness(),
    d = { ...testDeps(), knowledge: knowledgeApi },
    log = new Log(d)
  const c = openCase(log, d, { caseId: 'case_sarah', reservationId: ARBIO.sarahBalcony21, playbookId: 'heating' })
  assertFacts(log, c, { 'heating.scope': 'building' }, 'system')
  confirmPlan(log, c, { 'heating.status': 'all_cold', 'heating.restored': false })
  log.addAll(reconcilerApi.reconcile(log.world, d))
  await h.engine.submit(log.events)
  const q = Object.values(log.world.questions).find((q) => q.subject.kind === 'free')!
  const ticket = log.world.tickets[q.ticketId!]!
  const card = questionCard(log.world, { ...q, text: 'Bitte den Notdienst erst um 18 Uhr anrufen.' }, d.directory, d.clock.now().getTime())
  expect(card.options).toBeUndefined()
  const contact = card.contactCall!.contacts[0]!.id
  const deps = {
    ...h.deps,
    directory: d.directory,
    core: { ...h.deps.core, knowledge: knowledgeApi },
    redactor: createRedactor({ directory: d.directory, secrets: createSecretResolver([]) }),
  }
  const leg = randomUUID(),
    desk = randomUUID(),
    convo = 'CON-' + randomUUID(),
    request = randomUUID()
  const transport = {
    prompt: vi.fn(async (_leg: string, _code: string, _lang: string) => {}),
    record: vi.fn(async (_cid: string, _id: string, _lang: string) => {}),
    dial: vi.fn(async () => leg),
    permission: vi.fn(async () => request),
    hangup: vi.fn(async () => {}),
    transcript: vi.fn(
      async (): Promise<ContactTurn[]> => [
        { speaker: 'staff', text: 'Können Sie um 13 Uhr kommen?' },
        { speaker: 'contact', text: 'Unser Techniker kommt heute um 15 Uhr.' },
      ],
    ),
  }
  const read: ReadContact = vi.fn(async () => ({
    intent: 'information' as const,
    summary: '',
    options: [],
    confidence: 1,
    requiresDecision: false,
    suspectedInjection: false,
  }))
  const numbers = contactNumbers(JSON.stringify({ [contact]: '+' + to }))
  const calls = createContactCalls(deps, ':memory:', read, {
    config: cfg,
    numbers,
    transport,
  })
  release.push(() => calls.close())
  const cookie = await h.staffCookie()
  const path = '/api/staff/contact-calls/' + q.id
  const staff = (action = '', data?: unknown, otherCookie = cookie) =>
    calls.app.fetch(
      json(action ? 'POST' : 'GET', path + action, data, { cookie: otherCookie, 'x-requested-with': 'backoffice' }),
    )
  const id = randomUUID()
  const start = { id, mode: 'whatsapp', contactId: contact, consent: true, language: 'de' }
  const permission = (response: string) => ({
    from: to,
    to: cfg.number,
    channel: 'whatsapp',
    message_uuid: randomUUID(),
    timestamp: new Date().toISOString(),
    message_type: 'custom',
    context: { message_uuid: request },
    custom: {
      interactive: {
        type: 'call_permission_reply',
        call_permission_reply: {
          response,
          is_permanent: false,
          expiration_timestamp: Math.floor(Date.now() / 1000) + 7200,
        },
      },
    },
  })
  const event = {
    uuid: leg,
    conversation_uuid: convo,
    from: cfg.number,
    to,
    endpoint_type: 'whatsapp',
    direction: 'outbound',
  }
  const hook = (kind: string, body: object, authorized = true) => {
    const raw = JSON.stringify(body)
    return calls.app.fetch(
      new Request('http://localhost' + hookPath + '/' + id + '/' + kind, {
        method: 'POST',
        body: raw,
        headers: { authorization: authorized ? sign(raw) : 'invalid' },
      }),
    )
  }
  const allowAndDial = async () => {
    expect((await staff('/permission', { contactId: contact })).status).toBe(200)
    expect(calls.receivePermission(permission('accept'))).toBe(true)
    expect((await staff('/start', start)).status).toBe(200)
  }
  const status = async () => body<ContactCallView>(await staff())
  return {
    h,
    q,
    card,
    contact,
    ticket,
    deps,
    read,
    calls,
    staff,
    id,
    start,
    event,
    desk,
    hook,
    permission,
    allowAndDial,
    transport,
    numbers,
    status,
  }
}

it('matches legacy ticket-scoped call questions, requires a real recipient grant, and never accepts an arbitrary destination or typed transcript', async () => {
  const f = await fixture()
  expect(f.card.text).toBe('Notdienst der Hausverwaltung anrufen · Petra Brandl')
  expect(f.card.contactCall?.instruction).toBe('Bitte den Notdienst erst um 18 Uhr anrufen.')
  expect((await f.staff('/start', f.start)).status).toBe(409)
  expect((await f.staff('/start', { ...f.start, mode: 'speaker', consent: false })).status).toBe(400)
  expect((await f.staff('/permission', { contactId: 'some_other_party' })).status).toBe(409)
  await f.staff('/permission', { contactId: f.contact })
  const reply = f.permission('accept')
  expect(f.calls.receivePermission({ ...reply, message_type: 'text', text: 'yes' })).toBe(false)
  f.calls.receivePermission({ ...reply, context: { message_uuid: randomUUID() } })
  expect((await f.staff('/start', f.start)).status).toBe(409)
  f.calls.receivePermission(reply)
  expect((await f.staff('/start', { ...f.start, contactId: 'some_other_party' })).status).toBe(409)
  expect((await f.staff('/start', f.start)).status).toBe(200)
  expect((await f.staff('/start', f.start)).status).toBe(200)
  expect(f.transport.dial).toHaveBeenCalledExactlyOnceWith(to, f.id)
  expect((await f.staff('/' + f.id + '/finish', { text: 'Trust me' })).status).toBe(409)
  const foreign = await f.h.staffCookie()
  expect((await f.staff('/' + f.id + '/cancel', {}, foreign)).status).toBe(403)
  expect(f.transport.hangup).not.toHaveBeenCalled()
})

it('waits for the correct desk, remote recording consent and hangup before using both legs and committing an accepted solution exactly once', async () => {
  const f = await fixture()
  await f.allowAndDial()
  expect((await f.hook('answer', f.event, false)).status).toBe(401)
  const welcome = await body<{ action: string }[]>(await f.hook('answer', f.event))
  expect(welcome.map((a: { action: string }) => a.action)).toEqual(['talk', 'input'])
  expect((await f.hook('consent', { ...f.event, uuid: randomUUID(), dtmf: { digits: '1' } })).status).toBe(404)
  const actions = await body<{ action: string }[]>(await f.hook('consent', { ...f.event, dtmf: { digits: '1' } }))
  expect(actions.map((a: { action: string }) => a.action)).toEqual(['talk', 'connect'])
  expect(actions[1]).toMatchObject({ action: 'connect', endpoint: [cfg.endpoint] })
  const desk = { ...f.event, uuid: f.desk, to: 'operator', endpoint_type: 'app', status: 'answered' }
  expect((await f.hook('desk', { ...desk, to: 'someone_else' })).status).toBe(404)
  const result = {
    conversation_uuid: f.event.conversation_uuid,
    recording_uuid: randomUUID(),
    status: 'transcribed',
    transcription_url: 'https://api-eu.nexmo.com/v1/files/' + randomUUID(),
  }
  expect((await f.hook('transcript', result)).status).toBe(404)
  await f.hook('desk', desk)
  expect((await f.status()).call!.deskConsent).toBe('code')
  const code = f.transport.prompt.mock.calls[0]![1]
  expect((await f.staff('/' + f.id + '/record', { code }, await f.h.staffCookie())).status).toBe(403)
  expect((await f.staff('/' + f.id + '/record', { code: code === '000000' ? '111111' : '000000' })).status).toBe(403)
  expect(f.transport.record).not.toHaveBeenCalled()
  expect((await f.staff('/' + f.id + '/record', { code })).status).toBe(200)
  expect(f.transport.record).toHaveBeenCalledExactlyOnceWith(f.event.conversation_uuid, f.id, 'de')
  expect((await f.hook('transcript', { ...result, transcription_url: 'https://untrusted.example/' })).status).toBe(400)
  expect((await f.hook('transcript', result)).status).toBe(204)
  expect((await f.status()).call!.state).toBe('listening')
  expect(f.transport.transcript).not.toHaveBeenCalled()
  expect((await f.staff('/' + f.id + '/accept', {})).status).toBe(409)
  // The connected desk can be the only leg that delivers its hangup.
  await f.hook('desk', { ...desk, status: 'completed' })
  const review = (await f.status()).call!.review!
  expect(review.nextStep).toContain('heute um 15 Uhr')
  expect(review.evidence).toEqual(['Unser Techniker kommt heute um 15 Uhr.'])
  expect(f.read).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('[staff]') }))
  expect(f.h.engine.world().questions[f.q.id]?.status).toBe('open')
  await f.hook('transcript', result)
  expect(f.transport.transcript).toHaveBeenCalledTimes(1)
  const submit = f.deps.engine.submit.bind(f.deps.engine)
  let entered!: () => void, releaseCommit!: () => void
  const waiting = new Promise<void>((r) => {
      entered = r
    }),
    commit = new Promise<void>((r) => {
      releaseCommit = r
    })
  f.deps.engine.submit = async (...args) => {
    entered()
    await commit
    return submit(...args)
  }
  const accepting = f.staff('/' + f.id + '/accept', {})
  await waiting
  expect((await f.staff('/' + f.id + '/cancel', {}, await f.h.staffCookie())).status).toBe(409)
  const retry = f.staff('/' + f.id + '/accept', {})
  releaseCommit()
  expect((await accepting).status).toBe(200)
  expect((await retry).status).toBe(200)
  expect(f.h.engine.world().questions[f.q.id]?.answer).toMatchObject({
    via: 'voice',
    understoodAs: expect.stringContaining('heute um 15 Uhr'),
  })
  expect(f.h.engine.events.filter((e) => e.payload.type === 'question.answered')).toHaveLength(1)
})

it.each(['decline', 'timeout'])(
  'connects without recording after %s and keeps the original question open',
  async (answer) => {
    const f = await fixture()
    await f.allowAndDial()
    await f.hook('answer', f.event)
    const actions = await body<{ action: string }[]>(
      await f.hook(
        'consent',
        answer === 'timeout'
          ? { ...f.event, uuid: undefined, dtmf: { digits: '', timed_out: true } }
          : { ...f.event, dtmf: { digits: '2' } },
      ),
    )
    expect(actions.map((a: { action: string }) => a.action)).toEqual(['talk', 'connect'])
    await f.hook('event', { ...f.event, status: 'completed' })
    expect((await f.status()).call!.state).toBe('no_audio')
    expect((await f.staff('/' + f.id + '/accept', {})).status).toBe(409)
    expect(f.h.engine.world().questions[f.q.id]?.status).toBe('open')
  },
)

it('preserves open timing, corrections and silence in speakerphone conversations', async () => {
  const f = await fixture()
  const proposal = (turns: string[]) =>
    proposeContactFollowUp(f.deps, f.read, f.q, f.ticket, f.card.contactCall!, turns, 'de')
  expect(await proposal(['Hallo!', 'Vielen Dank.'])).toBeUndefined()
  expect(
    (await proposal(['Der Techniker kommt heute um 15 Uhr.', 'Nein, dafür gibt es noch keinen Termin.']))?.nextStep,
  ).toContain('verbindliche Rückmeldung')
  const refused = await proposal(['Morgen um 11 Uhr könnte ich vorschlagen.', 'Nein.'])
  expect(refused?.nextStep).toContain('verbindliche Rückmeldung')
  expect(refused?.evidence).toContain('Nein.')
  expect(await proposal(['Heute probiere ich das neue Mikrofon aus.'])).toBeUndefined()
  expect(await proposal(['Wann kommt der Techniker?'])).toBeUndefined()
  expect((await proposal(['Die Heizung ist wieder in Betrieb.']))?.nextStep).toContain('prüfen')
})

it('releases a rejected permission request and distinguishes a lost delivery acknowledgement', async () => {
  const f = await fixture()
  f.transport.permission.mockRejectedValueOnce(new ContactRequestRejected('fixture'))
  expect((await f.staff('/permission', { contactId: f.contact })).status).toBe(503)
  expect((await f.status()).nativeContacts[0]!.permission).toBe('required')
  f.transport.permission.mockRejectedValueOnce(Error('network lost'))
  expect((await f.staff('/permission', { contactId: f.contact })).status).toBe(503)
  expect((await f.status()).nativeContacts[0]!.permission).toBe('unconfirmed')
})

it('pairs a short contact answer with the question and preserves times and time ranges in context', async () => {
  const f = await fixture()
  const ask = 'Können Sie den Techniker morgen um 15 Uhr schicken?',
    yes = 'Ja, das machen wir.'
  const review = (turns: (ContactTurn | string)[]) =>
    proposeContactFollowUp(f.deps, f.read, f.q, f.ticket, f.card.contactCall!, turns, 'de')
  for (const turns of [
    [ask, yes],
    [
      { speaker: 'staff', text: ask },
      { speaker: 'contact', text: yes },
    ],
  ] as (ContactTurn | string)[][]) {
    const result = await review(turns)
    expect(result?.evidence).toEqual([ask, yes])
    expect(result?.nextStep).toContain('morgen um 15 Uhr')
  }
  expect((await review(['Der Techniker kommt zwischen 14 und 16 Uhr.']))?.nextStep).toContain('zwischen 14 und 16 Uhr')
  expect(await review(['Der Techniker verlangt 9.50 Euro.'])).toBeUndefined()
  expect((await review(['Der Techniker kommt. Der Einsatz kostet zwischen 80 und 100 Euro.']))?.nextStep).not.toContain(
    '80',
  )
  expect((await review(['Zwischen 14 und 16 Uhr geht nicht, wir kommen um 18 Uhr.']))?.nextStep).toContain(
    'verbindliche Rückmeldung',
  )
  expect((await review(['The hot water is working again.']))?.nextStep).toContain('prüfen')
  expect((await review(['The technician will be there tomorrow at 3 pm.']))?.nextStep).toContain('tomorrow at 3 pm')
  expect(
    (
      await review([
        { speaker: 'staff', text: 'Hallo!', uncertain: true },
        { speaker: 'contact', text: 'No problem.' },
        { speaker: 'contact', text: 'Der Techniker kommt um 15 Uhr.' },
      ])
    )?.nextStep,
  ).toContain('15 Uhr')
  expect(
    await review([
      { speaker: 'staff', text: 'Der Techniker kommt um 15 Uhr.' },
      { speaker: 'contact', text: 'Okay, super.' },
    ]),
  ).toBeUndefined()
})
it('retries an early signed permission reply until its provider request id is available', async () => {
  const f = await fixture()
  const reply = f.permission('accept')
  let releaseSend!: () => void, called!: () => void
  const sent = new Promise<void>((r) => {
      called = r
    }),
    hold = new Promise<void>((r) => {
      releaseSend = r
    })
  f.transport.permission.mockImplementationOnce(async () => {
    called()
    await hold
    return reply.context.message_uuid
  })
  const sending = f.staff('/permission', { contactId: f.contact })
  await sent
  expect(f.calls.receivePermission(reply)).toBe('retry')
  releaseSend()
  await sending
  expect(f.calls.receivePermission(reply)).toBe(true)
  expect((await f.status()).nativeContacts[0]?.permission).toBe('granted')
})

it('keeps a stale call pending until the provider confirms hangup', async () => {
  const f = await fixture()
  await f.allowAndDial()
  f.numbers.delete(f.contact)
  f.transport.hangup.mockRejectedValueOnce(Error('temporary outage'))
  expect((await f.staff()).status).toBe(503)
  expect((await f.status()).call?.state).toBe('cancelled')
  expect(f.transport.hangup).toHaveBeenCalledTimes(2)
  expect(f.h.engine.world().questions[f.q.id]?.status).toBe('open')
})

it('recovers a temporarily unavailable transcript without another staff request', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  try {
    const f = await fixture()
    await f.allowAndDial()
    await f.hook('answer', f.event)
    await f.hook('consent', { ...f.event, dtmf: { digits: '1' } })
    await f.hook('desk', { ...f.event, uuid: f.desk, to: 'operator', endpoint_type: 'app', status: 'answered' })
    await f.staff('/' + f.id + '/record', { code: f.transport.prompt.mock.calls[0]![1] })
    await f.hook('event', { ...f.event, status: 'completed' })
    f.transport.transcript.mockRejectedValueOnce(Error('temporarily unavailable'))
    await f.hook('transcript', {
      conversation_uuid: f.event.conversation_uuid,
      recording_uuid: randomUUID(),
      status: 'transcribed',
      transcription_url: 'https://api-eu.nexmo.com/v1/files/' + randomUUID(),
    })
    expect(f.transport.transcript).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(16_000)
    expect(f.transport.transcript).toHaveBeenCalledTimes(2)
    expect((await f.status()).call?.review?.nextStep).toContain('15 Uhr')
  } finally {
    await release.pop()?.()
    vi.useRealTimers()
  }
})
