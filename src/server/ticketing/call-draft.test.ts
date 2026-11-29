import { describe, expect, it, vi } from 'vitest'
import { asId } from '@core/contracts'
import type { CaseId, MessageId, NewEvent, ReservationId, StaffId } from '@core/contracts'
import { encodeWav } from '@adapters/gradium/audio'
import type { TicketDraftInput, TicketDraftResult, TicketDrafter } from '@adapters/gemini/ticket-draft'
import { buildTinyReference } from '@server/directory/test-support'
import { createRedactor, createSecretResolver } from '@server/security'
import { deferred } from '../engine/test-support'
import { createApp } from '../http/app'
import { createHarness, json } from '../http/test-support'
import { createTicketDraftRoutes, splitSpeech, ticketDraftMount, type DraftCapabilities, type DraftResponse, type SpeechResponse, type TicketDraftOptions } from './call-draft'
import { createRuleTicketDrafter, spokenDue } from './call-draft-rules'

const SENTENCE = 'Ich schicke morgen um neun die Haustechnik wegen der Heizung, das ist dringend'
const STAFF = asId<StaffId>('s_1')
const GUEST_PHONE = '+491555550101'
/** The test clock stands at Saturday 28 November 2026, 13:00 in Berlin. */
const TOMORROW_9 = '2026-11-29T08:00:00.000Z'
const TOMORROW_8 = '2026-11-29T07:00:00.000Z'

type Ok = Extract<DraftResponse, { ok: true }>

/** The rule drafter with a record of what it was asked, or a drafter that answers what the test says. */
function recording(answer?: (input: TicketDraftInput) => TicketDraftResult | Promise<TicketDraftResult>) {
  const rules = createRuleTicketDrafter()
  const inputs: TicketDraftInput[] = []
  const drafter: TicketDrafter = { draft: async (input) => { inputs.push(input); return answer ? answer(input) : rules.draft(input) } }
  return { drafter, inputs }
}

async function desk(options: TicketDraftOptions | 'rules' = 'rules', harness: Parameters<typeof createHarness>[0] = {}) {
  const http = createHarness(harness)
  const redactor = createRedactor({ directory: http.deps.directory, secrets: createSecretResolver(buildTinyReference().secrets) })
  const routes = createTicketDraftRoutes(http.deps, redactor, options === 'rules' ? { drafter: createRuleTicketDrafter() } : options)
  // The same way the composition root mounts it: below the case path of the main app.
  const app = createApp({ ...http.deps, redactor, mount: [{ path: '/api/staff/cases/:caseId/ticket-draft', app: routes }] }, { webDistDir: '/nonexistent-web-dist' })
  const cookie = await http.staffCookie()
  const headers = { cookie, 'x-requested-with': 'backoffice', 'accept-language': 'de' }
  const caseId = await http.engine.openCase({ channel: 'web', reservationId: asId<ReservationId>('r_now'), language: 'en' })
  const base = (id: string = caseId) => `/api/staff/cases/${id}/ticket-draft`
  let turn = 0
  const submit = (events: NewEvent[]) => http.engine.submit(events)
  const takeOver = () => submit([{ actor: { kind: 'staff', staffId: STAFF }, payload: { type: 'case.taken_over', caseId, staffId: STAFF } }])
  const staffSays = (text: string, messageId = `call-${++turn}`) => submit([{ actor: { kind: 'staff', staffId: STAFF },
    payload: { type: 'staff.message_sent', caseId, staffId: STAFF, messageId: asId<MessageId>(messageId), text } }])
  const guestSays = (text: string, messageId = `call-${++turn}`) => submit([{ actor: { kind: 'guest', reservationId: asId<ReservationId>('r_now') },
    payload: { type: 'guest.message_received', caseId, messageId: asId<MessageId>(messageId), text, via: 'voice', mediaIds: [] } }])
  const draft = (body: unknown = {}, id?: string, extra: Record<string, string> = {}) => app.fetch(json('POST', base(id), body, { ...headers, ...extra }))
  const drafted = async (body: unknown = {}) => {
    const response = await draft(body)
    expect(response.status).toBe(200)
    return (await response.json()) as Ok
  }
  const speech = (bytes: Uint8Array, type = 'audio/webm;codecs=opus', extra: Record<string, string> = {}) =>
    app.fetch(new Request(`http://localhost${base()}/speech`, { method: 'POST', headers: { ...headers, 'content-type': type, ...extra }, body: bytes }))
  return { http, app, routes, headers, cookie, caseId: caseId as CaseId, base, takeOver, staffSays, guestSays, draft, drafted, speech, events: () => http.engine.events.length }
}

