/**
 * Byte-level audio helpers: recognising containers by content, reading and writing WAV, reading the two
 * facts we need from Ogg/Opus, and bringing raw PCM into the shape the streaming socket wants.
 * Everything here is pure and never mutates its input.
 */

const WAVE_FORMAT_PCM = 1
const WAVE_FORMAT_EXTENSIBLE = 0xfffe
const OPUS_GRANULE_RATE = 48000
/** An Ogg page is at most 27 + 255 + 255 * 255 bytes long. */
const OGG_MAX_PAGE_BYTES = 65_307

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

function hasAscii(bytes: Uint8Array, offset: number, text: string): boolean {
  if (offset < 0 || offset + text.length > bytes.byteLength) return false
  for (let index = 0; index < text.length; index += 1) {
    if (bytes[offset + index] !== text.charCodeAt(index)) return false
  }
  return true
}

export function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0)
  const joined = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    joined.set(part, offset)
    offset += part.byteLength
  }
  return joined
}

export function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
}

/** Decodes into a fresh array that starts at offset 0 of its own buffer, so it can be viewed as Int16Array. */
export function fromBase64(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, 'base64'))
}

// ---------------------------------------------------------------------------------------------------
// Containers
// ---------------------------------------------------------------------------------------------------

export type Container = 'wav' | 'ogg' | 'other'

/** The declared type of an upload is not trusted; the first bytes decide. */
export function sniffContainer(bytes: Uint8Array): Container {
  if (hasAscii(bytes, 0, 'RIFF') && hasAscii(bytes, 8, 'WAVE')) return 'wav'
  if (hasAscii(bytes, 0, 'OggS')) return 'ogg'
  return 'other'
}

export interface WavInfo {
  /** 1 = integer PCM. Anything else (float, ADPCM, mu-law) has to be converted. */
  format: number
  channels: number
  sampleRate: number
  bitsPerSample: number
  dataOffset: number
  dataLength: number
}

function readWavFormat(view: DataView, offset: number, size: number): Omit<WavInfo, 'dataOffset' | 'dataLength'> | undefined {
  if (size < 16) return undefined
  const tag = view.getUint16(offset, true)
  // The extensible form keeps the real format in the first two bytes of its sub-format GUID.
  const format = tag === WAVE_FORMAT_EXTENSIBLE && size >= 26 ? view.getUint16(offset + 24, true) : tag
  return {
    format,
    channels: view.getUint16(offset + 2, true),
    sampleRate: view.getUint32(offset + 4, true),
    bitsPerSample: view.getUint16(offset + 14, true),
  }
}

/**
 * Walks the chunks of a WAV file. Files written to a pipe carry 0 or 0xFFFFFFFF as data length; the data
 * then runs to the end of the file.
 */
export function parseWav(bytes: Uint8Array): WavInfo | undefined {
  if (sniffContainer(bytes) !== 'wav') return undefined
  const view = viewOf(bytes)
  let format: Omit<WavInfo, 'dataOffset' | 'dataLength'> | undefined
  let offset = 12
  while (offset + 8 <= bytes.byteLength) {
    const size = view.getUint32(offset + 4, true)
    const body = offset + 8
    if (hasAscii(bytes, offset, 'fmt ') && body + Math.min(size, 16) <= bytes.byteLength) {
      format = readWavFormat(view, body, Math.min(size, bytes.byteLength - body))
    } else if (hasAscii(bytes, offset, 'data')) {
      if (format === undefined) return undefined
      const available = bytes.byteLength - body
      const dataLength = size === 0 || size > available ? available : size
      return { ...format, dataOffset: body, dataLength }
    }
    offset = body + size + (size % 2)
  }
  return undefined
}

export function wavDurationSeconds(info: WavInfo): number | undefined {
  const bytesPerSecond = info.sampleRate * info.channels * (info.bitsPerSample / 8)
  return bytesPerSecond > 0 ? info.dataLength / bytesPerSecond : undefined
}

/** The WAV shape the file endpoint documents (integer PCM, 16/24/32 bit); mono is the form the vendor's recipe produces. */
export function isUploadableWav(info: WavInfo): boolean {
  const depthOk = info.bitsPerSample === 16 || info.bitsPerSample === 24 || info.bitsPerSample === 32
  return info.format === WAVE_FORMAT_PCM && info.channels === 1 && depthOk && info.sampleRate > 0
}

