import { DESK_PRIORITIES, DESK_TEAMS, REFUND_REVIEW_TEAMS } from '../../../../src/core/ticket-desk'

/*
 * Everything the panel "Ticket aus dem Gespräch" decides, without React and without the browser:
 * - the form and how a draft from the server is merged into it (fields changed by hand are never overwritten
 *   without asking),
 * - the requests to the draft routes and to the existing ticket desk (one requestId per form content, so a
 *   double click or a retry creates one ticket),
 * - the microphone toggle (one click starts, the next click stops and sends).
 * The component in CallTicketPanel.tsx only renders this state.
 */

export type DeskTeam = (typeof DESK_TEAMS)[number]
export type DeskPriority = (typeof DESK_PRIORITIES)[number]
export const DESK_SCOPES = ['reservation', 'unit', 'building'] as const
export type DeskScope = (typeof DESK_SCOPES)[number]
export const DESK_PURPOSES = ['service', 'refund_review'] as const
export type DeskPurpose = (typeof DESK_PURPOSES)[number]

export const TITLE_MAX = 160
export const BRIEF_MAX = 900
/** What the draft route hands to the model (it accepts up to 2000 characters and cuts there); 90 seconds of dictation fit. */
export const INSTRUCTION_MAX = 1200

/** The fields POST /api/staff/ticket-desk accepts for a new ticket, all optional in a draft. */
export interface DraftFields {
  title?: string
  brief?: string
  team?: DeskTeam
  priority?: DeskPriority
  scope?: DeskScope
  needsAccess?: boolean
  purpose?: DeskPurpose
  /** ISO date and time. */
  dueBy?: string
}
/** A draft as read from the server: dueBy null means "no due time". */
export type ReadDraft = Omit<DraftFields, 'dueBy'> & { dueBy?: string | null }

export interface HeardLine {
  speaker: 'staff' | 'guest'
  text: string
  at: string
}
export type DraftBasis = 'call' | 'instruction' | 'empty'
export interface DraftAnswer {
  draft: ReadDraft
  heard: HeardLine[]
  basis: DraftBasis
  note: string
}

export interface FormState {
  title: string
  brief: string
  purpose: DeskPurpose
  team: DeskTeam
  priority: DeskPriority
  scope: DeskScope
  /** Value of a datetime-local input (local time, "YYYY-MM-DDTHH:mm") or ''. */
  due: string
  needsAccess: boolean
}
export type Field = keyof FormState
export const FIELDS: readonly Field[] = ['title', 'brief', 'purpose', 'team', 'priority', 'scope', 'due', 'needsAccess']

export const emptyForm = (): FormState => ({
  title: '', brief: '', purpose: 'service', team: 'local_ops', priority: 'normal', scope: 'reservation', due: '', needsAccess: false,
})

export const isPristine = (form: FormState) => {
  const empty = emptyForm()
  return FIELDS.every((field) => form[field] === empty[field])
}
/** Nothing written yet: spoken words then become the source of a first draft instead of a correction. */
export const hasNoText = (form: FormState) => !form.title.trim() && !form.brief.trim()

const pad = (n: number) => String(n).padStart(2, '0')
/** ISO time -> value of a datetime-local input in the browser's local time; '' when it is no date. */
export function localInput(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}
/** Value of a datetime-local input -> ISO time, undefined when empty or unreadable. */
export function isoFromLocal(due: string): string | undefined {
  if (!due) return undefined
  const d = new Date(due)
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString()
}

/** A refund review is bound to the reservation, needs no access and belongs to three teams (as in the ticket desk). */
export function normalizeForm(form: FormState): FormState {
  if (form.purpose !== 'refund_review') return form
  return { ...form, scope: 'reservation', needsAccess: false, team: REFUND_REVIEW_TEAMS.includes(form.team) ? form.team : 'guest_experience' }
}

/** The form as DraftFields, sent as "current" to the draft route. */
export function draftOf(form: FormState): DraftFields {
  const dueBy = isoFromLocal(form.due)
  return {
    ...(form.title.trim() ? { title: form.title.trim() } : {}),
    ...(form.brief.trim() ? { brief: form.brief.trim() } : {}),
    team: form.team, priority: form.priority, scope: form.scope, needsAccess: form.needsAccess, purpose: form.purpose,
    ...(dueBy ? { dueBy } : {}),
  }
}

