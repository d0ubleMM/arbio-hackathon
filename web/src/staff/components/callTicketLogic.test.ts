import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BRIEF_MAX, INSTRUCTION_MAX, MIC_MAX_SECONDS, TITLE_MAX, callEnded, clock, conversationMark, createBody, createCallTicketStore, createMicToggle, draftOf, draftOffer, emptyForm,
  errorSentence, isoFromLocal, localInput, mergeDraft, micErrorSentence, normalizeForm, readDraftAnswer,
  type ErrorKind, type MicError, type Recording,
} from './callTicketLogic'

const CASE = 'case-7'
const DRAFT_URL = '/api/staff/cases/case-7/ticket-draft'

interface Call { url: string; method: string; headers: Record<string, string>; json: unknown; body: unknown }
type Answer = { status: number; body?: unknown } | 'offline'

/** A fetch that answers from a queue (or holds the request until release()) and records what was sent. */
function fakeFetch(...answers: Answer[]) {
  const calls: Call[] = []
  const waiting: (() => void)[] = []
  let hold = false
  const fetch = async (url: string, init: RequestInit = {}) => {
    const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]))
    calls.push({ url, method: init.method ?? 'GET', headers, json: typeof init.body === 'string' ? JSON.parse(init.body) : undefined, body: init.body })
    const answer = answers.shift() ?? { status: 500 }
    if (hold) await new Promise<void>((resolve) => waiting.push(resolve))
    if (answer === 'offline') throw new TypeError('Failed to fetch')
    return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), { status: answer.status })
  }
  return { fetch, calls, answers, holdRequests: () => { hold = true }, release: () => { hold = false; waiting.splice(0).forEach((go) => go()) } }
}

function makeStore(net: ReturnType<typeof fakeFetch>) {
  let n = 0
  const onCreated = vi.fn()
  const store = createCallTicketStore({ caseId: CASE, fetch: net.fetch, uuid: () => `00000000-0000-4000-8000-00000000000${++n}`, onCreated, language: () => 'de' })
  /** Loads the capabilities (draft and speech on) the way the panel does when it appears. */
  const ready = async (capabilities = { draft: true, speech: true }) => {
    net.answers.unshift({ status: 200, body: capabilities })
    await store.loadCapabilities()
    net.calls.splice(0)
  }
  return { store, onCreated, ready }
}

const heating = {
  ok: true,
  draft: { title: 'Heizung prüfen', brief: 'Die Heizung im Wohnzimmer bleibt kalt. Haustechnik kommt morgen um neun.', team: 'maintenance', priority: 'high', scope: 'unit', needsAccess: true, dueBy: new Date(2026, 10, 30, 9, 0).toISOString() },
  heard: [
    { speaker: 'guest', text: 'Die Heizung wird nicht warm.', at: '2026-11-29T10:01:00.000Z' },
    { speaker: 'staff', text: 'Ich schicke morgen um neun die Haustechnik, das ist dringend.', at: '2026-11-29T10:02:00.000Z' },
  ],
  basis: 'call',
}

afterEach(() => {
  vi.useRealTimers()
})

describe('form and draft values', () => {
  it('converts the due time between the input and ISO in local time', () => {
    const local = new Date(2026, 10, 30, 9, 0)
    expect(isoFromLocal('2026-11-30T09:00')).toBe(local.toISOString())
    expect(localInput(local.toISOString())).toBe('2026-11-30T09:00')
    expect(isoFromLocal('')).toBeUndefined()
    expect(localInput('morgen')).toBe('')
  })

  it('builds exactly the body the ticket desk accepts', () => {
    const form = { ...emptyForm(), title: '  Heizung prüfen ', brief: ' Bleibt kalt. ', team: 'maintenance' as const, priority: 'high' as const, scope: 'unit' as const, needsAccess: true, due: '2026-11-30T09:00' }
    expect(createBody(form, CASE, 'r-1')).toEqual({
      requestId: 'r-1', caseId: CASE, title: 'Heizung prüfen', brief: 'Bleibt kalt.', team: 'maintenance', priority: 'high', scope: 'unit',
      purpose: 'service', needsAccess: true, dueBy: new Date(2026, 10, 30, 9, 0).toISOString(),
    })
    expect(createBody({ ...form, due: '' }, CASE, 'r-1')).not.toHaveProperty('dueBy')
  })

  it('keeps a refund review inside the rules of the ticket desk', () => {
    const form = normalizeForm({ ...emptyForm(), purpose: 'refund_review', team: 'maintenance', scope: 'building', needsAccess: true })
    expect(form).toMatchObject({ team: 'guest_experience', scope: 'reservation', needsAccess: false })
    expect(normalizeForm({ ...emptyForm(), purpose: 'refund_review', team: 'finance' }).team).toBe('finance')
  })

  it('sends the current form with the field names of the ticket desk', () => {
    expect(draftOf({ ...emptyForm(), title: 'Heizung', due: '2026-11-30T09:00' })).toEqual({
      title: 'Heizung', team: 'local_ops', priority: 'normal', scope: 'reservation', needsAccess: false, purpose: 'service', dueBy: new Date(2026, 10, 30, 9, 0).toISOString(),
    })
  })

  it('validates and clips the answer of the draft route', () => {
    const answer = readDraftAnswer({
      ok: true,
      draft: { title: 'x'.repeat(400), brief: 'y'.repeat(2000), team: 'pirates', priority: 'high', scope: 'planet', needsAccess: 'yes', purpose: 'service', dueBy: 'bald', phone: '+49 170 0000000' },
      heard: [{ speaker: 'staff', text: 'Ich kümmere mich.', at: '2026-11-29T10:00:00.000Z' }, { speaker: 'robot', text: 'x' }, 'nonsense', { speaker: 'guest', text: '   ' }],
      basis: 'call', note: 'n'.repeat(900),
    })!
    expect(answer.draft.title).toHaveLength(TITLE_MAX)
    expect(answer.draft.brief).toHaveLength(BRIEF_MAX)
    expect(answer.draft).toEqual({ title: answer.draft.title, brief: answer.draft.brief, priority: 'high', purpose: 'service' })
    expect(answer.heard).toEqual([{ speaker: 'staff', text: 'Ich kümmere mich.', at: '2026-11-29T10:00:00.000Z' }])
    expect(answer.note).toHaveLength(300)
    expect(readDraftAnswer({ ok: false, reason: 'model_unavailable' })).toBeNull()
    expect(readDraftAnswer({ ok: true })).toBeNull()
    expect(readDraftAnswer({ ok: true, draft: {}, heard: [] })!.basis).toBe('empty')
  })

  it('never overwrites a field the operator changed by hand, and says what it held back', () => {
    const form = { ...emptyForm(), title: 'Mein Titel', priority: 'low' as const }
    const merged = mergeDraft(form, ['title', 'priority'], readDraftAnswer(heating)!.draft, 'respect')
    expect(merged.form.title).toBe('Mein Titel')
    expect(merged.form.priority).toBe('low')
    expect(merged.form.team).toBe('maintenance')
    expect(merged.held).toEqual({ title: 'Heizung prüfen', priority: 'high' })
    expect(merged.changed).toEqual(['brief', 'team', 'scope', 'due', 'needsAccess'])
  })

  it('lets a revision replace values and reports the changed fields only', () => {
    const form = { ...emptyForm(), title: 'Mein Titel', brief: 'Text', priority: 'normal' as const, due: '2026-11-30T09:00' }
    const merged = mergeDraft(form, ['title'], { title: 'Mein Titel', brief: 'Text', priority: 'emergency', dueBy: new Date(2026, 10, 30, 8, 0).toISOString() }, 'replace')
    expect(merged.changed).toEqual(['priority', 'due'])
    expect(merged.form).toMatchObject({ title: 'Mein Titel', priority: 'emergency', due: '2026-11-30T08:00' })
    expect(merged.held).toEqual({})
    // The whole revised draft comes back: without a due time in it, the due time is gone.
    expect(mergeDraft(form, [], { title: 'Mein Titel', brief: 'Text' }, 'replace').form.due).toBe('')
    expect(mergeDraft(form, [], { title: 'Neu' }, 'respect').form.due).toBe('2026-11-30T09:00')
  })
})