describe('ticket draft from the call', () => {
  it('drafts team, urgency, due time and instructions from what the employee said, and writes nothing', async () => {
    const h = await desk()
    await h.takeOver()
    await h.guestSays('Die Heizung bleibt kalt.')
    await h.staffSays(SENTENCE)
    const before = h.events()
    const body = await h.drafted()
    expect(body.basis).toBe('call')
    expect(body.draft).toMatchObject({ team: 'maintenance', priority: 'high', dueBy: TOMORROW_9, needsAccess: true, purpose: 'service' })
    expect(body.draft.brief).toContain('Heizung')
    expect(body.draft.title).toBe('Haustechnik beauftragen')
    expect(body.heard.map(({ speaker, text }) => ({ speaker, text }))).toEqual([{ speaker: 'guest', text: 'Die Heizung bleibt kalt.' }, { speaker: 'staff', text: SENTENCE }])
    expect(body.heard.every((sentence) => !Number.isNaN(Date.parse(sentence.at)))).toBe(true)
    expect(body.note).toBeUndefined()
    expect(h.events()).toBe(before)
  })

  it('hears only call sentences since the last take-over: no earlier call, no typed desk reply', async () => {
    const h = await desk()
    await h.takeOver()
    await h.staffSays('Ich schicke die Reinigung.')
    await h.takeOver()
    await h.staffSays('Ich melde mich per Chat.', 'm_typed_reply')
    await h.guestSays('Danke.', 'm_chat')
    await h.staffSays(SENTENCE)
    const body = await h.drafted()
    expect(body.heard.map((sentence) => sentence.text)).toEqual([SENTENCE])
    expect(body.draft.team).toBe('maintenance')
  })

  it('answers an empty draft without asking the model when there is no call sentence and no instruction', async () => {
    const { drafter, inputs } = recording()
    const h = await desk({ drafter })
    for (const prepare of [async () => undefined, h.takeOver, () => h.staffSays('Typed at the desk.', 'm_typed')]) {
      await prepare()
      const body = await h.drafted({ current: { title: 'Von Hand' } })
      expect(body).toMatchObject({ ok: true, draft: {}, heard: [], basis: 'empty' })
      expect(body.note).toMatch(/keine Sätze/)
    }
    expect(inputs).toHaveLength(0)
  })

  it('builds a first draft from a dictated instruction alone', async () => {
    const h = await desk()
    const body = await h.drafted({ instruction: 'Die Reinigung soll heute um 16 Uhr noch einmal durchwischen, nicht dringend', current: {} })
    expect(body.basis).toBe('instruction')
    expect(body.heard).toEqual([])
    expect(body.draft).toMatchObject({ team: 'cleaning', priority: 'low', dueBy: '2026-11-28T15:00:00.000Z' })
    expect(body.draft.brief).toContain('durchwischen')
  })

  it('tells the employee when the call named no task', async () => {
    const noTask = await desk({ drafter: recording(() => ({ fields: { team: 'local_ops', priority: 'normal', scope: 'reservation', needsAccess: false } })).drafter })
    await noTask.takeOver()
    await noTask.guestSays('Die Heizung bleibt kalt.')
    const body = await noTask.drafted()
    expect(body).toMatchObject({ draft: {}, basis: 'call' })
    expect(body.heard).toHaveLength(1)
    expect(body.note).toMatch(/keine Aufgabe/)
  })
})

