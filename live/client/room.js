// Joining the media room (Vonage Video). After hello the server may send
//   { type: 'room', applicationId, sessionId, token, expiresAt }
// and the device then joins that room: it publishes the guest's microphone and camera and plays the
// room's audio (the assistant and a colleague from the team). Frames, stills and clips for the assistant
// still go over the socket as before.
//
// Joiner interface (swap the stub for the Vonage helper from src/adapters/vonage-video when it is ready):
//   join(creds, { micTrack, micEnabled, videoTrack, onError }) -> Promise<RoomHandle>
//   RoomHandle: setVideo(track | null), setMicEnabled(on), renew(creds), leave()

/** Joins nothing: lets the room flow (token, colleague, fallback) run in the browser before the real SDK. */
export const stubJoiner = {
  name: 'stub',
  async join(creds) {
    console.info('[room] stub join', creds.sessionId)
    return {
      setVideo() {},
      setMicEnabled() {},
      renew() {},
      leave() {
        console.info('[room] stub leave')
      },
    }
  },
}

let current = stubJoiner

/** The page registers the real joiner here, e.g. setRoomJoiner(vonageJoiner). */
export function setRoomJoiner(joiner) {
  current = joiner
}

export function roomJoiner() {
  return current
}
