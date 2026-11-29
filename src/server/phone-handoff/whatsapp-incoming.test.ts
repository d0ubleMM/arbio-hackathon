import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, it, expect } from 'vitest'
import { asId, type CaseState, type IsoTime } from '@core/contracts'
import { createWhatsAppIncoming } from './whatsapp-incoming'
import type { NativeWhatsAppCallingConfig } from './provider'

const guest = '447700900001',
  waba = '447700900000',
  origin = 'https://case.example'
const openedAt = '2026-11-29T14:57:00.000Z' as IsoTime
const id = asId<CaseState['id']>('case-heat')
const cleanup: DatabaseSync[] = []
afterEach(() => {
  while (cleanup.length) cleanup.pop()!.close()
})
function fixture(
  endpoint: NativeWhatsAppCallingConfig['endpoint'] = { type: 'sip', uri: 'sip:service@desk.example' },
) {
  const db = new DatabaseSync(':memory:')
  cleanup.push(db)
  const config: NativeWhatsAppCallingConfig = {
    endpoint,
    number: waba,
    origin,
    signature: 'local-test-secret',
    apiKey: 'local',
    applicationId: randomUUID(),
  }
  let selected: Pick<CaseState, 'id' | 'language' | 'channel' | 'status' | 'openedAt'> | undefined = {
    id,
    openedAt,
    language: 'de',
    channel: 'whatsapp',
    status: 'open',
  }
  let currentPhone = guest
  let time = Date.parse('2026-11-29T15:00:00Z')
  const reopen = () =>
    createWhatsAppIncoming({
      db,
      config,
      resolveCase: (phone) => (phone === currentPhone ? selected : undefined),
      resolveSender: (caseId) => (caseId === selected?.id ? currentPhone : undefined),
      now: () => time,
    })
  const call = {
    uuid: randomUUID(),
    conversation_uuid: 'CON-' + randomUUID(),
    endpoint_type: 'whatsapp',
    from: guest,
    to: waba,
  }
  const desk = {
    uuid: randomUUID(),
    conversation_uuid: call.conversation_uuid,
    direction: 'outbound',
    endpoint_type: endpoint.type,
    from: waba,
    to: endpoint.type === 'app' ? endpoint.user : endpoint.uri,
  }
  return {
    svc: reopen(),
    reopen,
    db,
    call,
    desk,
    select: (value: typeof selected) => {
      selected = value
    },
    bind: (phone: string) => {
      currentPhone = phone
    },
    advance: (ms: number) => {
      time += ms
    },
    stamp: () => new Date(time).toISOString(),
  }
}
describe('incoming WhatsApp Business Calling', () => {
  it.each([
    { type: 'app', user: 'service-team' } as const,
    { type: 'sip', uri: 'sip:service@desk.example' } as const,
  ])('routes one bound guest to the configured $type desk without recording', (endpoint) => {
    const h = fixture(endpoint),
      start = h.svc.answer({ ...h.call, endpoint: [{ type: 'phone', number: '447700900054' }] })
    expect(start).toContainEqual({
      action: 'connect',
      from: waba,
      endpoint: [endpoint],
      timeout: 45,
      limit: 7200,
      eventMethod: 'POST',
      eventUrl: [origin + '/api/phone/whatsapp/' + h.call.uuid + '/connection'],
    })
    expect(start.some((a) => a.action === 'record')).toBe(false)
    expect(h.reopen().answer(h.call)).toEqual(start)
    expect(h.svc.status(id)?.state).toBe('ringing')
    expect(h.svc.event({ ...h.call, status: 'answered', direction: 'inbound' })).toBe(true)
    expect(h.svc.status(id)?.state).toBe('ringing')
    expect(h.svc.event({ ...h.desk, status: 'ringing' }, h.call.uuid)).toBe(true)
    expect(h.svc.legKnown(h.desk.uuid)).toBe(true)
    expect(h.svc.event({ ...h.desk, status: 'answered' })).toBe(true)
    expect(h.svc.status(id)?.state).toBe('connected')
    expect(h.svc.event({ ...h.desk, status: 'ringing' })).toBe(true)
    expect(h.svc.status(id)?.state).toBe('connected')
    expect(h.svc.event({ ...h.call, status: 'completed' })).toBe(true)
    expect(h.reopen().status(id)?.state).toBe('ended')
    expect(h.svc.answer(h.call).some((a) => a.action === 'connect')).toBe(false)
    expect(Object.keys(h.svc.status(id)!)).toEqual(['state', 'startedAt', 'updatedAt'])
  })
  it('keeps answered and rejected legs bound to their original guest, case and conversation', () => {
    const h = fixture(),
      newCase = asId<CaseState['id']>('case-lockout')
    h.svc.answer(h.call)
    for (const body of [
      { ...h.call, to: guest },
      { ...h.call, endpoint_type: 'phone' },
      { ...h.call, conversation_uuid: 'CON-' + randomUUID() },
      { ...h.call, uuid: randomUUID() },
    ]) {
      expect(h.svc.answer(body).some((a) => a.action === 'connect')).toBe(false)
    }
    h.select({ id: newCase, openedAt, language: 'en', channel: 'whatsapp', status: 'open' })
    expect(h.svc.answer(h.call).some((a) => a.action === 'connect')).toBe(false)
    expect(h.svc.status(newCase)).toBeUndefined()
    expect(h.svc.status(id)?.state).toBe('missed')
    const other = { ...h.call, uuid: randomUUID(), conversation_uuid: 'CON-' + randomUUID() }
    h.select(undefined)
    expect(h.svc.answer(other).some((a) => a.action === 'connect')).toBe(false)
    h.select({ id: newCase, openedAt, language: 'en', channel: 'whatsapp', status: 'open' })
    expect(
      h
        .reopen()
        .answer(other)
        .some((a) => a.action === 'connect'),
    ).toBe(false)
  })
  it('binds desk events to the original staff endpoint, conversation and guest leg', () => {
    const h = fixture()
    h.svc.answer(h.call)
    const answered = { ...h.desk, status: 'answered' }
    expect(h.svc.event(answered)).toBe(false)
    for (const body of [
      { ...answered, uuid: h.call.uuid },
      { ...answered, conversation_uuid: 'CON-' + randomUUID() },
      { ...answered, direction: 'inbound' },
      { ...answered, endpoint_type: 'phone' },
      { ...answered, to: 'sip:another@desk.example' },
      { ...answered, from: guest },
      { ...answered, to: undefined },
    ]) {
      expect(h.svc.event(body, h.call.uuid)).toBe(false)
    }
    expect(h.svc.status(id)?.state).toBe('ringing')
    expect(h.svc.event(answered, h.call.uuid)).toBe(true)
    expect(h.svc.event({ ...answered, uuid: randomUUID(), status: 'busy' }, h.call.uuid)).toBe(false)
    expect(h.svc.event({ ...h.call, from: '447700900009', status: 'completed' })).toBe(false)
    expect(h.svc.status(id)?.state).toBe('connected')
  })
  it('handles abandoned calls, retries and out-of-order events before and after the answer webhook', () => {
    const h = fixture()
    h.svc.event({ ...h.call, status: 'completed', timestamp: h.stamp() })
    expect(h.svc.answer(h.call).some((a) => a.action === 'connect')).toBe(false)
    expect(h.svc.status(id)?.state).toBe('missed')
    h.advance(1000)
    const next = { ...h.call, uuid: randomUUID(), conversation_uuid: 'CON-' + randomUUID() }
    h.svc.answer(next)
    expect(h.svc.event({ ...h.call, status: 'completed' })).toBe(true)
    expect(h.svc.status(id)?.state).toBe('ringing')
    const desk = { ...h.desk, conversation_uuid: next.conversation_uuid }
    const answered = h.stamp()
    h.advance(5000)
    h.svc.event({ ...next, status: 'completed', timestamp: h.stamp() })
    expect(h.svc.status(id)?.state).toBe('missed')
    h.advance(5000)
    h.svc.event({ ...desk, status: 'answered', timestamp: h.stamp() }, next.uuid)
    expect(h.svc.status(id)?.state).toBe('missed')
    h.svc.event({ ...desk, status: 'answered', timestamp: answered }, next.uuid)
    expect(h.svc.status(id)?.state).toBe('ended')
    h.svc.event({ ...desk, status: 'ringing' }, next.uuid)
    expect(h.svc.status(id)?.state).toBe('ended')
  })
  it('matches a SIP desk that omits transport parameters and keeps a pre-existing call off a newer guest case', () => {
    const h = fixture({ type: 'sip', uri: 'sip:desk@voice.example;transport=tls;media=srtp' })
    h.svc.answer(h.call)
    const answer = { ...h.desk, status: 'answered' }
    expect(h.svc.event({ ...answer, to: 'sip:desk@voice.example;transport=udp' }, h.call.uuid)).toBe(false)
    expect(h.svc.event({ ...answer, to: 'sip:desk@voice.example' }, h.call.uuid)).toBe(true)
    h.svc.event({ ...h.call, status: 'completed' })
    const newer = asId<CaseState['id']>('case-new-guest')
    h.advance(10 * 60000)
    h.select({
      id: newer,
      openedAt: h.stamp() as IsoTime,
      language: 'en',
      channel: 'whatsapp',
      status: 'open',
    })
    const old = { ...h.call, uuid: randomUUID(), conversation_uuid: 'CON-' + randomUUID() }
    h.svc.event({ ...old, status: 'completed', timestamp: openedAt })
    expect(h.svc.status(newer)).toBeUndefined()
    expect(h.svc.answer(old).some((a) => a.action === 'connect')).toBe(false)
  })

  it('routes a distinct second call while a previous connection has no terminal event and preserves each leg’s outcome', () => {
    const h = fixture()
    h.svc.answer(h.call)
    h.svc.event({ ...h.desk, status: 'answered' }, h.call.uuid)
    const previous = h.svc.status(id)!
    h.advance(2_000)
    const retry = { ...h.call, uuid: randomUUID(), conversation_uuid: 'CON-' + randomUUID() }
    expect(h.svc.answer(retry).some((a) => a.action === 'connect')).toBe(true)
    expect(
      h.db.prepare('SELECT finished FROM whatsapp_voice_incoming WHERE guest_leg=?').get(h.call.uuid)
        ?.finished,
    ).toBeNull()
    expect(h.svc.status(id)).toMatchObject({ state: 'ringing', startedAt: h.stamp() })
    h.svc.event({ ...h.call, status: 'completed' })
    expect(h.svc.status(id)?.startedAt).not.toBe(previous.startedAt)
    expect(h.svc.status(id)?.state).toBe('ringing')
    expect(h.svc.missed()).toEqual([])
    h.svc.event({ ...retry, status: 'completed' })
    expect(h.svc.status(id)?.state).toBe('missed')
    expect(h.svc.missed()).toEqual([{ caseId: id, guestLeg: retry.uuid }])
  })
  it('returns only the latest missed leg with current pairing and keeps staff review idempotent across restart', () => {
    const h = fixture()
    h.svc.answer(h.call)
    h.svc.event({ ...h.call, status: 'completed' })
    expect(h.svc.missed()).toEqual([{ caseId: id, guestLeg: h.call.uuid }])
    expect(h.svc.isCurrentMiss(h.call.uuid, id, '+' + guest)).toBe(true)
    h.bind('447700900088')
    expect(h.svc.missed()).toEqual([])
    expect(h.svc.isCurrentMiss(h.call.uuid, id, '447700900088')).toBe(false)
    expect(h.svc.isCurrentMiss(h.call.uuid, id, guest)).toBe(false)
    h.bind(guest)
    expect(h.reopen().missed()).toEqual([])
    expect(h.svc.isCurrentMiss(h.call.uuid, id, guest)).toBe(false)
    const newer = { ...h.call, uuid: randomUUID(), conversation_uuid: 'CON-' + randomUUID() }
    h.svc.answer(newer)
    expect(h.svc.missed()).toEqual([])
    expect(h.svc.isCurrentMiss(h.call.uuid, id, guest)).toBe(false)
    h.svc.event(
      { ...h.desk, uuid: randomUUID(), conversation_uuid: newer.conversation_uuid, status: 'answered' },
      newer.uuid,
    )
    h.svc.event({ ...newer, status: 'completed' })
    expect(h.svc.missed()).toEqual([])
    const last = { ...h.call, uuid: randomUUID(), conversation_uuid: 'CON-' + randomUUID() }
    h.svc.answer(last)
    h.svc.event({ ...last, status: 'completed' })
    h.svc.markReviewed(h.call.uuid)
    expect(h.svc.missed()).toEqual([{ caseId: id, guestLeg: last.uuid }])
    h.svc.markReviewed(last.uuid)
    h.svc.markReviewed(last.uuid)
    expect(h.reopen().missed()).toEqual([])
  })
  it('bounds each follow-up scan to 32 unreviewed calls and retires older misses permanently', () => {
    const h = fixture()
    for (let i = 0; i < 34; i++) {
      const call = { ...h.call, uuid: randomUUID(), conversation_uuid: 'CON-' + randomUUID() }
      h.svc.answer(call)
      h.svc.event({ ...call, status: 'completed' })
    }
    expect(h.svc.missed()).toEqual([])
    const remaining = () =>
      h.db.prepare('SELECT COUNT(*) AS n FROM whatsapp_voice_incoming WHERE reviewed=0').get()?.n
    expect(remaining()).toBe(2)
    const latest = h.reopen().missed()
    expect(latest).toHaveLength(1)
    expect(remaining()).toBe(1)
    h.svc.markReviewed(latest[0].guestLeg)
    expect(h.svc.missed()).toEqual([])
    expect(remaining()).toBe(0)
  })
  it('accepts nullable provider fields and an exact app user when to is absent', () => {
    const h = fixture({ type: 'app', user: 'desk-team' })
    expect(
      h.svc.answer({ ...h.call, from: null }).map((a) => ({ text: a.text, language: a.language })),
    ).toEqual([
      { text: 'Schreib uns bitte in deinem WhatsApp-Chat.', language: 'de-DE' },
      { text: 'Please continue in your WhatsApp chat.', language: 'en-US' },
    ])
    h.svc.answer({ ...h.call, direction: null, to_user: null })
    const desk = {
      ...h.desk,
      to: null,
      to_user: 'desk-team',
      from: null,
      direction: null,
      endpoint_type: null,
      timestamp: null,
      status: 'answered',
    }
    expect(h.svc.event({ ...desk, to_user: null }, h.call.uuid)).toBe(false)
    expect(h.svc.event({ ...desk, to_user: 'another' }, h.call.uuid)).toBe(false)
    expect(h.svc.event(desk, h.call.uuid)).toBe(true)
    expect(h.svc.status(id)?.state).toBe('connected')
    expect(
      h.svc.event({
        ...h.call,
        from: null,
        to: null,
        direction: null,
        endpoint_type: null,
        timestamp: null,
        status: 'completed',
      }),
    ).toBe(true)
    expect(h.svc.status(id)?.state).toBe('ended')
  })
  it('accepts only equivalent SIP addresses, including configured transport parameters and the correct default port', () => {
    const h = fixture({ type: 'sip', uri: 'sip:Desk@Voice.Example;transport=tls;media=srtp' })
    h.svc.answer(h.call)
    const event = (to: string) => h.svc.event({ ...h.desk, to, status: 'ringing' }, h.call.uuid)
    for (const to of [
      'sip:desk@voice.example',
      'sip:Desk@elsewhere.example',
      'sip:Desk@voice.example:5060',
      'sip:Desk@voice.example;transport=udp',
      'sip:Desk@voice.example;transport=tls;transport=tls',
      'sip:Desk@voice.example?header=A',
    ])
      expect(event(to), to).toBe(false)
    expect(event('SIP:Desk@VOICE.example:5061;media=SRTP;transport=TLS')).toBe(true)
    expect(event('Desk@voice.example:5061')).toBe(true)
    const onPort = fixture({ type: 'sip', uri: 'sip:Desk@voice.example:5070' })
    onPort.svc.answer(onPort.call)
    expect(
      onPort.svc.event({ ...onPort.desk, to: 'Desk@voice.example', status: 'ringing' }, onPort.call.uuid),
    ).toBe(false)
    expect(
      onPort.svc.event(
        { ...onPort.desk, to: 'Desk@voice.example:5070', status: 'ringing' },
        onPort.call.uuid,
      ),
    ).toBe(true)
  })
  it('drops unpaired fingerprints after the retry window while keeping the attributed missed call for thirty days', () => {
    const h = fixture()
    h.svc.answer(h.call)
    h.svc.event({ ...h.call, status: 'completed' })
    const unknown = {
      ...h.call,
      from: '447700900022',
      uuid: randomUUID(),
      conversation_uuid: 'CON-' + randomUUID(),
    }
    expect(h.svc.answer(unknown).some((a) => a.action === 'connect')).toBe(false)
    h.advance(5 * 60_000)
    h.svc.maintenance()
    expect(h.svc.legKnown(unknown.uuid)).toBe(true)
    h.advance(11 * 60_000)
    h.svc.maintenance()
    expect(h.svc.legKnown(unknown.uuid)).toBe(false)
    h.advance(29 * 86400_000)
    expect(h.svc.status(id)?.state).toBe('missed')
    h.advance(86400_000)
    expect(h.svc.status(id)).toBeUndefined()
  })

  it('expires a lost ringing or connected leg and removes obsolete records after retention', () => {
    const h = fixture()
    h.svc.answer(h.call)
    h.advance(3 * 60000)
    expect(h.svc.status(id)?.state).toBe('missed')
    const next = { ...h.call, uuid: randomUUID(), conversation_uuid: 'CON-' + randomUUID() }
    h.svc.answer(next)
    h.svc.event({ ...h.desk, conversation_uuid: next.conversation_uuid, status: 'answered' }, next.uuid)
    expect(h.svc.status(id)?.state).toBe('connected')
    h.advance(4 * 3600_000)
    expect(h.svc.status(id)?.state).toBe('ended')
    h.advance(31 * 86400_000)
    h.svc.maintenance()
    expect(h.svc.status(id)).toBeUndefined()
    expect(h.svc.legKnown(h.call.uuid)).toBe(false)
  })
})