describe('ticket draft revised by an instruction', () => {
  const current = { title: 'Heizung im Bad prüfen (von Hand geändert)', brief: 'Heizkörper bleibt kalt, Gast ist bis 12 Uhr da.', team: 'maintenance', priority: 'normal',
    scope: 'unit', needsAccess: true, purpose: 'service', dueBy: '2026-11-30T10:00:00.000Z' }

  it('changes priority and due time and nothing else', async () => {
    const h = await desk()
    await h.takeOver()
    await h.staffSays(SENTENCE)
    const before = h.events()
    const body = await h.drafted({ current, instruction: 'mach es dringend und für morgen 8 Uhr' })
    expect(body.basis).toBe('instruction')
    expect(body.draft).toEqual({ ...current, priority: 'high', dueBy: TOMORROW_8 })
    expect(h.events()).toBe(before)
  })

  it('changes team and priority for a spoken correction', async () => {
    const h = await desk()
    const body = await h.drafted({ current, instruction: 'Priorität hoch, Reinigung statt Haustechnik' })
    expect(body.draft).toEqual({ ...current, priority: 'high', team: 'cleaning' })
  })

  it('removes the due time on request and says so when an instruction changed nothing', async () => {
    const h = await desk()
    expect((await h.drafted({ current, instruction: 'ohne Frist bitte' })).draft).toEqual({ ...current, dueBy: null })
    const unchanged = await h.drafted({ current, instruction: 'passt so' })
    expect(unchanged.draft).toEqual(current)
    expect(unchanged.note).toMatch(/nichts am Entwurf geändert/)
    // The panel can name its own language; without that the browser's preference decides.
    const english = await (await h.draft({ current, instruction: 'passt so' }, undefined, { 'content-language': 'en' })).json() as Ok
    expect(english.note).toMatch(/changed nothing/)
  })

  it('keeps every field the drafter did not name as changed, whatever else it sends back', async () => {
    const { drafter } = recording(() => ({ fields: { title: 'Ganz anderer Titel', brief: 'Anderer Text', team: 'finance', priority: 'emergency', scope: 'building', needsAccess: false }, changed: ['priority'] }))
    const h = await desk({ drafter })
    expect((await h.drafted({ current, instruction: 'Notfall' })).draft).toEqual({ ...current, priority: 'emergency' })
  })

  it('accepts the blanks a form sends for fields nobody filled in', async () => {
    const h = await desk()
    const body = await h.drafted({ current: { title: 'Heizung prüfen', brief: '', team: 'maintenance', priority: 'normal', dueBy: '', scope: null }, instruction: 'dringend' })
    expect(body.draft).toEqual({ title: 'Heizung prüfen', team: 'maintenance', priority: 'high' })
    // A due time with an offset comes back as the same instant in the form the create route accepts.
    expect((await h.drafted({ current: { dueBy: '2026-11-30T11:00:00+01:00' }, instruction: 'dringend' })).draft).toEqual({ dueBy: '2026-11-30T10:00:00.000Z', priority: 'high' })
    expect((await h.draft({ current: { team: 'locksmith' }, instruction: 'dringend' })).status).toBe(400)
    expect((await h.draft({ current: {}, instruction: 'x'.repeat(2001) })).status).toBe(400)
    // A long dictation is cut for the model, not refused.
    expect((await h.draft({ current: {}, instruction: 'Die Reinigung soll kommen. ' + 'x'.repeat(1500) })).status).toBe(200)
    expect((await h.draft({ current: {}, extra: 1 })).status).toBe(400)
  })
})