describe('ticket by hand (plan step 1)', () => {
  async function filled(net: ReturnType<typeof fakeFetch>) {
    const made = makeStore(net)
    await made.ready()
    made.store.edit('title', 'Heizung prüfen')
    made.store.edit('brief', 'Die Heizung bleibt kalt.')
    made.store.edit('team', 'maintenance')
    made.store.edit('needsAccess', true)
    return made
  }

  it('posts the form to the existing ticket desk with a requestId and reloads the case', async () => {
    const net = fakeFetch({ status: 200, body: { ticketId: 'desk-1' } })
    const { store, onCreated } = await filled(net)
    const requestId = store.getState().requestId
    await store.create()
    expect(net.calls).toHaveLength(1)
    expect(net.calls[0]).toMatchObject({ url: '/api/staff/ticket-desk', method: 'POST', headers: { 'x-requested-with': 'backoffice', 'content-type': 'application/json' } })
    expect(net.calls[0]!.json).toEqual({
      requestId, caseId: CASE, source: {kind:'conversation',ref:null}, title: 'Heizung prüfen', brief: 'Die Heizung bleibt kalt.', team: 'maintenance', priority: 'normal', scope: 'reservation', purpose: 'service', needsAccess: true,
    })
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/)
    expect(onCreated).toHaveBeenCalledTimes(1)
    expect(store.getState()).toMatchObject({ notice: 'created', form: emptyForm(), busy: null, error: null })
    expect(store.getState().requestId).not.toBe(requestId)
  })

  it('preserves the local draft when another operator approved the call first', async () => {
    const net = fakeFetch({ status: 200, body: { ticketId: 'desk-cleaning', alreadyFiled: true } })
    const { store, ready, onCreated } = makeStore(net)
    store.bindConversation('room-1')
    await ready()
    store.edit('title', 'Ventil prüfen')
    store.edit('brief', 'Die Haustechnik soll das Heizungsventil prüfen.')
    store.edit('team', 'maintenance')
    store.setInstruction('Termin mit dem Gast abstimmen')
    const { form, touched, instruction, requestId } = store.getState()

    await store.create()
    expect(onCreated).toHaveBeenCalledOnce()
    expect(store.getState()).toMatchObject({ form, touched, instruction, requestId, notice: 'filed', busy: null })
    store.edit('title', 'Andere Aufgabe')
    store.setInstruction('Neue Anweisung')
    await store.create()
    expect(net.calls).toHaveLength(1)
    expect(store.getState()).toMatchObject({ form, instruction, requestId })
    store.bindConversation('room-2')
    expect(store.getState().conversation?.ref).toBe('room-1')
    // Discarding before the case refresh only releases the local text.
    store.bindConversation('room-1', true)
    expect(store.getState()).toMatchObject({ conversation: { ref: 'room-1' }, form: emptyForm(), instruction: '', notice: 'filed' })
    await store.create()
    store.edit('title', 'Noch eine Aufgabe')
    expect(store.getState()).toMatchObject({ form: emptyForm(), notice: 'filed', error: null })
    expect(net.calls).toHaveLength(1)
    store.bindConversation('room-2')
    expect(store.getState()).toMatchObject({ conversation: { ref: 'room-2' }, form: emptyForm(), notice: null })
    store.edit('title', 'Neue Aufgabe')
    expect(store.getState().form.title).toBe('Neue Aufgabe')
  })

  it('sends one request for a double click and is locked while it saves', async () => {
    const net = fakeFetch({ status: 200, body: { ticketId: 'desk-1' } })
    const { store } = await filled(net)
    net.holdRequests()
    const first = store.create()
    const second = store.create()
    expect(store.getState().busy).toBe('create')
    // Nothing else starts while the ticket is being saved.
    await store.draftFromCall('m')
    await store.revise('dringend')
    net.release()
    await Promise.all([first, second])
    expect(net.calls).toHaveLength(1)
    expect(store.getState().busy).toBeNull()
  })

  it('retries with the same requestId, so a lost answer cannot create a second ticket', async () => {
    const net = fakeFetch('offline', { status: 200, body: { ticketId: 'desk-1' } })
    const { store, onCreated } = await filled(net)
    await store.create()
    expect(store.getState().error).toEqual({ step: 'create', kind: 'offline' })
    expect(store.getState().form.title).toBe('Heizung prüfen')
    expect(onCreated).not.toHaveBeenCalled()
    await store.create()
    const [a, b] = net.calls.map((call) => (call.json as { requestId: string }).requestId)
    expect(a).toBe(b)
    expect(store.getState().notice).toBe('created')
  })

  it('explains the 409 of the ticket desk in a plain sentence and keeps the form', async () => {
    const net = fakeFetch({ status: 409, body: { error: { code: 'invalid_request', message: 'Conflict' } } })
    const { store, onCreated } = await filled(net)
    await store.create()
    expect(store.getState().error).toEqual({ step: 'create', kind: 'conflict' })
    expect(errorSentence('conflict', true)).toContain('konnte so nicht angelegt werden')
    expect(store.getState().form.title).toBe('Heizung prüfen')
    expect(store.getState().notice).toBeNull()
    expect(onCreated).toHaveBeenCalledTimes(1)
    // Editing takes the message away again.
    store.edit('title', 'Heizung prüfen lassen')
    expect(store.getState().error).toBeNull()
  })

  it('asks for a title and instructions before anything is sent', async () => {
    const net = fakeFetch()
    const { store } = makeStore(net)
    await store.create()
    expect(store.getState().error).toEqual({ step: 'create', kind: 'title_short' })
    store.edit('title', 'Heizung')
    await store.create()
    expect(store.getState().error).toEqual({ step: 'create', kind: 'brief_missing' })
    expect(net.calls).toHaveLength(0)
  })

  it('tells a signed-out operator to sign in again', async () => {
    const net = fakeFetch({ status: 401, body: { error: { code: 'unauthorized', message: '' } } })
    const { store } = await filled(net)
    await store.create()
    expect(store.getState().error).toEqual({ step: 'create', kind: 'signed_out' })
  })

  it('sends nothing in the demo', async () => {
    const net = fakeFetch()
    const store = createCallTicketStore({ caseId: CASE, fetch: net.fetch, uuid: () => 'id', onCreated: () => {}, demo: true })
    await store.loadCapabilities()
    store.edit('title', 'Heizung')
    store.edit('brief', 'Kalt.')
    await store.create()
    expect(net.calls).toHaveLength(0)
    expect(store.getState()).toMatchObject({ notice: 'demo', capabilities: { draft: false, speech: false } })
  })
})