/** Wraps 16-bit little-endian PCM in a WAV header with correct lengths. */
export function encodeWav(pcm16: Uint8Array, sampleRate: number, channels = 1): Uint8Array {
  const dataLength = pcm16.byteLength - (pcm16.byteLength % 2)
  const wav = new Uint8Array(44 + dataLength)
  const view = viewOf(wav)
  const blockAlign = channels * 2
  const ascii = (offset: number, text: string): void => {
    for (let index = 0; index < text.length; index += 1) wav[offset + index] = text.charCodeAt(index)
  }
  ascii(0, 'RIFF')
  view.setUint32(4, 36 + dataLength, true)
  ascii(8, 'WAVE')
  ascii(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, WAVE_FORMAT_PCM, true)
  view.setUint16(22, channels, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * blockAlign, true)
  view.setUint16(32, blockAlign, true)
  view.setUint16(34, 16, true)
  ascii(36, 'data')
  view.setUint32(40, dataLength, true)
  wav.set(pcm16.subarray(0, dataLength), 44)
  return wav
}

export interface OggOpusInfo {
  channels: number
  /** 0 = mono or stereo in one stream; other families are surround layouts. */
  mappingFamily: number
  durationSeconds?: number
}

/** Granule position of the last page that completes a packet: the number of 48 kHz samples up to there. */
function lastOggGranule(bytes: Uint8Array): bigint | undefined {
  const view = viewOf(bytes)
  const earliest = Math.max(0, bytes.byteLength - 2 * OGG_MAX_PAGE_BYTES)
  for (let offset = bytes.byteLength - 27; offset >= earliest; offset -= 1) {
    if (!hasAscii(bytes, offset, 'OggS') || bytes[offset + 4] !== 0) continue
    const granule = view.getBigUint64(offset + 6, true)
    // All bits set means that no packet ends on this page; look at the page before it.
    if (granule !== 0xffff_ffff_ffff_ffffn) return granule
  }
  return undefined
}

/** Reads the identification header of an Ogg/Opus file (RFC 7845). Undefined for Ogg with another codec. */
export function parseOggOpus(bytes: Uint8Array): OggOpusInfo | undefined {
  if (sniffContainer(bytes) !== 'ogg' || bytes.byteLength < 28) return undefined
  const head = 27 + (bytes[26] ?? 0)
  if (!hasAscii(bytes, head, 'OpusHead') || head + 19 > bytes.byteLength) return undefined
  const view = viewOf(bytes)
  const info: OggOpusInfo = { channels: bytes[head + 9] ?? 0, mappingFamily: bytes[head + 18] ?? 0 }
  const preSkip = view.getUint16(head + 10, true)
  const granule = lastOggGranule(bytes)
  if (granule !== undefined && granule >= BigInt(preSkip)) {
    info.durationSeconds = Number(granule - BigInt(preSkip)) / OPUS_GRANULE_RATE
  }
  return info
}

/** A voice note as WhatsApp sends it: one mono Opus stream in Ogg. The file endpoint takes it unchanged. */
export function isUploadableOpus(info: OggOpusInfo): boolean {
  return info.channels === 1 && info.mappingFamily === 0
}

export interface RawPcmType {
  sampleRate: number
  channels: number
}

/**
 * Recognises a declared type for headerless PCM, e.g. "audio/pcm;rate=16000" or "audio/L16; rate=8000".
 * Without a rate, 24 kHz is assumed, which is what Gradium means by plain "pcm".
 */
export function parseRawPcmType(mime: string): RawPcmType | undefined {
  const [type = '', ...parameters] = mime.toLowerCase().split(';').map((part) => part.trim())
  if (type !== 'audio/pcm' && type !== 'audio/l16' && type !== 'audio/x-pcm' && type !== 'audio/raw') return undefined
  const raw: RawPcmType = { sampleRate: 24000, channels: 1 }
  for (const parameter of parameters) {
    const [name, value] = parameter.split('=').map((part) => part.trim())
    const numeric = Number(value)
    if (!Number.isInteger(numeric) || numeric <= 0) continue
    if (name === 'rate') raw.sampleRate = numeric
    if (name === 'channels') raw.channels = numeric
  }
  return raw
}

// ---------------------------------------------------------------------------------------------------
// Raw PCM for the streaming socket
// ---------------------------------------------------------------------------------------------------

