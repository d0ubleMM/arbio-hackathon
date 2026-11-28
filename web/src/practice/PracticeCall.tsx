import { useEffect, useRef, useState } from 'react'
import { LiveDeskCoach, type Coaching } from '../voice/LiveDeskCoach'
import { openCallMicrophone, type CallMicrophone } from '../voice/turnCapture'
import { useStaffSession } from '../staff/useStaff'
import { StaffShell } from '../staff/StaffShell'
import './practice.css'

const profiles = {
  S05: {name:'Carlos Medina', initial:'CM', place:'Kanalblick Loft', topic:'The broken washer'},
  S09: {name:'Henrik Lund', initial:'HL', place:'Kanalblick Work and Stay', topic:'Wi-Fi before a client call'},
}
type Scenario = keyof typeof profiles
type View = {guest:string; unit:string; scenario:Scenario; line:string; voiceAvailable:boolean; coach:Coaching;
  progress:{alternative:boolean;updateTime:boolean;bookingChat:boolean};
  records:Record<string,{label:string; value:string}[]>; turns:{speaker:'guest'|'staff';text:string}[]}
type Phase = 'ringing'|'live'|'ended'
const clips = import.meta.glob('./audio/*.mp3',{eager:true,query:'?url',import:'default'}) as Record<string,string>
const clock = (seconds:number) => [Math.floor(seconds/60),seconds%60].map(n=>String(n).padStart(2,'0')).join(':')
const practicePaths = { staff: '/api/staff/practice/', pilot: '/api/pilot/practice/', local: '/api/local-practice/' } as const
type PracticeAccess = { owner: keyof typeof practicePaths; onSignedOut?: () => void }
class PracticeSignInRequired extends Error {}

async function request<T,>(owner: PracticeAccess['owner'], path: string, body: Blob|string, signal: AbortSignal): Promise<T> {
  const response = await fetch(practicePaths[owner] + path, { method: 'POST', signal, body, headers: {
    'content-type': typeof body === 'string' ? 'application/json' : 'audio/wav', 'x-requested-with': 'backoffice',
  } })
  if (response.status === 401) throw new PracticeSignInRequired('Your desk session changed. Retry to reconnect.')
  if (!response.ok) throw Error(
    response.status === 429 ? 'The desk is busy. Try again in a moment.' :
    path === 'speech' ? 'Couldn’t hear a clear reply. Try the mic again or type your answer.' : 'Couldn’t reach the practice desk. Try again.')
  return response.json()
}

const marks = {
  phone:'M5 3l3-1 3 6-3 2a15 15 0 0 0 6 6l2-3 6 3-1 3c-.4 2-2 2.5-4 2C10 19 5 14 3 7c-.4-2 0-3 2-4z',
  hang:'M2 16v-4c5-6 15-6 20 0v4l-5 1-1-4c-2-1-6-1-8 0l-1 4z',
  mic:'M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0zm-4 6v1a7 7 0 0 0 14 0v-1m-7 8v3m-4 0h8',
  muted:'M9 5a3 3 0 0 1 6 0v6M9 9v3a3 3 0 0 0 5 2m-9-3v1a7 7 0 0 0 12 5m2-4v-2m-7 8v3m-4 0h8M2 2l20 20',
  audio:'M3 9h4l5-4v14l-5-4H3zm13-1a6 6 0 0 1 0 8m3-11a10 10 0 0 1 0 14',
  quiet:'M3 9h4l5-4v14l-5-4H3zm13 0 6 6m0-6-6 6',
  send:'M4 12h14m-6-6 6 6-6 6',
  person:'M8 7a4 4 0 1 0 8 0 4 4 0 0 0-8 0zm-4 14v-2c0-6 16-6 16 0v2',
  transcript:'M4 5h16v14H4zm4 5h8m-8 4h5',
}
function Icon({name}:{name:keyof typeof marks}) {
  return <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d={marks[name]}/></svg>
}
export default function MainPractice() {
  const session = useStaffSession(null)
  return session.state.status === 'signed_in' ? <PracticeDesk owner="staff" onSignedOut={session.expired}/> :
    <StaffShell demo={null} session={session.state} onLogin={session.login} onLogout={session.logout} onRetry={session.recheck}>{null}</StaffShell>
}
export function PracticeDesk({ owner, onSignedOut }: PracticeAccess) {
  const [scenario,choose] = useState<Scenario>('S05')
  const [run,restart] = useState(0)
  useEffect(()=>{
    const title=document.title, lang=document.documentElement.lang
    document.title='Practice call · Arbio Service Desk'; document.documentElement.lang='en'
    return ()=>{ document.title=title; document.documentElement.lang=lang }
  },[])
  return <main className="pc-app">

    <Call key={scenario+run} owner={owner} onSignedOut={onSignedOut} scenario={scenario} choose={choose} again={()=>restart(n=>n+1)}/>
  </main>
}

