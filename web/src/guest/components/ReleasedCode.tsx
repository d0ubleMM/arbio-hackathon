import { useEffect, useRef, useState } from 'react'
import type { GuestCaseView } from '@core/contracts'
import { api } from '../../api/client'
import { useI18n } from '../../app/i18n'
import { VerificationAsk } from './YourTurn'

const labels = {
  door_code: ['Türcode', 'Door code'], building_code: ['Hauseingang', 'Building entrance'],
  lockbox_code: ['Schlüsselbox', 'Key box'], wifi_password: ['WLAN-Passwort', 'Wi-Fi password'],
  backup_code: ['', ''],
}

export function ReleasedCode({token, caseId, item}: {token:string; caseId:string; item:NonNullable<GuestCaseView['releases']>[number]}) {
  const de = useI18n().lang === 'de'
  const [value,setValue] = useState(''), [verify,setVerify] = useState(false), [error,setError] = useState(false)
  const [network,setNetwork] = useState('')
  const generation = useRef(0)
  useEffect(() => {
    const hide = () => { generation.current++; setValue('') }
    const visibility = () => { if (document.hidden) hide() }
    window.addEventListener('pagehide',hide)
    document.addEventListener('visibilitychange',visibility)
    return () => { generation.current++; window.removeEventListener('pagehide',hide); document.removeEventListener('visibilitychange',visibility) }
  }, [])
  useEffect(() => {
    if (!value) return
    const timer = window.setTimeout(() => setValue(''), 30_000)
    return () => clearTimeout(timer)
  }, [value])
  async function reveal() {
    const id = ++generation.current
    setError(false)
    const result = await api.guestReveal(token,caseId,item.id)
    if (id !== generation.current || document.hidden) return
    if (result.ok) { setVerify(false); setNetwork(result.data.ssid ?? ''); setValue(result.data.value) }
    else if (result.error.status === 403) setVerify(true)
    else setError(true)
  }
  return <section className="turn"><h2>{labels[item.name][de ? 0 : 1]}</h2>
    {verify ? <VerificationAsk purpose="reveal_access_secret" prompt={de?'Bestätige dein Buchungshandy, um den Code zu sehen.':'Verify your booking phone to view the code.'} busy={false}
      onStart={async purpose => {const r=await api.guestVerificationStart(token,caseId,{purpose});return r.ok && r.data.ok}}
      onCheck={async (purpose,code) => {const r=await api.guestVerificationCheck(token,caseId,{purpose,code});if (r.ok && r.data.ok) {await reveal();return true}return false}}/>
      : value ? <>{network && <p>{de?'Netzwerk':'Network'} · {network}</p>}<output>{value}</output> <button className="btn btn--secondary" onClick={()=>setValue('')}>{de?'Ausblenden':'Hide'}</button></>
      : <button className="btn btn--secondary" onClick={()=>void reveal()}>{de?'Anzeigen':'Show'}</button>}
    {error && <p role="alert">{de?'Zurzeit nicht verfügbar.':'Currently unavailable.'}</p>}
  </section>
}