/** Body of POST /api/staff/ticket-desk, exactly the shape its strict schema accepts. */
export function createBody(form: FormState, caseId: string, requestId: string) {
  const clean = normalizeForm(form)
  const dueBy = isoFromLocal(clean.due)
  return {
    requestId, caseId, title: clean.title.trim(), brief: clean.brief.trim(), team: clean.team, priority: clean.priority,
    scope: clean.scope, purpose: clean.purpose, needsAccess: clean.needsAccess, ...(dueBy ? { dueBy } : {}),
  }
}

export type FormProblem = 'title_short' | 'brief_missing'
export function formProblem(form: FormState): FormProblem | null {
  if (form.title.trim().length < 3) return 'title_short'
  if (!form.brief.trim()) return 'brief_missing'
  return null
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const oneOf = <T extends string>(set: readonly T[], value: unknown): T | undefined =>
  typeof value === 'string' && (set as readonly string[]).includes(value) ? (value as T) : undefined
const clip = (value: unknown, max: number): string | undefined => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined)

/** Keeps only known fields with allowed values and clips the texts to what the ticket desk accepts. */
export function readDraft(value: unknown): ReadDraft {
  if (!isRecord(value)) return {}
  const out: ReadDraft = {}
  const title = clip(value.title, TITLE_MAX)
  const brief = clip(value.brief, BRIEF_MAX)
  const team = oneOf(DESK_TEAMS, value.team)
  const priority = oneOf(DESK_PRIORITIES, value.priority)
  const scope = oneOf(DESK_SCOPES, value.scope)
  const purpose = oneOf(DESK_PURPOSES, value.purpose)
  if (title) out.title = title
  if (brief) out.brief = brief
  if (team) out.team = team
  if (priority) out.priority = priority
  if (scope) out.scope = scope
  if (purpose) out.purpose = purpose
  if (typeof value.needsAccess === 'boolean') out.needsAccess = value.needsAccess
  if (value.dueBy === null) out.dueBy = null
  else if (typeof value.dueBy === 'string' && localInput(value.dueBy)) out.dueBy = value.dueBy
  return out
}

/** The 200 answer of the draft route, or null when it does not have the agreed shape. */
export function readDraftAnswer(value: unknown): DraftAnswer | null {
  if (!isRecord(value) || value.ok !== true || !isRecord(value.draft)) return null
  const draft = readDraft(value.draft)
  const heard: HeardLine[] = []
  for (const line of Array.isArray(value.heard) ? value.heard.slice(-60) : []) {
    if (!isRecord(line)) continue
    const speaker = oneOf(['staff', 'guest'] as const, line.speaker)
    const text = clip(line.text, 600)
    if (speaker && text) heard.push({ speaker, text, at: typeof line.at === 'string' ? line.at : '' })
  }
  const basis = oneOf(['call', 'instruction', 'empty'] as const, value.basis) ?? (Object.keys(draft).length ? 'call' : 'empty')
  return { draft, heard, basis, note: clip(value.note, 300) ?? '' }
}

function formValues(draft: ReadDraft): Partial<FormState> {
  const out: Partial<FormState> = {}
  if (draft.title !== undefined) out.title = draft.title
  if (draft.brief !== undefined) out.brief = draft.brief
  if (draft.purpose !== undefined) out.purpose = draft.purpose
  if (draft.team !== undefined) out.team = draft.team
  if (draft.priority !== undefined) out.priority = draft.priority
  if (draft.scope !== undefined) out.scope = draft.scope
  if (draft.needsAccess !== undefined) out.needsAccess = draft.needsAccess
  if (draft.dueBy !== undefined) out.due = draft.dueBy === null ? '' : localInput(draft.dueBy)
  return out
}

export interface Merge {
  form: FormState
  /** Fields whose value the draft changed. */
  changed: Field[]
  /** Draft values that were NOT applied because the operator had changed these fields by hand. */
  held: Partial<FormState>
}

/**
 * Puts a draft into the form. A field missing in the draft keeps its value (except the due time of a revision).
 * - 'respect' (draft from the call): a field the operator changed by hand keeps the operator's value; the
 *   draft's value is returned in `held`, so the panel can ask.
 * - 'replace' (revision the operator asked for in words): the draft's values win; `changed` says which.
 */
