// Device media: microphone (AudioWorklet, 16 kHz PCM16), assistant audio playback with barge-in,
// camera preview with low-rate JPEG frames, full-resolution stills and short clips (MediaRecorder).

export async function startMic(ctx, onChunk) {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
  })
  try {
    await ctx.audioWorklet.addModule(new URL('./mic-worklet.js', import.meta.url))
    const src = ctx.createMediaStreamSource(stream)
    const node = new AudioWorkletNode(ctx, 'mic-processor')
    const sinkGain = ctx.createGain()
    sinkGain.gain.value = 0 // keep the node pulled without hearing yourself
    src.connect(node).connect(sinkGain).connect(ctx.destination)
    node.port.onmessage = (e) => {
      if (e.data?.type === 'pcm') onChunk(e.data.buffer, e.data.level)
    }
    return {
      /** The raw microphone track, for publishing into a media room. */
      track: stream.getAudioTracks()[0] ?? null,
      stop() {
        node.port.onmessage = null
        stream.getTracks().forEach((t) => t.stop())
        src.disconnect()
        node.disconnect()
      },
    }
  } catch (error) {
    stream.getTracks().forEach(track => track.stop())
    throw error
  }
}

/** Plays streamed PCM16 mono at the rate announced by the server. flush() = barge-in. */
export class PcmPlayer {
  constructor(ctx) {
    this.ctx = ctx
    this.rate = 24000
    this.next = 0
    this.sources = new Set()
    ctx.addEventListener('statechange', () => {
      if (ctx.state !== 'running') this.flush()
    })
  }
  setRate(rate) {
    this.rate = rate
  }
  get playing() {
    return this.sources.size > 0
  }
  enqueue(arrayBuffer) {
    const n = Math.floor(arrayBuffer.byteLength / 2)
    if (!n) return
    const queuedSeconds = Math.max(0, this.next - this.ctx.currentTime)
    if (this.ctx.state !== 'running' || queuedSeconds + n / this.rate > 15 || this.sources.size >= 1024) {
      this.flush()
      return
    }
    const pcm = new Int16Array(arrayBuffer, 0, n)
    const buf = this.ctx.createBuffer(1, n, this.rate)
    const ch = buf.getChannelData(0)
    for (let i = 0; i < n; i++) ch[i] = pcm[i] / 0x8000
    const src = this.ctx.createBufferSource()
    src.buffer = buf
    src.connect(this.ctx.destination)
    const at = Math.max(this.ctx.currentTime + 0.04, this.next)
    src.start(at)
    this.next = at + buf.duration
    this.sources.add(src)
    src.onended = () => this.sources.delete(src)
  }
  flush() {
    for (const s of this.sources) {
      try {
        s.stop()
      } catch {}
    }
    this.sources.clear()
    this.next = 0
  }
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result).split(',')[1] || '')
    r.onerror = () => reject(r.error)
    r.readAsDataURL(blob)
  })
}

function canvasJpeg(canvas, quality) {
  return new Promise((resolve) => canvas.toBlob((b) => resolve(b), 'image/jpeg', quality))
}

// Autoexposure shifts most pixels in the same direction. A lit indicator affects only a few pixels.
function medianBrightnessChange(before, after) {
  const brightness = new Uint32Array(511)
  for (let i = 0; i < after.length; i += 4) {
    const red = after[i] - before[i]
    const green = after[i + 1] - before[i + 1]
    const blue = after[i + 2] - before[i + 2]
    const delta = (red + 2 * green + blue) / 4
    brightness[255 + Math.round(delta)]++
  }
  let cumulative = 0
  for (let bin = 0; bin < brightness.length; bin++) {
    cumulative += brightness[bin]
    if (cumulative >= after.length / 8) return bin - 255
  }
  return 0
}