describe('ticket draft: the model as an untrusted helper', () => {
  it('passes call sentences, the current draft and the instruction through the redactor of the reservation', async () => {
    const { drafter, inputs } = recording()
    const h = await desk({ drafter })
    await h.takeOver()
    await h.guestSays(`Ruf mich an unter ${GUEST_PHONE}, der Code ist FIXTURE-DOOR-A.`)
    await h.staffSays(`Ich schicke die Haustechnik, Guest One ist unter ${GUEST_PHONE} erreichbar.`)
    const fresh = await h.drafted()
    await h.drafted({ current: { title: `Rückruf ${GUEST_PHONE}`, brief: 'Tür FIXTURE-DOOR-A' }, instruction: `ruf Guest One an, ${GUEST_PHONE}, und mach es dringend` })
    const seen = JSON.stringify(inputs)
    for (const secret of [GUEST_PHONE, 'FIXTURE-DOOR-A', 'Guest One']) expect(seen).not.toContain(secret)
    expect(inputs[1]?.instruction).toContain('dringend')
    const sent = JSON.stringify(fresh)
    for (const secret of [GUEST_PHONE, 'FIXTURE-DOOR-A', 'Guest One']) expect(sent).not.toContain(secret)
  })

  it('redacts and clips what the drafter writes, and gives the time zone and clock of the building', async () => {
    const { drafter, inputs } = recording(() => ({ fields: { title: `Rückruf an ${GUEST_PHONE} ` + 'x'.repeat(300), brief: 'Code FIXTURE-DOOR-A. ' + 'y'.repeat(2000),
      team: 'maintenance', priority: 'normal', scope: 'unit', needsAccess: true, dueBy: '2026-11-29T09:00:00+01:00' } }))
    const h = await desk({ drafter })
    await h.takeOver()
    await h.staffSays(SENTENCE)
    const { draft } = await h.drafted()
    expect(draft.title).not.toContain(GUEST_PHONE)
    expect(draft.title!.length).toBeLessThanOrEqual(160)
    expect(draft.brief).not.toContain('FIXTURE-DOOR-A')
    expect(draft.brief!.length).toBeLessThanOrEqual(900)
    expect(draft.dueBy).toBe(TOMORROW_9)
    expect(inputs[0]).toMatchObject({ language: 'de', timezone: 'Europe/Berlin' })
    expect(inputs[0]?.now.toISOString()).toBe('2026-11-28T12:00:00.000Z')
  })

  it('falls back to the last sentences of the employee with a note when the model fails or answers outside the form', async () => {
    const failures: (() => TicketDraftResult)[] = [
      () => { throw new Error('provider down') },
      () => ({ fields: { team: 'locksmith' } }) as unknown as TicketDraftResult,
      () => ({ fields: { dueBy: 'tomorrow' } }) as unknown as TicketDraftResult,
      () => null as unknown as TicketDraftResult,
    ]
    for (const failure of failures) {
      const h = await desk({ drafter: recording(failure).drafter })
      await h.takeOver()
      await h.staffSays(SENTENCE)
      const before = h.events()
      const body = await h.drafted()
      expect(body.draft).toMatchObject({ team: 'maintenance', priority: 'high', dueBy: TOMORROW_9 })
      expect(body.draft.brief).toContain('Heizung')
      expect(body.note).toMatch(/nicht erreichbar/)
      expect(h.events()).toBe(before)
    }
  })

  it('answers 503 and never 500 when the model fails and there is nothing of the employee to fall back on', async () => {
    const h = await desk({ drafter: recording(() => { throw new Error('provider down') }).drafter })
    await h.takeOver()
    await h.guestSays('Die Heizung bleibt kalt.')
    const onlyGuest = await h.draft()
    expect(onlyGuest.status).toBe(503)
    expect(await onlyGuest.json()).toMatchObject({ ok: false, reason: 'model_unavailable', error: { code: 'unavailable' } })
    // A revision is not rebuilt from the call: that would overwrite what the employee edited.
    await h.staffSays(SENTENCE)
    expect((await h.draft({ current: { title: 'Von Hand' }, instruction: 'dringend' })).status).toBe(503)
  })

  it('shapes a draft that names a refund as a refund review, as the desk requires', async () => {
    const h = await desk()
    await h.takeOver()
    await h.staffSays('Ich veranlasse eine Erstattung für die Nacht ohne Heizung und schicke die Haustechnik.')
    const body = await h.drafted()
    expect(body.draft).toMatchObject({ purpose: 'refund_review', scope: 'reservation', needsAccess: false, team: 'guest_experience' })
    expect(body.note).toMatch(/keine Erstattung angefragt/)
  })
})

