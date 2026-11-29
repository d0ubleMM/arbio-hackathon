import assert from 'node:assert/strict'
import { test } from 'node:test'

const { liveAccess } = await import(new URL('../client/access.js', import.meta.url).href)
const first = 'a'.repeat(43), second = 'b'.repeat(43)
const signal = () => new AbortController().signal
const ok = (sessionToken: string) => Response.json({ok: true, sessionToken})
type Exchange = (path: string, opts: RequestInit) => Promise<Response>

function tab() {
  const values = new Map<string, string>()
  const storage = {
    getItem: (k: string) => values.get(k) ?? null,
    setItem: (k: string, v: string) => values.set(k, v),
    removeItem: (k: string) => values.delete(k),
  }
  const open = (address: string, request: Exchange = async () => { throw Error('unexpected request') }, dev = false, inheritedTab = false) => {
    let clean = address
    const access = liveAccess({ url: new URL(address, 'https://fixture.invalid'), replace: (p: string) => { clean = p }, storage, request, dev, inheritedTab })
    return {access, clean}
  }
  return {storage, open}
}

test('a preview only scrubs the fragment, retries and reloads keep this attempt, reconnect uses the same token', async () => {
  const {open} = tab()
  const payloads: {invite:string; attempt:string}[] = []
  const start: Exchange = async (path, opts) => {
    assert.equal(path, '/api/guest-video/whatsapp/start')
    assert.equal(opts.method, 'POST')
    assert.equal(opts.referrerPolicy, 'no-referrer')
    assert.equal(opts.redirect, 'error')
    const payload = JSON.parse(String(opts.body))
    assert.deepEqual(Object.keys(payload).sort(), ['attempt','invite'])
    payloads.push(payload)
    return payloads.length === 1 ? new Response(null, {status:503}) : ok('session-a')
  }
  const page = open('/live/?lang=de#invite=' + first, start)
  assert.equal(page.clean, '/live/?lang=de')
  assert.equal(payloads.length, 0)
  await assert.rejects(page.access.start(signal()), /startRetry/)
  assert.equal(await open(page.clean, start).access.start(signal()), 'session-a')
  assert.deepEqual(payloads[0], payloads[1])
  assert.equal(payloads[0]!.invite, first)
  assert.match(payloads[0]!.attempt, /^[0-9a-f-]{36}$/)
  assert.equal(await open('/live/').access.start(signal()), 'session-a')
  assert.equal(await open('/live/#invite=' + first).access.start(signal()), 'session-a')
})

test('new WhatsApp invite replaces the existing handoff and a late old exchange cannot replace it', async () => {
  const {open,storage} = tab()
  storage.setItem('live-token', 'other-guest')
  let reply!: (r:Response) => void
  const a = open('/live/#invite=' + first, async () => new Promise<Response>(resolve => {reply = resolve}))
  const pending = a.access.start(signal())
  assert.equal(storage.getItem('live-token'), null)
  const b = open('/live/#invite=' + second, async () => ok('session-b'))
  reply(ok('late-session-a'))
  await assert.rejects(pending, /inviteNeeded/)
  assert.equal(await b.access.start(signal()), 'session-b')
  assert.equal(await open('/live/').access.start(signal()), 'session-b')
  storage.setItem('live-token', 'authorized-existing-session')
  assert.equal(await open('/live/').access.start(signal()), 'authorized-existing-session')
})

test('missing, malformed, used and expired invitations each require a fresh link', async () => {
  for (const [status, code] of [[403, 'inviteNeeded'], [409, 'inviteUsed']] as const) {
    const {open} = tab()
    const access = open('/live/#invite=' + first, async () => new Response(null, {status})).access
    await assert.rejects(access.start(signal()), new RegExp(code))
    assert.equal(open('/live/').access.available, false)
  }
  for (const suffix of ['#invite=', '#invite=broken', '#invite=' + 'a'.repeat(42), '#invite=' + first + '&invite=' + second, '?invite=' + first]) {
    const {open,storage} = tab()
    storage.setItem('live-token', 'old')
    assert.equal(open('/live/' + suffix).access.available, false)
    assert.equal(open('/live/').access.available, false)
  }
})

