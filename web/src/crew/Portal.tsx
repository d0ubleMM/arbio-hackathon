import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { ArrivalForm, type Arrival } from './Arrival'
import { Link, useLocation, useNavigate, useParams } from 'react-router'
import { StaffPage } from '../staff/StaffPage'
import { enableCrewPush, disableCrewPush, getCrewPushState, type CrewPushState } from './push-client'
import { RepairInbox, crewJobStates, type RepairListing } from './RepairInbox'
import { CrewReportForm } from './CrewReportForm'
import { TechnicianView } from '../pilot/Technician'
import './crew.css'

type Role = 'maintenance' | 'cleaning'
type Job = {arrival?:Arrival; id:string; title:string; unit:string; street:string; priority:string; status:string; details:string[]; access:string; allowVideo?:boolean; requireCompletionVideo?:boolean; asOf:string; accessWindow?:{from:string;to:string}; window?:{from:string;to:string}; dueBy?:string}
type Notice = {id:string;at:string;text:string;availability?:'open'|'replied'|'closed'}
type Desk = {name:string;role:Role;crewId?:string;jobs:Job[];notices?:Notice[];pushKey:string}
const roles:Record<Role,string>={maintenance:'Haustechnik',cleaning:'Reinigung'}
const access:Record<string,string>={guest_present:'Gast ist vor Ort',entry_consented:'Kein bestätigtes Zutrittszeitfenster hinterlegt',unknown:'Zutritt noch zu klären'}
const date=(s:string)=>new Intl.DateTimeFormat('de-DE',{dateStyle:'short',timeStyle:'short'}).format(new Date(s))
async function request<T>(path:string, data?:unknown,staff=false,signal?:AbortSignal):Promise<T> {
  const response=await fetch(path,{method:data===undefined?'GET':'POST',cache:'no-store',signal,redirect:'error',
    headers:{'Content-Type':'application/json','X-Requested-With':staff?'backoffice':'crew'},body:data===undefined?undefined:JSON.stringify(data)})
  if(!response.ok) throw Object.assign(new Error(response.status===409?'Dieser Auftrag hat sich geändert. Bitte prüfe den aktuellen Stand.':response.status===429?'Zu viele Versuche. Bitte warte einen Moment.':'Die Anfrage konnte nicht abgeschlossen werden.'),{status:response.status})
  return response.json()
}
export function RoleHome(){
  return <main className="crew"><header><span className="wordmark">arbio</span></header><h1>Arbeitsbereich wählen</h1><nav className="crew-choices">{[['Haustechnik','Reparaturen und Vor-Ort-Termine','/crew/maintenance'],['Reinigung','Reinigungsaufträge und Rückmeldungen','/crew/cleaning'],['Backoffice','Gästekommunikation und Einsatzplanung','/staff']].map(([label,detail,path])=><Link to={path} key={path}><strong>{label}</strong><span>{detail}</span><b aria-hidden="true">→</b></Link>)}</nav><footer><Link to="/practice">Trainingsanruf starten</Link></footer></main>
}
function JobCard({job,refresh}:{job:Job;refresh:()=>Promise<void>}){
  const [busy,setBusy]=useState(false),[error,setError]=useState('')
  const [form,setForm]=useState<'schedule'|'report'|null>(null)
  const expiredPreviewRequest = useRef('')
  async function act(action:object, video?:Blob, requestId:string=crypto.randomUUID(), previewId?:string){
    if(busy)return
    setBusy(true);setError('')
    try {
      const path='/api/crew/jobs/'+encodeURIComponent(job.id)+'/actions', body={requestId,action}
      async function sendVideo(file: Blob) {
        const data=new FormData();data.set('action',JSON.stringify(body));data.set('video',file)
        const result=await fetch(path,{method:'POST',redirect:'error',headers:{'x-requested-with':'crew'},body:data})
        if (result.status === 429) throw Error('Die Verarbeitung ist gerade ausgelastet. Versuche das Speichern in einem Moment erneut.')
        if (result.status === 408) throw Error('Die Verarbeitung hat zu lange gedauert. Wähle einen kürzeren Videoausschnitt.')
        if (!result.ok) throw Error('Der Bericht mit Video konnte nicht gespeichert werden. Prüfe Auftrag und Dateiformat.')
      }
      if (video && previewId && expiredPreviewRequest.current !== requestId) {
        try { await request(path,{...body,previewId}) }
        catch (e) {
          if ((e as {status?:number}).status !== 410) throw e
          // A lost multipart response must replay that same request shape and key.
          expiredPreviewRequest.current = requestId
          await sendVideo(video)
        }
      } else if (video) await sendVideo(video)
      else await request(path,body)
      setForm(null);await refresh()
    }
    catch(e){setError((e as Error).message);await refresh()}finally{setBusy(false)}
  }
  function submit(e:FormEvent<HTMLFormElement>){
    e.preventDefault();const values=new FormData(e.currentTarget)
    const from=new Date(String(values.get('from'))),to=new Date(String(values.get('to')))
    if(!Number.isFinite(+from)||!Number.isFinite(+to)||to<=from){setError('Das Ende muss nach dem Beginn liegen.');return}
    void act({kind:'schedule',window:{from:from.toISOString(),to:to.toISOString()}})
  }
  const consent = job.accessWindow
  const reconfirm = job.access === 'entry_consented' && (!consent || consent.to <= job.asOf ||
    (job.window && (job.window.from < consent.from || job.window.to > consent.to)))
  const offered=['dispatched','dispatching'].includes(job.status)
  return <article className="crew-job"><div className="crew-meta"><strong>{crewJobStates[job.status]}</strong>{['emergency','high'].includes(job.priority)&&<span>Dringend</span>}</div><h2>{job.unit}</h2><p>{job.street}</p><h3>{job.title}</h3>{job.details.length>0&&<ul>{job.details.map((line,i)=><li key={i}>{line}</li>)}</ul>}<p>{job.access==='entry_consented' && consent ? 'Vom Gast freigegeben · '+date(consent.from)+' bis '+date(consent.to) : access[job.access]??'Zutritt mit dem Team abstimmen'}</p>{reconfirm&&<p><strong>Vor Betreten eine neue Zutrittsfreigabe einholen.</strong></p>}{job.window?<p>Termin · {date(job.window.from)} bis {date(job.window.to)}</p>:job.dueBy&&<p>Fällig · {date(job.dueBy)}</p>}
  {job.arrival && <ArrivalForm arrival={job.arrival} offered={offered} save={async body=>{
    try {await request('/api/crew/jobs/'+encodeURIComponent(job.id)+'/arrival',body)} finally {await refresh()}
  }}/>}
  {offered?<div className="crew-actions">{!job.arrival&&<button disabled={busy} onClick={()=>void act({kind:'accept'})}>Annehmen</button>}<button disabled={busy} onClick={()=>void act({kind:'decline'})}>Ablehnen</button></div>:!form&&job.status!=='done_unconfirmed'&&<div className="crew-actions"><button onClick={()=>setForm('report')}>Bericht schreiben</button><button onClick={()=>setForm('schedule')}>Termin eintragen</button></div>}
  {form==='schedule'&&<form className="crew-form" onSubmit={submit}><label>Beginn<input name="from" type="datetime-local" required/></label><label>Ende<input name="to" type="datetime-local" required/></label><div className="crew-actions"><button disabled={busy}>Speichern</button><button type="button" onClick={()=>setForm(null)}>Abbrechen</button></div></form>}
  {form==='report'&&!offered&&job.status!=='done_unconfirmed'&&<CrewReportForm key={job.id+'/'+String(job.allowVideo)} jobId={job.id} allowVideo={!!job.allowVideo} requireCompletionVideo={!!job.requireCompletionVideo} busy={busy} save={act} cancel={()=>setForm(null)}/>}
  {error&&<p role="alert">{error}</p>}</article>
}
const german = (de: string) => de
const crewIdentity = (desk: Desk) => desk.role + '/' + (desk.crewId ?? desk.name)
type SelectedRepair = { id: string; token: string; signal: AbortSignal; entry: string }

