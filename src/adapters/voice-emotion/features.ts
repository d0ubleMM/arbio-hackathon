import { LinearResampler, parseWav } from '../gradium/audio'

const rate = 16_000
const frameSize = 400
const fftSize = 512
const bands = 24
const coefficients = 12
const maxSeconds = 9.5
const hann = Float64Array.from({ length: frameSize }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (frameSize - 1)))
const bitReverse = Uint16Array.from({ length: fftSize }, (_, i) => {
  let value = 0
  for (let bit = 1; bit < fftSize; bit *= 2) {
    value = value * 2 + (i & 1)
    i >>>= 1
  }
  return value
})
const cos = Float64Array.from({ length: fftSize / 2 }, (_, i) => Math.cos(-2 * Math.PI * i / fftSize))
const sin = Float64Array.from({ length: fftSize / 2 }, (_, i) => Math.sin(-2 * Math.PI * i / fftSize))
const mel = (hz: number) => 2595 * Math.log10(1 + hz / 700)
const edges = Float64Array.from({ length: bands + 2 }, (_, i) => {
  const point = mel(80) + i * (mel(7_600) - mel(80)) / (bands + 1)
  return 700 * (10 ** (point / 2595) - 1) * fftSize / rate
})
const filters = Array.from({ length: bands }, (_, i) => {
  const [left, center, right] = edges.subarray(i, i + 3)
  const first = Math.ceil(left)
  const weights = Float64Array.from({ length: Math.floor(right) - first + 1 }, (_, j) => {
    const bin = first + j
    return bin < center ? (bin - left) / (center - left) : (right - bin) / (right - center)
  })
  return { first, weights }
})
const dct = Array.from({ length: coefficients }, (_, i) =>
  Float64Array.from({ length: bands }, (_, j) => Math.cos(Math.PI * (i + 1) * (j + 0.5) / bands) / Math.sqrt(bands)))

/** Attenuates microphone energy above 8 kHz before downsampling. */
function lowPass(samples: Int16Array, sampleRate: number): Int16Array {
  const taps = 31
  const midpoint = (taps - 1) / 2
  const cutoff = 7_500 / sampleRate
  const kernel = Float64Array.from({ length: taps }, (_, i) => {
    const offset = i - midpoint
    const sinc = offset === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * offset) / (Math.PI * offset)
    return sinc * (0.54 - 0.46 * Math.cos(2 * Math.PI * i / (taps - 1)))
  })
  const gain = kernel.reduce((sum, weight) => sum + weight, 0)
  return Int16Array.from(samples, (_sample, i) => {
    let filtered = 0
    for (let j = 0; j < taps; j++) filtered += kernel[j] * samples[Math.max(0, Math.min(samples.length - 1, i + j - midpoint))]
    return Math.round(Math.max(-32_768, Math.min(32_767, filtered / gain)))
  })
}

function readSamples(wave: Uint8Array): Int16Array | undefined {
  const info = parseWav(wave)
  if (!info || info.format !== 1 || info.channels !== 1 || info.bitsPerSample !== 16 ||
      info.sampleRate < 8_000 || info.sampleRate > 48_000 || info.dataLength % 2) return
  const size = info.dataLength / 2
  if (size > maxSeconds * info.sampleRate) return
  const view = new DataView(wave.buffer, wave.byteOffset + info.dataOffset, size * 2)
  const samples = Int16Array.from({ length: size }, (_, i) => view.getInt16(i * 2, true))
  if (info.sampleRate === rate) return samples
  const filtered = info.sampleRate > rate ? lowPass(samples, info.sampleRate) : samples
  return new LinearResampler(info.sampleRate, rate).process(filtered)
}

type Frame = { start: number; rms: number }
function energyFrames(samples: Int16Array, hop: number): Frame[] {
  const frames: Frame[] = []
  for (let start = 0; start + frameSize <= samples.length; start += hop) {
    let sum = 0
    let square = 0
    for (let i = start; i < start + frameSize; i++) {
      sum += samples[i]
      square += samples[i] ** 2
    }
    frames.push({ start, rms: Math.sqrt(Math.max(0, square / frameSize - (sum / frameSize) ** 2)) })
  }
  return frames
}

