/** Small PCM16 helpers (mono, little-endian). */

/** Linear-interpolation resampler that keeps its phase across chunks (no clicks at chunk borders). */
export class Resampler {
  private readonly from: number
  private readonly to: number
  private readonly step: number
  private pos = 0
  private last = 0
  private hasLast = false

  constructor(from: number, to: number) {
    this.from = from
    this.to = to
    this.step = from / to
  }

  process(pcm: Uint8Array): Uint8Array {
    if (this.from === this.to) return pcm
    const n = Math.floor(pcm.byteLength / 2)
    const src = new Int16Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + n * 2))
    // Virtual input: [last, ...src]; positions are relative to that.
    const input = this.hasLast ? [this.last, ...src] : [...src]
    const out: number[] = []
    let p = this.pos
    while (p + 1 < input.length) {
      const i = Math.floor(p)
      const f = p - i
      out.push(Math.round(input[i]! * (1 - f) + input[i + 1]! * f))
      p += this.step
    }
    // Carry the phase and the last sample into the next chunk.
    this.pos = p - (input.length - 1)
    this.last = input[input.length - 1] ?? 0
    this.hasLast = input.length > 0
    const res = new Int16Array(out)
    return new Uint8Array(res.buffer)
  }
}