const readyView = (ref: string) => ({ callTicketFiling: { ref, status: 'operator' as const, ticketIds: [], draftReady: true as const },
  status: 'open', messages: [], handledBy: 'team' })

describe('draft from the call and correction in words (plan step 3)', () => {
  it('opens a suggestion once for the bound room and keeps a discarded suggestion empty on later polls', async () => {
    const net = fakeFetch({ status: 200, body: heating })
    const { store, ready } = makeStore(net)
    store.bindConversation('room')
    await ready()
    await store.proposeAfterCall(readyView('different-room'))
    await Promise.all([store.proposeAfterCall(readyView('room')), store.proposeAfterCall(readyView('room'))])
    expect(net.calls.map(call => [call.url, call.json])).toEqual([[DRAFT_URL, { automatic:true, conversation:{ref:'room'} }]])
    expect(store.getState().form.title).toBe('Heizung prüfen')
    store.bindConversation('room', true)
    await store.proposeAfterCall(readyView('room'))
    expect(store.getState().form).toEqual(emptyForm())
    expect(net.calls).toHaveLength(1)
  })

  it('leaves a manually started form alone and allows an explicit retry after a failed suggestion', async () => {
    const net = fakeFetch({status:503}, {status:200, body:heating})
    const { store, ready } = makeStore(net)
    await ready()
    store.bindConversation('first')
    store.edit('title','Eigener Auftrag')
    await store.proposeAfterCall(readyView('first'))
    expect(net.calls).toHaveLength(0)
    expect(store.getState().form.title).toBe('Eigener Auftrag')
    store.bindConversation('next', true)
    await store.proposeAfterCall(readyView('next'))
    await store.proposeAfterCall(readyView('next'))
    expect(net.calls).toHaveLength(1)
    await store.draftFromCall('mark')
    expect(net.calls[1]?.json).toEqual({conversation:{ref:'next'}})
    expect(store.getState().form.title).toBe('Heizung prüfen')
  })
  it('reads the capabilities with the back-office header', async () => {
    const net = fakeFetch({ status: 200, body: { draft: true, speech: false } })
    const { store } = makeStore(net)
    expect(draftOffer(store.getState(), 'm')).toBe('loading')
    await store.loadCapabilities()
    expect(net.calls[0]).toMatchObject({ url: DRAFT_URL + '/capabilities', method: 'GET', headers: { 'x-requested-with': 'backoffice' } })
    expect(store.getState().capabilities).toEqual({ draft: true, speech: false })
    expect(draftOffer(store.getState(), 'm')).toBe('first')
  })

  it('falls back to the plain form when the capabilities cannot be read', async () => {
    const net = fakeFetch({ status: 404, body: { error: { code: 'not_found', message: '' } } })
    const { store } = makeStore(net)
    await store.loadCapabilities()
    expect(store.getState()).toMatchObject({ capabilities: { draft: false, speech: false }, capabilitiesFailed: true })
    expect(draftOffer(store.getState(), 'm')).toBe('unavailable')
    await store.draftFromCall('m')
    expect(net.calls).toHaveLength(1)
  })

  it('asks the draft route, fills the form and keeps the sentences it was built from', async () => {
    const net = fakeFetch({ status: 200, body: heating })
    const { store, ready } = makeStore(net)
    await ready()
    const requestId = store.getState().requestId
    await store.draftFromCall('2|call-b|team|open')
    // The panel's language goes along, so the server's note comes back in it.
    expect(net.calls[0]).toMatchObject({ url: DRAFT_URL, method: 'POST', headers: { 'x-requested-with': 'backoffice', 'content-type': 'application/json', 'content-language': 'de' } })
    expect(net.calls[0]!.json).toEqual({})
    const state = store.getState()
    expect(state.form).toEqual({
      title: 'Heizung prüfen', brief: heating.draft.brief, purpose: 'service', team: 'maintenance', priority: 'high', scope: 'unit',
      due: '2026-11-30T09:00', needsAccess: true,
    })
    expect(state.heard.map((line) => line.speaker)).toEqual(['guest', 'staff'])
    expect(state).toMatchObject({ basis: 'call', outcome: 'filled', changed: [], held: {}, busy: null })
    expect(state.requestId).not.toBe(requestId)
  })

  it('offers the draft again when new sentences arrived or the call ended', async () => {
    const view = { messages: [{ id: 'm-1' }, { id: 'call-a' }], handledBy: 'team', status: 'handed_over' }
    const net = fakeFetch({ status: 200, body: heating })
    const { store, ready } = makeStore(net)
    await ready()
    expect(draftOffer(store.getState(), conversationMark(view))).toBe('first')
    await store.draftFromCall(conversationMark(view))
    expect(draftOffer(store.getState(), conversationMark(view))).toBe('current')
    expect(draftOffer(store.getState(), conversationMark({ ...view, messages: [...view.messages, { id: 'call-b' }] }))).toBe('refresh')
    expect(draftOffer(store.getState(), conversationMark({ ...view, handledBy: 'assistant' }))).toBe('refresh')
  })

  it('does not call sentences new that the draft already heard but the page had not loaded yet', async () => {
    // The page reloads the case every few seconds; the server reads the sentences directly.
    const stale = { messages: [{ id: 'm-1' }], handledBy: 'team', status: 'handed_over' }
    const loaded = { ...stale, messages: [...stale.messages, { id: 'call-a' }, { id: 'call-b' }] }
    const net = fakeFetch({ status: 200, body: heating })
    const onDrafted = vi.fn()
    const store = createCallTicketStore({ caseId: CASE, fetch: net.fetch, uuid: () => '00000000-0000-4000-8000-000000000001', onCreated: vi.fn(), onDrafted })
    net.answers.unshift({ status: 200, body: { draft: true, speech: true } })
    await store.loadCapabilities()
    store.viewLoaded(conversationMark(stale))
    expect(store.getState().draftMark).toBeNull()
    await store.draftFromCall(conversationMark(stale))
    expect(onDrafted).toHaveBeenCalledTimes(1)
    // Until the reload answers, nothing is offered as new, whatever view is on screen.
    expect(draftOffer(store.getState(), conversationMark(stale))).toBe('current')
    expect(draftOffer(store.getState(), conversationMark(loaded))).toBe('current')
    store.viewLoaded(conversationMark(loaded))
    expect(draftOffer(store.getState(), conversationMark(loaded))).toBe('current')
    // A sentence after that is new.
    const later = { ...loaded, messages: [...loaded.messages, { id: 'call-c' }] }
    store.viewLoaded(conversationMark(later))
    expect(draftOffer(store.getState(), conversationMark(later))).toBe('refresh')
  })

  it('asks for no reload after an empty draft', async () => {
    const net = fakeFetch({ status: 200, body: { ok: true, draft: {}, heard: [], basis: 'empty' } })
    const onDrafted = vi.fn()
    const store = createCallTicketStore({ caseId: CASE, fetch: net.fetch, uuid: () => '00000000-0000-4000-8000-000000000001', onCreated: vi.fn(), onDrafted })
    net.answers.unshift({ status: 200, body: { draft: true, speech: true } })
    await store.loadCapabilities()
    await store.draftFromCall('m')
    expect(onDrafted).not.toHaveBeenCalled()
    expect(store.getState().draftSettling).toBe(false)
  })

  it('shows an empty call as such and keeps the first offer', async () => {
    const net = fakeFetch({ status: 200, body: { ok: true, draft: {}, heard: [], basis: 'empty', note: 'Noch keine Sätze aus dem Gespräch.' } })
    const { store, ready } = makeStore(net)
    await ready()
    await store.draftFromCall('m')
    expect(store.getState()).toMatchObject({ outcome: 'empty', basis: 'empty', note: 'Noch keine Sätze aus dem Gespräch.', form: emptyForm() })
    expect(draftOffer(store.getState(), 'm')).toBe('first')
  })

  it('does not overwrite hand-edited fields with a draft, and applies them only when the operator says so', async () => {
    const net = fakeFetch({ status: 200, body: heating }, { status: 200, body: { ...heating, draft: { ...heating.draft, title: 'Heizung im Wohnzimmer reparieren', priority: 'emergency' } } })
    const { store, ready } = makeStore(net)
    await ready()
    await store.draftFromCall('m1')
    store.edit('title', 'Heizkörper entlüften')
    store.edit('priority', 'normal')
    await store.draftFromCall('m2')
    // The server reads the call itself; the operator's values never leave the form for this.
    expect(net.calls[1]!.json).toEqual({})
    let state = store.getState()
    expect(state.form).toMatchObject({ title: 'Heizkörper entlüften', priority: 'normal' })
    expect(state.held).toEqual({ title: 'Heizung im Wohnzimmer reparieren', priority: 'emergency' })
    expect(state.changed).toEqual([])
    store.acceptHeld('priority')
    state = store.getState()
    expect(state.form).toMatchObject({ title: 'Heizkörper entlüften', priority: 'emergency' })
    expect(state.held).toEqual({ title: 'Heizung im Wohnzimmer reparieren' })
    expect(state.changed).toEqual(['priority'])
    store.keepMine()
    expect(store.getState().held).toEqual({})
    expect(store.getState().form.title).toBe('Heizkörper entlüften')
  })

  it('revises the draft from a typed instruction, marks the changed fields and can take them back', async () => {
    const due = new Date(2026, 10, 30, 8, 0).toISOString()
    const net = fakeFetch(
      { status: 200, body: heating },
      { status: 200, body: { ok: true, draft: { ...heating.draft, title: 'Heizkörper entlüften', priority: 'emergency', dueBy: due }, heard: [], basis: 'instruction' } },
      { status: 200, body: { ticketId: 'desk-9' } },
    )
    const { store, ready, onCreated } = makeStore(net)
    await ready()
    await store.draftFromCall('m1')
    store.edit('title', 'Heizkörper entlüften')
    store.setInstruction('mach es dringend und für morgen 8 Uhr')
    const before = store.getState().form
    await store.revise()
    expect(net.calls[1]).toMatchObject({ url: DRAFT_URL, method: 'POST' })
    expect(net.calls[1]!.json).toEqual({ current: draftOf(before), instruction: 'mach es dringend und für morgen 8 Uhr' })
    let state = store.getState()
    expect(state.changed).toEqual(['priority', 'due'])
    expect(state.form).toMatchObject({ title: 'Heizkörper entlüften', priority: 'emergency', due: '2026-11-30T08:00', team: 'maintenance', brief: heating.draft.brief })
    expect(state).toMatchObject({ instruction: '', outcome: 'changed', previous: before })
    // The sentences from the call stay on screen when the revision brings none.
    expect(state.heard).toHaveLength(2)

    store.undo()
    expect(store.getState().form).toEqual(before)
    expect(store.getState().changed).toEqual([])

    // The edited title is what the ticket desk receives.
    await store.create()
    expect(net.calls[2]!.url).toBe('/api/staff/ticket-desk')
    expect(net.calls[2]!.json).toMatchObject({ title: 'Heizkörper entlüften', priority: 'high', caseId: CASE })
    expect(onCreated).toHaveBeenCalledTimes(1)
  })

  it('locks the form while a revision or the ticket is on its way, so no hand edit is lost', async () => {
    let release: () => void = () => undefined
    const pending = new Promise<void>((resolve) => { release = resolve })
    const net = fakeFetch(
      { status: 200, body: heating },
      { status: 200, body: { ok: true, draft: { ...heating.draft, priority: 'emergency' }, heard: [], basis: 'instruction' } },
    )
    const slow = async (url: string, init?: RequestInit) => {
      if (url === DRAFT_URL && net.calls.length === 1) await pending
      return net.fetch(url, init)
    }
    const { store, ready } = makeStore({ ...net, fetch: slow as typeof net.fetch })
    await ready()
    await store.draftFromCall('m1')
    const titleBefore = store.getState().form.title
    store.setInstruction('dringend')
    const running = store.revise()
    expect(store.getState().busy).toBe('revise')
    store.edit('title', 'Heizung im Bad prüfen, Gast wartet')
    store.edit('team', 'local_ops')
    expect(store.getState().form.title).toBe(titleBefore)
    release()
    await running
    const state = store.getState()
    expect(state.busy).toBeNull()
    expect(state.form).toMatchObject({ title: titleBefore, team: 'maintenance', priority: 'emergency' })
    // Once the answer is in, the form takes edits again.
    store.edit('title', 'Heizung im Bad prüfen, Gast wartet')
    expect(store.getState().form.title).toBe('Heizung im Bad prüfen, Gast wartet')
  })

  it('keeps later hand edits when a revision is taken back', async () => {
    const net = fakeFetch({ status: 200, body: heating }, { status: 200, body: { ...heating, draft: { ...heating.draft, priority: 'low', team: 'cleaning' } } })
    const { store, ready } = makeStore(net)
    await ready()
    await store.draftFromCall('m1')
    await store.revise('Reinigung statt Haustechnik, Priorität niedrig')
    expect(store.getState().changed).toEqual(['team', 'priority'])
    store.edit('priority', 'normal')
    expect(store.getState().changed).toEqual(['team'])
    store.undo()
    expect(store.getState().form).toMatchObject({ team: 'maintenance', priority: 'normal' })
  })

  it('uses a typed text as the source of a first draft when nothing is written yet', async () => {
    const net = fakeFetch({ status: 200, body: { ...heating, basis: 'instruction', heard: [] } })
    const { store, ready } = makeStore(net)
    await ready()
    await store.revise('Die Haustechnik soll morgen die Heizung prüfen')
    expect(net.calls[0]!.json).toEqual({ instruction: 'Die Haustechnik soll morgen die Heizung prüfen' })
    expect(store.getState()).toMatchObject({ outcome: 'filled', basis: 'instruction', changed: [] })
    expect(store.getState().form.title).toBe('Heizung prüfen')
  })

  it('keeps the form usable by hand when no model is configured', async () => {
    const unavailable = { status: 503, body: { ok: false, reason: 'model_unavailable', error: { code: 'unavailable', message: '' } } }
    const net = fakeFetch(unavailable, { status: 200, body: { draft: false, speech: true } }, { status: 200, body: { ticketId: 'desk-2' } })
    const { store, ready } = makeStore(net)
    await ready()
    await store.draftFromCall('m')
    // The answer is checked against the capabilities: this server has no model, so the offer goes away.
    expect(net.calls.map((call) => call.url)).toEqual([DRAFT_URL, DRAFT_URL + '/capabilities'])
    expect(store.getState()).toMatchObject({ error: { step: 'draft', kind: 'model_unavailable' }, capabilities: { draft: false, speech: true }, busy: null })
    expect(draftOffer(store.getState(), 'm')).toBe('unavailable')
    expect(errorSentence('model_unavailable', true)).toContain('von Hand')
    store.edit('title', 'Heizung prüfen')
    store.edit('brief', 'Bleibt kalt.')
    await store.create()
    expect(store.getState().notice).toBe('created')
  })

  it('keeps offering the draft when the model failed only this time', async () => {
    const net = fakeFetch({ status: 503, body: { ok: false, reason: 'model_unavailable' } }, { status: 200, body: { draft: true, speech: true } }, { status: 200, body: heating })
    const { store, ready } = makeStore(net)
    await ready()
    await store.draftFromCall('m')
    expect(store.getState()).toMatchObject({ error: { step: 'draft', kind: 'model_unavailable' }, capabilities: { draft: true, speech: true } })
    expect(draftOffer(store.getState(), 'm')).toBe('first')
    await store.draftFromCall('m')
    expect(store.getState()).toMatchObject({ error: null, outcome: 'filled' })
  })

  it.each<[Answer, ErrorKind]>([
    [{ status: 401, body: { error: { code: 'unauthorized' } } }, 'signed_out'],
    [{ status: 403, body: { error: { code: 'forbidden' } } }, 'signed_out'],
    [{ status: 404, body: { error: { code: 'not_found' } } }, 'not_found'],
    [{ status: 429, body: { error: { code: 'rate_limited' } } }, 'rate_limited'],
    [{ status: 413, body: { error: { code: 'too_large' } } }, 'too_large'],
    [{ status: 503, body: { error: { code: 'unavailable' } } }, 'failed'],
    [{ status: 200, body: { ok: true, nonsense: 1 } }, 'bad_answer'],
    ['offline', 'offline'],
  ])('turns a failed draft request into one error and leaves the form alone (%#)', async (answer, kind) => {
    const net = fakeFetch(answer)
    const { store, ready } = makeStore(net)
    await ready()
    store.edit('title', 'Mein Titel')
    await store.draftFromCall('m')
    expect(store.getState().error).toEqual({ step: 'draft', kind })
    expect(store.getState().form.title).toBe('Mein Titel')
    expect(store.getState().busy).toBeNull()
  })

  it('is locked while a draft is on its way', async () => {
    const net = fakeFetch({ status: 200, body: heating })
    const { store, ready } = makeStore(net)
    await ready()
    net.holdRequests()
    const running = store.draftFromCall('m')
    expect(store.getState().busy).toBe('draft')
    await store.draftFromCall('m')
    await store.revise('dringend')
    await store.sendSpeech(new Blob(['a'], { type: 'audio/webm' }))
    store.edit('title', 'abc')
    store.edit('brief', 'def')
    await store.create()
    net.release()
    await running
    expect(net.calls).toHaveLength(1)
  })

  it('does not notify a panel that left the screen', async () => {
    const net = fakeFetch({ status: 200, body: heating })
    const { store, ready } = makeStore(net)
    await ready()
    const seen = vi.fn()
    store.subscribe(seen)
    store.attach(false)
    await store.draftFromCall('m')
    expect(seen).not.toHaveBeenCalled()
  })

  it('writes every sentence for staff without dash punctuation', () => {
    const kinds: ErrorKind[] = ['signed_out', 'not_found', 'rate_limited', 'model_unavailable', 'speech_unavailable', 'conflict', 'offline', 'failed', 'bad_answer', 'speech_empty', 'too_large', 'title_short', 'brief_missing']
    const mic: MicError[] = ['denied', 'not_found', 'in_use', 'insecure', 'unsupported', 'other', 'too_short']
    for (const text of [...kinds.map((kind) => errorSentence(kind, true)), ...mic.map((kind) => micErrorSentence(kind, true))]) {
      expect(text.length).toBeGreaterThan(10)
      expect(text).not.toMatch(/[–—]| - /)
    }
  })
})

