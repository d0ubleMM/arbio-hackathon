import { test } from 'node:test'
import assert from 'node:assert/strict'
import { drippingTapBrief } from '../dev/sample-brief.ts'
import { FakeSocket, hello, makeManager, sleep } from './helpers.ts'

test('an ended room cannot resume and only blocks a fresh invitation while its report is still being filed', async () => {
  const { manager, sink } = makeManager()
  let begin!: () => void, resume!: () => void
  const filing = new Promise<void>(resolve => { begin = resolve })
  const hold = new Promise<void>(resolve => { resume = resolve })
  const save = sink.completed.bind(sink)
  sink.completed = async result => { begin(); await hold; await save(result) }
  const {sessionId,sessionToken} = await manager.create(drippingTapBrief('de'))
  try {
    assert.equal(manager.hasSession(sessionId),true)
    const ending = manager.end(sessionId,'guest_ended')
    await filing
    assert.equal(manager.hasSession(sessionId),false)
    assert.equal(manager.hasSession(sessionId,true),true)
    resume()
    await ending
    assert.equal(manager.hasSession(sessionId,true),false)
    const reconnect = new FakeSocket()
    manager.attach(sessionToken,reconnect.asContract())
    assert.ok(reconnect.json().some(m => m.type === 'ended'))
  } finally {
    resume()
    await manager.close()
  }
})

test('a dropped connection resumes the same session with the same token', async () => {
  const { manager, sink } = makeManager()
  const { sessionToken, sessionId } = await manager.create(drippingTapBrief('de'))
  const a = new FakeSocket()
  manager.attach(sessionToken, a.asContract())
  a.deliver(hello(sessionToken))
  await a.waitFor('caption', (m) => m.speaker === 'assistant')
  a.deliver({ type: 'text', text: 'Der Hahn tropft.' })
  await a.waitFor('state', (m) => m.state.cameraRequested)

  a.close(1006) // network drop
  await sleep(50)
  assert.equal(manager.get(sessionId)!.isEnded, false)

  const b = new FakeSocket()
  manager.attach(sessionToken, b.asContract())
  b.deliver(hello(sessionToken))
  const st = await b.waitFor('state')
  assert.equal(st.state.cameraRequested, true, 'state survives the reconnect')
  await b.waitFor('caption', (m) => m.speaker === 'assistant' && /Kamera/.test(m.text))
  assert.equal(b.json().filter((m) => m.type === 'caption' && m.speaker === 'assistant' && /Was ist passiert/.test(m.text)).length, 0, 'no restart of the conversation')

  b.deliver({ type: 'end' })
  const result = await sink.done
  assert.equal(result.endReason, 'guest_ended')
  assert.ok(result.transcript.some((t) => t.text === 'Der Hahn tropft.'))
  await manager.close()
})

test('a second connection replaces the first one', async () => {
  const { manager } = makeManager()
  const { sessionToken } = await manager.create(drippingTapBrief('de'))
  const a = new FakeSocket()
  manager.attach(sessionToken, a.asContract())
  a.deliver(hello(sessionToken))
  await a.waitFor('state')
  const b = new FakeSocket()
  manager.attach(sessionToken, b.asContract())
  assert.equal(a.closedWith, 4000)
  b.deliver(hello(sessionToken))
  await b.waitFor('state')
  await manager.close()
})

test('the session ends when nobody comes back within the grace period', async () => {
  const { manager, sink } = makeManager()
  const { sessionToken } = await manager.create(drippingTapBrief('de'))
  const a = new FakeSocket()
  manager.attach(sessionToken, a.asContract())
  a.deliver(hello(sessionToken))
  await a.waitFor('state')
  a.close(1006)
  const result = await sink.done // grace is 0.25 s in the test config
  assert.equal(result.endReason, 'guest_ended')
  await manager.close()
})

test('unknown tokens are rejected; reattaching an ended session gets "ended"', async () => {
  const { manager, sink } = makeManager()
  const bad = new FakeSocket()
  manager.attach('not-a-real-token-at-all-0000', bad.asContract())
  assert.ok(bad.json().some((m) => m.type === 'error' && m.code === 'invalid_token'))
  assert.equal(bad.closedWith, 4401)

  const { sessionToken, sessionId } = await manager.create(drippingTapBrief('de'))
  const a = new FakeSocket()
  manager.attach(sessionToken, a.asContract())
  a.deliver(hello(sessionToken))
  await a.waitFor('state')
  await manager.end(sessionId, 'needs_human')
  await sink.done
  const late = new FakeSocket()
  manager.attach(sessionToken, late.asContract())
  assert.ok(late.json().some((m) => m.type === 'ended' && m.reason === 'needs_human'))
  assert.equal(late.closedWith, 4410)
  await manager.close()
})

test('a connection that never says hello is closed', async () => {
  const { manager } = makeManager()
  const { sessionToken, sessionId } = await manager.create(drippingTapBrief('de'))
  const a = new FakeSocket()
  manager.attach(sessionToken, a.asContract())
  a.deliver({ type: 'text', text: 'hi' }) // ignored before hello
  await sleep(400)
  assert.equal(a.closedWith, 4408)
  assert.equal(manager.get(sessionId)!.hasStarted, false)
  await manager.close()
})

test('briefs with personal data are refused', async () => {
  const { manager } = makeManager()
  const brief = { ...drippingTapBrief('de'), openPoints: ['Gast erreichbar unter +49 170 1234567'] }
  await assert.rejects(() => manager.create(brief), /personal data/)
  await manager.close()
})

test('generated web and WhatsApp keys may contain a digit run while personal data in the brief is still refused', async t => {
  const { manager } = makeManager()
  t.after(() => manager.close())
  for (const caseRef of ['case-wa-' + '12345678' + 'a'.repeat(22), 'cas_' + '12345678' + 'F'.repeat(13) + 'Q']) {
    const brief = { ...drippingTapBrief('en'), caseRef }
    const {sessionId} = await manager.create(brief)
    assert.equal(manager.get(sessionId)?.result().caseRef, caseRef)
    await assert.rejects(() => manager.create({...brief, openPoints:['Call +49 170 1234567']}), /personal data/)
  }
  for (const caseRef of ['case-wa-12345678', 'cas_' + '12345678' + 'F'.repeat(14)]) {
    await assert.rejects(() => manager.create({...drippingTapBrief('en'), caseRef}), /personal data/)
  }
})
