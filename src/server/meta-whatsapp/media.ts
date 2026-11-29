import wrtc from '@roamhq/wrtc'
import type { IceServer } from './graph'
import { PcmFramer } from '../../adapters/gradium/audio'
import type { NativeMedia } from '../phone-handoff/native-media'

/** A WebRTC audio leg. Capture is delivered only after the call controller attaches a listener. */
export function createMetaMedia(iceServers: IceServer[]) {
  const pc = new wrtc.RTCPeerConnection({ iceServers, bundlePolicy: 'max-bundle' })
  const source = new wrtc.nonstandard.RTCAudioSource()
  const track = source.createTrack()
  pc.addTrack(track)
  const silence = new Int16Array(480)
  let queue: Uint8Array[] = []
  let sink: InstanceType<typeof wrtc.nonstandard.RTCAudioSink> | undefined
  let input: ((pcm: Uint8Array) => void) | undefined
  let sendingRate = 0,
    receivingRate = 0
  let outputFrames: PcmFramer | undefined, inputFrames: PcmFramer | undefined
  let closed = false
  let accepted = false
  const closedListeners = new Set<() => void>()
  const tick = setInterval(() => {
    if (closed || !accepted) return
    const frame = queue.shift()
    const samples = frame
      ? new Int16Array(frame.buffer as ArrayBuffer, frame.byteOffset, frame.byteLength / 2)
      : silence
    source.onData({ samples, sampleRate: 48_000, channelCount: 1, numberOfFrames: 480 })
  }, 10)
  tick.unref()
  function close() {
    if (closed) return
    closed = true
    input = undefined
    queue = []
    clearInterval(tick)
    sink?.stop()
    track.stop()
    pc.close()
    for (const listener of closedListeners) listener()
    closedListeners.clear()
  }
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'closed' || pc.connectionState === 'failed') close()
  }
  pc.ontrack = ({ track: remote }: { track: { kind: string } }) => {
    if (remote.kind !== 'audio' || sink || closed) return
    sink = new wrtc.nonstandard.RTCAudioSink(remote)
    sink.ondata = (event: { samples: Int16Array; sampleRate: number; channelCount: number }) => {
      if (!accepted || !input || closed || !event.samples.length) return
      const { samples, sampleRate, channelCount } = event
      if (channelCount < 1 || channelCount > 2 || sampleRate < 8000 || sampleRate > 96000) return
      let mono = samples
      if (channelCount === 2) {
        mono = new Int16Array(Math.floor(samples.length / 2))
        for (let i = 0; i < mono.length; ++i) mono[i] = (samples[2 * i]! + samples[2 * i + 1]!) / 2
      }
      if (receivingRate !== sampleRate) {
        receivingRate = sampleRate
        inputFrames = new PcmFramer(sampleRate, 16_000, 20)
      }
      for (const frame of inputFrames!.push(new Uint8Array(mono.buffer, mono.byteOffset, mono.byteLength)))
        input(frame)
    }
  }
  const media: NativeMedia = {
    write(pcm, rate) {
      if (closed || !accepted) return
      if (sendingRate !== rate) {
        sendingRate = rate
        outputFrames = new PcmFramer(rate, 48000, 10)
      }
      queue.push(...outputFrames!.push(pcm))
      if (queue.length > 3000) close()
    },
    clear() {
      queue = []
      outputFrames = undefined
      sendingRate = 0
    },
    async flushPlayback(permitted = () => true) {
      const tail = outputFrames?.drain()
      if (tail?.length) {
        const frame = new Uint8Array(960)
        frame.set(tail)
        queue.push(frame)
      }
      const deadline = Date.now() + 31_000
      while (!closed && queue.length && permitted() && Date.now() < deadline)
        await new Promise((r) => setTimeout(r, 20))
      if (!closed && permitted()) await new Promise((r) => setTimeout(r, 120))
    },
    onAudio(handler) {
      input = handler
    },
    onDigit() {
      /* WhatsApp Cloud's WebRTC audio does not expose a keypad to this receiver. */
    },
    onClose(handler) {
      if (closed) handler()
      else closedListeners.add(handler)
    },
    close,
  }
  async function until(event: string, predicate: () => boolean, timeoutMs: number) {
    if (closed || pc.connectionState === 'failed' || pc.connectionState === 'closed')
      throw Error('Call closed')
    if (predicate()) return
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timer)
        pc.removeEventListener(event, changed)
        closedListeners.delete(abort)
        if (error) reject(error)
        else resolve()
      }
      const abort = () => finish(Error('Call closed'))
      const changed = () => {
        if (predicate()) finish()
      }
      const timer = setTimeout(() => finish(Error('WebRTC negotiation timed out')), timeoutMs)
      closedListeners.add(abort)
      pc.addEventListener(event, changed)
      changed()
    })
  }
  return {
    media,
    async answer(offer: string) {
      await pc.setRemoteDescription({ type: 'offer', sdp: offer })
      await pc.setLocalDescription(await pc.createAnswer())
      await until('icegatheringstatechange', () => pc.iceGatheringState === 'complete', 7000)
      const sdp = pc.localDescription?.sdp
      if (!sdp || !/^m=audio [1-9]/m.test(sdp)) throw Error('No negotiated audio')
      return sdp
    },
    connected: () => until('connectionstatechange', () => pc.connectionState === 'connected', 16000),
    accepted() {
      accepted = true
    },
  }
}