describe('spoken correction (plan step 4)', () => {
  const audio = () => new Blob([new Uint8Array(2048)], { type: 'audio/webm' })

  it('sends the recording to the speech route and puts the text into the instruction box', async () => {
    const net = fakeFetch({ status: 200, body: heating }, { status: 200, body: { ok: true, text: 'Priorität hoch, Reinigung statt Haustechnik' } })
    const { store, ready } = makeStore(net)
    await ready()
    await store.draftFromCall('m')
    const clip = audio()
    await store.sendSpeech(clip)
    expect(net.calls[1]).toMatchObject({ url: DRAFT_URL + '/speech', method: 'POST', headers: { 'x-requested-with': 'backoffice', 'content-type': 'audio/webm', 'content-language': 'de' } })
    expect(net.calls[1]!.body).toBe(clip)
    expect(net.calls).toHaveLength(2)
    expect(store.getState()).toMatchObject({ instruction: 'Priorität hoch, Reinigung statt Haustechnik', busy: null, error: null })
    // Spoken twice: the second take is added, nothing typed is lost.
    net.answers.push({ status: 200, body: { ok: true, text: 'und bis morgen acht Uhr' } })
    await store.sendSpeech(audio())
    expect(store.getState().instruction).toBe('Priorität hoch, Reinigung statt Haustechnik und bis morgen acht Uhr')
  })

  it('uses spoken words as the source of a first draft when the form is empty', async () => {
    const net = fakeFetch({ status: 200, body: { ok: true, text: 'Die Haustechnik soll morgen um neun die Heizung prüfen' } }, { status: 200, body: { ...heating, basis: 'instruction', heard: [] } })
    const { store, ready } = makeStore(net)
    await ready()
    await store.sendSpeech(audio())
    expect(net.calls.map((call) => call.url)).toEqual([DRAFT_URL + '/speech', DRAFT_URL])
    expect(net.calls[1]!.json).toEqual({ instruction: 'Die Haustechnik soll morgen um neun die Heizung prüfen' })
    expect(store.getState()).toMatchObject({ outcome: 'filled', basis: 'instruction', instruction: '', busy: null })
    expect(store.getState().form.team).toBe('maintenance')
  })

  it('dictates a first draft without a current draft even when a choice was already made by hand', async () => {
    const net = fakeFetch({ status: 200, body: { ok: true, text: 'Bitte die Heizung prüfen' } }, { status: 200, body: { ...heating, basis: 'instruction', heard: [] } })
    const { store, ready } = makeStore(net)
    await ready()
    store.edit('team', 'cleaning')
    await store.sendSpeech(audio())
    expect(net.calls[1]!.json).toEqual({ instruction: 'Bitte die Heizung prüfen' })
    expect(store.getState().form).toMatchObject({ title: 'Heizung prüfen', team: 'cleaning' })
    expect(store.getState().held).toEqual({ team: 'maintenance' })
  })

  it('cuts a long dictation to what the draft route accepts', async () => {
    const net = fakeFetch({ status: 200, body: heating }, { status: 200, body: { ok: true, text: 'wort '.repeat(400) } })
    const { store, ready } = makeStore(net)
    await ready()
    await store.draftFromCall('m')
    await store.sendSpeech(audio())
    expect(store.getState().instruction.length).toBeLessThanOrEqual(INSTRUCTION_MAX)
    expect(INSTRUCTION_MAX).toBe(1200)
  })

  it('hides the microphone after the server says there is no speech to text', async () => {
    const net = fakeFetch({ status: 503, body: { ok: false, reason: 'transcription_unavailable' } }, { status: 200, body: { draft: true, speech: false } })
    const { store, ready } = makeStore(net)
    await ready()
    await store.sendSpeech(audio())
    expect(store.getState()).toMatchObject({ error: { step: 'speech', kind: 'speech_unavailable' }, capabilities: { draft: true, speech: false } })
    await store.sendSpeech(audio())
    expect(net.calls.map((call) => call.url)).toEqual([DRAFT_URL + '/speech', DRAFT_URL + '/capabilities'])
  })

  it('keeps the microphone when the transcription failed only this time, and names a recording that is too long', async () => {
    const net = fakeFetch({ status: 503, body: { ok: false, reason: 'transcription_unavailable' } }, { status: 200, body: { draft: true, speech: true } }, { status: 413, body: { error: { code: 'too_large' } } })
    const { store, ready } = makeStore(net)
    await ready()
    await store.sendSpeech(audio())
    expect(store.getState()).toMatchObject({ error: { step: 'speech', kind: 'speech_unavailable' }, capabilities: { draft: true, speech: true } })
    await store.sendSpeech(audio())
    expect(store.getState().error).toEqual({ step: 'speech', kind: 'too_large' })
  })

  it('says so when nothing was understood', async () => {
    const net = fakeFetch({ status: 200, body: { ok: true, text: '  ' } })
    const { store, ready } = makeStore(net)
    await ready()
    await store.sendSpeech(audio())
    expect(store.getState().error).toEqual({ step: 'speech', kind: 'speech_empty' })
  })

  function recorder(blob: Blob | null = audio()) {
    const recording: Recording & { stopped: number; cancelled: number } = {
      stopped: 0, cancelled: 0,
      stop: async () => { recording.stopped++; return blob },
      cancel: () => { recording.cancelled++ },
    }
    return recording
  }
  const flush = async () => { await vi.advanceTimersByTimeAsync(0) }

  it('is a toggle: one click starts the recording, the next click stops it and sends it', async () => {
    vi.useFakeTimers()
    const take = recorder()
    const open = vi.fn(async () => take)
    const send = vi.fn(async () => {})
    const mic = createMicToggle({ open, send })
    mic.toggle()
    expect(mic.getState().phase).toBe('opening')
    await flush()
    // The recording runs with no button held down.
    expect(mic.getState()).toEqual({ phase: 'recording', seconds: 0, error: null })
    await vi.advanceTimersByTimeAsync(7_300)
    expect(mic.getState()).toEqual({ phase: 'recording', seconds: 7, error: null })
    expect(clock(mic.getState().seconds)).toBe('0:07')
    expect(send).not.toHaveBeenCalled()
    mic.toggle()
    await flush()
    expect(open).toHaveBeenCalledTimes(1)
    expect(take.stopped).toBe(1)
    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith(await take.stop())
    expect(mic.getState()).toEqual({ phase: 'idle', seconds: 0, error: null })
  })

  it('ignores a click while the audio is being sent', async () => {
    vi.useFakeTimers()
    let sent!: () => void
    const send = vi.fn(() => new Promise<void>((resolve) => { sent = resolve }))
    const open = vi.fn(async () => recorder())
    const mic = createMicToggle({ open, send })
    mic.toggle()
    await flush()
    await vi.advanceTimersByTimeAsync(2_000)
    mic.toggle()
    await flush()
    expect(mic.getState().phase).toBe('sending')
    mic.toggle()
    mic.toggle()
    mic.stop()
    await flush()
    expect(mic.getState().phase).toBe('sending')
    expect(open).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledTimes(1)
    sent()
    await flush()
    expect(mic.getState().phase).toBe('idle')
  })

  it('ignores a second click while the microphone is still opening', async () => {
    vi.useFakeTimers()
    let ready!: (value: Recording) => void
    const open = vi.fn(() => new Promise<Recording>((resolve) => { ready = resolve }))
    const send = vi.fn(async () => {})
    const mic = createMicToggle({ open, send })
    mic.toggle()
    mic.toggle()
    expect(mic.getState().phase).toBe('opening')
    expect(open).toHaveBeenCalledTimes(1)
    ready(recorder())
    await flush()
    expect(mic.getState().phase).toBe('recording')
    expect(send).not.toHaveBeenCalled()
  })

  it('stops and sends with the Escape key', async () => {
    vi.useFakeTimers()
    const send = vi.fn(async () => {})
    const mic = createMicToggle({ open: async () => recorder(), send })
    mic.toggle()
    await flush()
    await vi.advanceTimersByTimeAsync(3_000)
    mic.stop()
    await flush()
    expect(send).toHaveBeenCalledTimes(1)
    expect(mic.getState().phase).toBe('idle')
  })

  it(`stops by itself after ${MIC_MAX_SECONDS} seconds and sends`, async () => {
    vi.useFakeTimers()
    const send = vi.fn(async () => {})
    const take = recorder()
    const mic = createMicToggle({ open: async () => take, send })
    mic.toggle()
    await flush()
    await vi.advanceTimersByTimeAsync(89_500)
    expect(mic.getState()).toMatchObject({ phase: 'recording', seconds: 89 })
    expect(send).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(600)
    expect(take.stopped).toBe(1)
    expect(send).toHaveBeenCalledTimes(1)
    expect(mic.getState().phase).toBe('idle')
  })

  it('sends nothing for a recording that is too short or empty', async () => {
    vi.useFakeTimers()
    const send = vi.fn(async () => {})
    const quick = createMicToggle({ open: async () => recorder(), send })
    quick.toggle()
    await flush()
    await vi.advanceTimersByTimeAsync(100)
    quick.toggle()
    await flush()
    expect(quick.getState()).toEqual({ phase: 'idle', seconds: 0, error: 'too_short' })
    const silent = createMicToggle({ open: async () => recorder(null), send })
    silent.toggle()
    await flush()
    await vi.advanceTimersByTimeAsync(3_000)
    silent.toggle()
    await flush()
    expect(silent.getState().error).toBe('too_short')
    expect(send).not.toHaveBeenCalled()
    // The next click starts again and clears the message.
    silent.toggle()
    expect(silent.getState()).toMatchObject({ phase: 'opening', error: null })
  })

  it('drops the recording on discard and when the panel goes away', async () => {
    vi.useFakeTimers()
    const send = vi.fn(async () => {})
    const first = recorder()
    const second = recorder()
    const takes = [first, second]
    const mic = createMicToggle({ open: async () => takes.shift()!, send })
    mic.toggle()
    await flush()
    mic.discard()
    expect(first.cancelled).toBe(1)
    expect(mic.getState().phase).toBe('idle')
    mic.toggle()
    await flush()
    mic.dispose()
    expect(second.cancelled).toBe(1)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(send).not.toHaveBeenCalled()
    expect(first.stopped + second.stopped).toBe(0)
  })

  it('closes a microphone that opens after the panel went away', async () => {
    vi.useFakeTimers()
    let ready!: (value: Recording) => void
    const mic = createMicToggle({ open: () => new Promise<Recording>((resolve) => { ready = resolve }), send: async () => {} })
    mic.toggle()
    mic.dispose()
    const late = recorder()
    ready(late)
    await flush()
    expect(late.cancelled).toBe(1)
    expect(mic.getState().phase).toBe('idle')
  })

  it('reports a refused microphone and lets the operator try again', async () => {
    vi.useFakeTimers()
    const answers: (Recording | { error: MicError })[] = [{ error: 'denied' }, recorder()]
    const mic = createMicToggle({ open: async () => answers.shift()!, send: async () => {} })
    mic.toggle()
    await flush()
    expect(mic.getState()).toEqual({ phase: 'idle', seconds: 0, error: 'denied' })
    expect(micErrorSentence('denied', true)).toContain('Mikrofon')
    mic.toggle()
    await flush()
    expect(mic.getState()).toEqual({ phase: 'recording', seconds: 0, error: null })
    mic.dispose()
  })

  it('records, sends and fills the instruction box end to end', async () => {
    vi.useFakeTimers()
    const net = fakeFetch({ status: 200, body: heating }, { status: 200, body: { ok: true, text: 'Priorität hoch' } })
    const { store, ready } = makeStore(net)
    await ready()
    await store.draftFromCall('m')
    const mic = createMicToggle({ open: async () => recorder(), send: (clip) => store.sendSpeech(clip) })
    mic.toggle()
    await flush()
    await vi.advanceTimersByTimeAsync(2_000)
    mic.toggle()
    await vi.advanceTimersByTimeAsync(10)
    expect(net.calls[1]!.url).toBe(DRAFT_URL + '/speech')
    expect(store.getState().instruction).toBe('Priorität hoch')
    expect(mic.getState().phase).toBe('idle')
  })
})