function bytesToSamples(bytes: Uint8Array): Int16Array {
  const view = viewOf(bytes)
  const samples = new Int16Array(Math.floor(bytes.byteLength / 2))
  for (let index = 0; index < samples.length; index += 1) samples[index] = view.getInt16(index * 2, true)
  return samples
}

function samplesToBytes(samples: Int16Array): Uint8Array {
  const bytes = new Uint8Array(samples.length * 2)
  const view = viewOf(bytes)
  for (let index = 0; index < samples.length; index += 1) view.setInt16(index * 2, samples[index] ?? 0, true)
  return bytes
}

/**
 * Streaming sample-rate conversion by linear interpolation; state carries over between chunks, so the
 * result does not depend on how the audio was cut up. There is no low-pass filter in front of it: fine for
 * speech recognition at the odd rates this is a fallback for (32 kHz, 11.025 kHz), not for music.
 */
export class LinearResampler {
  private readonly step: number
  /** Position of the next output sample, in input samples, relative to the start of the next chunk. */
  private position = 0
  private previous = 0

  constructor(fromRate: number, toRate: number) {
    this.step = fromRate / toRate
  }

  process(input: Int16Array): Int16Array {
    const count = input.length
    const output: number[] = []
    let position = this.position
    while (position <= count - 1) {
      const index = Math.floor(position)
      const fraction = position - index
      const left = index < 0 ? this.previous : (input[index] ?? 0)
      if (fraction > 0 && index + 1 >= count) break
      const right = fraction > 0 ? (input[index + 1] ?? left) : left
      output.push(Math.round(left + (right - left) * fraction))
      position += this.step
    }
    this.position = position - count
    if (count > 0) this.previous = input[count - 1] ?? 0
    return Int16Array.from(output)
  }
}

/**
 * Turns whatever the caller writes (any chunk size, possibly cut in the middle of a sample) into frames of
 * a fixed duration at the rate the socket was set up with.
 */
export class PcmFramer {
  private readonly resampler: LinearResampler | undefined
  private readonly frameBytes: number
  /** First byte of a sample whose second byte has not arrived yet. */
  private danglingByte: number | undefined
  private buffered: Uint8Array = new Uint8Array(0)

  constructor(inputRate: number, outputRate: number, frameMs: number) {
    this.resampler = inputRate === outputRate ? undefined : new LinearResampler(inputRate, outputRate)
    this.frameBytes = Math.max(1, Math.round((outputRate * frameMs) / 1000)) * 2
  }

  /** Returns the frames that this chunk completes. */
  push(chunk: Uint8Array): Uint8Array[] {
    const whole = this.wholeSamples(chunk)
    const atOutputRate = this.resampler === undefined ? whole : samplesToBytes(this.resampler.process(bytesToSamples(whole)))
    this.buffered = concatBytes([this.buffered, atOutputRate])
    const frames: Uint8Array[] = []
    while (this.buffered.byteLength >= this.frameBytes) {
      frames.push(this.buffered.slice(0, this.frameBytes))
      this.buffered = this.buffered.slice(this.frameBytes)
    }
    return frames
  }

  /** Returns what is left over, shorter than a frame, and forgets it. */
  drain(): Uint8Array | undefined {
    const rest = this.buffered
    this.buffered = new Uint8Array(0)
    this.danglingByte = undefined
    return rest.byteLength > 0 ? rest : undefined
  }

  private wholeSamples(chunk: Uint8Array): Uint8Array {
    const joined = this.danglingByte === undefined ? chunk.slice() : concatBytes([Uint8Array.of(this.danglingByte), chunk])
    const odd = joined.byteLength % 2 === 1
    this.danglingByte = odd ? joined[joined.byteLength - 1] : undefined
    return odd ? joined.subarray(0, joined.byteLength - 1) : joined
  }
}

/** Makes sure that chunks handed to a consumer hold whole 16-bit samples, whatever the network delivered. */
export class SampleAligner {
  private danglingByte: number | undefined

  push(chunk: Uint8Array): Uint8Array {
    const joined = this.danglingByte === undefined ? chunk.slice() : concatBytes([Uint8Array.of(this.danglingByte), chunk])
    const odd = joined.byteLength % 2 === 1
    this.danglingByte = odd ? joined[joined.byteLength - 1] : undefined
    return odd ? joined.slice(0, joined.byteLength - 1) : joined
  }
}
