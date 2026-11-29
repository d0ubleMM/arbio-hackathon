// Camera invitations arrive in the fragment. Only a deliberate start exchanges one.
const key = 'live-whatsapp-entry'
const bookingKey = 'live-browser-case'
const inviteShape = /^[a-zA-Z0-9_-]{43}$/
const caseIdShape = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/
const attemptShape = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i
const validToken = (value) => typeof value === 'string' && value.length > 0 && value.length <= 8192
const bookingCasePath = (target) =>
  target && typeof target.token === 'string' && inviteShape.test(target.token) &&
  typeof target.caseId === 'string' && caseIdShape.test(target.caseId)
    ? '/c/' + encodeURIComponent(target.token) + '/case/' + encodeURIComponent(target.caseId)
    : null

export class LiveAccessError extends Error {}

export function liveAccess({ url, replace, storage, dev = false, inheritedTab = false, uuid = () => crypto.randomUUID(), request = fetch }) {
  const fragment = new URLSearchParams(url.hash.slice(1))
  const invites = fragment.getAll('invite')
  const misplaced = url.searchParams.has('invite') || (!dev && (url.searchParams.has('token') || url.searchParams.has('sessionToken')))
  const devToken = dev && url.searchParams.get('token')
  const devPass = dev && fragment.get('pass')
  const privateParams = ['token', 'invite', 'sessionToken', 'attempt', 'pass']
  if (url.hash || privateParams.some(name => url.searchParams.has(name))) {
    url.hash = ''
    for (const name of privateParams) url.searchParams.delete(name)
    replace(url.pathname + url.search)
  }

  let entry = null
  let token = null
  // Only the booking tab can supply its own credentials for a later call to reception.
  let booking = null
  try {
    const saved = JSON.parse(storage.getItem(bookingKey) ?? 'null')
    if (!inheritedTab && invites.length === 1 && saved?.invite === invites[0] && url.searchParams.get('source') === 'browser' &&
        typeof saved.token === 'string' && inviteShape.test(saved.token) &&
        typeof saved.caseId === 'string' && caseIdShape.test(saved.caseId)) {
      booking = {token:saved.token, caseId:saved.caseId}
    }
  } catch { /* A camera invitation also works when opened outside its booking tab. */ }
  storage.removeItem(bookingKey)
  const clear = () => {
    entry = null
    token = null
    storage.removeItem(key)
    storage.removeItem('live-token')
  }
  // A newly opened browsing context may receive a copy of its opener's sessionStorage.
  if (inheritedTab) clear()
  try {
    const saved = JSON.parse(storage.getItem(key) ?? 'null')
    if (saved && typeof saved.invite === 'string' && inviteShape.test(saved.invite) && attemptShape.test(saved.attempt)) entry = saved
    else storage.removeItem(key)
  } catch {
    storage.removeItem(key)
  }
  if (invites.length) {
    storage.removeItem('live-token')
    if (invites.length !== 1 || !inviteShape.test(invites[0])) clear()
    else if (entry?.invite !== invites[0]) {
      clear()
      entry = { invite: invites[0], attempt: uuid(), ...(url.searchParams.get('source') === 'browser' && { source: 'browser' }),
        ...(booking && { booking }) }
      storage.setItem(key, JSON.stringify(entry))
    }
  } else if (misplaced) clear()
  else {
    token = devToken || storage.getItem('live-token')
    if (token) {
      // A new handoff from the authenticated guest web app takes precedence over an older WhatsApp visit.
      entry = null
      storage.removeItem(key)
      if (devToken) storage.setItem('live-token', devToken)
    }
  }
  if (devPass) storage.setItem('dev-pass', devPass)
  const api = entry?.source === 'browser' ? '/api/guest-video/browser' : '/api/guest-video/whatsapp'
  let returnPath = entry?.source === 'browser' ? bookingCasePath(entry.booking) : null

  return {
    get available() { return !!(entry || token || (dev && !invites.length && !misplaced)) },
    get invite() { return entry?.invite },
    get returnPath() { return returnPath },
    clearReturn() { returnPath = null },
    get teamAudio() { return !!entry && validToken(entry.sessionToken) && (entry.teamAudio === true || (entry.source === 'browser' && !!entry.booking)) },
    get transferring() { return entry?.transferring === true && this.teamAudio },
    beginTransfer() {
      if (!this.teamAudio || storage.getItem(key) !== JSON.stringify(entry)) return false
      entry = {...entry, transferring:true}
      storage.setItem(key, JSON.stringify(entry))
      return true
    },
    async teamPath(signal) {
      if (!this.transferring) throw new LiveAccessError('teamUnavailable')
      const sent = JSON.stringify(entry)
      const {invite, attempt} = entry
      const check = () => {
        signal.throwIfAborted()
        if (storage.getItem(key) !== sent) throw new LiveAccessError('teamUnavailable')
      }
      check()
      if (entry.source === 'browser' && entry.booking) {
        const {token, caseId} = entry.booking
        if (!inviteShape.test(token) || !caseIdShape.test(caseId)) throw new LiveAccessError('teamUnavailable')
        const path = '/cases/' + encodeURIComponent(caseId)
        const response = await request('/api/g/' + encodeURIComponent(token) + path + '/human', {
          method:'POST', credentials:'same-origin', cache:'no-store', redirect:'error', referrerPolicy:'no-referrer',
          headers:{'Content-Type':'application/json'}, body:'{}', signal,
        })
        check()
        if (!response.ok) throw new LiveAccessError(response.status >= 500 ? 'teamRetry' : 'teamUnavailable')
        const view = await response.json()
        check()
        if (view.caseId !== caseId || view.handledBy !== 'team') throw new LiveAccessError('teamUnavailable')
        return '/c/' + encodeURIComponent(token) + '/case/' + encodeURIComponent(caseId) + '#team-call'
      }
      const response = await request(api + '/team', {
        method:'POST', credentials:'same-origin', cache:'no-store', redirect:'error', referrerPolicy:'no-referrer',
        headers:{'Content-Type':'application/json'}, body:JSON.stringify({invite, attempt}), signal,
      })
      check()
      if (response.status === 202) return null
      if (response.status === 403 || response.status === 409) throw new LiveAccessError('teamUnavailable')
      if (!response.ok) throw new LiveAccessError('teamRetry')
      const result = await response.json()
      check()
      if (result?.ok !== true || typeof result.token !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.[\w-]{43}$/i.test(result.token))
        throw new LiveAccessError('teamUnavailable')
      return '/phone/' + encodeURIComponent(result.token)
    },
    clear,
    async start(signal) {
      if (entry) {
        if (validToken(entry.sessionToken)) return entry.sessionToken
        const {invite, attempt} = entry
        const sent = storage.getItem(key)
        const stillCurrent = () => {
          signal.throwIfAborted()
          if (storage.getItem(key) !== sent) throw new LiveAccessError('inviteNeeded')
        }
        const response = await request(api + '/start', {
          method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
          referrerPolicy: 'no-referrer', signal,
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({invite, attempt}),
        })
        stillCurrent()
        if (response.status === 403 || response.status === 409) {
          clear()
          throw new LiveAccessError(response.status === 409 ? 'inviteUsed' : 'inviteNeeded')
        }
        if (!response.ok) throw new LiveAccessError('startRetry')
        const body = await response.json()
        stillCurrent()
        if (body?.ok !== true || !validToken(body.sessionToken)) throw new LiveAccessError('startRetry')
        entry = {...entry, sessionToken: body.sessionToken, ...(body.teamAudio === true && {teamAudio:true})}
        storage.setItem(key, JSON.stringify(entry))
        return entry.sessionToken
      }
      if (token) return token
      if (!dev) throw new LiveAccessError('inviteNeeded')
      const path = new URLSearchParams({lang: url.searchParams.get('lang') ?? document.documentElement.lang})
      const scenario = url.searchParams.get('scenario')
      if (scenario) path.set('scenario', scenario)
      const response = await request('/dev/session?' + path, {
        method: 'POST', headers: {'x-dev-passcode': storage.getItem('dev-pass') ?? ''}, signal,
      })
      if (!response.ok) throw new LiveAccessError('startRetry')
      const result = await response.json()
      signal.throwIfAborted()
      if (!validToken(result.sessionToken)) throw new LiveAccessError('startRetry')
      token = result.sessionToken
      storage.setItem('live-token', token)
      return token
    },
  }
}