it('retains an unfinished draft and its source until the operator discards it', () => {
  const {store} = makeStore(fakeFetch())
  store.bindConversation('first')
  store.edit('title','Bettwäsche abholen')
  store.setInstruction('Morgen früh')
  const requestId = store.getState().requestId
  store.bindConversation('second')
  expect(store.getState()).toMatchObject({conversation:{ref:'first'},form:{title:'Bettwäsche abholen'},instruction:'Morgen früh',requestId})
  store.bindConversation('second',true)
  expect(store.getState()).toMatchObject({conversation:{ref:'second'},form:emptyForm(),instruction:''})
  expect(store.getState().requestId).not.toBe(requestId)
})

it('resolves an uncertain separate create before its inputs or request ID can change', async () => {
  const net = fakeFetch('offline',{status:200,body:{ticketId:'desk-original'}})
  let serial = 0
  const store = createCallTicketStore({caseId:CASE,independent:true,uuid:()=>String(++serial),fetch:net.fetch,onCreated:()=>{}})
  store.edit('title','Bettwäsche abholen')
  store.edit('brief','Aus dem Schrank.')
  await store.create()
  expect(store.getState().awaitingReceipt).toBe(true)
  store.edit('brief','Aus dem Schrank!')
  await store.create()
  expect(net.calls[1]!.json).toEqual(net.calls[0]!.json)
  expect(store.getState()).toMatchObject({notice:'created',awaitingReceipt:false})
})

