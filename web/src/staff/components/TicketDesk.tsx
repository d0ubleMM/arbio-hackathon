import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Link } from 'react-router'
import type { QuestionCard, StaffCaseRow, TicketRow } from '@core/contracts'
import { DESK_PRIORITIES, DESK_TEAMS, REFUND_REVIEW_TEAMS } from '../../../../src/core/ticket-desk'
import { staffQuestionText } from '../../app/format'
import { useI18n } from '../../app/i18n'
import { TicketDetails, TicketDrawer, TicketIcon, TicketPriority } from './TicketPresentation'
import { TicketSymbol } from './TicketSymbol'
import { WhatsAppInvite } from './WhatsAppInvite'
import { ContactCallReturn } from '../ContactCallActivity'

type Booking = {id:string;unit:string;checkIn:string;checkOut:string}
export type DeskMode = 'new' | 'guest' | 'archive' | TicketRow
type DeskData = {reservations:Booking[];archive:TicketRow[]}
type DeskTicket = {ticket:TicketRow;refundReview:boolean;linkableCaseIds:string[]}
const base = '/api/staff/ticket-desk'
class DeskError extends Error {
  constructor(readonly status:number) { super('Ticket operation failed') }
}
async function request<T,>(url:string, body?:unknown):Promise<T> {
  const response = await fetch(url,{credentials:'same-origin',cache:'no-store',...(body === undefined ? {} : {
    method:'POST',headers:{'content-type':'application/json','x-requested-with':'backoffice'},body:JSON.stringify(body)})})
  if (!response.ok) throw new DeskError(response.status)
  return response.json() as Promise<T>
}
function Field({name,children}:{name:string;children:ReactNode}) {
  return <label className="desk-field"><span>{name}</span>{children}</label>
}

interface DeskProps {
  mode: DeskMode | null
  select: (value: DeskMode | null) => void
  cases: StaffCaseRow[]
  callQuestions?: QuestionCard[]
  refresh: () => void
  now: Date
  caseHref: (id: string) => string
  readOnly: boolean
  onConfirmedClose: () => void
}

export function TicketDesk(props: DeskProps) {
  const [notice, setNotice] = useState('')
  const {mode, readOnly} = props
  const key = typeof mode === 'object' ? mode?.ticketId : mode
  useEffect(() => {if (key) setNotice('')}, [key])
  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(''), 6500)
    return () => window.clearTimeout(timer)
  }, [notice])
  return <>
    <p className="tw-toast" role="status" aria-atomic="true">{notice}</p>
    {mode && (!readOnly || typeof mode === 'object') && <DeskForm key={key} {...props} mode={mode} onNotice={setNotice}/>}
  </>
}