describe('ticket draft: access', () => {
  it('needs a staff session, the back-office header and a known case on every route', async () => {
    const pcm = new Uint8Array(48_000)
    const h = await desk({ drafter: createRuleTicketDrafter(), transcribe: async () => 'text', decode: async () => pcm })
    const anonymous = { 'x-requested-with': 'backoffice' }
    const headless = { cookie: h.cookie }
    const post = (path: string, headers: Record<string, string>, audio = false) => h.app.fetch(audio
      ? new Request(`http://localhost${path}`, { method: 'POST', headers: { ...headers, 'content-type': 'audio/webm' }, body: pcm })
      : json('POST', path, {}, headers))
    const before = h.events()
    for (const audio of [false, true]) {
      const path = (id?: string) => h.base(id) + (audio ? '/speech' : '')
      expect((await post(path(), anonymous, audio)).status).toBe(401)
      expect((await post(path(), { ...anonymous, cookie: 'arbio_staff=forged' }, audio)).status).toBe(401)
      expect((await post(path(), headless, audio)).status).toBe(403)
      expect((await post(path(), { ...headless, 'x-requested-with': 'XMLHttpRequest' }, audio)).status).toBe(403)
      for (const id of ['case_unknown', 'constructor', '__proto__', 'toString'])
        expect((await post(path(id), h.headers, audio)).status, id).toBe(404)
      expect((await post(path(), h.headers, audio)).status).toBe(200)
    }
    const capabilities = (headers: Record<string, string>, id?: string) => h.app.fetch(json('GET', h.base(id) + '/capabilities', undefined, headers))
    expect((await capabilities(anonymous)).status).toBe(401)
    expect((await capabilities(headless)).status).toBe(403)
    expect((await capabilities(h.headers, 'constructor')).status).toBe(404)
    expect((await capabilities(h.headers, 'case_unknown')).status).toBe(404)
    expect((await capabilities(h.headers)).status).toBe(200)
    expect(h.events()).toBe(before)
  })

  it('looks the case up among the own entries of the world, also when asked directly without the main app in front', async () => {
    const h = await desk()
    for (const id of ['constructor', '__proto__', 'hasOwnProperty', 'case_unknown']) {
      for (const suffix of ['', '/speech']) {
        const response = await h.routes.fetch(json('POST', h.base(id) + suffix, {}, h.headers))
        expect(response.status, id + suffix).toBe(404)
      }
      expect((await h.routes.fetch(json('GET', h.base(id) + '/capabilities', undefined, h.headers))).status).toBe(404)
    }
    expect((await h.routes.fetch(json('POST', h.base(), {}, { 'x-requested-with': 'backoffice' }))).status).toBe(401)
    expect((await h.routes.fetch(json('POST', h.base(), {}, { cookie: h.cookie }))).status).toBe(403)
  })

  it('says what is available, and answers 503 for a draft without a model', async () => {
    const none = await desk({})
    const capabilities = async (h: typeof none) => (await (await h.app.fetch(json('GET', h.base() + '/capabilities', undefined, h.headers))).json()) as DraftCapabilities
    expect(await capabilities(none)).toEqual({ draft: false, speech: false })
    await none.takeOver()
    await none.staffSays(SENTENCE)
    const before = none.events()
    const response = await none.draft()
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ ok: false, reason: 'model_unavailable' })
    expect(response.headers.get('cache-control')).toContain('no-store')
    expect(none.events()).toBe(before)
    const all = await desk({ drafter: createRuleTicketDrafter(), transcribe: async () => '' })
    expect(await capabilities(all)).toEqual({ draft: true, speech: true })
    expect(await capabilities(await desk({ drafter: createRuleTicketDrafter(), transcribe: null }))).toEqual({ draft: true, speech: false })
  })

  it('limits how often one employee can ask the model', async () => {
    const h = await desk('rules', { rateCapacity: 25 })
    await h.takeOver()
    await h.staffSays(SENTENCE)
    expect((await h.draft()).status).toBe(200)
    expect((await h.draft()).status).toBe(200)
    const limited = await h.draft()
    expect(limited.status).toBe(429)
    expect(await limited.json()).toMatchObject({ error: { code: 'rate_limited' } })
  })
})

