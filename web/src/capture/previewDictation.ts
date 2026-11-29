import { VoiceSegments } from '../voice/turnCapture'

/** Preview phrases from the recorder's own microphone. The complete take is transcribed separately on release. */
export async function previewDictation(source: MediaStreamAudioSourceNode, signal: AbortSignal, onPhrase: (audio: Blob) => Promise<void>) {
  const context = source.context
  await context.audioWorklet.addModule(new URL('../voice/turnCapture.worklet.js?no-inline', import.meta.url).href)
  if (signal.aborted) return
  const node = new AudioWorkletNode(context, 'arbio-call-microphone')
  const muted = context.createGain()
  muted.gain.value = 0
  const pending: Blob[] = []
  let processing = false
  let speechFrames = 0
  const drain = async () => {
    processing = true
    try {
      while (pending.length && !signal.aborted) await onPhrase(pending.shift()!)
    } catch {
      // The final pass still has the whole recording if an interim request fails.
      pending.length = 0
    } finally {
      processing = false
    }
  }
  const segments = new VoiceSegments(blob => {
    speechFrames = 0
    pending.push(blob)
    if (!processing) void drain()
  }, context.sampleRate, () => { speechFrames = 1 })
  node.port.onmessage = event => {
    if (signal.aborted || !(event.data instanceof Float32Array)) return
    segments.push(event.data)
    // Also show progress if someone speaks continuously without a pause.
    if (speechFrames && ++speechFrames >= 100) segments.flush()
  }
  signal.addEventListener('abort', () => {
    pending.length = 0
    segments.discard()
    node.port.close()
    source.disconnect(node)
    node.disconnect()
    muted.disconnect()
  }, { once: true })
  source.connect(node).connect(muted).connect(context.destination)
}
