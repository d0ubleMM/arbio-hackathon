// AudioWorklet: microphone -> 16 kHz mono PCM16 in 100 ms chunks, plus a level for barge-in.
class MicProcessor extends AudioWorkletProcessor {
  constructor() {
    super()
    this.ratio = sampleRate / 16000
    this.acc = 0
    this.sum = 0
    this.count = 0
    this.out = new Int16Array(1600)
    this.pos = 0
    this.levelSum = 0
    this.levelN = 0
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0]
    if (!ch) return true
    for (let i = 0; i < ch.length; i++) {
      const v = ch[i]
      // Box-filter decimation: average all input samples that fall into one 16 kHz sample.
      this.sum += v
      this.count++
      this.acc += 1
      if (this.acc >= this.ratio) {
        this.acc -= this.ratio
        const s = Math.max(-1, Math.min(1, this.sum / this.count))
        this.sum = 0
        this.count = 0
        this.out[this.pos++] = s < 0 ? s * 0x8000 : s * 0x7fff
        this.levelSum += s * s
        this.levelN++
        if (this.pos === this.out.length) {
          const buf = this.out.buffer.slice(0)
          this.port.postMessage({ type: 'pcm', buffer: buf, level: Math.sqrt(this.levelSum / this.levelN) }, [buf])
          this.pos = 0
          this.levelSum = 0
          this.levelN = 0
        }
      }
    }
    return true
  }
}

registerProcessor('mic-processor', MicProcessor)