function spectrum(samples: Int16Array, start: number, re: Float64Array, im: Float64Array) {
  im.fill(0)
  let previous = samples[start]
  for (let i = 0; i < fftSize; i++) {
    const sample = samples[start + i]
    re[bitReverse[i]] = i < frameSize ? hann[i] * (sample - 0.95 * previous) : 0
    previous = sample
  }
  for (let width = 2; width <= fftSize; width *= 2) {
    const half = width / 2
    for (let offset = 0; offset < fftSize; offset += width) {
      for (let j = 0; j < half; j++) {
        const a = offset + j
        const b = a + half
        const angle = j * fftSize / width
        const r = re[b] * cos[angle] - im[b] * sin[angle]
        const v = re[b] * sin[angle] + im[b] * cos[angle]
        re[b] = re[a] - r
        im[b] = im[a] - v
        re[a] += r
        im[a] += v
      }
    }
  }
  for (let i = 0; i <= fftSize / 2; i++) re[i] = re[i] ** 2 + im[i] ** 2
}

function pitch(samples: Int16Array, start: number, correlations: Float64Array) {
  let best = 0
  for (let lag = 8; lag < correlations.length; lag++) {
    let sum = 0
    let leftEnergy = 0
    let rightEnergy = 0
    for (let i = start; i < start + frameSize - lag * 4; i += 4) {
      const left = samples[i]
      const right = samples[i + lag * 4]
      sum += left * right
      leftEnergy += left ** 2
      rightEnergy += right ** 2
    }
    const correlation = sum / Math.sqrt(Math.max(1, leftEnergy * rightEnergy))
    correlations[lag] = correlation
    if (correlation > best) best = correlation
  }
  const needed = Math.max(0.62, best * 0.89)
  for (let lag = 9; lag + 1 < correlations.length; lag++) {
    if (correlations[lag] >= needed && correlations[lag] > correlations[lag - 1] && correlations[lag] >= correlations[lag + 1])
      return [Math.log(4_000 / lag), correlations[lag]] as const
  }
}

function summarize(values: number[]) {
  if (values.length === 0) return [0, 0, 0, 0]
  const mean = values.reduce((a, b) => a + b, 0) / values.length
  const spread = Math.sqrt(values.reduce((sum, x) => sum + (x - mean) ** 2, 0) / values.length)
  values.sort((a, b) => a - b)
  return [mean, spread, values[Math.floor((values.length - 1) * 0.1)], values[Math.floor((values.length - 1) * 0.9)]]
}

/** Utterance-level acoustic statistics. Absolute volume only gates recordings with insufficient signal. */
export function voiceFeatures(wave: Uint8Array): number[] | undefined {
  const samples = readSamples(wave)
  if (!samples || samples.length < rate * 0.48) return
  const hop = 320
  const frames = energyFrames(samples, hop)
  const peak = Math.max(...frames.map(frame => frame.rms))
  if (peak < 32) return
  const active = frames.filter(frame => frame.rms >= Math.max(24, peak * 0.035))
  if (active.length * hop / rate < 0.32) return

  const re = new Float64Array(fftSize)
  const im = new Float64Array(fftSize)
  const correlations = new Float64Array(57)
  const cepstra: number[][] = Array.from({ length: coefficients }, () => [])
  const pitches: number[] = []
  const harmonics: number[] = []
  const power: number[] = []
  const pitchChange: number[] = []
  const powerChange: number[] = []
  let previousPitch: number | undefined
  let previousPower = 0
  let previousStart = -1
  for (const frame of active) {
    spectrum(samples, frame.start, re, im)
    const melSpectrum = filters.map(({ first, weights }) => {
      let energy = 0
      for (let i = 0; i < weights.length; i++) energy += weights[i] * re[first + i]
      return Math.log(1e-6 + energy / (frame.rms ** 2))
    })
    for (let k = 0; k < dct.length; k++) {
      cepstra[k].push(dct[k].reduce((sum, weight, j) => sum + weight * melSpectrum[j], 0))
    }
    const f0 = pitch(samples, frame.start, correlations)
    const level = Math.log(frame.rms / peak)
    power.push(level)
    if (f0) {
      pitches.push(f0[0])
      harmonics.push(f0[1])
    }
    if (previousStart + hop === frame.start) {
      powerChange.push(Math.abs(level - previousPower))
      if (f0 && previousPitch !== undefined) pitchChange.push(Math.min(0.7, Math.abs(f0[0] - previousPitch)))
    }
    previousPower = level
    previousPitch = f0?.[0]
    previousStart = frame.start
  }
  // Silence, pure tones and noise without substantial voiced content should not become guest emotions.
  if (pitches.length < Math.max(6, active.length * 0.12) || summarize(power)[1] < 0.13) return
  const span = Math.max(1, (active.at(-1)!.start - active[0].start) / hop + 1)
  return [active.length / span, pitches.length / active.length,
    ...cepstra.flatMap(summarize), ...summarize(pitches), ...summarize(harmonics),
    ...summarize(power), ...summarize(pitchChange), ...summarize(powerChange)]
}