test('a new tab has its own attempt, explicit hangup clears tab access, development handoffs still work', async () => {
  const attempts: string[] = []
  for (let i = 0; i < 2; i++) {
    const {open} = tab()
    const {access} = open('/live/#invite=' + first, async (_path, opts) => {
      attempts.push(JSON.parse(String(opts.body)).attempt)
      return ok('accepted')
    })
    assert.equal(await access.start(signal()), 'accepted')
    access.clear()
    assert.equal(access.invite, undefined)
    assert.equal(access.available, false)
    assert.equal(open('/live/').access.available, false)
  }
  assert.notEqual(attempts[0], attempts[1])
  const {open} = tab()
  const dev = open('/live/?lang=en&token=fixture-dev#pass=fixture-code', undefined, true)
  assert.equal(dev.clean, '/live/?lang=en')
  assert.equal(await dev.access.start(signal()), 'fixture-dev')
})

test('a popup given a copy of an authorized tab gets its own invitation attempt', async () => {
  const {open} = tab()
  const attempts: string[] = []
  const exchange: Exchange = async (_path, opts) => {
    attempts.push(JSON.parse(String(opts.body)).attempt)
    return ok('fixture-token')
  }
  await open('/live/#invite='+first, exchange).access.start(signal())
  await open('/live/#invite='+first, exchange, false, true).access.start(signal())
  assert.notEqual(attempts[0], attempts[1])
  assert.equal(open('/live/', undefined, false, true).access.available, false)
})

test('only the admitted tab can resume a transfer and only a local phone grant can be opened', async () => {
  const { open } = tab()
  const token = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa.' + 'b'.repeat(43)
  let calls = 0,
    sentAttempt: string | undefined
  const exchange: Exchange = async (path, opts) => {
    const { invite, attempt } = JSON.parse(String(opts.body))
    assert.equal(invite, first)
    sentAttempt ??= attempt
    assert.equal(attempt, sentAttempt)
    if (path.endsWith('/start')) return Response.json({ ok: true, sessionToken: 'camera', teamAudio: true })
    assert.equal(path, '/api/guest-video/whatsapp/team')
    assert.equal(opts.redirect, 'error')
    assert.equal(opts.referrerPolicy, 'no-referrer')
    return ++calls === 1 ? new Response(null, { status: 202 }) : Response.json({ ok: true, token })
  }
  const { access } = open('/live/#invite=' + first, exchange)
  assert.equal(access.beginTransfer(), false)
  await access.start(signal())
  assert.equal(access.beginTransfer(), true)
  assert.equal(await access.teamPath(signal()), null)
  const reloaded = open('/live/', exchange).access
  assert.equal(reloaded.transferring, true)
  assert.equal(await reloaded.teamPath(signal()), '/phone/' + token)
  await assert.rejects(
    open('/live/', async () =>
      Response.json({ ok: true, token: 'https://example.invalid/' }),
    ).access.teamPath(signal()),
    /teamUnavailable/,
  )
  let returnGrant!: (value: Response) => void
  const pending = open(
    '/live/',
    async () =>
      new Promise<Response>((resolve) => {
        returnGrant = resolve
      }),
  ).access.teamPath(signal())
  open('/live/#invite=' + second)
  returnGrant(Response.json({ ok: true, token }))
  await assert.rejects(pending, /teamUnavailable/)
})