describe('ticket draft: speech to text', () => {
  const seconds = (count: number) => new Uint8Array(count * 48_000)

  it('returns the text of the recording, redacted, and stores nothing', async () => {
    const calls: { bytes: number; mime: string; language: string }[] = []
    const decoded: { bytes: number; mime: string }[] = []
    const h = await desk({
      transcribe: async (bytes, mime, language) => { calls.push({ bytes: bytes.byteLength, mime, language }); return ` Priorität hoch, Reinigung statt Haustechnik, Rückruf ${GUEST_PHONE} [BLANK_AUDIO] ` },
      decode: async (bytes, mime) => { decoded.push({ bytes: bytes.byteLength, mime }); return seconds(4) },
    })
    const before = h.events()
    const response = await h.speech(new Uint8Array([1, 2, 3]))
    expect(response.status).toBe(200)
    const body = (await response.json()) as Extract<SpeechResponse, { ok: true }>
    expect(body.ok).toBe(true)
    expect(body.text).toMatch(/^Priorität hoch, Reinigung statt Haustechnik, Rückruf /)
    expect(body.text).not.toContain(GUEST_PHONE)
    expect(body.text).not.toContain('BLANK_AUDIO')
    expect(Object.keys(body)).toEqual(['ok', 'text'])
    expect(decoded).toEqual([{ bytes: 3, mime: 'audio/webm' }])
    expect(calls).toEqual([{ bytes: 4 * 48_000, mime: 'audio/pcm', language: 'de' }])
    expect(h.events()).toBe(before)
    expect(JSON.stringify(h.http.logger.calls)).not.toContain('Priorität')
  })

  it('transcribes a recording of up to 90 seconds in pieces the transcriber accepts', async () => {
    const lengths: number[] = []
    const h = await desk({ transcribe: async (bytes) => { lengths.push(bytes.byteLength / 48_000); return `Teil ${lengths.length}.` }, decode: async () => seconds(90) })
    const response = await h.speech(new Uint8Array(10), 'audio/mp4', { 'content-language': 'en' })
    expect(await response.json()).toEqual({ ok: true, text: lengths.map((_, index) => `Teil ${index + 1}.`).join(' ') })
    expect(lengths.length).toBeGreaterThanOrEqual(3)
    expect(Math.max(...lengths)).toBeLessThanOrEqual(30)
    expect(lengths.reduce((sum, length) => sum + length, 0)).toBeCloseTo(90)
  })

  it('keeps unattributed speech on the local-only composition root even with a Gradium key', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => { throw Error('Ticket draft audio must not use cloud ASR') })
    vi.stubGlobal('fetch', fetch)
    try {
      const http = createHarness({ env: { GRADIUM_API_KEY: 'fixture-gradium', LOCAL_WHISPER_MODEL: '/missing-test-whisper-model' } })
      const redactor = createRedactor({ directory: http.deps.directory, secrets: createSecretResolver([]) })
      const mount = ticketDraftMount(http.deps, redactor)
      const app = createApp({ ...http.deps, mount: [mount] })
      const cookie = await http.staffCookie()
      const caseId = await http.engine.openCase({ channel: 'web', reservationId: asId<ReservationId>('r_now'), language: 'en' })
      const response = await app.request(`/api/staff/cases/${caseId}/ticket-draft/speech`, {
        method: 'POST',
        headers: { cookie, 'x-requested-with': 'backoffice', 'content-type': 'audio/wav' },
        body: new Uint8Array(encodeWav(new Uint8Array(48_000), 24_000)),
      })
      expect(response.status).toBe(503)
      expect(await response.json()).toMatchObject({ ok: false, reason: 'transcription_unavailable' })
      expect(fetch).not.toHaveBeenCalled()
    } finally { vi.unstubAllGlobals() }
  })

  it('answers 503 without local speech to text or when it fails, and refuses what is no recording', async () => {
    const without = await desk({ drafter: createRuleTicketDrafter() })
    const missing = await without.speech(new Uint8Array(10))
    expect(missing.status).toBe(503)
    expect(await missing.json()).toMatchObject({ ok: false, reason: 'transcription_unavailable' })

    const broken = await desk({ transcribe: async () => { throw new Error('whisper crashed') }, decode: async () => seconds(2) })
    const failed = await broken.speech(new Uint8Array(10))
    expect(failed.status).toBe(503)
    expect(await failed.json()).toMatchObject({ ok: false, reason: 'transcription_unavailable' })

    const h = await desk({ transcribe: async () => 'text', decode: async (_bytes, mime) => { if (mime === 'audio/x-unknown') throw new Error('Unsupported speech recording format'); if (mime === 'audio/ogg') throw new Error('Speech recording could not be decoded'); return seconds(mime === 'audio/wav' ? 120 : 1) } })
    expect((await h.speech(new Uint8Array(10), 'application/json')).status).toBe(415)
    expect((await h.speech(new Uint8Array(10), 'audio/x-unknown')).status).toBe(415)
    expect((await h.speech(new Uint8Array(10), 'audio/ogg')).status).toBe(400)
    expect((await h.speech(new Uint8Array(0))).status).toBe(400)
    expect((await h.speech(new Uint8Array(10), 'audio/wav')).status).toBe(413)
    expect((await h.speech(new Uint8Array(10))).status).toBe(200)
  })

  it('runs one transcription per employee at a time', async () => {
    let release: (text: string) => void = () => undefined
    const h = await desk({ transcribe: () => new Promise<string>((resolve) => { release = resolve }), decode: async () => seconds(1) })
    const first = h.speech(new Uint8Array(10))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect((await h.speech(new Uint8Array(10))).status).toBe(429)
    release('fertig')
    expect(await (await first).json()).toEqual({ ok: true, text: 'fertig' })
    release = () => undefined
    const next = h.speech(new Uint8Array(10))
    await new Promise((resolve) => setTimeout(resolve, 20))
    release('wieder')
    expect((await next).status).toBe(200)
  })

  it('cuts a long recording at the quietest moment before the limit', () => {
    const pcm = new Uint8Array(40 * 48_000)
    const view = new DataView(pcm.buffer)
    for (let offset = 0; offset < pcm.byteLength; offset += 2) view.setInt16(offset, 8000, true)
    // A pause of 400 ms at second 26.
    for (let offset = 26 * 48_000; offset < 26.4 * 48_000; offset += 2) view.setInt16(offset, 0, true)
    const chunks = splitSpeech(pcm)
    expect(chunks).toHaveLength(2)
    expect(chunks[0]!.byteLength / 48_000).toBeGreaterThan(26)
    expect(chunks[0]!.byteLength / 48_000).toBeLessThan(26.4)
    expect(chunks[0]!.byteLength % 2).toBe(0)
    expect(chunks[0]!.byteLength + chunks[1]!.byteLength).toBe(pcm.byteLength)
    expect(splitSpeech(new Uint8Array(48_000))).toHaveLength(1)
  })
})

