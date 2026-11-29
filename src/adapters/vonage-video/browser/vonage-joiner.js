// Browser side of the Vonage Video media room (plain ES module, no build step).
// Register it on the guest page: setRoomJoiner(createVonageJoiner()) (live/client/room.js loads it itself).
//
// - Loads the official Vonage Video web SDK (OpenTok.js) once.
// - Publishes the tracks the page already has: the microphone as an audio-only stream named 'audio', the
//   camera as a separate video-only stream named 'camera' (so the server can bridge the guest's voice
//   without the camera, and the camera can come and go). One getUserMedia on the page, no second prompt.
// - Subscribes to the assistant (audio) and to colleagues (audio and video); ignores everything else.
//   Roles come from the connection data the server put into each token ({"role":"staff"}).
//
// API names from the Vonage Video JS reference (OT.initSession, Session.connect, OT.initPublisher with
// audioSource/videoSource as MediaStreamTrack, Publisher.publishAudio, Session.subscribe), read 2026-11-28.

export const VONAGE_SDK_URL = 'https://video.standard.vonage.com/v2.36.0/js/opentok.min.js'

const sdkIntegrity = 'sha384-L0nWHDBZ2Rws8tmmDDSba7hDZB+pXj6Oq49O68AFp7PKAN0yrWEyn6Ks0rmazaD4'
let sdkPromise = null

function loadSdk(url) {
  if (window.OT) return Promise.resolve(window.OT)
  if (!sdkPromise) {
    sdkPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script')
      s.integrity = sdkIntegrity
      s.crossOrigin = 'anonymous'
      s.src = url
      s.async = true
      s.onload = () => (window.OT ? resolve(window.OT) : reject(new Error('Vonage SDK did not load')))
      s.onerror = () => {
        sdkPromise = null
        reject(new Error('Vonage SDK could not be loaded'))
      }
      document.head.append(s)
    })
  }
  return sdkPromise
}

function roleOf(data) {
  try {
    const r = JSON.parse(String(data ?? '')).role
    return r === 'staff' || r === 'assistant' || r === 'guest' ? r : null
  } catch {
    return null
  }
}

const call = (fn) =>
  new Promise((resolve, reject) => {
    fn((err) => (err ? reject(err) : resolve()))
  })

// Loading the shared SDK and some SDK callbacks can outlive the guest page.
async function whileJoined(signal, start) {
  signal.throwIfAborted()
  let abort
  const cancelled = new Promise((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  })
  try { return await Promise.race([cancelled, start()]) }
  finally { signal.removeEventListener('abort', abort) }
}

/**
 * @param {{
 *   sdkUrl?: string,
 *   container?: HTMLElement,
 *   subscribe?: Partial<Record<'guest' | 'staff' | 'assistant', 'video' | 'audio'>>,
 *   onVideo?: (role: string, el: HTMLElement | null) => void,
 *   onColleagueVideo?: (el: HTMLElement | null) => void,
 * }} [opts]
 *   container: where subscriber elements go (hidden box by default);
 *   subscribe: which roles to receive ('video' = audio and video). Guest page default: the assistant's audio
 *   and colleagues with video. The staff page uses { guest: 'video', assistant: 'audio', staff: 'video' };
 *   onVideo: gets the element showing a role's video, or null when the last such stream ends;
 *   onColleagueVideo: shorthand for onVideo with role 'staff'.
 */
