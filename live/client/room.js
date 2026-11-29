// Joining the media room (Vonage Video). After hello the server may send
//   { type: 'room', applicationId, sessionId, token, expiresAt }
// and the device then joins that room: it publishes the guest's microphone and camera and plays the
// room's audio (the assistant and a colleague from the team). Frames, stills and clips for the assistant
// still go over the socket as before.
//
// Joiner interface (swap the stub for the Vonage helper from src/adapters/vonage-video when it is ready):
//   join(creds, { micTrack, micEnabled, videoTrack, onError }) -> Promise<RoomHandle>
//   RoomHandle: setVideo(track | null), setMicTrack(track, enabled), setMicEnabled(on), renew(creds), leave()

/** Joins nothing: lets the room flow (token, colleague, fallback) run in the browser before the real SDK. */
export const stubJoiner = {
  name: 'stub',
  async join(creds) {
    console.info('[room] stub join', creds.sessionId)
    return {
      setVideo() {},
      setMicTrack() {},
      setMicEnabled() {},
      renew() {},
      leave() {
        console.info('[room] stub leave')
      },
    }
  },
}

let current = null

/** The page can register a joiner itself, e.g. setRoomJoiner(createVonageJoiner()). */
export function setRoomJoiner(joiner) {
  current = joiner
}

/**
 * The registered joiner; otherwise the Vonage helper if the server offers it next to this page (vendor/vonage-joiner.js),
 * otherwise the stub (dev with LIVE_ROOM=fake).
 */
export async function roomJoiner() {
  if (current) return current
  try {
    const m = await import(new URL('./vendor/vonage-joiner.js', import.meta.url).href)
    const pip = document.getElementById('colleague-video')
    current = m.createVonageJoiner({
      onColleagueVideo: (el) => {
        if (!pip) return
        pip.replaceChildren(...(el ? [el] : []))
        pip.hidden = !el
      },
    })
  } catch {
    current = stubJoiner
  }
  return current
}

/** Join for playback immediately. A delayed microphone grant belongs only to this room attempt. */
export async function joinGuestRoom(creds, { signal, microphoneTrack, micEnabled, videoTrack, onError }, load = roomJoiner) {
  const joiner = await load()
  if (signal.aborted) return null
  let joined
  const failed = err => { if (!signal.aborted) onError(err, Boolean(joined)) }
  try {
    joined = await joiner.join(creds, { onError: failed, signal })
  } catch (err) {
    if (signal.aborted) return null
    throw err
  }
  if (signal.aborted) {
    joined.leave()
    return null
  }
  signal.addEventListener('abort', () => joined.leave(), { once: true })
  const video = videoTrack()
  if (video) joined.setVideo(video)
  void microphoneTrack.then(track => {
    if (!signal.aborted && track) return joined.setMicTrack(track, micEnabled())
  }).catch(failed)
  return joined
}