describe('spoken times on the wall clock of the building', () => {
  // Saturday 28 November 2026, 13:00 in Berlin.
  const now = new Date('2026-11-28T12:00:00.000Z')
  const due = (text: string) => spokenDue(text, now, 'Europe/Berlin')

  it.each([
    ['morgen um neun', '2026-11-29T08:00:00.000Z'],
    ['für morgen 8 Uhr', '2026-11-29T07:00:00.000Z'],
    ['übermorgen um 14:30', '2026-11-30T13:30:00.000Z'],
    ['heute um halb fünf', '2026-11-28T15:30:00.000Z'],
    ['heute Abend', '2026-11-28T17:00:00.000Z'],
    ['um drei', '2026-11-28T14:00:00.000Z'],
    ['um 10 Uhr', '2026-11-29T09:00:00.000Z'],
    ['am Montag um 8.30 Uhr', '2026-11-30T07:30:00.000Z'],
    ['next Saturday at 9 am', '2026-12-05T08:00:00.000Z'],
    ['tomorrow afternoon', '2026-11-29T14:00:00.000Z'],
    ['morgen', '2026-11-29T17:00:00.000Z'],
  ])('%s', (text, expected) => {
    expect(due(text)).toBe(expected)
  })

  it.each(['Guten Morgen, ich schicke die Haustechnik', 'wir bitten um ein Angebot', 'das kostet 12.50 Euro', 'die Heizung ist kalt', 'heute um neun'])('names no future time: %s', (text) => {
    expect(due(text)).toBeUndefined()
  })

  it('uses the offset of the day it falls on across a clock change', () => {
    // Summer time ends on 25 October 2026: Saturday 15:00 is UTC+2, Monday 09:00 is UTC+1.
    expect(spokenDue('am Montag um neun', new Date('2026-10-24T13:00:00.000Z'), 'Europe/Berlin')).toBe('2026-10-26T08:00:00.000Z')
    expect(spokenDue('morgen um neun', now, 'Not/AZone')).toBeUndefined()
  })
})