describe('proposal for the next ticket after the call', () => {
  type Filing = { ref: string; status: 'operator' | 'approved' | 'automatic' | 'filed' | 'review'; ticketIds: string[]; draftReady?: true }
  const after = (filing: Partial<Filing> = {}, status = 'open') => ({
    callTicketFiling: { ref: 'room-1', status: 'operator' as const, ticketIds: [], draftReady: true as const, ...filing },
    status, handledBy: 'assistant', messages: [{ id: 'm-1' }, { id: 'm-2' }],
  })
  async function bound(net: ReturnType<typeof fakeFetch>, capabilities = { draft: true, speech: true }) {
    const made = makeStore(net)
    made.store.bindConversation('room-1')
    await made.ready(capabilities)
    return made
  }
  const drafts = (net: ReturnType<typeof fakeFetch>) => net.calls.filter((call) => call.url === DRAFT_URL)

  it('recognises an ended operator call that has no primary ticket yet', () => {
    expect(callEnded(after())).toBe(true)
    expect(callEnded(after({ draftReady: undefined }))).toBe(false)
    expect(callEnded(after({ status: 'approved' }))).toBe(false)
    expect(callEnded(after({ status: 'automatic' }))).toBe(false)
    expect(callEnded(after({}, 'resolved'))).toBe(false)
    expect(callEnded({ status: 'open' })).toBe(false)
  })

  it('drafts the proposal by itself once the call has ended, and creates nothing', async () => {
    const net = fakeFetch({ status: 200, body: heating })
    const { store, onCreated } = await bound(net)
    await store.proposeAfterCall(after())
    expect(net.calls).toHaveLength(1)
    expect(net.calls[0]).toMatchObject({ url: DRAFT_URL, method: 'POST' })
    expect(net.calls[0]!.json).toEqual({ automatic: true, conversation: { ref: 'room-1' } })
    expect(store.getState()).toMatchObject({ proposal: 'room-1', outcome: 'filled', busy: null, notice: null, draftMark: '2|m-2|assistant|open' })
    expect(store.getState().form.title).toBe('Heizung prüfen')
    expect(net.calls.some((call) => call.url === '/api/staff/ticket-desk')).toBe(false)
    expect(onCreated).not.toHaveBeenCalled()
  })

  it('does not draft while the call is still running', async () => {
    const net = fakeFetch({ status: 200, body: heating })
    const { store } = await bound(net)
    await store.proposeAfterCall(after({ draftReady: undefined }))
    expect(net.calls).toHaveLength(0)
    expect(store.getState().proposal).toBeFalsy()
  })

  it('leaves work in the form alone', async () => {
    const net = fakeFetch({ status: 200, body: heating })
    const { store } = await bound(net)
    store.edit('title', 'Ventil prüfen')
    await store.proposeAfterCall(after())
    expect(net.calls).toHaveLength(0)
    expect(store.getState().form.title).toBe('Ventil prüfen')
    const typed = await bound(fakeFetch({ status: 200, body: heating }))
    typed.store.setInstruction('dringend')
    await typed.store.proposeAfterCall(after())
    expect(typed.store.getState()).toMatchObject({ instruction: 'dringend', outcome: null })
  })

  it('never drafts twice for the same call, not even after the proposal was discarded', async () => {
    const net = fakeFetch({ status: 200, body: heating }, { status: 200, body: heating })
    const { store } = await bound(net)
    await Promise.all([store.proposeAfterCall(after()), store.proposeAfterCall(after())])
    await store.proposeAfterCall(after())
    expect(drafts(net)).toHaveLength(1)
    store.bindConversation('room-1', true)
    expect(store.getState().form).toEqual(emptyForm())
    await store.proposeAfterCall(after())
    expect(drafts(net)).toHaveLength(1)
  })

  it('does not draft again after the operator drafted this call by hand', async () => {
    const net = fakeFetch({ status: 200, body: heating }, { status: 200, body: heating })
    const { store } = await bound(net)
    await store.draftFromCall('m')
    store.bindConversation('room-1', true)
    await store.proposeAfterCall(after())
    expect(drafts(net)).toHaveLength(1)
  })

  it('stops once the case is resolved or the primary ticket is filed', async () => {
    const net = fakeFetch({ status: 200, body: heating })
    const { store } = await bound(net)
    await store.proposeAfterCall(after({}, 'resolved'))
    await store.proposeAfterCall(after({ status: 'approved', ticketIds: ['desk-1'] }))
    expect(net.calls).toHaveLength(0)
  })

  it('starts again for a new call, and never for a call the panel is not bound to', async () => {
    const net = fakeFetch({ status: 200, body: heating }, { status: 200, body: heating })
    const { store } = await bound(net)
    await store.proposeAfterCall(after({ ref: 'room-2' }))
    expect(net.calls).toHaveLength(0)
    await store.proposeAfterCall(after())
    store.bindConversation('room-2', true)
    expect(store.getState().proposal).toBeNull()
    await store.proposeAfterCall(after({ ref: 'room-2' }))
    expect(drafts(net).map((call) => call.json)).toEqual([{ automatic: true, conversation: { ref: 'room-1' } }, { automatic: true, conversation: { ref: 'room-2' } }])
    expect(store.getState().proposal).toBe('room-2')
  })

  it('waits for the capabilities and keeps the plain form without a model', async () => {
    const net = fakeFetch({ status: 200, body: heating })
    const { store, ready } = makeStore(net)
    store.bindConversation('room-1')
    await store.proposeAfterCall(after())
    expect(net.calls).toHaveLength(0)
    await ready({ draft: false, speech: false })
    await store.proposeAfterCall(after())
    expect(net.calls).toHaveLength(0)
    expect(store.getState()).toMatchObject({ form: emptyForm(), error: null, busy: null })
  })

  it('keeps the form usable when the model fails on the proposal', async () => {
    const unavailable = { status: 503, body: { ok: false, reason: 'model_unavailable' } }
    const net = fakeFetch(unavailable, { status: 200, body: { draft: false, speech: true } }, { status: 200, body: { ticketId: 'desk-3' } })
    const { store } = await bound(net)
    await store.proposeAfterCall(after())
    expect(store.getState()).toMatchObject({ error: { step: 'draft', kind: 'model_unavailable' }, capabilities: { draft: false }, busy: null })
    await store.proposeAfterCall(after())
    expect(drafts(net)).toHaveLength(1)
  })

  it('shows no error when the server no longer vouches for the call, and asks for a fresh view', async () => {
    const net = fakeFetch({ status: 409, body: { ok: false, reason: 'conflict' } })
    const { store, onCreated } = await bound(net)
    await store.proposeAfterCall(after())
    expect(store.getState()).toMatchObject({ error: null, busy: null, proposal: null, form: emptyForm() })
    expect(onCreated).toHaveBeenCalledTimes(1)
    await store.proposeAfterCall(after())
    expect(drafts(net)).toHaveLength(1)
  })

  it('creates the ticket only with the click on "Ticket anlegen"', async () => {
    const net = fakeFetch({ status: 200, body: heating }, { status: 200, body: { ticketId: 'desk-4' } })
    const { store, onCreated } = await bound(net)
    await store.proposeAfterCall(after())
    expect(net.calls.map((call) => call.url)).toEqual([DRAFT_URL])
    await store.create()
    expect(net.calls.map((call) => call.url)).toEqual([DRAFT_URL, '/api/staff/ticket-desk'])
    expect(net.calls[1]!.json).toMatchObject({ title: 'Heizung prüfen', team: 'maintenance', source: { kind: 'conversation', ref: 'room-1' } })
    expect(onCreated).toHaveBeenCalledTimes(1)
    expect(store.getState()).toMatchObject({ notice: 'created', proposal: null })
    await store.proposeAfterCall(after())
    expect(net.calls).toHaveLength(2)
  })

  it('does nothing for a separate ticket or in the demo', async () => {
    const net = fakeFetch({ status: 200, body: heating })
    const independent = createCallTicketStore({ caseId: CASE, fetch: net.fetch, uuid: () => 'u', onCreated: () => {}, independent: true, conversation: { ref: 'room-1' } })
    const demo = createCallTicketStore({ caseId: CASE, fetch: net.fetch, uuid: () => 'u', onCreated: () => {}, demo: true, conversation: { ref: 'room-1' } })
    await independent.proposeAfterCall(after())
    await demo.proposeAfterCall(after())
    expect(net.calls).toHaveLength(0)
  })
})
