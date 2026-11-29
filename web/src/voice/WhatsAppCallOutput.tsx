import { useEffect, useState } from 'react'
import handoverDe from './audio/handover-de.ogg?url'
import handoverEn from './audio/handover-en.ogg?url'

/** Only this tab is shared with the WhatsApp caller. It never receives case text or operator controls. */
export default function WhatsAppCallOutput() {
  const [on, setOn] = useState(false)
  useEffect(() => {
    if (!on) return
    const key = location.hash.slice(1),
      peer: Window | null = window.opener
    if (!peer || !key) return
    const ctx = new AudioContext()
    let next = 0,
      last = Date.now()
    const nodes = new Set<AudioBufferSourceNode>()
    let generation = 0,
      handoffBuffer = 0
    const play = (b: AudioBuffer) => {
      const n = ctx.createBufferSource()
      n.buffer = b
      n.connect(ctx.destination)
      nodes.add(n)
      n.onended = () => {
        nodes.delete(n)
        n.disconnect()
      }
      next = Math.max(ctx.currentTime + 0.015, next)
      n.start(next)
      next += b.duration
    }
    const flush = () => {
      generation++
      for (const n of nodes) n.stop()
      nodes.clear()
      next = 0
      handoffBuffer = 0
    }
    const post = (type: string) => peer.postMessage({ type, key }, location.origin)
    const receive = (e: MessageEvent) => {
      if (e.origin !== location.origin || e.source !== peer || e.data?.key !== key) return
      last = Date.now()
      if (e.data.type === 'ping') {
        post('ready')
        return
      }
      if (e.data.type === 'flush') {
        flush()
        return
      }
      if (e.data.type === 'handover') {
        flush()
        const id = generation
        const url = e.data.language?.startsWith('de') ? handoverDe : handoverEn
        void fetch(url)
          .then((r) => r.arrayBuffer())
          .then((a) => ctx.decodeAudioData(a))
          .then((buffer) => {
            if (generation === id && ctx.state === 'running') {
              handoffBuffer = buffer.duration
              play(buffer)
            }
          })
          .catch(() => {})
        return
      }
      const { data, rate } = e.data
      if (
        e.data.type !== 'pcm' ||
        !(data instanceof Float32Array) ||
        !data.length ||
        data.length > 48000 ||
        !Number.isInteger(rate) ||
        rate < 8000 ||
        rate > 48000 ||
        ctx.state !== 'running'
      )
        return
      const queued = next - ctx.currentTime
      // Room audio includes silent frames while staff join. Keep the short prompt and the first reply audible.
      if (handoffBuffer && queued > 0.1 && data.every((sample) => Math.abs(sample) < 0.0001)) return
      if (queued < 0.1) handoffBuffer = 0
      if (queued > 1.5 + handoffBuffer) flush()
      const b = ctx.createBuffer(1, data.length, rate)
      b.getChannelData(0).set(data)
      play(b)
    }
    const close = () => post('closed')
    window.addEventListener('message', receive)
    window.addEventListener('pagehide', close)
    void ctx.resume().then(() => post('ready'))
    const timer = setInterval(() => {
      if (Date.now() - last > 4500) flush()
    }, 1000)
    return () => {
      clearInterval(timer)
      close()
      flush()
      window.removeEventListener('message', receive)
      window.removeEventListener('pagehide', close)
      void ctx.close()
    }
  }, [on])
  return (
    <main className="staff-center">
      <p className="wordmark">arbio</p>
      <h1>WhatsApp-Anrufton</h1>
      {on ? (
        <p>Der Ton für dieses Gespräch ist eingeschaltet.</p>
      ) : (
        <button onClick={() => setOn(true)}>Ton einschalten</button>
      )}
    </main>
  )
}
