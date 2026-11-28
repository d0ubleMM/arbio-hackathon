/** PCM chunks arrive faster than audio is played. Schedule against the audio device clock. */
export class LiveSpeaker {
  private sources = new Set<AudioBufferSourceNode>()
  private next = 0
  private closed = false
  constructor(private readonly context: AudioContext, private readonly speaking: (active: boolean) => void) {}

  play(data: string, rate: number) {
    if (this.closed || rate < 8000 || rate > 96000 || !Number.isInteger(rate) || data.length > 1048576) return
    const raw = atob(data)
    if (!raw.length || raw.length % 2) return
    const buffer = this.context.createBuffer(1, raw.length / 2, rate)
    const samples = buffer.getChannelData(0)
    for (let i = 0; i < samples.length; i++) {
      const pcm = raw.charCodeAt(i * 2) | raw.charCodeAt(i * 2 + 1) << 8
      samples[i] = (pcm >= 32768 ? pcm - 65536 : pcm) / 32768
    }
    const starts = Math.max(this.context.currentTime + .012, this.next)
    // Bound buffered audio after a backgrounded or stalled tab.
    if (starts - this.context.currentTime > 20) return
    const node = this.context.createBufferSource()
    node.buffer = buffer
    node.connect(this.context.destination)
    if (!this.sources.size) this.speaking(true)
    this.sources.add(node)
    node.onended = () => {
      node.disconnect()
      this.sources.delete(node)
      if (!this.sources.size && !this.closed) this.speaking(false)
    }
    node.start(starts)
    this.next = starts + buffer.duration
  }

  resume() { return this.context.resume() }
  get playing() { return this.sources.size > 0 }
  interrupt() {
    this.next = 0
    for (const node of this.sources) {
      node.onended = null
      node.stop()
      node.disconnect()
    }
    if (this.sources.size && !this.closed) this.speaking(false)
    this.sources.clear()
  }
  close() {
    this.closed = true
    this.context.onstatechange = null
    this.interrupt()
    void this.context.close().catch(() => {})
  }
}

export async function base64Blob(blob: Blob) {
  const data = new Uint8Array(await blob.arrayBuffer())
  const chunks: string[] = []
  for (let i = 0; i < data.length; i += 8192) chunks.push(String.fromCharCode(...data.subarray(i, i + 8192)))
  return btoa(chunks.join(''))
}

export async function liveFrame(video: HTMLVideoElement, canvas: HTMLCanvasElement, selected = false): Promise<Blob | undefined> {
  if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return
  const scale = Math.min(1, (selected ? 1024 : 768) / Math.max(video.videoWidth, video.videoHeight))
  canvas.width = Math.max(1, Math.round(video.videoWidth * scale))
  canvas.height = Math.max(1, Math.round(video.videoHeight * scale))
  const ctx = canvas.getContext('2d', { alpha: false })
  if (!ctx) return
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
  for (const quality of [selected ? .85 : .75, .48]) {
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', quality))
    if (blob && (!selected || (blob.type === 'image/jpeg' && blob.size > 0)) && blob.size <= (selected ? 1024 * 1024 : 128 * 1024)) return blob
  }
}