export function createVonageJoiner(opts = {}) {
  return {
    name: 'vonage',
    async join(creds, { micTrack = null, micEnabled = true, videoTrack = null, onError, signal } = {}) {
      signal?.throwIfAborted()
      const lifetime = new AbortController()
      const stopped = lifetime.signal
      const subs = new Map()
      const handlers = {}
      let session, box, own
      function disconnect() {
        try { session?.disconnect() } catch { /* already disconnected */ }
      }
      function leave() {
        if (stopped.aborted) return
        lifetime.abort()
        signal?.removeEventListener('abort', leave)
        for (const [event, handler] of Object.entries(handlers)) session?.off?.(event, handler)
        disconnect()
        own?.remove()
        for (const s of subs.values()) s.el.remove()
        subs.clear()
        if (!opts.container) box?.remove()
      }
      signal?.addEventListener('abort', leave, { once: true })

      try {
        const OT = await whileJoined(stopped, () => loadSdk(opts.sdkUrl ?? VONAGE_SDK_URL))
        stopped.throwIfAborted()
        session = OT.initSession(creds.applicationId, creds.sessionId)
        box = opts.container ?? Object.assign(document.createElement('div'), { hidden: true })
        if (!box.isConnected) document.body.append(box)
        own = Object.assign(document.createElement('div'), { hidden: true })
        document.body.append(own)
        const wanted = opts.subscribe ?? { assistant: 'audio', staff: 'video' }
        const showVideo = (role, el) => {
          opts.onVideo?.(role, el)
          if (role === 'staff') opts.onColleagueVideo?.(el)
        }

        handlers.streamCreated = (e) => {
          if (stopped.aborted) return
          const role = roleOf(e.stream?.connection?.data)
          const mode = role ? wanted[role] : undefined
          if (!mode) return
          const el = document.createElement('div')
          el.className = `room-${role}`
          box.append(el)
          const video = mode === 'video' && e.stream.hasVideo !== false
          const sub = session.subscribe(e.stream, el, { subscribeToAudio: true, subscribeToVideo: video, insertMode: 'append', width: '100%', height: '100%' }, (err) => {
            if (err && !stopped.aborted) console.warn('[room] subscribe failed', err.name || err.code)
          })
          subs.set(e.stream.streamId, { sub, el, role, video })
          if (video) showVideo(role, el)
        }
        handlers.streamDestroyed = (e) => {
          const s = subs.get(e.stream?.streamId)
          if (!s) return
          subs.delete(e.stream.streamId)
          s.el.remove()
          if (s.video && ![...subs.values()].some((x) => x.role === s.role && x.video)) showVideo(s.role, null)
        }
        handlers.sessionDisconnected = (e) => {
          if (stopped.aborted) return
          leave()
          onError?.(new Error(`room disconnected: ${e?.reason ?? 'unknown'}`))
        }
        for (const [event, handler] of Object.entries(handlers)) session.on(event, handler)

        await whileJoined(stopped, () => call(done => session.connect(creds.token, err => {
          // Some SDKs acknowledge a connection after disconnect() was requested during the handshake.
          if (!err && stopped.aborted) disconnect()
          done(err)
        })))
        stopped.throwIfAborted()

        let audioPub = null
        async function setMicTrack(track, enabled) {
          if (stopped.aborted || !track || audioPub) return
          audioPub = OT.initPublisher(own, { audioSource: track, videoSource: null, publishAudio: !!enabled, publishVideo: false, name: 'audio', insertMode: 'append' })
          await whileJoined(stopped, () => call(cb => session.publish(audioPub, cb)))
        }
        if (micTrack) await setMicTrack(micTrack, micEnabled)

        let camPub = null
        let camChain = Promise.resolve()
        const setVideo = (track) => {
          camChain = camChain
            .then(async () => {
              if (stopped.aborted) return
              if (camPub) {
                session.unpublish(camPub)
                camPub = null
              }
              if (!track) return
              camPub = OT.initPublisher(own, { audioSource: null, videoSource: track, publishAudio: false, publishVideo: true, name: 'camera', insertMode: 'append' })
              await whileJoined(stopped, () => call(cb => session.publish(camPub, cb)))
            })
            .catch((err) => { if (!stopped.aborted) console.warn('[room] camera publish failed', err?.name || err?.code || err) })
          return camChain
        }
        if (videoTrack) await setVideo(videoTrack)
        stopped.throwIfAborted()
        return {
          setVideo,
          setMicTrack,
          setMicEnabled(on) {
            if (!stopped.aborted) audioPub?.publishAudio(!!on)
          },
          renew() {
            // Tokens are checked only when connecting; the SDK reconnects by itself within the session.
          },
          leave,
        }
      } catch (err) {
        leave()
        throw err
      }
    },
  }
}
