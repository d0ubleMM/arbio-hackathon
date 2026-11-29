import { useEffect, useId, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from 'react'
import type { CallTicketFiling, StaffCaseView } from '@core/contracts'
import { DESK_PRIORITIES, DESK_TEAMS, REFUND_REVIEW_TEAMS } from '../../../../src/core/ticket-desk'
import { formatTime } from '../../app/format'
import { useI18n } from '../../app/i18n'
import { IconMic } from '../../app/icons'
import { hasGetUserMedia, hasMediaRecorder, openStream, stopStream } from '../../capture/devices'
import { baseMime, chooseAudioMime } from '../../capture/mime'
import {
  BRIEF_MAX, INSTRUCTION_MAX, MIC_MAX_SECONDS, TITLE_MAX, callEnded, clock, conversationMark, createCallTicketStore, createMicToggle, draftOffer,
  errorSentence, hasNoText, hasPanelWork, micErrorSentence,
  type DeskPriority, type DeskPurpose, type DeskScope, type DeskTeam, type DraftOffer, type Field, type FormState, type MicError,
  type MicState, type PanelState, type Recording,
} from './callTicketLogic'
import './call-ticket.css'

/**
 * "Ticket aus dem Gespräch" on the case page, next to the call: the agent drafts a ticket from the call, the
 * operator approves it with one tap, edits any field, says or types what should be different, or fills it in by
 * hand. The draft routes create nothing; "Ticket anlegen" goes through the existing ticket desk.
 */
type PanelProps = { view: StaffCaseView; demo?: boolean; onCreated: () => void }

export function CallTicketPanel(props: PanelProps) {
  return <CaseTicketForms key={props.view.caseId} {...props} />
}

function CaseTicketForms(props: PanelProps) {
  const [additional, setAdditional] = useState(false)
  const {lang} = useI18n()
  const filing = props.view.callTicketFiling
  const managed = !!filing && filing.status !== 'operator'
  return <>
    {managed && <AutomaticCallTickets {...props} filing={filing} showAdditional={!additional} onAdditional={() => setAdditional(true)} />}
    <CallTicketForm {...props} managed={managed} />
    {filing?.status === 'operator' && !additional && props.view.status !== 'resolved' &&
      <button type="button" className="link-button" onClick={() => setAdditional(true)}>
        {lang === 'de' ? 'Zusätzlichen Auftrag anlegen' : 'Create a separate ticket'}
      </button>}
    {additional && <CallTicketForm {...props} independent />}
  </>
}

function AutomaticCallTickets({ filing, showAdditional, onAdditional, ...props }: PanelProps & {
  filing: CallTicketFiling; showAdditional: boolean; onAdditional: () => void
}) {
  const { lang } = useI18n()
  const l = (de: string, en: string) => lang === 'de' ? de : en
  const review = filing.status === 'review'
  return (
    <section className="panel call-ticket">
      <h2 className="panel__title">{l('Ticket aus dem Gespräch', 'Ticket from the call')}</h2>
      <p className="quiet call-ticket__intro" role="status">
        {filing.status === 'approved' ? l('Der Gesprächsauftrag wurde vom Team angelegt.', 'The team has filed the primary call ticket.')
          : filing.status === 'filed' ? l('Die bestätigten Aufgaben sind erfasst.', 'The agreed work is recorded.')
          : review ? l('Bitte prüfe, welche Aufgabe im Gespräch vereinbart wurde.', 'Please check what work was agreed during the call.')
          : l('Nach dem Gespräch werden die bestätigten Aufgaben automatisch erfasst.', 'Agreed work will be recorded automatically after the call.')}
      </p>
      {filing.ticketIds.length > 0 && <ul className="call-ticket__filed">{filing.ticketIds.map(id => {
        const row = props.view.tickets.find(ticket => ticket.ticketId === id)
        return <li key={id}>{row && <strong>{props.demo || row.status === 'closed' ? row.title :
          <a className="link" href={'/staff/tickets?ticket=' + encodeURIComponent(id)}>{row.title}</a>}</strong>}
          <span className="quiet num">{id}</span></li>
      })}</ul>}
      {showAdditional && props.view.status !== 'resolved' &&
        <button type="button" className="btn btn--secondary" onClick={onAdditional}>
          {review ? l('Auftrag manuell erfassen', 'Enter a ticket manually') : l('Zusätzlichen Auftrag anlegen', 'Create a separate ticket')}
        </button>}
    </section>
  )
}

function CallTicketForm({ view, demo = false, onCreated, independent = false, managed = false }: PanelProps & { independent?: boolean; managed?: boolean }) {
  const created = useRef(onCreated)
  created.current = onCreated
  const { lang } = useI18n()
  const language = useRef(lang)
  language.current = lang
  const [store] = useState(() => createCallTicketStore({
    caseId: view.caseId, demo, independent, conversation: { ref: view.callTicketFiling?.ref ?? null }, fetch: (url, init) => fetch(url, init), uuid: () => crypto.randomUUID(), onCreated: () => created.current(),
    onDrafted: () => created.current(),
    language: () => language.current,
  }))
  const [mic] = useState(() => createMicToggle({ open: openRecording, send: (audio) => store.sendSpeech(audio) }))
  const state = useSyncExternalStore(store.subscribe, store.getState, store.getState)
  const micState = useSyncExternalStore(mic.subscribe, mic.getState, mic.getState)
  const [canRecord] = useState(() => hasGetUserMedia() && hasMediaRecorder())
  const mark = conversationMark(view)
  const ref = view.callTicketFiling?.ref ?? null
  const hasWork = hasPanelWork(state) || micState.phase !== 'idle'
  const changed = !independent && state.conversation?.ref !== ref
  const alreadyFiled = state.notice === 'filed'
  const paused = !independent && (managed || changed || alreadyFiled)
  useEffect(() => {
    if (changed && !hasWork) store.bindConversation(ref)
  }, [changed, hasWork, ref, store])

  // The operator's call is over: the proposal for the next ticket appears by itself (once per call, empty form only).
  const afterCall = !independent && !paused && callEnded(view)
  useEffect(() => {
    if (afterCall && !hasWork) void store.proposeAfterCall(view)
  }, [afterCall, hasWork, view, state.capabilities, store])
  const proposalReady = afterCall && !!state.capabilities &&
    (!state.capabilities.draft || (state.proposal === ref && state.busy === null))
  // The heading says "Vorschlag" only over a draft the call actually produced; before that the line says it is coming.
  const proposalPhase: ProposalPhase | undefined = !afterCall ? undefined
    : !state.capabilities || (state.proposal === ref && state.busy === 'draft') ? 'loading'
    : state.proposal === ref && state.busy === null && state.basis === 'call' ? 'ready' : 'open'

  useEffect(() => {
    store.attach(true)
    mic.revive()
    return () => {
      store.attach(false)
      mic.dispose()
    }
  }, [store, mic])

  useEffect(() => {
    if (!managed && !independent) void store.loadCapabilities()
  }, [managed, independent, store])

  // The draft reads the server's sentences; the view on screen catches up with the reload the draft asks for.
  useEffect(() => {
    store.viewLoaded(conversationMark(view))
  }, [store, view])

  // Escape ends a running recording like the second click, wherever the focus is.
  const listening = micState.phase === 'recording' || micState.phase === 'opening'
  useEffect(() => {
    if (!listening) return
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      mic.stop()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [listening, mic])

  if ((managed || alreadyFiled) && !hasWork) return null
  return (
    <CallTicketView
      state={state}
      independent={independent}
      paused={paused && hasWork}
      afterCall={afterCall}
      proposalPhase={proposalPhase}
      focusKey={proposalReady ? ref : null}
      approved={alreadyFiled || view.callTicketFiling?.status === 'approved'}
      onDiscardStale={() => store.bindConversation(ref, true)}
      onDiscardSuggestion={afterCall && state.proposal === ref && state.basis === 'call' && !state.awaitingReceipt ? () => store.bindConversation(ref, true) : undefined}
      mic={micState}
      offer={draftOffer(state, mark)}
      resolved={view.status === 'resolved'}
      demo={demo}
      canRecord={canRecord}
      onEdit={(field, value) => store.edit(field, value)}
      onDraft={() => void store.draftFromCall(mark)}
      onInstruction={(text) => store.setInstruction(text)}
      onRevise={() => void store.revise()}
      onUndo={() => store.undo()}
      onAcceptHeld={(field) => store.acceptHeld(field)}
      onKeepMine={() => store.keepMine()}
      onMic={() => mic.toggle()}
      onMicDiscard={() => mic.discard()}
      onCreate={() => void store.create()}
      onRetryCapabilities={() => void store.loadCapabilities()}
    />
  )
}

/** Opens the microphone and starts a recording of the operator; nothing is kept in the page after stop or cancel. */
async function openRecording(): Promise<Recording | { error: MicError }> {
  if (!hasGetUserMedia() || !hasMediaRecorder()) return { error: 'unsupported' }
  const opened = await openStream({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false })
  if ('error' in opened) return { error: opened.error }
  const stream = opened.stream
  const mimeType = chooseAudioMime((mime) => MediaRecorder.isTypeSupported(mime))
  let recorder: MediaRecorder
  try {
    recorder = new MediaRecorder(stream, mimeType ? { mimeType, audioBitsPerSecond: 48_000 } : { audioBitsPerSecond: 48_000 })
  } catch {
    stopStream(stream)
    return { error: 'unsupported' }
  }
  const chunks: Blob[] = []
  let dropped = false
  let settle: ((audio: Blob | null) => void) | null = null
  const result = () => (dropped || !chunks.length ? null : new Blob(chunks, { type: baseMime(recorder.mimeType || mimeType || 'audio/webm') }))
  recorder.ondataavailable = (event) => {
    if (event.data && event.data.size > 0) chunks.push(event.data)
  }
  recorder.onstop = () => {
    stopStream(stream)
    settle?.(result())
  }
  try {
    recorder.start(1000)
  } catch {
    stopStream(stream)
    return { error: 'unsupported' }
  }
  return {
    stop: () => new Promise<Blob | null>((resolve) => {
      if (recorder.state === 'inactive') {
        stopStream(stream)
        return resolve(result())
      }
      settle = resolve
      recorder.stop()
    }),
    cancel: () => {
      dropped = true
      chunks.length = 0
      if (recorder.state !== 'inactive') recorder.stop()
      stopStream(stream)
    },
  }
}

export type ProposalPhase = 'loading' | 'ready' | 'open'

export interface CallTicketViewProps {
  independent?: boolean
  /** The operator's call has ended: the panel shows its draft as the proposal for the next ticket. */
  afterCall?: boolean
  /** loading: the proposal is on its way; ready: the form holds it; open: the call ended without one (no model, own entries). */
  proposalPhase?: ProposalPhase
  /** Changes once per call when the proposal is ready: focus then moves to the box for a correction. */
  focusKey?: string | null
  paused?: boolean
  approved?: boolean
  onDiscardStale?: () => void
  onDiscardSuggestion?: () => void
  state: PanelState
  mic: MicState
  offer: DraftOffer
  /** A resolved case takes no new ticket. */
  resolved: boolean
  demo: boolean
  /** This browser can record at all. */
  canRecord: boolean
  onEdit: <K extends Field>(field: K, value: FormState[K]) => void
  onDraft: () => void
  onInstruction: (text: string) => void
  onRevise: () => void
  onUndo: () => void
  onAcceptHeld: (field?: Field) => void
  onKeepMine: () => void
  onMic: () => void
  onMicDiscard: () => void
  onCreate: () => void
  onRetryCapabilities: () => void
}

/** The panel as a function of its state; all decisions live in callTicketLogic.ts. */
export function CallTicketView(props: CallTicketViewProps) {
  const { state, mic, offer } = props
  const { t, lang } = useI18n()
  const german = lang === 'de'
  const l = (de: string, en: string) => (german ? de : en)
  const id = useId()
  const sectionRef = useRef<HTMLElement>(null)
  const sayRef = useRef<HTMLTextAreaElement>(null)
  const focused = useRef<string | null>(null)
  useEffect(() => {
    const key = props.focusKey
    if (!key || focused.current === key) return
    focused.current = key
    // Words being typed elsewhere (the chat, for example) keep their focus.
    const active = document.activeElement
    if (active instanceof HTMLElement && !sectionRef.current?.contains(active) &&
      (active.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName))) return
    ;(sayRef.current ?? sectionRef.current)?.focus({ preventScroll: true })
    // The question at the top stays in sight (below a sticky header on a phone); the box below takes the typing.
    const heading = sectionRef.current?.querySelector('h2')
    const box = heading?.getBoundingClientRect()
    if (heading && box && (box.top < 80 || box.bottom > window.innerHeight)) heading.scrollIntoView({ block: 'center' })
  }, [props.focusKey])
  const { form, busy, error } = state
  const micActive = mic.phase !== 'idle'
  /** One thing at a time: while a request runs or the microphone is open, the other actions wait. */
  const locked = busy !== null || micActive || props.paused === true
  const refund = form.purpose === 'refund_review'
  const empty = hasNoText(form)
  const heldFields = Object.keys(state.held) as Field[]
  const scopeText: Record<DeskScope, string> = { reservation: l('Buchung', 'Reservation'), unit: l('Apartment', 'Apartment'), building: l('Gebäude', 'Building') }
  const purposeText: Record<DeskPurpose, string> = { service: l('Serviceauftrag', 'Service work'), refund_review: l('Erstattung auf Gastanfrage prüfen', 'Review a guest-requested refund') }

  function valueText<K extends Field>(field: K, value: FormState[K]): string {
    const text = String(value)
    switch (field) {
      case 'team': return t(`team.${value as DeskTeam}`)
      case 'priority': return t(`prio.${value as DeskPriority}`)
      case 'scope': return scopeText[value as DeskScope]
      case 'purpose': return purposeText[value as DeskPurpose]
      case 'needsAccess': return value ? t('common.yes') : t('common.no')
      case 'due': {
        const date = new Date(text)
        return text && !Number.isNaN(date.getTime())
          ? new Intl.DateTimeFormat(german ? 'de-DE' : 'en-GB', { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date)
          : l('ohne Frist', 'no due time')
      }
      default: return text.length > 90 ? text.slice(0, 90) + ' …' : text || l('leer', 'empty')
    }
  }

  /** Marker next to the label and the lines under a field: what changed, and what the draft suggests instead. */
  const changedTag = (field: Field) => state.changed.includes(field) && <span className="tag tag--wait">{l('geändert', 'changed')}</span>
  function notes(field: Field): ReactNode {
    const before = state.changed.includes(field) && state.previous && field !== 'brief' ? state.previous[field] : undefined
    const held = state.held[field]
    return (
      <>
        {before !== undefined && <p className="field-hint">{l('Vorher:', 'Before:')} {valueText(field, before)}</p>}
        {held !== undefined && (
          <p className="field-hint is-wait call-ticket__held">
            <span>{l('Der Entwurf schlägt vor:', 'The draft suggests:')} {valueText(field, held)}</span>
            <button type="button" className="link-button link-button--small" disabled={locked} onClick={() => props.onAcceptHeld(field)}>
              {l('Übernehmen', 'Use it')}
            </button>
          </p>
        )}
      </>
    )
  }
  const inputClass = (field: Field) => (state.changed.includes(field) ? 'input is-changed' : 'input')
  const fieldId = (field: Field) => `${id}-${field}`
  const label = (field: Field, text: string) => (
    <span className="field__label">
      <label htmlFor={fieldId(field)}>{text}</label>
      {changedTag(field)}
    </span>
  )

  const draftLabel = busy === 'draft' ? l('Entwurf entsteht …', 'Drafting…')
    : offer === 'first' ? l('Entwurf aus dem Gespräch', 'Draft from the call')
    : offer === 'refresh' ? l('Entwurf aktualisieren', 'Update the draft') : l('Entwurf neu erstellen', 'Draft again')
  // Without a model the line under the title already says so.
  const stepError = error && error.step !== 'create' && !(offer === 'unavailable' && error.kind === 'model_unavailable') ? errorSentence(error.kind, german) : null
  /** The server's own sentence replaces ours where both would say the same. */
  const noteOnly = !!state.note && (state.outcome === 'empty' || state.outcome === 'unchanged')
  const createError = error?.step === 'create' ? errorSentence(error.kind, german) : null
  const count = (n: number, one: [string, string], many: [string, string]) => (n === 1 ? l(...one) : l(...many).replace('{n}', String(n)))

  function onInstructionKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
    event.preventDefault()
    if (!locked && state.instruction.trim()) props.onRevise()
  }

  if (props.demo) return (
    <section className="panel call-ticket" aria-labelledby={`${id}-heading`}>
      <h2 id={`${id}-heading`} className="panel__title">{l('Ticket aus dem Gespräch', 'Ticket from the call')}</h2>
      <a className="link" href="/staff/tickets?view=cases">{t('case.chooseCurrent')}</a>
    </section>
  )

  return (
    <section ref={sectionRef} className="panel call-ticket" aria-labelledby={`${id}-heading`} tabIndex={props.afterCall ? -1 : undefined}>
      <h2 id={`${id}-heading`} className="panel__title">
        {props.independent ? l('Manueller Auftrag', 'Manual ticket')
          : props.afterCall && props.proposalPhase === 'ready' ? l('Vorschlag für das nächste Ticket', 'Proposed next ticket') : l('Ticket aus dem Gespräch', 'Ticket from the call')}
      </h2>
      {props.afterCall && <p className="call-ticket__intro" role="status">
        {props.proposalPhase === 'loading'
          ? l('Das Gespräch ist beendet. Der Vorschlag wird erstellt …', 'The call has ended. Preparing the proposal …')
          : props.proposalPhase === 'ready' || hasPanelWork(state)
            ? l('Das Gespräch ist beendet. Möchtest du etwas ändern, bevor du das Ticket anlegst?', 'The call has ended. Do you want to change anything before you create the ticket?')
            : l('Das Gespräch ist beendet.', 'The call has ended.')}
      </p>}
      <p className="quiet call-ticket__intro">
        {l('Für diesen Fall. Ein Ticket entsteht erst mit „Ticket anlegen“.', 'For this case. A ticket is only created with "Create ticket".')}
      </p>

      {props.paused && <div className="banner banner--wait" role="status">
        <p>{props.approved ? l('Der Gesprächsauftrag ist bereits angelegt. Deine Eingaben stehen noch im Entwurf.',
          'The primary ticket has been filed. Your entries are still in the draft.') : l('Das Gespräch hat gewechselt. Deine Eingaben stehen weiter im bisherigen Entwurf.',
          'The conversation changed. Your entries are still in the previous draft.')}</p>
        {state.instruction.trim() && <p><strong>{l('Deine Anweisung', 'Your instruction')}</strong> {state.instruction}</p>}
        <button type="button" className="link-button" disabled={busy !== null || micActive} onClick={props.onDiscardStale}>
          {l('Bisherigen Entwurf verwerfen', 'Discard previous draft')}
        </button>
      </div>}
      {props.independent || props.paused ? null : offer === 'loading' ? (
        <p className="quiet">{t('common.loading')}</p>
      ) : offer === 'unavailable' ? (
        <p className="quiet call-ticket__line">
          <span>
            {l('Der Entwurf aus dem Gespräch steht hier nicht zur Verfügung. Du kannst das Ticket von Hand ausfüllen.', 'Drafting from the call is not available here. You can fill in the ticket by hand.')}
          </span>
          {state.capabilitiesFailed && (
            <button type="button" className="link-button link-button--small" onClick={props.onRetryCapabilities}>
              {l('Erneut prüfen', 'Check again')}
            </button>
          )}
        </p>
      ) : (
        <div className="call-ticket__draft">
          {offer === 'refresh' && (
            <p className="field-hint is-wait" role="status">
              {l('Seit dem Entwurf gibt es Neues im Gespräch.', 'The conversation has moved on since the draft.')}
            </p>
          )}
          <button type="button" className={offer === 'current' ? 'link-button' : offer === 'refresh' ? 'btn btn--live' : 'btn btn--secondary'}
            disabled={locked} onClick={props.onDraft}>
            {draftLabel}
          </button>
        </div>
      )}

      {stepError && (
        <p className="field-hint is-urgent" role="alert">
          {stepError}
        </p>
      )}
      {state.outcome && (
        <p className="field-hint call-ticket__line" role="status">
          <span>
            {noteOnly ? '' : state.outcome === 'filled' ? (state.basis === 'instruction'
              ? l('Entwurf aus deinen Worten eingetragen. Prüfe ihn und leg das Ticket an.', 'Draft filled in from your words. Check it and create the ticket.')
              : l('Entwurf aus dem Gespräch eingetragen. Prüfe ihn und leg das Ticket an.', 'Draft filled in from the call. Check it and create the ticket.'))
              : state.outcome === 'changed' ? (state.changed.length
                ? count(state.changed.length, ['Ein Feld geändert.', 'One field changed.'], ['{n} Felder geändert.', '{n} fields changed.'])
                : l('Der Entwurf hat deine Eingaben nicht überschrieben.', 'The draft did not overwrite your entries.'))
              : state.outcome === 'unchanged' ? l('Der Entwurf bleibt, wie er ist.', 'The draft stays as it is.')
              : l('Im Gespräch gibt es noch nichts, woraus ein Entwurf entstehen kann. Sag oder schreib, was ins Ticket soll, oder füll es von Hand aus.',
                'There is nothing in the call yet to build a draft from. Say or type what the ticket should contain, or fill it in by hand.')}
            {state.note && (noteOnly ? state.note : ` ${state.note}`)}
          </span>
          {state.previous && state.changed.length > 0 && (
            <button type="button" className="link-button link-button--small" disabled={locked} onClick={props.onUndo}>
              {l('Änderung zurücknehmen', 'Undo the change')}
            </button>
          )}
          {props.onDiscardSuggestion && <button type="button" className="link-button link-button--small" disabled={locked} onClick={props.onDiscardSuggestion}>
            {l('Vorschlag verwerfen', 'Discard suggestion')}
          </button>}
        </p>
      )}
      {heldFields.length > 0 && (
        <p className="banner banner--wait call-ticket__line" role="status">
          <span>
            {count(heldFields.length, ['Der Entwurf schlägt für ein Feld etwas anderes vor als du. Deine Eingabe bleibt stehen.', 'The draft suggests something else for one field. Your entry stays.'],
              ['Der Entwurf schlägt für {n} Felder etwas anderes vor als du. Deine Eingaben bleiben stehen.', 'The draft suggests something else for {n} fields. Your entries stay.'])}
          </span>
          <span className="call-ticket__choices">
            <button type="button" className="link-button link-button--small" disabled={locked} onClick={() => props.onAcceptHeld()}>
              {l('Alle Vorschläge übernehmen', 'Use all suggestions')}
            </button>
            <button type="button" className="link-button link-button--small" disabled={locked} onClick={props.onKeepMine}>
              {l('Meine Eingaben behalten', 'Keep my entries')}
            </button>
          </span>
        </p>
      )}

      {state.heard.length > 0 && (
        <details className="call-ticket__heard" open>
          <summary>
            {l('Gehört', 'Heard')}{' '}
            <span className="quiet num">{count(state.heard.length, ['1 Satz', '1 sentence'], ['{n} Sätze', '{n} sentences'])}</span>
          </summary>
          <ol>
            {state.heard.map((line, index) => (
              <li key={index} className={`from-${line.speaker}`}>
                <span className={line.speaker === 'staff' ? 'tag tag--neutral' : 'tag tag--quiet'}>{line.speaker === 'staff' ? l('Team', 'Team') : l('Gast', 'Guest')}</span>
                <span>
                  {line.text}
                  {line.at && !Number.isNaN(Date.parse(line.at)) && <time className="num quiet" dateTime={line.at}> {formatTime(line.at, lang)}</time>}
                </span>
              </li>
            ))}
          </ol>
        </details>
      )}

      <form className="call-ticket__form" noValidate onSubmit={(event) => event.preventDefault()} aria-busy={busy !== null}>
        {/* Locked while a request runs: an edit made meanwhile would be lost when the answer arrives. */}
        <fieldset className="call-ticket__fieldset" disabled={busy !== null || props.paused || state.awaitingReceipt}>
        <div className="field">
          {label('title', l('Auftrag', 'Work to do'))}
          <input id={fieldId('title')} className={inputClass('title')} value={form.title} maxLength={TITLE_MAX} autoComplete="off"
            onChange={(event) => props.onEdit('title', event.target.value)} />
          {notes('title')}
        </div>
        <div className="field">
          {label('brief', l('Informationen für das Team', 'Instructions for the team'))}
          <textarea id={fieldId('brief')} className={`${inputClass('brief')} input--area`} rows={4} value={form.brief} maxLength={BRIEF_MAX}
            onChange={(event) => props.onEdit('brief', event.target.value)} />
          {notes('brief')}
        </div>
        <div className="field">
          {label('purpose', l('Vorgang', 'Purpose'))}
          <select id={fieldId('purpose')} className={inputClass('purpose')} value={form.purpose} onChange={(event) => props.onEdit('purpose', event.target.value as DeskPurpose)}>
            <option value="service">{purposeText.service}</option>
            <option value="refund_review">{purposeText.refund_review}</option>
          </select>
          {notes('purpose')}
        </div>
        <div className="field">
          {label('team', l('Team', 'Team'))}
          <select id={fieldId('team')} className={inputClass('team')} value={form.team} onChange={(event) => props.onEdit('team', event.target.value as DeskTeam)}>
            {(refund ? REFUND_REVIEW_TEAMS : DESK_TEAMS).map((team) => <option key={team} value={team}>{t(`team.${team}`)}</option>)}
          </select>
          {notes('team')}
        </div>
        <div className="call-ticket__pair">
          <div className="field">
            {label('priority', l('Priorität', 'Priority'))}
            <select id={fieldId('priority')} className={inputClass('priority')} value={form.priority} onChange={(event) => props.onEdit('priority', event.target.value as DeskPriority)}>
              {DESK_PRIORITIES.map((priority) => <option key={priority} value={priority}>{t(`prio.${priority}`)}</option>)}
            </select>
            {notes('priority')}
          </div>
          <div className="field">
            {label('scope', l('Geltungsbereich', 'Scope'))}
            <select id={fieldId('scope')} className={inputClass('scope')} value={form.scope} onChange={(event) => props.onEdit('scope', event.target.value as DeskScope)}>
              <option value="reservation">{scopeText.reservation}</option>
              {!refund && <option value="unit">{scopeText.unit}</option>}
              {!refund && <option value="building">{scopeText.building}</option>}
            </select>
            {notes('scope')}
          </div>
        </div>
        <div className="field">
          {label('due', l('Fällig bis', 'Due by'))}
          <input id={fieldId('due')} type="datetime-local" className={inputClass('due')} value={form.due} onChange={(event) => props.onEdit('due', event.target.value)} />
          {notes('due')}
        </div>
        {refund ? (
          <p className="quiet call-ticket__intro">
            {l('Der Gast muss die Erstattung in diesem Gespräch ausdrücklich anfragen. Das Ticket beauftragt die Prüfung.', 'The guest must explicitly ask for a refund in this conversation. This ticket requests a review.')}
          </p>
        ) : (
          <div className="field">
            <label className="call-ticket__check">
              <input type="checkbox" checked={form.needsAccess} onChange={(event) => props.onEdit('needsAccess', event.target.checked)} />
              <span>{l('Zutritt zum Apartment erforderlich', 'Apartment access required')}</span>
              {changedTag('needsAccess')}
            </label>
            {notes('needsAccess')}
          </div>
        )}

        {!props.independent && !props.paused && state.capabilities?.draft && (
          <div className="call-ticket__say">
            <label className="field__label" htmlFor={`${id}-say`}>
              {empty ? l('Was soll ins Ticket?', 'What should the ticket say?') : l('Was soll anders sein?', 'What should be different?')}
            </label>
            <textarea ref={sayRef} id={`${id}-say`} className="input input--area" rows={2} value={state.instruction} maxLength={INSTRUCTION_MAX}
              placeholder={empty ? l('Zum Beispiel: Die Haustechnik soll morgen um neun die Heizung prüfen', 'For example: maintenance should check the heating tomorrow at nine')
                : l('Zum Beispiel: dringend, und schon bis morgen 8 Uhr', 'For example: urgent, and already by 8 tomorrow')}
              onChange={(event) => props.onInstruction(event.target.value)} onKeyDown={onInstructionKey} />
            <div className="call-ticket__say-actions">
              {state.capabilities.speech && props.canRecord && (
                <button type="button" className={`btn btn--secondary btn--small call-ticket__mic${mic.phase === 'recording' ? ' is-recording' : ''}`}
                  aria-pressed={mic.phase === 'recording'} disabled={mic.phase === 'opening' || mic.phase === 'sending' || (mic.phase === 'idle' && busy !== null)}
                  onClick={props.onMic}>
                  {mic.phase === 'recording' ? (
                    <>
                      <span className="call-ticket__dot" aria-hidden="true" />
                      <span>{l('Aufnahme läuft', 'Recording')}</span>
                      <span className="num">{clock(mic.seconds)}</span>
                      <span className="call-ticket__stop">{l('Stopp', 'Stop')}</span>
                    </>
                  ) : mic.phase === 'opening' ? l('Mikrofon wird geöffnet …', 'Opening the microphone…')
                    : mic.phase === 'sending' ? l('Aufnahme wird gesendet …', 'Sending the recording…') : (
                    <>
                      <IconMic size={15} />
                      <span>{l('Sprechen', 'Speak')}</span>
                    </>
                  )}
                </button>
              )}
              <button type="button" className="btn btn--secondary btn--small" disabled={locked || !state.instruction.trim()} onClick={props.onRevise}>
                {busy === 'revise' ? (empty ? l('Entwurf entsteht …', 'Drafting…') : l('Wird überarbeitet …', 'Revising…'))
                  : empty ? l('Entwurf erstellen', 'Create the draft') : l('Entwurf überarbeiten', 'Revise the draft')}
              </button>
            </div>
            {state.capabilities.speech && props.canRecord && (mic.phase === 'recording' ? (
              <p className="field-hint call-ticket__line" role="status">
                <span>
                  {l(`Aufnahme läuft. Ein zweiter Klick oder die Esc-Taste beendet und sendet sie. Nach ${MIC_MAX_SECONDS} Sekunden endet sie von selbst.`,
                    `Recording. A second click or the Esc key stops and sends it. It ends by itself after ${MIC_MAX_SECONDS} seconds.`)}
                </span>
                <button type="button" className="link-button link-button--small" onClick={props.onMicDiscard}>
                  {l('Aufnahme verwerfen', 'Discard the recording')}
                </button>
              </p>
            ) : mic.error ? (
              <p className="field-hint is-urgent" role="alert">
                {micErrorSentence(mic.error, german)}
              </p>
            ) : (
              <p className="field-hint">
                {l('Mikrofon: einmal klicken und sprechen, zum Beenden noch einmal klicken.', 'Microphone: click once and speak, click again to finish.')}
              </p>
            ))}
          </div>
        )}

        </fieldset>
        <div className="call-ticket__create">
          {state.awaitingReceipt && <p role="status" className="field-hint is-wait">
            {l('Die Bestätigung steht aus. Prüfe den ursprünglichen Auftrag erneut.', 'Confirmation is pending. Check the original request again.')}
          </p>}
          {createError && (
            <p className="field-hint is-urgent" role="alert">
              {createError}
            </p>
          )}
          {state.notice === 'created' && (
            <p className="field-hint is-done" role="status">
              {l('Ticket angelegt. Es steht jetzt bei den Tickets dieses Falls.', 'Ticket created. It is now listed with this case\'s tickets.')}
            </p>
          )}
          {props.resolved && (
            <p className="quiet call-ticket__intro">
              {l('Der Fall ist abgeschlossen. Hier lässt sich kein neues Ticket mehr anlegen.', 'The case is closed. No new ticket can be created here.')}
            </p>
          )}
          <button type="button" className="btn btn--primary" disabled={locked || props.resolved} onClick={props.onCreate}>
            {busy === 'create' ? l('Ticket wird angelegt …', 'Creating the ticket…') : state.awaitingReceipt ? l('Anlage erneut prüfen', 'Check submission again') : l('Ticket anlegen', 'Create ticket')}
          </button>
        </div>
      </form>
    </section>
  )
}
