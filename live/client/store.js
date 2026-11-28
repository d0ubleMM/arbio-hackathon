// Tiny state store: the single source of truth for the view. No framework.
export function createStore(initial) {
  let state = initial
  const subs = new Set()
  return {
    get: () => state,
    set(patch) {
      state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) }
      for (const fn of subs) fn(state)
    },
    subscribe(fn) {
      subs.add(fn)
      fn(state)
      return () => subs.delete(fn)
    },
  }
}

export const initialState = {
  screen: 'consent', // consent | call | ended
  lang: 'de',
  conn: 'idle', // idle | open | reconnecting | closed
  server: null, // LiveSessionState from the server
  capAssistant: '',
  capGuest: '',
  capGuestFinal: true,
  guide: null, // { text, until }
  instruction: null, // { stepId, text }
  choices: null, // { prompt, choices: [{id,label}] }
  highlight: null, // { box, label, frameTs, until }
  toast: null, // { text, until }
  recordingLabel: '',
  inRoom: false,
  colleague: false, // a colleague from the team is in the room
  localRecording: false,
  cameraOn: false,
  torchOn: false,
  torchSupported: false,
  micMode: 'ptt', // ptt | open
  micOpen: true, // open mode: mic muted or not
  talking: false, // ptt pressed
  typing: false,
  endedReason: null,
  error: '',
}