export function mergeDraft(form: FormState, touched: readonly Field[], draft: ReadDraft, mode: 'respect' | 'replace'): Merge {
  const values = formValues(draft)
  // A revision answers with the whole draft: no due time in it means the due time was taken out.
  if (mode === 'replace' && draft.dueBy === undefined) values.due = ''
  const wanted = normalizeForm({ ...form, ...values })
  let next = form
  const changed: Field[] = []
  const held: Partial<FormState> = {}
  const same = (a: FormState[Field], b: FormState[Field]) => (typeof a === 'string' && typeof b === 'string' ? a.trim() === b.trim() : a === b)
  for (const field of FIELDS) {
    if (same(wanted[field], form[field])) continue
    if (mode === 'respect' && touched.includes(field)) {
      Object.assign(held, { [field]: wanted[field] })
      continue
    }
    next = { ...next, [field]: wanted[field] }
    changed.push(field)
  }
  return { form: next, changed, held }
}

/** Changes whenever the conversation got a new sentence or the call was handed back; compared after a draft. */
export function conversationMark(view: { messages: readonly { id: string }[]; handledBy: string; status: string }): string {
  return [view.messages.length, view.messages.at(-1)?.id ?? '', view.handledBy, view.status].join('|')
}

/**
 * The operator's call with the guest is over and the server confirmed a usable conversation (draftReady: both sides
 * consented and spoke, nothing pending, primary ticket still open): the panel proposes the next ticket by itself and
 * asks for changes. Nothing is created without "Ticket anlegen".
 */
export function callEnded(view: { callTicketFiling?: { status: string; draftReady?: true }; status: string }): boolean {
  return view.callTicketFiling?.status === 'operator' && view.callTicketFiling.draftReady === true && view.status !== 'resolved'
}

// ---- requests and panel state ---------------------------------------------------------------------------

export type ErrorKind =
  | 'signed_out' | 'not_found' | 'rate_limited' | 'model_unavailable' | 'speech_unavailable' | 'conflict'
  | 'offline' | 'failed' | 'bad_answer' | 'speech_empty' | 'too_large' | FormProblem
export type Step = 'draft' | 'revise' | 'speech' | 'create'

export interface PanelState {
  conversation?: {ref: string | null}
  awaitingReceipt?: boolean
  form: FormState
  /** Fields the operator changed by hand since their value last came from a draft. */
  touched: Field[]
  /** Fields the last draft or revision changed (shown as "geändert"). */
  changed: Field[]
  held: Partial<FormState>
  /** The form before the last change by a draft, for "vorher" and for taking the change back. */
  previous: FormState | null
  heard: HeardLine[]
  basis: DraftBasis | null
  note: string
  instruction: string
  /** null while the capabilities are loading. */
  capabilities: { draft: boolean; speech: boolean } | null
  capabilitiesFailed: boolean
  busy: Step | null
  error: { step: Step; kind: ErrorKind } | null
  notice: 'created' | 'filed' | 'demo' | null
  requestId: string
  /** conversationMark at the last draft from the call; null before the first one. */
  draftMark: string | null
  /**
   * The draft was built from the server's sentences, which the case view on screen may not show yet (it reloads
   * every few seconds). Until the next view arrives, nothing counts as new; that view then becomes the mark.
   */
  draftSettling: boolean
  /** What the last draft or revision did to the form. */
  outcome: Outcome | null
  /** The conversation whose ended call started the draft by itself (proposeAfterCall). */
  proposal?: string | null
}
export function hasPanelWork(state: PanelState) {
  return !isPristine(state.form) || !!state.instruction.trim() || state.heard.length > 0 || state.busy !== null
}

export type Outcome = 'filled' | 'changed' | 'unchanged' | 'empty'

