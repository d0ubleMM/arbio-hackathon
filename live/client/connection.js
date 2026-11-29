// WebSocket with hello-first protocol and automatic resume (same token) after a dropped connection.
export class Connection {
  constructor({ token, consent, onJson, onAudio, onStatus, graceMs = 60_000 }) {
    // The server keeps a dropped session this long; after that a resume cannot succeed any more.
    this.graceMs = graceMs
    this.lostAt = 0
    this.token = token
    this.consent = consent
    this.onJson = onJson
    this.onAudio = onAudio
    this.onStatus = onStatus
    this.ws = null
    this.ended = false
    this.attempt = 0
  }
  url() {
    return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/live/ws`
  }
  open() {
    const ws = new WebSocket(this.url())
    ws.binaryType = 'arraybuffer'
    this.ws = ws
    ws.onopen = () => {
      if (this.ended || this.ws !== ws) return
      this.attempt = 0
      this.lostAt = 0
      this.sendJson({
        type: 'hello',
        sessionToken: this.token,
        consent: { recording: this.consent, ...(document.documentElement.dataset.geminiLive === '1' ? { geminiLive: true } : {}) },
        capabilities: { camera: !!navigator.mediaDevices?.getUserMedia, microphone: !!navigator.mediaDevices?.getUserMedia },
      })
      this.sendJson({ type: 'audio_format', encoding: 'pcm16', sampleRate: 16000, channels: 1 })
      this.onStatus('open')
    }
    ws.onmessage = (e) => {
      if (this.ended || this.ws !== ws) return
      if (e.data instanceof ArrayBuffer) this.onAudio(e.data)
      else {
        let m
        try {
          m = JSON.parse(e.data)
        } catch {
          return
        }
        if (m.type === 'ended') this.ended = true
        this.onJson(m)
      }
    }
    ws.onclose = (e) => {
      if (this.ws !== ws) return
      // 4401 invalid token, 4410 already ended: no point in retrying
      if (!this.ended && (e.code === 4401 || e.code === 4410)) return this.onStatus('unauthorized')
      if (!this.ended && e.code === 4000) return this.onStatus('superseded')
      if (this.ended || e.code === 4410) return this.onStatus('closed')
      if (!this.lostAt) this.lostAt = Date.now()
      if (Date.now() - this.lostAt > this.graceMs) {
        // Give up: the page leaves the room and stops camera and microphone (app.js).
        this.ended = true
        return this.onStatus('gave_up')
      }
      this.onStatus('reconnecting')
      const wait = Math.min(8000, 500 * 2 ** this.attempt++)
      setTimeout(() => !this.ended && this.open(), wait)
    }
  }
  sendJson(m) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m))
  }
  sendBinary(buf) {
    if (this.ws?.readyState === WebSocket.OPEN && this.ws.bufferedAmount < 256_000) this.ws.send(buf)
  }
  close() {
    this.ended = true
    this.ws?.close(1000)
  }
}