test('browser invitations start on consent and keep the browser endpoint across refresh and transfer', async () => {
  const { open } = tab()
  const routes: string[] = []
  const roomToken = '12345678-1234-4123-8123-123456789012.' + 'z'.repeat(43)
  const exchange: Exchange = async path => {
    routes.push(path)
    return Response.json(path.endsWith('/start') ? {ok:true,sessionToken:'new-room',teamAudio:true} : {ok:true,token:roomToken})
  }
  const page = open('/live/?lang=de&source=browser#invite='+first, exchange)
  assert.deepEqual(routes, [])
  assert.equal(await page.access.start(signal()), 'new-room')
  const resumed = open(page.clean, exchange).access
  assert.equal(resumed.beginTransfer(), true)
  assert.equal(await resumed.teamPath(signal()), '/phone/'+roomToken)
  assert.deepEqual(routes, ['/api/guest-video/browser/start','/api/guest-video/browser/team'])
})

test('a browser booking tab requests reception once and opens its own call panel without WhatsApp', async () => {
  const {storage, open} = tab()
  const booking = {invite:first, token:'x'.repeat(43), caseId:'case:legacy.'+'a'.repeat(100)}
  const url = '/live/?lang=de&source=browser#invite='+first
  const routes: string[] = []
  const exchange: Exchange = async (path, opts) => {
    routes.push(path)
    assert.equal(opts.referrerPolicy, 'no-referrer')
    if (path.endsWith('/start')) return ok('camera')
    assert.deepEqual(JSON.parse(String(opts.body)), {})
    return Response.json({caseId:booking.caseId,handledBy:'team',teamState:'waiting'})
  }
  storage.setItem('live-browser-case', JSON.stringify(booking))
  const {access, clean} = open(url, exchange)
  assert.equal(access.teamAudio, false)
  await access.start(signal())
  assert.equal(access.beginTransfer(), true)
  assert.equal(await open(clean, exchange).access.teamPath(signal()), '/c/'+booking.token+'/case/'+encodeURIComponent(booking.caseId)+'#team-call')
  assert.deepEqual(routes, ['/api/guest-video/browser/start','/api/g/'+booking.token+'/cases/'+encodeURIComponent(booking.caseId)+'/human'])
  for (const [invite, inherited] of [[second,false],[first,true]] as const) {
    const other = tab()
    other.storage.setItem('live-browser-case',JSON.stringify({...booking, invite}))
    const isolated = other.open(url,exchange,false,inherited).access
    await isolated.start(signal())
    assert.equal(isolated.beginTransfer(),false)
    assert.equal(isolated.returnPath, null)
  }
})

test('browser booking tab keeps a validated return-to-case path across session end and rejects WhatsApp or malformed bookings', async () => {
  const { storage, open } = tab()
  const booking = { invite: first, token: 'x'.repeat(43), caseId: 'cas_123' }
  const url = '/live/?lang=de&source=browser#invite=' + first
  storage.setItem('live-browser-case', JSON.stringify(booking))
  const { access, clean } = open(url, async () => ok('camera'))
  assert.equal(access.returnPath, '/c/' + booking.token + '/case/cas_123')
  // Reload keeps the same return path from the saved browser entry.
  const reloaded = open(clean, async () => ok('camera')).access
  assert.equal(reloaded.returnPath, '/c/' + booking.token + '/case/cas_123')
  // Clearing session credentials on end keeps the in-memory return path until cleared explicitly.
  reloaded.clear()
  assert.equal(reloaded.available, false)
  assert.equal(reloaded.returnPath, '/c/' + booking.token + '/case/cas_123')
  reloaded.clearReturn()
  assert.equal(reloaded.returnPath, null)
  // WhatsApp invitations and malformed booking tokens never expose a return path.
  const wa = tab()
  wa.storage.setItem('live-browser-case', JSON.stringify(booking))
  assert.equal(wa.open('/live/?lang=de#invite=' + first).access.returnPath, null)
  const bad = tab()
  bad.storage.setItem('live-browser-case', JSON.stringify({ invite: first, token: '../staff', caseId: 'cas_123' }))
  assert.equal(bad.open(url).access.returnPath, null)
})