export type DraftOffer = 'loading' | 'unavailable' | 'first' | 'refresh' | 'current'
/** Which form of the button "Entwurf aus dem Gespräch" the panel offers. */
export function draftOffer(state: Pick<PanelState, 'capabilities' | 'draftMark' | 'draftSettling'>, mark: string): DraftOffer {
  if (!state.capabilities) return 'loading'
  if (!state.capabilities.draft) return 'unavailable'
  if (state.draftMark === null) return 'first'
  return state.draftSettling || state.draftMark === mark ? 'current' : 'refresh'
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>
export interface StoreOptions {
  conversation?: { ref: string | null }
  independent?: boolean
  caseId: string
  fetch: FetchLike
  uuid: () => string
  /** Called after a ticket was created (and after a 409), so the case reloads. */
  onCreated: () => void
  /**
   * Called after a draft from the call arrived, to reload the case view. With it, the first view loaded after
   * the draft is the one the draft is compared with (see draftSettling and viewLoaded).
   */
  onDrafted?: () => void
  /** Fixture mode: nothing is sent. */
  demo?: boolean
  /** Language of the panel ('de' or 'en'): the server writes its notes in it and expects dictation in it. */
  language?: () => string
}

interface Reply { status: number; body: unknown }
const HEADERS = { 'x-requested-with': 'backoffice' }

async function send(fetchImpl: FetchLike, url: string, init: RequestInit): Promise<Reply> {
  try {
    const response = await fetchImpl(url, { credentials: 'same-origin', cache: 'no-store', ...init })
    let body: unknown = null
    try {
      body = await response.json()
    } catch {
      // An empty or non-JSON body (proxy page) is read by its status alone.
    }
    return { status: response.status, body }
  } catch {
    return { status: 0, body: null }
  }
}
const postJson = (fetchImpl: FetchLike, url: string, body: unknown, extra: Record<string, string> = {}) =>
  send(fetchImpl, url, { method: 'POST', headers: { ...HEADERS, ...extra, 'content-type': 'application/json' }, body: JSON.stringify(body) })

function failure(reply: Reply): ErrorKind {
  const reason = isRecord(reply.body) ? reply.body.reason : undefined
  if (reply.status === 0) return 'offline'
  if (reply.status === 401 || reply.status === 403) return 'signed_out'
  if (reply.status === 404) return 'not_found'
  if (reply.status === 409) return 'conflict'
  if (reply.status === 429) return 'rate_limited'
  if (reply.status === 413) return 'too_large'
  if (reply.status === 503 && reason === 'model_unavailable') return 'model_unavailable'
  if (reply.status === 503 && reason === 'transcription_unavailable') return 'speech_unavailable'
  return 'failed'
}

export function createCallTicketStore(options: StoreOptions) {
  const base = '/api/staff/cases/' + encodeURIComponent(options.caseId) + '/ticket-draft'
  const listeners = new Set<() => void>()
  let attached = true
  /** Conversations a draft from the call was already asked for: the panel never proposes twice for one call. */
  const drafted = new Set<string>()
  let state: PanelState = {
    conversation: options.conversation,
    form: emptyForm(), touched: [], changed: [], held: {}, previous: null, heard: [], basis: null, note: '', instruction: '',
    capabilities: options.demo || options.independent ? { draft: false, speech: false } : null, capabilitiesFailed: false, busy: null, error: null, notice: null,
    requestId: options.uuid(), draftMark: null, draftSettling: false, outcome: null,
  }
  const set = (patch: Partial<PanelState>) => {
    state = { ...state, ...patch }
    if (attached) for (const listener of listeners) listener()
  }
  const locked = () => state.busy !== null || state.notice === 'filed'
  /** Starts a step unless another one runs or the conversation has a filing receipt. */
  const begin = (step: Step) => {
    if (locked()) return false
    set({ busy: step, error: null, notice: null, outcome: null })
    return true
  }
  const spoken = (): Record<string, string> => {
    const language = options.language?.()
    return language ? { 'content-language': language } : {}
  }
  /** Asks the server what it offers; a failed answer changes nothing unless the panel is still waiting for the first one. */
  async function readCapabilities(): Promise<boolean> {
    const reply = await send(options.fetch, base + '/capabilities', { headers: HEADERS })
    if (reply.status !== 200 || !isRecord(reply.body)) return false
    set({ capabilities: { draft: reply.body.draft === true, speech: reply.body.speech === true }, capabilitiesFailed: false })
    return true
  }
  const fail = (step: Step, kind: ErrorKind): Promise<unknown> | undefined => {
    set({ busy: null, error: { step, kind } })
    // The same answer means "not set up on this server" or "failed this time": the capabilities say which,
    // and take the button away only in the first case.
    return kind === 'model_unavailable' || kind === 'speech_unavailable' ? readCapabilities() : undefined
  }

  function apply(answer: DraftAnswer, mode: 'respect' | 'replace', step: Step, mark: string | null) {
    const before = state.form
    const hadContent = !isPristine(before)
    const merged = mergeDraft(before, state.touched, answer.draft, mode)
    const moved = merged.changed.length > 0
    const waiting = Object.keys(merged.held).length > 0
    set({
      busy: null,
      outcome: moved ? (hadContent ? 'changed' : 'filled') : waiting ? 'changed' : answer.basis === 'empty' ? 'empty' : 'unchanged',
      form: merged.form,
      // A first draft into an untouched form marks nothing; afterwards every change is shown.
      changed: hadContent ? merged.changed : [],
      previous: hadContent && moved ? before : null,
      held: merged.held,
      touched: state.touched.filter((field) => !merged.changed.includes(field)),
      heard: answer.heard.length || step === 'draft' ? answer.heard : state.heard,
      basis: answer.basis,
      note: answer.note,
      instruction: step === 'draft' ? state.instruction : '',
      requestId: moved ? options.uuid() : state.requestId,
      draftMark: step === 'draft' ? (answer.basis === 'empty' ? null : mark) : state.draftMark,
      draftSettling: step === 'draft' ? answer.basis !== 'empty' && options.onDrafted !== undefined : state.draftSettling,
    })
    if (step === 'draft' && answer.basis !== 'empty') options.onDrafted?.()
  }

  async function requestDraft(step: Step, body: { current?: DraftFields; instruction?: string; automatic?: true }, mode: 'respect' | 'replace', mark: string | null) {
    const reply = await postJson(options.fetch, base, { ...body, conversation: state.conversation }, spoken())
    if (reply.status !== 200) {
      if (reply.status === 409) options.onCreated()
      // The automatic proposal is only an offer: when the server no longer confirms the call, the form stays as it is.
      if (reply.status === 409 && body.automatic) return set({ busy: null, proposal: null })
      return fail(step, failure(reply))
    }
    const answer = readDraftAnswer(reply.body)
    if (!answer) return fail(step, 'bad_answer')
    apply(answer, mode, step, mark)
  }

  return {
    getState: () => state,
    bindConversation(ref: string | null, discard = false) {
      if (state.busy || options.independent || (!discard && (state.conversation?.ref === ref || hasPanelWork(state)))) return
      // The receipt stays with this conversation even after the operator discards their text.
      const notice = state.conversation?.ref === ref && state.notice === 'filed' ? 'filed' : null
      set({conversation:{ref}, form:emptyForm(), touched:[], changed:[], held:{}, previous:null, heard:[], basis:null, note:'',
        instruction:'', requestId:options.uuid(), draftMark:null, draftSettling:false, outcome:null, error:null, notice, proposal:null})
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    /** The component is on screen (true) or gone (false): answers arriving afterwards notify nobody. */
    attach(on: boolean) {
      attached = on
    },

    async loadCapabilities() {
      if (options.demo || options.independent) return
      set({ capabilities: null, capabilitiesFailed: false })
      // Without an answer the panel is the plain form: nothing is offered that might not work.
      if (!(await readCapabilities())) set({ capabilities: { draft: false, speech: false }, capabilitiesFailed: true })
    },

    edit<K extends Field>(field: K, value: FormState[K]) {
      // While a draft, a revision or the ticket is on its way the form is locked: the answer is merged against
      // the form that was sent, so an edit made meanwhile would be lost or undone.
      if (locked() || state.awaitingReceipt) return
      if (state.form[field] === value) return
      const form = normalizeForm({ ...state.form, [field]: value })
      const held = { ...state.held }
      delete held[field]
      set({
        form, held, notice: null, requestId: options.uuid(),
        touched: state.touched.includes(field) ? state.touched : [...state.touched, field],
        changed: state.changed.filter((item) => item !== field),
        previous: state.changed.some((item) => item !== field) ? state.previous : null,
        error: state.error?.step === 'create' ? null : state.error,
      })
    },
    /** The case view was loaded again: after a draft, this is the conversation the draft was built from. */
    viewLoaded(mark: string) {
      if (state.draftSettling) set({ draftMark: mark, draftSettling: false })
    },
    setInstruction(text: string) {
      if (locked()) return
      set({ instruction: text.slice(0, INSTRUCTION_MAX) })
    },

    /** "Entwurf aus dem Gespräch": the server reads the call sentences itself; what the operator typed stays (see mergeDraft). */
    async draftFromCall(mark: string) {
      if (!state.capabilities?.draft || !begin('draft')) return
      if (state.conversation?.ref) drafted.add(state.conversation.ref)
      await requestDraft('draft', {}, 'respect', mark)
    },

    /**
     * The call ended (callEnded): the draft from the call starts once per conversation without a click, and only
     * into a form without work. It fills the form and creates nothing; the operator still confirms with "Ticket anlegen".
     */
    async proposeAfterCall(view: Parameters<typeof callEnded>[0] & Parameters<typeof conversationMark>[0] & { callTicketFiling?: { ref: string } }) {
      const ref = view.callTicketFiling?.ref
      if (options.demo || options.independent || !ref || !callEnded(view) || state.conversation?.ref !== ref) return
      if (drafted.has(ref) || state.draftMark !== null || hasPanelWork(state) || state.touched.length > 0 || state.error !== null ||
        state.outcome !== null || state.awaitingReceipt || state.notice !== null) return
      if (!state.capabilities?.draft || !begin('draft')) return
      drafted.add(ref)
      set({ proposal: ref })
      // automatic: the server drafts only for a finished call it can vouch for and checks again after the model.
      await requestDraft('draft', { automatic: true }, 'respect', conversationMark(view))
    },

    /** "Was soll anders sein?": current form plus the instruction; the answer replaces the draft. */
    async revise(text = state.instruction) {
      const instruction = text.trim().slice(0, INSTRUCTION_MAX)
      if (!instruction || !state.capabilities?.draft || !begin('revise')) return
      // With nothing written yet the words are the source of a first draft (no current), and hand-set choices stay.
      const first = hasNoText(state.form)
      await requestDraft('revise', first ? { instruction } : { current: draftOf(state.form), instruction }, first ? 'respect' : 'replace', null)
    },

    /** Takes back what the last draft or revision changed. */
    undo() {
      const previous = state.previous
      if (!previous || locked()) return
      // Only the fields still marked as changed go back; what the operator typed afterwards stays.
      let form = state.form
      for (const field of state.changed) form = { ...form, [field]: previous[field] }
      set({ form: normalizeForm(form), previous: null, changed: [], outcome: null, requestId: options.uuid() })
    },
    /** The operator accepts a held draft value (one field, or all). */
    acceptHeld(field?: Field) {
      const fields = (field ? [field] : FIELDS).filter((item) => item in state.held)
      if (!fields.length || locked()) return
      const held = { ...state.held }
      let form = state.form
      for (const item of fields) {
        form = { ...form, [item]: held[item] }
        delete held[item]
      }
      set({
        form: normalizeForm(form), held, requestId: options.uuid(),
        touched: state.touched.filter((item) => !fields.includes(item)),
        changed: [...new Set([...state.changed, ...fields])],
      })
    },
    keepMine() {
      if (locked()) return
      set({ held: {} })
    },

    /** Recorded audio -> text. Stores nothing; the text goes to the instruction box or starts a first draft. */
    async sendSpeech(audio: Blob) {
      if (!state.capabilities?.speech || !begin('speech')) return
      const reply = await send(options.fetch, base + '/speech', { method: 'POST', headers: { ...HEADERS, ...spoken(), 'content-type': audio.type || 'audio/webm' }, body: audio })
      if (reply.status !== 200) return fail('speech', failure(reply))
      const text = isRecord(reply.body) && reply.body.ok === true ? clip(reply.body.text, INSTRUCTION_MAX) : undefined
      if (!text) return fail('speech', 'speech_empty')
      if (hasNoText(state.form) && !state.instruction.trim() && state.capabilities?.draft) {
        set({ busy: 'revise', instruction: text })
        await requestDraft('revise', { instruction: text }, 'respect', null)
        return
      }
      set({ busy: null, instruction: [state.instruction.trim(), text].filter(Boolean).join(' ').slice(0, INSTRUCTION_MAX) })
    },

    /** "Ticket anlegen": the existing ticket desk creates it; the same requestId is sent again on a retry. */
    async create() {
      if (locked()) return
      const problem = formProblem(state.form)
      if (problem) return set({ error: { step: 'create', kind: problem }, notice: null })
      if (options.demo) return set({ notice: 'demo', error: null })
      if (!begin('create')) return
      const source = options.independent ? { kind: 'manual' } : { kind: 'conversation', ref: state.conversation?.ref ?? null }
      const reply = await postJson(options.fetch, '/api/staff/ticket-desk', { ...createBody(state.form, options.caseId, state.requestId), source })
      if (reply.status === 200 && isRecord(reply.body) && typeof reply.body.ticketId === 'string') {
        if (reply.body.alreadyFiled === true) {
          // This receipt belongs to a different submission. Its fields may differ from the draft on screen.
          set({ awaitingReceipt: false, busy: null, notice: 'filed' })
        } else {
          set({
            awaitingReceipt: false, busy: null, notice: 'created', form: emptyForm(), touched: [], changed: [], held: {},
            previous: null, heard: [], basis: null, note: '', instruction: '', requestId: options.uuid(),
            draftMark: null, draftSettling: false, outcome: null, proposal: null,
          })
        }
        options.onCreated()
        return
      }
      // A lost answer to an explicitly separate job must be resolved with its original body and request ID.
      if (options.independent)
        set({awaitingReceipt: reply.status === 0 || reply.status >= 500 || reply.status === 200 ||
          (state.awaitingReceipt && (reply.status === 401 || reply.status === 403))})
      void fail('create', failure(reply))
      if (reply.status === 409) options.onCreated()
    },
  }
}
export type CallTicketStore = ReturnType<typeof createCallTicketStore>

/** One plain sentence per error, in the back office's form of address. */
export function errorSentence(kind: ErrorKind, german: boolean): string {
  const l = (de: string, en: string) => (german ? de : en)
  switch (kind) {
    case 'signed_out': return l('Bitte melde dich erneut an.', 'Please sign in again.')
    case 'not_found': return l('Dieser Fall wurde nicht gefunden. Lade die Seite neu.', 'This case was not found. Reload the page.')
    case 'rate_limited': return l('Das waren zu viele Anfragen. Warte kurz und versuche es dann erneut.', 'Too many requests. Wait a moment, then try again.')
    case 'model_unavailable': return l('Der Entwurf steht gerade nicht zur Verfügung. Du kannst das Ticket von Hand ausfüllen.', 'Drafting is not available right now. You can fill in the ticket by hand.')
    case 'speech_unavailable': return l('Die Spracheingabe steht gerade nicht zur Verfügung. Du kannst den Text tippen.', 'Voice input is not available right now. You can type instead.')
    case 'too_large': return l('Die Aufnahme war zu lang. Sprich bitte kürzer oder tippe den Text.', 'The recording was too long. Please keep it shorter or type the text.')
    case 'conflict': return l('Das Ticket konnte so nicht angelegt werden. Prüfe den aktuellen Fall und die Freigabe für dieses Gespräch.',
      'The ticket could not be created like this. Check the current case and who can file work from this conversation.')
    case 'offline': return l('Der Server ist nicht erreichbar. Deine Eingaben bleiben stehen, du kannst es erneut versuchen.', 'The server cannot be reached. Your entries are kept, you can try again.')
    case 'bad_answer': return l('Die Antwort des Servers war nicht lesbar. Deine Eingaben sind unverändert.', 'The server answer could not be read. Your entries are unchanged.')
    case 'speech_empty': return l('In der Aufnahme war nichts zu verstehen. Sprich bitte noch einmal oder tippe den Text.', 'Nothing could be understood in the recording. Please speak again or type the text.')
    case 'title_short': return l('Der Auftrag braucht mindestens drei Zeichen.', 'The work to do needs at least three characters.')
    case 'brief_missing': return l('Bitte schreib kurz, was das Team wissen muss.', 'Please note what the team needs to know.')
    case 'failed': return l('Das hat nicht geklappt. Deine Eingaben bleiben stehen, du kannst es erneut versuchen.', 'That did not work. Your entries are kept, you can try again.')
  }
}

// ---- microphone toggle -------------------------------------------------------------------------------

export const MIC_MAX_SECONDS = 90
const MIC_MIN_MS = 400

export type MicError = 'denied' | 'not_found' | 'in_use' | 'insecure' | 'unsupported' | 'other' | 'too_short'
export type MicPhase = 'idle' | 'opening' | 'recording' | 'sending'
export interface MicState {
  phase: MicPhase
  /** Whole seconds since the recording started. */
  seconds: number
  error: MicError | null
}
/** A running recording: stop() ends it and returns the audio, cancel() ends it and drops the audio. */
export interface Recording {
  stop(): Promise<Blob | null>
  cancel(): void
}
export interface MicOptions {
  open: () => Promise<Recording | { error: MicError }>
  send: (audio: Blob) => Promise<unknown>
  maxSeconds?: number
  now?: () => number
  setTimer?: (run: () => void, ms: number) => unknown
  clearTimer?: (timer: unknown) => void
}

/**
 * The microphone is a toggle, never hold to talk: toggle() starts the recording, the next toggle() stops it and
 * sends it. stop() does the same as the second click (Escape key). The recording ends by itself after
 * maxSeconds. While the microphone opens or the audio is being sent, toggle() does nothing.
 */
export function createMicToggle(options: MicOptions) {
  const max = options.maxSeconds ?? MIC_MAX_SECONDS
  const now = options.now ?? (() => Date.now())
  const setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms))
  const clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>))
  const listeners = new Set<() => void>()
  let state: MicState = { phase: 'idle', seconds: 0, error: null }
  let recording: Recording | null = null
  let startedAt = 0
  let timer: unknown
  /** Bumped by discard() and dispose(): a microphone that opens afterwards is closed at once. */
  let run = 0
  let disposed = false
  const set = (patch: Partial<MicState>) => {
    state = { ...state, ...patch }
    if (!disposed) for (const listener of listeners) listener()
  }
  const tick = () => {
    const elapsed = now() - startedAt
    if (elapsed >= max * 1000) return void finish()
    set({ seconds: Math.floor(elapsed / 1000) })
    timer = setTimer(tick, 1000 - (elapsed % 1000))
  }

  async function start() {
    const mine = ++run
    set({ phase: 'opening', seconds: 0, error: null })
    const opened = await options.open()
    if ('error' in opened) {
      if (mine === run) set({ phase: 'idle', error: opened.error })
      return
    }
    if (mine !== run) return opened.cancel()
    recording = opened
    startedAt = now()
    set({ phase: 'recording', seconds: 0 })
    timer = setTimer(tick, 1000)
  }

  async function finish() {
    const current = recording
    if (state.phase !== 'recording' || !current) return
    recording = null
    clearTimer(timer)
    const length = now() - startedAt
    set({ phase: 'sending' })
    const mine = run
    let audio: Blob | null = null
    try {
      audio = await current.stop()
    } catch {
      audio = null
    }
    if (mine !== run) return
    if (!audio || audio.size === 0 || length < MIC_MIN_MS) return set({ phase: 'idle', seconds: 0, error: 'too_short' })
    try {
      await options.send(audio)
    } catch {
      // The sender reports its own errors; the button only has to become free again.
    }
    if (mine === run) set({ phase: 'idle', seconds: 0 })
  }

  return {
    getState: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    /** The one button: start when idle, stop and send when recording, nothing in between. */
    toggle() {
      if (state.phase === 'idle') void start()
      else if (state.phase === 'recording') void finish()
    },
    /** Escape key: the same as the second click. Before the microphone is open it gives the start up. */
    stop() {
      if (state.phase === 'recording') void finish()
      else if (state.phase === 'opening') {
        run++
        set({ phase: 'idle' })
      }
    },
    /** Drops a running recording without sending it. */
    discard() {
      if (state.phase !== 'recording' && state.phase !== 'opening') return
      run++
      clearTimer(timer)
      recording?.cancel()
      recording = null
      set({ phase: 'idle', seconds: 0 })
    },
    /** The panel leaves the screen: close the microphone, send nothing. */
    dispose() {
      run++
      disposed = true
      clearTimer(timer)
      recording?.cancel()
      recording = null
      state = { phase: 'idle', seconds: 0, error: null }
    },
    /** A panel that comes back (React runs effects twice in development) can use the toggle again. */
    revive() {
      disposed = false
    },
  }
}
export type MicToggle = ReturnType<typeof createMicToggle>

export function micErrorSentence(error: MicError, german: boolean): string {
  const l = (de: string, en: string) => (german ? de : en)
  switch (error) {
    case 'denied': return l('Der Browser hat das Mikrofon nicht freigegeben. Erlaube es in der Adresszeile und klick dann erneut.', 'The browser did not allow the microphone. Allow it in the address bar, then click again.')
    case 'not_found': return l('Es wurde kein Mikrofon gefunden.', 'No microphone was found.')
    case 'in_use': return l('Das Mikrofon ist gerade nicht verfügbar. Versuche es bitte erneut.', 'The microphone is not available right now. Please try again.')
    case 'too_short': return l('Die Aufnahme war zu kurz. Klick einmal, sprich, und klick zum Beenden noch einmal.', 'The recording was too short. Click once, speak, then click again to finish.')
    case 'insecure':
    case 'unsupported':
    case 'other': return l('Die Spracheingabe funktioniert in diesem Browser nicht. Du kannst den Text tippen.', 'Voice input does not work in this browser. You can type instead.')
  }
}

/** "0:07" for the running recording. */
export const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${pad(seconds % 60)}`