// Neighbouring pixels that get redder together belong to one physical change. One hot sensor pixel
// is excluded. The same rule catches a small digit changing brightness on a grey display.
function strongestDirection(red, green, blue) {
  const strongest = Math.max(Math.abs(red), Math.abs(green), Math.abs(blue))
  if (strongest === Math.abs(red)) return red > 0 ? 1 : 2
  if (strongest === Math.abs(green)) return green > 0 ? 3 : 4
  return blue > 0 ? 5 : 6
}

export function cameraChange(before, after, width) {
  if (!before || before.length !== after.length) return { changed: true }
  const count = after.length / 4
  const height = count / width
  const median = medianBrightnessChange(before, after)
  let changed = 0
  let left = width, right = -1, top = height, bottom = -1
  const directions = new Uint8Array(count)
  for (let p = 0; p < count; p++) {
    const i = p * 4
    const red = after[i] - before[i] - median
    const green = after[i + 1] - before[i + 1] - median
    const blue = after[i + 2] - before[i + 2] - median
    const energy = Math.abs(red) + Math.abs(green) + Math.abs(blue)
    if (energy < 65) continue
    changed++
    if (energy < 120) continue
    const direction = strongestDirection(red, green, blue)
    directions[p] = direction
    const x = p % width
    const y = Math.floor(p / width)
    const beside = x > 0 && directions[p - 1] === direction
    const above = y > 0 && directions[p - width] === direction
    if ((beside && above) || (beside && x > 1 && directions[p - 2] === direction) || (above && y > 1 && directions[p - 2 * width] === direction)) {
      left = Math.min(left, Math.max(0, x - 2))
      right = Math.max(right, x)
      top = Math.min(top, Math.max(0, y - 2))
      bottom = Math.max(bottom, y)
    }
  }
  if (changed >= count * 0.075) return { changed: true }
  if (right < 0) return { changed: false }
  // Include the indicator's bezel and nearby label so vision can identify the component in context.
  const x = Math.max(0, (left - 3) / width)
  const y = Math.max(0, (top - 3) / height)
  const w = Math.min(1, (right + 4) / width) - x
  const h = Math.min(1, (bottom + 4) / height) - y
  return w * h <= 0.25 ? { changed: true, box: { x, y, w, h } } : { changed: true }
}

/**
 * Camera with a low-rate JPEG frame stream (for the brain) and a ring buffer of recent frames so a
 * highlight can be drawn on exactly the frame the assistant looked at (freeze-frame highlight).
 */