function CrewWorkspace({desk, refresh}: {desk: Desk; refresh: () => Promise<void>}) {
  const [listing,setListing] = useState<RepairListing>()
  const [error,setError] = useState('')
  const [opening,setOpening] = useState('')
  const [selection,setSelection] = useState<SelectedRepair>()
  const active = useRef<{ id: string; controller: AbortController } | undefined>(undefined)
  const location = useLocation(), navigate = useNavigate()
  const identity = crewIdentity(desk)

  const clearRepair = useCallback(() => {
    active.current?.controller.abort()
    active.current = undefined
    setSelection(undefined)
    setOpening('')
    setError('')
  }, [])
  const unavailable = useCallback(() => {
    clearRepair()
    setError('Dieser Auftrag ist aktuell nicht verfügbar.')
  }, [clearRepair])

  useEffect(() => {
    const controller = new AbortController()
    let pending = false
    async function load() {
      if (pending || controller.signal.aborted) return
      pending = true
      const selectionAtStart = active.current
      try {
        const data = await request<RepairListing>('/api/crew/repairs',undefined,false,controller.signal)
        if (controller.signal.aborted || selectionAtStart !== active.current) return
        setListing(data)
        if (active.current && data.available && !data.jobs.some(job => job.id === active.current?.id)) {
          unavailable()
        }
      } catch (error) {
        if (controller.signal.aborted) return
        if ([401,403].includes((error as {status?:number}).status ?? 0)) {
          clearRepair()
          setListing({available:false,jobs:[]})
          void refresh()
        } else if (selectionAtStart === active.current) {
          setListing({available:false,jobs:[]})
        }
      } finally { pending = false }
    }
    void load()
    const onFocus = () => { if (!document.hidden) void load() }
    document.addEventListener('visibilitychange', onFocus)
    window.addEventListener('focus', onFocus)
    window.addEventListener('popstate', clearRepair)
    const interval = window.setInterval(onFocus,30_000)
    return () => {
      controller.abort()
      active.current?.controller.abort()
      document.removeEventListener('visibilitychange', onFocus)
      window.removeEventListener('focus', onFocus)
      window.removeEventListener('popstate', clearRepair)
      clearInterval(interval)
    }
  }, [identity, clearRepair, unavailable, refresh])

  async function openRepair(id: string) {
    if (active.current || !listing?.jobs.some(job => job.id === id)) return
    const controller = new AbortController(), {signal} = controller
    active.current = {id, controller}
    setOpening(id)
    setError('')
    try {
      const {path} = await request<{path:string}>('/api/crew/repairs/'+encodeURIComponent(id)+'/open',{},false,signal)
      const token = /^\/t\/([A-Za-z0-9_-]+)$/.exec(path)?.[1]
      if (!token) throw new Error()
      // Another tab may have switched accounts while the repair service opened the job.
      const current = await request<Desk>('/api/crew/jobs',undefined,false,signal)
      if (signal.aborted) return
      if (crewIdentity(current) !== identity) { clearRepair(); await refresh(); return }
      const entry = crypto.randomUUID()
      setSelection({ id, token, signal, entry })
      // Browser history contains only an opaque UI marker. The job grant stays in React memory.
      void navigate(location.pathname + location.search, { state:{crewDetail:entry}, replace:!!location.state?.crewDetail })
    } catch (error) {
      if (!signal.aborted) {
        clearRepair()
        const status = (error as {status?:number}).status
        setError(status === 404 || status === 409 ? 'Die Zuweisung hat sich geändert. Bitte prüfe deine Aufträge.'
          : 'Der Auftrag konnte gerade nicht geöffnet werden. Bitte versuche es erneut.')
        void refresh()
      }
    } finally { if (!signal.aborted) setOpening('') }
  }

  if (selection && selection.entry === location.state?.crewDetail) return <>
    <button type="button" className="crew-link crew-back" onClick={() => { clearRepair(); void navigate(-1) }}>Zur Auftragsliste</button>
    {listing?.available === false && <p role="status">Die Zuweisung wird erneut geprüft. Deine Eingaben bleiben bis dahin hier erhalten.</p>}
    <TechnicianView onUnavailable={unavailable} suspended={listing?.available === false} key={selection.entry} embedded token={selection.token} signal={selection.signal} language="de" t={german} />
  </>

  return <>
    {desk.jobs.map(job => <JobCard key={job.id} job={job} refresh={refresh}/>)}
    <RepairInbox listing={listing} hasOtherJobs={desk.jobs.length>0} onOpen={openRepair} opening={opening} />
    {error && <p role="alert">{error}</p>}
    {!!desk.notices?.length && <section><h2>Mitteilungen</h2>{desk.notices.map(note => <CrewNotice key={note.id} note={note} refresh={refresh}/>)}</section>}
  </>
}
function CrewNotice({note,refresh}:{note:Notice;refresh:()=>Promise<void>}){
  const [editing,setEditing]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState('')
  async function reply(event:FormEvent<HTMLFormElement>){
    event.preventDefault()
    if(busy)return
    const text=String(new FormData(event.currentTarget).get('reply')??'').trim()
    if(!text){setError('Bitte trage einen Termin und die Kosten ein.');return}
    setBusy(true);setError('')
    try{await request('/api/crew/notices/'+encodeURIComponent(note.id)+'/reply',{text});setEditing(false);await refresh()}
    catch(e){setError((e as Error).message);await refresh()}finally{setBusy(false)}
  }
  return <article className="crew-job">
    <time dateTime={note.at}>{date(note.at)}</time>{note.availability&&<h3>Terminanfrage</h3>}<p>{note.text}</p>
    {note.availability==='open'&&(editing?<form className="crew-form" onSubmit={reply}>
      <label>Termine und Kosten<textarea name="reply" maxLength={700} required/></label>
      <div className="crew-actions"><button disabled={busy}>Antwort senden</button><button type="button" disabled={busy} onClick={()=>setEditing(false)}>Abbrechen</button></div>
    </form>:<button onClick={()=>setEditing(true)}>Termin und Preis nennen</button>)}
    {note.availability==='replied'&&<p role="status">Antwort übermittelt.</p>}
    {note.availability==='closed'&&<p>Anfrage beendet.</p>}
    {error&&<p role="alert">{error}</p>}
  </article>
}
function CrewPushButton({publicKey}:{publicKey:string}){
  const [state,setState]=useState<CrewPushState|null>(null),[busy,setBusy]=useState(false),[message,setMessage]=useState('')
  useEffect(()=>{
    let current = true
    void getCrewPushState().then(value=>{if(current)setState(value)}).catch(()=>{if(current)setState('off')})
    return ()=>{current=false}
  },[publicKey])
  if(state===null || state==='unsupported')return null
  async function toggle(){
    setBusy(true)
    try {
      const value=state==='on' ? await disableCrewPush() : await enableCrewPush(publicKey)
      setState(value)
      setMessage(value==='on' ? 'Mitteilungen sind aktiviert.' : value==='blocked' ? 'Mitteilungen sind in den Browser-Einstellungen blockiert.' : 'Mitteilungen sind ausgeschaltet.')
    }catch{setMessage('Die Einstellung konnte nicht gespeichert werden. Bitte versuche es erneut.')}
    finally{setBusy(false)}
  }
  return <div><button className="crew-link" disabled={busy} onClick={()=>void toggle()}>{state==='on'?'Mitteilungen ausschalten':'Mitteilungen aktivieren'}</button>{message&&<p role="status">{message}</p>}</div>
}
export function CrewPortal(){
  const {role}=useParams()
  const [desk,setDesk]=useState<Desk|null>(null),[loaded,setLoaded]=useState(false),[error,setError]=useState('')
  const currentRequest=useRef(0)
  const refresh = useCallback(async () => {
    const revision=++currentRequest.current
    try{
      const updated=await request<Desk>('/api/crew/jobs')
      if(revision===currentRequest.current)setDesk(updated.role===role?updated:null)
    }catch(e){
      if(revision===currentRequest.current){
        if([401,403].includes((e as {status?:number}).status??0))setDesk(null)
        else setError((e as Error).message)
      }
    }finally{if(revision===currentRequest.current)setLoaded(true)}
  },[role])
  useEffect(()=>{
    void refresh()
    const onFocus = () => { if (!document.hidden) void refresh() }
    window.addEventListener('focus',onFocus)
    document.addEventListener('visibilitychange',onFocus)
    const timer=window.setInterval(onFocus,5000)
    return ()=>{currentRequest.current++;clearInterval(timer);window.removeEventListener('focus',onFocus);document.removeEventListener('visibilitychange',onFocus)}
  },[refresh])
  if(role!=='maintenance'&&role!=='cleaning')return <RoleHome/>
  async function login(e:FormEvent<HTMLFormElement>){e.preventDefault();setError('');const form=new FormData(e.currentTarget);try{await request('/api/crew/login',{role,code:form.get('code')});await refresh()}catch{setError('Anmeldung fehlgeschlagen. Prüfe den Bereich und deinen persönlichen Einladungscode.')}}
  return <main className="crew"><header><Link className="wordmark" to="/">arbio</Link>{desk&&<button className="crew-link" onClick={async()=>{try{await request('/api/crew/logout',{});currentRequest.current++;setDesk(null);setError('')}catch(e){setError((e as Error).message)}}}>Abmelden</button>}</header>
  <h1>{desk?'Meine Aufträge':roles[role]}</h1>{!loaded?<p>Lädt …</p>:!desk?<form className="crew-form" onSubmit={login}><label>Persönlicher Einladungscode<input name="code" autoComplete="one-time-code" required/></label><p>Den Code erhältst du vom Arbio-Backoffice.</p><button>Anmelden</button></form>:<><div className="crew-meta"><span>{desk.name} · {roles[role]}</span><CrewPushButton key={desk.name+desk.role} publicKey={desk.pushKey}/></div><CrewWorkspace key={crewIdentity(desk)} desk={desk} refresh={refresh}/></>}{error&&<p role="alert">{error}</p>}</main>
}
function Invitations(){
  const selection = useRef(0)
  const [team,setTeam]=useState<{id:string;name:string;role:Role}[]>([]),[invitation,setInvitation]=useState(''),[error,setError]=useState('')
  useEffect(()=>{void request<typeof team>('/api/staff/crew',undefined,true).then(setTeam).catch(e=>setError(e.message))},[])
  async function create(e:FormEvent<HTMLFormElement>){e.preventDefault();setInvitation('');const id=String(new FormData(e.currentTarget).get('partner'));const revision=++selection.current;try{const r=await request<{code:string;role:Role}>('/api/staff/crew/'+encodeURIComponent(id)+'/invite',{},true);if(revision===selection.current)setInvitation(r.code)}catch(e){setError((e as Error).message)}}
  return <main className="crew"><h1>Partnerzugang</h1><form className="crew-form" onSubmit={create}><label>Person oder Betrieb<select required name="partner" defaultValue="" onChange={()=>{selection.current++;setInvitation('')}}><option value="" disabled>Bitte wählen</option>{team.map(p=><option key={p.id} value={p.id}>{p.name} · {roles[p.role]}</option>)}</select></label><button>Einladungscode erstellen</button></form>{invitation&&<section className="crew-job"><h2>Persönlicher Einladungscode</h2><code>{invitation}</code><p>15 Minuten gültig. Der Code lässt sich einmal einlösen.</p></section>}{error&&<p role="alert">{error}</p>}</main>
}
export function CrewInvites(){return <StaffPage demo={null}>{signedIn=>signedIn?<Invitations/>:null}</StaffPage>}
