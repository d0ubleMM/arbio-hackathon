export type CrewPushState = 'unsupported' | 'blocked' | 'off' | 'on'

function support(): CrewPushState {
  if (!window.isSecureContext || !('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return 'unsupported'
  return Notification.permission === 'denied' ? 'blocked' : 'off'
}

async function pushRequest(path: string, method: string, body: object) {
  return fetch('/api/crew/push' + path,{method,credentials:'same-origin',cache:'no-store',redirect:'error',
    headers:{'content-type':'application/json','x-requested-with':'crew'},body:JSON.stringify(body)})
}

async function currentRegistration(): Promise<ServiceWorkerRegistration | undefined> {
  const reg = await navigator.serviceWorker.getRegistration('/crew/')
  return reg?.scope === new URL('/crew/',location.href).href ? reg : undefined
}

export async function getCrewPushState(): Promise<CrewPushState> {
  const state = support()
  if (state !== 'off') return state
  const sub = await (await currentRegistration())?.pushManager.getSubscription()
  if (!sub) return 'off'
  const response = await pushRequest('/status','POST',{endpoint:sub.endpoint})
  if (!response.ok) throw Error('push status unavailable')
  const result = await response.json()
  return result.enabled ? 'on' : 'off'
}

async function activated(reg: ServiceWorkerRegistration) {
  if (reg.active?.state === 'activated') return
  const worker = reg.installing || reg.waiting || reg.active
  if (!worker) throw Error('crew worker unavailable')
  await new Promise<void>((resolve,reject) => {
    function done(failed: boolean) {
      clearTimeout(timeout)
      worker!.removeEventListener('statechange',changed)
      if (failed) reject(Error('crew worker unavailable'))
      else resolve()
    }
    function changed() {
      if (worker!.state === 'activated') done(false)
      else if (worker!.state === 'redundant') done(true)
    }
    const timeout = window.setTimeout(() => done(true),10_000)
    worker.addEventListener('statechange',changed)
    changed()
  })
}

/** Call directly from the user's click so permission is requested within the activation gesture. */
export async function enableCrewPush(publicKey: string): Promise<CrewPushState> {
  const state = support()
  if (state !== 'off') return state
  const permission = await Notification.requestPermission()
  if (permission !== 'granted') return permission === 'denied' ? 'blocked' : 'off'
  const key = Uint8Array.from(atob(publicKey.replace(/-/g,'+').replace(/_/g,'/')),c => c.charCodeAt(0))
  const reg = await navigator.serviceWorker.register('/crew-sw.js',{scope:'/crew/'})
  await activated(reg)
  let sub = await reg.pushManager.getSubscription()
  const previousKey = sub?.options.applicationServerKey
  if (sub && previousKey && !key.every((byte,index) => new Uint8Array(previousKey)[index] === byte)) {
    await sub.unsubscribe()
    sub = null
  }
  const options = {userVisibleOnly:true,applicationServerKey:key}
  let subscription = sub ?? await reg.pushManager.subscribe(options)
  let response = await pushRequest('','POST',subscription.toJSON())
  // A shared device may still have another worker's subscription; ask the browser for a new endpoint.
  if (sub && response.status === 409) {
    await sub.unsubscribe()
    subscription = await reg.pushManager.subscribe(options)
    response = await pushRequest('','POST',subscription.toJSON())
  }
  if (!response.ok) throw Error('push subscription unavailable')
  return 'on'
}

export async function disableCrewPush(): Promise<CrewPushState> {
  if (support() === 'unsupported') return 'unsupported'
  const sub = await (await currentRegistration())?.pushManager.getSubscription()
  if (sub) {
    const response = await pushRequest('','DELETE',{endpoint:sub.endpoint})
    if (!response.ok) throw Error('push subscription unavailable')
    await sub.unsubscribe()
  }
  return support()
}