export class Camera {
  constructor(video, onFrame) {
    this.video = video
    this.onFrame = onFrame
    this.stream = null
    this.timer = null
    this.ring = [] // { ts, url }
    this.small = document.createElement('canvas')
    this.markCanvas = document.createElement('canvas')
    this.detail = document.createElement('canvas')
    this.sample = document.createElement('canvas')
    this.sample.width = 96
    this.sample.height = 72
    this.sampleContext = this.sample.getContext('2d', { willReadFrequently: true })
    this.previousScene = null
    this.lastFrameAt = 0
    this.sending = false
    this.torchOn = false
  }
  get on() {
    return !!this.stream
  }
  get torchSupported() {
    const track = this.stream?.getVideoTracks()[0]
    const caps = track?.getCapabilities?.()
    return !!(caps && 'torch' in caps && caps.torch)
  }
  async setTorch(on) {
    const track = this.stream?.getVideoTracks()[0]
    if (!track || !this.torchSupported) return false
    try {
      await track.applyConstraints({ advanced: [{ torch: !!on }] })
      this.torchOn = !!on
      return true
    } catch {
      return false
    }
  }
  async start() {
    this.stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
      audio: false,
    })
    this.video.srcObject = this.stream
    await this.video.play().catch(() => {})
    this.timer = setInterval(() => void this.sendFrame(), 350)
  }
  stop() {
    clearInterval(this.timer)
    this.timer = null
    this.stream?.getTracks().forEach((t) => t.stop())
    this.stream = null
    this.torchOn = false
    this.previousScene = null
    this.lastFrameAt = 0
    this.video.srcObject = null
    for (const f of this.ring) URL.revokeObjectURL(f.url)
    this.ring = []
  }
  /** WebKit delivers black frames while capture is paused (other tab, locked screen): send nothing then. */
  get usable() {
    const track = this.stream?.getVideoTracks()[0]
    return !!track && !track.muted && track.readyState === 'live' && !document.hidden
  }
  async sendFrame() {
    const v = this.video
    if (!v.videoWidth || !this.usable || this.sending || !this.sampleContext) return
    const source = this.stream
    this.sending = true
    try {
      this.sampleContext.drawImage(v, 0, 0, this.sample.width, this.sample.height)
      const sample = this.sampleContext.getImageData(0, 0, this.sample.width, this.sample.height).data
      const change = cameraChange(this.previousScene, sample, this.sample.width)
      if (!change.changed && Date.now() - this.lastFrameAt < 1200) return
      if (change.changed) this.previousScene = sample
      await this.sendImage(source, change)
    } finally { this.sending = false }
  }
  async sendImage(source, change) {
    const v = this.video
    const scale = Math.min(1, 640 / v.videoWidth)
    const w = Math.round(v.videoWidth * scale)
    const h = Math.round(v.videoHeight * scale)
    this.small.width = w
    this.small.height = h
    this.small.getContext('2d').drawImage(v, 0, 0, w, h)
    let detail
    if (change.box) {
      const box = change.box
      const cropWidth = box.w * w
      const cropHeight = box.h * h
      const detailScale = 192 / Math.max(cropWidth, cropHeight)
      this.detail.width = Math.max(1, Math.round(cropWidth * detailScale))
      this.detail.height = Math.max(1, Math.round(cropHeight * detailScale))
      this.detail.getContext('2d').drawImage(this.small, box.x * w, box.y * h, cropWidth, cropHeight, 0, 0, this.detail.width, this.detail.height)
      detail = { box, jpegBase64: this.detail.toDataURL('image/jpeg', 0.8).split(',')[1] }
    }
    const blob = await canvasJpeg(this.small, 0.6)
    if (!blob || this.stream !== source || !this.usable) return
    const jpegBase64 = await blobToBase64(blob)
    if (this.stream !== source || !this.usable) return
    const ts = Date.now()
    this.lastFrameAt = ts
    this.ring.push({ ts, url: URL.createObjectURL(blob) })
    while (this.ring.length > 12) URL.revokeObjectURL(this.ring.shift().url)
    this.onFrame({ ts, width: w, height: h, jpegBase64, sceneChanged: change.changed, ...(detail ? { detail } : {}) })
  }
  /**
   * Captures a 640px frame right when the guest points or circles, stores a clean copy in the ring buffer for
   * freeze-frame highlights, and returns a marked JPEG for Gemini. Full-res evidence stills remain untouched.
   */
  async captureMarkedFrame(mark, drawMark, frozenImg = null) {
    const source = this.stream
    if (!source || !this.usable) return null
    const useFrozen = !!(frozenImg && (frozenImg.dataset?.active === '1' || !frozenImg.hidden) && frozenImg.naturalWidth && frozenImg.complete)
    const src = useFrozen ? frozenImg : this.video
    const sw = useFrozen ? frozenImg.naturalWidth : this.video.videoWidth
    const sh = useFrozen ? frozenImg.naturalHeight : this.video.videoHeight
    if (!sw || !sh) return null
    const scale = Math.min(1, 640 / sw)
    const w = Math.round(sw * scale)
    const h = Math.round(sh * scale)
    this.markCanvas.width = w
    this.markCanvas.height = h
    const c2d = this.markCanvas.getContext('2d')
    c2d.drawImage(src, 0, 0, w, h)
    const cleanBlob = await canvasJpeg(this.markCanvas, 0.72)
    if (!cleanBlob || this.stream !== source || !this.usable) return null
    const ts = Date.now()
    drawMark(c2d, w, h, mark)
    const markedBlob = await canvasJpeg(this.markCanvas, 0.72)
    if (!markedBlob || this.stream !== source || !this.usable) return null
    const jpegBase64 = await blobToBase64(markedBlob)
    if (this.stream !== source || !this.usable) return null
    this.ring.push({ ts, url: URL.createObjectURL(cleanBlob) })
    while (this.ring.length > 12) URL.revokeObjectURL(this.ring.shift().url)
    return { ts, width: w, height: h, jpegBase64 }
  }
  /** Picture the assistant referred to; falls back to a fresh grab. */
  frameUrl(ts) {
    const hit = this.ring.find((f) => f.ts === ts)
    if (hit) return hit.url
    return this.ring.length ? this.ring[this.ring.length - 1].url : null
  }
  async still() {
    const v = this.video
    if (!v.videoWidth || !this.usable) throw new Error('no picture')
    const c = document.createElement('canvas')
    c.width = v.videoWidth
    c.height = v.videoHeight
    c.getContext('2d').drawImage(v, 0, 0)
    const blob = await canvasJpeg(c, 0.9)
    return { width: c.width, height: c.height, jpegBase64: await blobToBase64(blob) }
  }
}