function Call({owner,onSignedOut,scenario,choose,again}:PracticeAccess & {scenario:Scenario;choose:(s:Scenario)=>void;again:()=>void}) {
  const person = profiles[scenario], first = person.name.split(' ')[0]
  const [phase,setPhase]=useState<Phase>('ringing'), [view,setView]=useState<View>(), [draft,setDraft]=useState('')
  const [error,setError]=useState<string | PracticeSignInRequired>(''), [busy,setBusy]=useState(false), [mic,setMic]=useState<'off'|'starting'|'on'>('off')
  const [speaking,setSpeaking]=useState(false), [sound,setSound]=useState(true), [seconds,setSeconds]=useState(0)
  const [loadAttempt,reload]=useState(0), [editing,setEditing]=useState(false)
  const answers=useRef<string[]>([]), started=useRef(0), controller=useRef(new AbortController())
  const player=useRef<HTMLAudioElement>(null), device=useRef<CallMicrophone|null>(null)
  const enabled=useRef(true), job=useRef(false), recording=useRef(0), closed=useRef(false)
  const composer=useRef<HTMLInputElement>(null), history=useRef<HTMLDivElement>(null)
  const complete=view?.line==='accepted', capped=answers.current.length>=24
  const done=complete || capped

  useEffect(()=>{
    const session=new AbortController()
    controller.current=session; closed.current=false
    const confirmedAnswers = answers.current
    void request<View>(owner,'turn',JSON.stringify({scenario,answers:confirmedAnswers}),session.signal)
      .then(result=>{if (!session.signal.aborted && confirmedAnswers === answers.current) setView(result)})
      .catch(e=>{if (!session.signal.aborted) failure(e)})
    return ()=>{closed.current=true; recording.current++;session.abort();void device.current?.stop(false);device.current=null}
  },[owner,scenario,loadAttempt,onSignedOut])
  useEffect(()=>{
    if (phase !== 'live') return
    const timer=window.setInterval(()=>setSeconds(Math.floor((Date.now()-started.current)/1000)),300)
    return ()=>window.clearInterval(timer)
  },[phase])
  useEffect(()=>{
    if (phase!=='live') return
    window.addEventListener('pagehide',end)
    return ()=>window.removeEventListener('pagehide',end)
  },[phase])
  useEffect(()=>{
    const log=history.current
    if (!log) return
    const latest=()=>{log.scrollTop=log.scrollHeight}
    latest()
    const observer=new ResizeObserver(latest)
    observer.observe(log)
    return ()=>observer.disconnect()
  },[view,phase])

  function interrupt() {
    player.current?.pause()
    setSpeaking(false)
  }
  function play(result:View) {
    interrupt()
    const el=player.current
    if (!el || !enabled.current || closed.current) return
    el.src=clips['./audio/'+scenario+'-'+result.line+'.mp3']
    void el.play().catch(e=>{
      if (!closed.current && e.name!=='AbortError') setError('Guest audio paused. Use Replay guest to hear the question.')
    })
  }
  function answer() {
    if (!view) return
    started.current=Date.now(); setPhase('live'); setError(''); play(view)
  }
  function end() {
    closed.current=true; recording.current++;controller.current.abort();interrupt()
    void device.current?.stop(false);device.current=null
    setSeconds(Math.floor((Date.now()-started.current)/1000));setMic('off');setBusy(false);setError('');setPhase('ended')
  }
  async function submit(text:string) {
    const trimmed=text.trim()
    if (!trimmed || closed.current || (done&&!editing)) return
    setError('');interrupt()
    const next=[...(editing?answers.current.slice(0,-1):answers.current),trimmed]
    const result=await request<View>(owner,'turn',JSON.stringify({scenario,answers:next}),controller.current.signal)
    if (closed.current) return
    answers.current=next;setView(result);setDraft('');setEditing(false);play(result)
  }
  function failure(e:unknown) {
    if (closed.current) return
    if (e instanceof PracticeSignInRequired) {
      setError(e)
      onSignedOut?.()
    } else setError(e instanceof Error ? e.message : 'Please try again.')
  }
  async function send() {
    if (job.current || mic!=='off' || !draft.trim()) return
    job.current=true;setBusy(true)
    try {await submit(draft)} catch(e){failure(e)} finally {job.current=false;if (!closed.current) setBusy(false)}
  }
  async function listen() {
    if (mic==='on') {
      await device.current?.stop(true)
      if (device.current) {device.current=null;recording.current++;setMic('off')}
      return
    }
    if (mic!=='off' || job.current || done || closed.current || editing || draft.trim()) return
    const id=++recording.current
    interrupt();setError('');setMic('starting')
    try {
      const capture=await openCallMicrophone(blob=>{
        if (id!==recording.current || closed.current || job.current) return
        recording.current++;job.current=true;setBusy(true);setMic('off')
        const active=device.current;device.current=null;void active?.stop(false)
        void (async()=>{
          try {
            const {text}=await request<{text:string}>(owner,'speech',blob,controller.current.signal)
            if (!closed.current) {setDraft(text);await submit(text)}
          } catch(e){failure(e)} finally {job.current=false;if (!closed.current) setBusy(false)}
        })()
      },()=>{
        if (id!==recording.current || closed.current) return
        recording.current++;void device.current?.stop(false);device.current=null
        setMic('off');setError('Microphone disconnected. Reconnect it or type your reply.')
      })
      if (closed.current || id!==recording.current) {await capture.stop(false);return}
      device.current=capture;setMic('on')
    } catch {if (id===recording.current && !closed.current) {setMic('off');setError('Microphone unavailable. Allow microphone access or type your reply.')}}
  }
  function toggleSpeaker() {
    enabled.current=!enabled.current;setSound(enabled.current)
    if (!enabled.current) interrupt()
    else if (view && mic==='off' && !busy) play(view)
  }
  const status=phase==='ringing'?'Incoming call':phase==='ended'?'Call ended':'In call'
  const guidance=view?.coach
  return <>
    <nav className="pc-nav" aria-label="Arbio Service Desk"><span className="pc-wordmark">arbio</span><span className="pc-separator"/><span>Service Desk</span><span className="pc-nav-end">{phase==='live'?<><i/> In call · {clock(seconds)}</>:<><Icon name="phone"/> Call practice</>}</span></nav>
  <div className="pc-workspace">
    <header className="pc-heading"><div><p className="pc-overline">Guest communication</p><h1>Practice call</h1></div>
      <label className="pc-picker">Scenario<select value={scenario} disabled={phase==='live'} onChange={e=>choose(e.target.value as Scenario)}>
        {Object.entries(profiles).map(([id,p])=><option key={id} value={id}>{p.topic}</option>)}</select></label></header>
    <div className="pc-columns">
      <section className="pc-left" aria-label="Call room">
        <div className={'pc-stage pc-'+phase}>
          <div className="pc-state"><span className="pc-status" role="status"><i/>{status}</span>{phase!=='ringing' && <time aria-label="Call duration">{clock(seconds)}</time>}
            {phase==='live' && <a className="pc-jump" href="#practice-guidance">Live guidance ↓</a>}<span className="pc-participants"><Icon name="person"/>{phase==='live'?'2 participants':'Practice line'}</span></div>
          <div className="pc-caller"><div className={'pc-avatar '+(speaking?'pc-talking':'')} aria-hidden="true">{person.initial}</div>
            <h2>{view?.guest??person.name}</h2><p>{view?.unit??person.place} · Guest</p>
            <span className="pc-turn" aria-live="polite">{phase==='ringing'?'Calling you…':phase==='ended'?'Disconnected':speaking?first+' is speaking':busy?'Processing your reply…':mic==='starting'?'Opening microphone…':mic==='on'?'Your microphone is live':done?'Ready to end the call':'Your turn to answer'}</span>
          </div>
          {phase==='live' && <div className="pc-self"><Icon name={mic==='on'?'mic':'muted'}/> You <span>· Service Desk</span></div>}
          <div className="pc-bar">
            {phase==='ringing'?<button className="pc-answer" disabled={!view} onClick={answer}><Icon name="phone"/>Answer call</button>
            :phase==='ended'?<button className="pc-answer" onClick={again}><Icon name="phone"/>Practice again</button>:<>
              <button onClick={()=>void listen()} aria-pressed={mic==='on'} disabled={!view?.voiceAvailable || busy || mic==='starting' || done || editing || !!draft.trim()}><Icon name={mic==='on'?'mic':'muted'}/>{mic==='on'?'Finish speaking':'Speak'}</button>
              <button onClick={toggleSpeaker} aria-pressed={sound}><Icon name={sound?'audio':'quiet'}/>Sound {sound?'on':'off'}</button>
              <button className="pc-end" onClick={end}><Icon name="hang"/>End call</button></>}
          </div>
        </div>
        {error && <div role="alert" className="pc-error">{typeof error === 'string' ? error : error.message}{' '}
          {(!view || error instanceof PracticeSignInRequired) && <button disabled={busy} onClick={()=>{setError('');reload(n=>n+1)}}>Retry</button>}
        </div>}
        {phase!=='ringing' && view && <section className="pc-transcript"><header><h3><Icon name="transcript"/>Call transcript</h3>
          {phase==='live' && <button disabled={mic!=='off'||busy} onClick={()=>{enabled.current=true;setSound(true);play(view)}}>Replay guest</button>}</header>
          <div className="pc-scroll" role="log" aria-label="Conversation" ref={history}>{view.turns.map((turn,i)=><div key={i} className={'pc-msg '+turn.speaker}>
            <strong>{turn.speaker==='guest'?first:'You'}</strong>
            {phase==='live' && turn.speaker==='staff' && i===view.turns.length-2 &&
              <button className="pc-edit" disabled={busy || mic!=='off' || editing || !!draft.trim()} onClick={()=>{
                interrupt();setEditing(true);setDraft(answers.current.at(-1)??'')
                requestAnimationFrame(()=>composer.current?.focus())
              }}>Edit last reply</button>}<p>{turn.text}</p></div>)}</div>
          {phase==='live' && (!done||editing) && <form className="pc-composer" onSubmit={e=>{e.preventDefault();void send()}}>
            <input ref={composer} aria-label="Your reply" placeholder="Type your reply to the guest…" maxLength={720} value={draft} onChange={e=>setDraft(e.target.value)} disabled={busy||mic!=='off'}/>
            {editing && <button type="button" className="pc-cancel" disabled={busy} onClick={()=>{setEditing(false);setDraft('')}}>Cancel edit</button>}
            <button disabled={!draft.trim()||busy||mic!=='off'} aria-label={editing?'Save corrected reply':'Send reply'}><Icon name="send"/></button></form>}
          {phase==='live' && !view.voiceAvailable && <p className="pc-note">Voice input is unavailable on this desk. Type your reply to continue.</p>}
        </section>}
      </section>
      {phase==='live' && guidance && view ? <div className="pc-guidance" id="practice-guidance"><LiveDeskCoach coach={guidance} german={false} canInsert={!busy&&!done&&!editing&&!draft.trim()&&mic==='off'}
        onInsert={text=>{setDraft(text);composer.current?.focus()}} onLookup={async group=>view.records[group]??[]}/>
        {capped&&!complete&&<p className="pc-note">Practice turn limit reached. End the call to review it.</p>}</div>
        :<aside className="pc-brief"><p className="pc-overline">{phase==='ended'?'After the call':'Before you answer'}</p>
          <h2>{phase==='ended'?'Call review':'You’re on the desk.'}</h2>
          {phase==='ended' && view ? <><p>{complete?'The guest agreed to your follow-up.':'You ended the call before the guest agreed to a follow-up.'}</p>
          <ul>{([['alternative','Offer a workable alternative'],['updateTime','Agree on an update time'],['bookingChat','Confirm the booking chat']] as const).map(([key,label])=>
            <li key={key}><span>{label}</span><strong>{view.progress[key]?'Covered':'Still open'}</strong></li>)}</ul></> :
          <><p>{first} will speak first. Answer out loud or type your reply. Only you can see the live guidance.</p>
            <div className="pc-brief-meta"><span>Source</span><strong>Arbio challenge · {scenario}</strong></div></>}
        </aside>}
    </div>
    <audio ref={player} onPlaying={()=>setSpeaking(true)} onEnded={()=>setSpeaking(false)} onPause={()=>setSpeaking(false)}/>
  </div></>
}