function DeskForm({mode,select,cases,callQuestions,refresh,now,caseHref,readOnly,onNotice,onConfirmedClose}: DeskProps & {mode: DeskMode; onNotice: (message: string) => void}) {
  const {t,lang} = useI18n()
  const l = (de:string,en:string) => lang === 'de' ? de : en
  const [data,setData] = useState<DeskData>()
  const [load,setLoad] = useState(0)
  const [error,setError] = useState('')
  const [busy,setBusy] = useState(false)
  const [editOpen, setEditOpen] = useState(false)
  const [guestLink,setGuestLink] = useState('')
  const [operation,setOperation] = useState('note')
  const [requestId,setRequestId] = useState(() => crypto.randomUUID())
  const [purpose,setPurpose] = useState('service')
  const [selectedCase,setSelectedCase] = useState('')
  const [record,setRecord] = useState<DeskTicket>()
  const [conflict,setConflict] = useState(false)
  const [latest,setLatest] = useState<DeskTicket>()
  const modeKey = typeof mode === 'object' ? mode.ticketId : mode
  const liveRevision = typeof mode === 'object' ? mode.revision : undefined
  // Keep an active form pinned to the revision the person is reviewing. A newer snapshot can
  // update the detail above it, while the server still checks the original revision on save.
  const readRevision = editOpen ? undefined : liveRevision
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {mounted.current = false}
  }, [])
  useEffect(() => {
    if (mode === 'new' || readOnly || (editOpen && record)) return
    let current = true
    const failed = () => {if (current) setError(l('Laden fehlgeschlagen.','Could not load the desk.'))}
    if (typeof mode === 'object') {
      void request<DeskTicket>(base+'/'+encodeURIComponent(mode.ticketId)).then(v => {
        if (!current) return
        if (v.ticket.ticketId !== mode.ticketId || (v.ticket.revision ?? 0) < (readRevision ?? 0)) {failed();return}
        setRecord(v);setError('')
      }).catch(failed)
    } else {
      setData(undefined)
      void request<DeskData>(base).then(v => {if (current) setData(v)}).catch(failed)
    }
    return () => {current = false}
  },[modeKey,load,readOnly,readRevision,editOpen])
  const refund = purpose === 'refund_review' || record?.refundReview
  const teamOptions = (refund ? REFUND_REVIEW_TEAMS : DESK_TEAMS).map(id => <option key={id} value={id}>{t(`team.${id}`)}</option>)
  const priorityOptions = DESK_PRIORITIES.map(id => <option key={id} value={id}>{t(`prio.${id}`)}</option>)
  const editing = !!mode && typeof mode === 'object'
  const ticket = editing && record?.ticket.ticketId === mode.ticketId ? record.ticket : null
  const currentRecord = ticket && (ticket.revision ?? 0) >= (liveRevision ?? 0)
  const open = ticket && ticket.status !== 'closed'
  const choices:[string,string][] = ticket?.status === 'closed' ? [['reopen',l('Wieder öffnen','Reopen')]] : [
    ['note',l('Interne Notiz','Add internal note')],...(ticket?.status === 'open' || ticket?.status === 'declined' ? [
    ['working',l('In Bearbeitung','Start work')],['blocked',l('Wartet auf Rückmeldung','Mark waiting')],['transfer',l('Team wechseln','Transfer team')]] as [string,string][] : []),
    ['priority',l('Priorität ändern','Change priority')],['deadline',l('Frist ändern','Change deadline')],...(record?.linkableCaseIds.length ? [['link',l('Fall verknüpfen','Link another case')]] as [string,string][] : []),['close',l('Ticket schließen','Close ticket')]]
  const kind = ticket?.status === 'closed' ? 'reopen' : operation
  async function submit(e:FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (busy || conflict || (editing && !ticket)) return
    const f = new FormData(e.currentTarget)
    const str = (key:string) => String(f.get(key) ?? '')
    const due = str('due') ? new Date(str('due')).toISOString() : null
    setBusy(true);setError('')
    try {
      if (mode === 'guest') {
        const result = await request<{url:string}>(base+'/guest-link',{reservationId:str('reservation')})
        setGuestLink(result.url)
      } else if (mode === 'new') {
        await request(base,{requestId,source:{kind:'manual'},caseId:str('caseId'),title:str('title'),brief:str('brief'),team:str('team'),priority:str('priority'),
          scope:str('scope'),purpose,needsAccess:f.has('access'),...(due ? {dueBy:due} : {})})
        if (mounted.current) select(null)
        refresh();onNotice(l('Ticket angelegt.','Ticket created.'))
      } else if (ticket) {
        const action = {kind,...(kind === 'transfer' ? {team:str('team')} : kind === 'priority' ? {priority:str('priority')} :
          kind === 'deadline' ? {dueBy:due} : kind === 'link' ? {caseId:str('caseId')} : {})}
        await request(base+'/'+encodeURIComponent(ticket.ticketId)+'/actions',{requestId,revision:ticket.revision ?? 0,note:str('note'),action})
        if (kind === 'close') onConfirmedClose()
        if (mounted.current) select(null)
        refresh();onNotice(l('Änderung gespeichert.','Change saved.'))
      }
    } catch (e) {
      if (!mounted.current) {
        refresh()
        onNotice(l('Speichern wurde nicht bestätigt. Bitte prüfe den aktuellen Ticketstand.', 'Saving was not confirmed. Check the current ticket status.'))
        return
      }
      const status = e instanceof DeskError ? e.status : 0
      if (ticket && status === 409) {
        setConflict(true)
        try {
          setLatest(await request<DeskTicket>(base+'/'+encodeURIComponent(ticket.ticketId)))
        } catch {setLatest(undefined)}
      }
      setError(status === 409 ? l('Diese Änderung passt nicht mehr zum Fall. Bitte prüfe den aktuellen Stand.','This change conflicts with the current case. Check the latest status.') :
        status === 401 || status === 403 ? l('Bitte melde dich erneut an.','Please sign in again.') : l('Speichern fehlgeschlagen. Du kannst es erneut versuchen.','Could not save. You can retry.'))
      refresh()
    } finally {setBusy(false)}
  }
  const shown = typeof mode === 'object' ? (ticket && (ticket.revision ?? 0) > (liveRevision ?? 0) ? ticket : mode) : undefined
  const title = mode === 'new' ? l('Ticket anlegen','New ticket') : mode === 'guest' ? l('Gast einladen','Invite a guest')
    : mode === 'archive' ? l('Geschlossene Tickets','Closed tickets') : shown?.title ?? mode.title
  return <TicketDrawer title={title} label={shown ? l('Ticketdetails','Ticket details') : undefined} busy={busy} allowVoice={Boolean(shown && !readOnly)} onDismiss={() => select(null)}>
      {!readOnly && <ContactCallReturn />}
      {shown && !readOnly && callQuestions?.filter(q => q.ticketId === shown.ticketId).map(q =>
        <Link key={q.questionId} className="btn btn--secondary" to={'/staff?question=' + encodeURIComponent(q.questionId)}>{staffQuestionText(q, lang)}</Link>)}
      {shown && <TicketDetails ticket={shown} cases={cases} now={now} caseHref={caseHref}/>}
      {editing && !readOnly && !editOpen && <button type="button" className="tw-primary tw-edit-trigger" disabled={!currentRecord} onClick={() => setEditOpen(true)}>{l('Ticket bearbeiten','Manage ticket')}<TicketIcon name="arrow" size={15}/></button>}
      {error && <p className="banner banner--wait" role="alert">{error} {conflict ? <button className="link-button" type="button" onClick={()=>{
        setConflict(false);setError('');setOperation('note');setSelectedCase('');setRequestId(crypto.randomUUID())
        if(latest) setRecord(latest)
        else {setRecord(undefined);setLoad(n=>n+1)}
        setLatest(undefined)
      }}>{l('Aktuellen Stand öffnen','Review latest ticket')}</button> : (mode === 'guest' || mode === 'archive' || (editing && !currentRecord && (!editOpen || !ticket))) && <button className="link-button" onClick={()=>{setError('');setLoad(n=>n+1)}}>{t('common.retry')}</button>}</p>}
      {mode === 'archive' ? data ? data.archive.length ? <ul className="tw-archive">{data.archive.map(row=><li key={row.ticketId}>
        <button type="button" onClick={() => select(row)}><TicketSymbol ticket={row} size="xs" /><span className="tw-archive-text"><strong>{row.title}</strong><small>{row.scopeLabel}</small></span><TicketPriority priority={row.priority}/><TicketIcon name="chevron" size={14}/></button>
      </li>)}</ul> : <p className="quiet">{l('Noch keine geschlossenen Tickets.','No closed tickets yet.')}</p> : !error && <p>{t('common.loading')}</p> :
      editing && (readOnly || !editOpen) ? null : editing && !ticket ? !error && <p>{t('common.loading')}</p> :
      <form className="tw-desk-form" key={ticket?.revision ?? modeKey} onSubmit={submit} onChange={()=>{setRequestId(crypto.randomUUID());setGuestLink('')}}>
        {ticket && <h3>{l('Ticket bearbeiten','Manage ticket')}</h3>}
        {mode === 'new' && <>
          {cases.length === 0 ? <p>{l('Sobald ein Gast einen Fall öffnet, kannst du hier ein Ticket anlegen.','Once a guest opens a case, you can create a ticket here.')}</p> :
          <Field name={l('Fall','Case')}><select className="input" name="caseId" required defaultValue=""><option value="" disabled>{l('Fall auswählen','Select a case')}</option>
            {cases.map(c=><option key={c.caseId} value={c.caseId}>{c.unitLabel} · {c.headline}</option>)}</select></Field>}
          <Field name={l('Auftrag','Work to do')}><input className="input" name="title" required minLength={3} maxLength={160}/></Field>
          <Field name={l('Informationen für das Team','Instructions for the team')}><textarea className="input" name="brief" required maxLength={900}/></Field>
          <Field name={l('Vorgang','Purpose')}><select className="input" value={purpose} onChange={e=>setPurpose(e.target.value)}><option value="service">{l('Serviceauftrag','Service work')}</option><option value="refund_review">{l('Erstattung auf Gastanfrage prüfen','Review a guest-requested refund')}</option></select></Field>
          <div className="desk-grid"><Field name={l('Team','Team')}><select className="input" name="team" key={purpose} defaultValue={refund ? 'guest_experience' : 'local_ops'}>{teamOptions}</select></Field>
          <Field name={l('Priorität','Priority')}><select className="input" name="priority" defaultValue="normal">{priorityOptions}</select></Field>
          <Field name={l('Geltungsbereich','Scope')}><select className="input" name="scope" key={purpose} defaultValue="reservation"><option value="reservation">{l('Buchung','Reservation')}</option>{!refund && <><option value="unit">{l('Apartment','Apartment')}</option><option value="building">{l('Gebäude','Building')}</option></>}</select></Field>
          <Field name={l('Fällig bis','Due by')}><input className="input" type="datetime-local" name="due"/></Field></div>
          {refund ? <p className="quiet">{l('Der Gast muss die Erstattung in diesem Gespräch ausdrücklich anfragen. Das Ticket beauftragt die Prüfung.','The guest must explicitly ask for a refund in this conversation. This ticket requests a review.')}</p> :
            <label><input type="checkbox" name="access"/> {l('Zutritt zum Apartment erforderlich','Apartment access required')}</label>}
        </>}
        {mode === 'guest' && (data ? <Field name={l('Buchung','Reservation')}><select className="input" name="reservation" required defaultValue=""><option value="" disabled>{l('Buchung auswählen','Select a reservation')}</option>
          {data.reservations.map(r=><option key={r.id} value={r.id}>{r.unit} · {r.checkIn.slice(0,10)} – {r.checkOut.slice(0,10)} · {r.id}</option>)}</select></Field> : !error && <p>{t('common.loading')}</p>)}
        {ticket && <>
          <Field name={l('Aktion','Action')}><select className="input" autoFocus value={kind} onChange={e=>setOperation(e.target.value)}>{choices.map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></Field>
          {kind === 'transfer' && <Field name={l('Zuständiges Team','Receiving team')}><select className="input" name="team" required defaultValue=""><option value="" disabled>{l('Team auswählen','Select a team')}</option>{teamOptions.filter(el=>el.key !== ticket.team)}</select></Field>}
          {kind === 'priority' && <Field name={l('Priorität','Priority')}><select className="input" name="priority" defaultValue={ticket.priority}>{priorityOptions}</select></Field>}
          {kind === 'deadline' && <Field name={l('Neue Frist (leer zum Entfernen)','New deadline (leave blank to clear)')}><input type="datetime-local" className="input" name="due"/></Field>}
          {kind === 'link' && <Field name={l('Zugehöriger Fall','Related case')}><select className="input" name="caseId" required value={selectedCase} onChange={e=>setSelectedCase(e.target.value)}>
            <option value="">{l('Fall auswählen','Select a case')}</option>{cases.filter(c=>record?.linkableCaseIds.includes(c.caseId)).map(c=><option key={c.caseId} value={c.caseId}>{c.unitLabel} · {c.headline}</option>)}</select></Field>}
          <Field name={l('Interne Notiz','Internal note')}><textarea className="input" name="note" required maxLength={900}/></Field>
        </>}
        <div><button type="submit" className="btn btn--primary" disabled={busy || conflict || (mode === 'guest' && !data?.reservations.length) || (mode === 'new' && !cases.length)}>
          {busy ? l('Speichert …','Saving…') : mode === 'guest' ? l('Link erstellen','Get guest link') : mode === 'new' ? l('Ticket erstellen','Create ticket') : open && kind === 'close' ? l('Ticket schließen','Close ticket') : l('Speichern','Save changes')}</button></div>
        {guestLink && <Field name={l('Privater Link für diese Buchung','Private link for this reservation')}><input className="input" value={guestLink} readOnly onFocus={e=>e.target.select()}/><a href={guestLink} target="_blank" rel="noreferrer" className="link">{l('Gästeansicht öffnen','Open guest view')} ↗</a></Field>}
      </form>}
    {mode === 'guest' && <div className="tw-whatsapp"><WhatsAppInvite/></div>}
  </TicketDrawer>
}