/** Short evidence clips. iOS Safari records MP4 and needs a timeslice (start(1000)) to avoid freezing. */
export class ClipRecorder {
  constructor() {
    this.rec = null
    this.chunks = []
    this.startedAt = 0
    this.stopTimer = null
  }
  get active() {
    return !!this.rec
  }
  start(stream, maxSeconds) {
    if (this.rec || typeof MediaRecorder === 'undefined') return false
    // A take that was paused (mute, page hidden) can look complete and be empty: mark it and discard it.
    this.interrupted = false
    const track = stream.getVideoTracks()[0]
    this.onMute = () => (this.interrupted = true)
    this.onHidden = () => document.hidden && (this.interrupted = true)
    track?.addEventListener('mute', this.onMute)
    document.addEventListener('visibilitychange', this.onHidden)
    this.track = track
    const types = ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp8', 'video/webm']
    const mimeType = types.find((t) => MediaRecorder.isTypeSupported?.(t)) || ''
    const videoOnly = new MediaStream(stream.getVideoTracks())
    this.rec = new MediaRecorder(videoOnly, { ...(mimeType ? { mimeType } : {}), videoBitsPerSecond: 2_500_000 })
    this.chunks = []
    this.rec.ondataavailable = (e) => e.data && e.data.size && this.chunks.push(e.data)
    this.startedAt = Date.now()
    this.rec.start(1000)
    this.stopTimer = setTimeout(() => this.rec?.state === 'recording' && this.rec.stop(), (maxSeconds + 1) * 1000)
    return true
  }
  async stop() {
    const rec = this.rec
    if (!rec) return null
    clearTimeout(this.stopTimer)
    await new Promise((resolve) => {
      if (rec.state === 'inactive') return resolve()
      rec.onstop = () => resolve()
      rec.stop()
    })
    this.rec = null
    this.track?.removeEventListener('mute', this.onMute)
    document.removeEventListener('visibilitychange', this.onHidden)
    const mime = (rec.mimeType || 'video/webm').split(';')[0]
    const durationMs = Date.now() - this.startedAt
    if (this.interrupted) {
      this.chunks = []
      return { mime, durationMs, dataBase64: '', size: 0, interrupted: true }
    }
    const blob = new Blob(this.chunks, { type: mime })
    this.chunks = []
    // Note: MediaRecorder MP4 is fragmented without a duration; the case engine should remux (ffmpeg) before forwarding.
    return { mime, durationMs, dataBase64: await blobToBase64(blob), size: blob.size }
  }
}