it('checks the conversation before drafting, and drops an operator draft if the call changes while the model answers', async () => {
  const started = deferred(), finish = deferred()
  const { drafter, inputs } = recording(async () => {
    started.resolve()
    await finish.promise
    return { fields: { title: 'Cleaning' } }
  })
  const h = await desk({ drafter })
  let ref = 'operator-room'
  h.http.deps.phoneTicketFiling = () => ({ref,status:ref === 'operator-room' ? 'operator' : 'automatic',ticketIds:[]})
  expect((await h.draft({conversation:{ref:'stale-room'},instruction:'Reinigung'})).status).toBe(409)
  const draft = h.draft({conversation:{ref},instruction:'Reinigung'})
  await started.promise
  ref = 'automatic-room'
  finish.resolve()
  expect((await draft).status).toBe(409)
  expect((await h.draft({conversation:{ref},instruction:'Reinigung'})).status).toBe(409)
  expect(inputs).toHaveLength(1)
})

it('suggests only for the ready room with both speakers, and discards a pending answer when readiness changes', async () => {
  const started = deferred(), finish = deferred()
  const { drafter, inputs } = recording(async () => {
    started.resolve()
    await finish.promise
    return {fields:{title:'Reinigung anfragen'}}
  })
  const h = await desk({ drafter })
  const ref = 'completed-voice-room'
  let ready = false
  h.http.deps.phoneTicketFiling = () => ({ref, status:'operator', ticketIds:[], ...(ready && {draftReady:true})})
  const body = { conversation:{ref}, automatic:true }
  await h.takeOver()
  await h.staffSays(SENTENCE,'call-web-'+ref+'-one')
  await h.guestSays('Yes, please.','call-web-older-room-two')
  expect((await h.draft(body)).status).toBe(409)
  ready = true
  expect((await h.draft(body)).status).toBe(409)
  await h.guestSays('Yes, please.','call-web-'+ref+'-two')
  const pending = h.draft(body)
  await started.promise
  ready = false
  finish.resolve()
  expect((await pending).status).toBe(409)
  expect(inputs).toHaveLength(1)
  ready = true
  expect((await h.drafted(body)).basis).toBe('call')
  expect(Object.values(h.http.engine.world().tickets)).toHaveLength(0)
})

it('keeps an operator conversation after an in-call handover notice and clears it on a genuinely new call', async () => {
  const h = await desk()
  await h.takeOver()
  await h.staffSays(SENTENCE)
  const notice: NewEvent = {actor:{kind:'agent',component:'signals'},payload:{
    type:'case.handed_over',caseId:h.caseId,reason:'safety',summary:['Service team notified'],
  }}
  await h.http.engine.submit([notice])
  expect((await h.drafted()).heard.map(line => line.text)).toEqual([SENTENCE])
  await h.http.engine.submit([{actor:{kind:'staff',staffId:STAFF},payload:{
    type:'case.returned_to_agent',caseId:h.caseId,staffId:STAFF,note:'Call ended',
  }},notice])
  expect((await h.drafted()).heard).toEqual([])
})

it('drafts the retained operator room from its own turns while a different call is pending', async () => {
  const h = await desk()
  await h.takeOver()
  const ref = 'completed-room'
  h.http.deps.phoneTicketFiling = () => ({ref,status:'operator',ticketIds:[]})
  await h.staffSays('Other desk text.', 'call-unrelated')
  await h.staffSays(SENTENCE,'call-web-'+ref+'-one')
  await h.http.engine.submit([{actor:{kind:'staff',staffId:STAFF},payload:{
    type:'case.returned_to_agent',caseId:h.caseId,staffId:STAFF,note:'Done',
  }},{actor:{kind:'agent',component:'signals'},payload:{
    type:'case.handed_over',caseId:h.caseId,reason:'guest_requested',summary:['A new call was requested'],
  }}])
  expect((await h.drafted({conversation:{ref}})).heard.map(line => line.text)).toEqual([SENTENCE])
})
