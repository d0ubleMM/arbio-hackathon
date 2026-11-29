import { spawn } from 'node:child_process'
import { parseWav } from './audio'

const maxInputBytes = 24 * 1024 * 1024
const maxPcmBytes = 24_000 * 2 * 300

const demuxers: Record<string, string> = {
  'audio/webm': 'matroska', 'video/webm': 'matroska',
  'audio/ogg': 'ogg', 'audio/opus': 'ogg', 'application/ogg': 'ogg',
  'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav',
  'audio/mp4': 'mov', 'audio/x-m4a': 'mov', 'video/mp4': 'mov',
  'audio/mpeg': 'mp3', 'audio/aac': 'aac', 'audio/flac': 'flac',
}

/** Extract only the audio track locally. No container tags, images or video frames leave the server. */
export async function toPcm24k(bytes: Uint8Array, declaredMime: string): Promise<Buffer> {
  if (!bytes.byteLength || bytes.byteLength > maxInputBytes) throw new Error('Invalid speech recording size')
  const mime = declaredMime.split(';', 1)[0].trim().toLowerCase()
  if (mime === 'audio/pcm') {
    if (bytes.byteLength % 2 || bytes.byteLength > maxPcmBytes) throw new Error('Invalid PCM recording')
    return Buffer.from(bytes)
  }
  if (demuxers[mime] === 'wav') {
    const info = parseWav(bytes)
    if (info?.format === 1 && info.channels === 1 && info.bitsPerSample === 16 && info.sampleRate === 24_000 &&
        info.dataLength > 0 && info.dataLength <= maxPcmBytes && info.dataLength % 2 === 0) {
      return Buffer.from(bytes.subarray(info.dataOffset, info.dataOffset + info.dataLength))
    }
  }
  const format = demuxers[mime]
  if (!Object.hasOwn(demuxers, mime)) throw new Error('Unsupported speech recording format')
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', [
      '-nostdin', '-hide_banner', '-loglevel', 'error', '-protocol_whitelist', 'pipe',
      '-f', format, '-i', 'pipe:0', '-map', '0:a:0', '-vn', '-threads', '1',
      '-ac', '1', '-ar', '24000', '-f', 's16le', 'pipe:1',
    ], { stdio: ['pipe', 'pipe', 'ignore'] })
    const chunks: Buffer[] = []
    let total = 0
    function fail() {
      clearTimeout(timer)
      child.kill('SIGKILL')
      reject(new Error('Speech recording could not be decoded'))
    }
    const timer = setTimeout(fail, 15_000)
    child.on('error', fail)
    child.stdin.on('error', fail)
    child.stdout.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > maxPcmBytes) fail()
      else chunks.push(chunk)
    })
    child.on('close', code => {
      clearTimeout(timer)
      if (code !== 0 || !total) reject(new Error('Speech recording could not be decoded'))
      else resolve(Buffer.concat(chunks, total))
    })
    child.stdin.end(bytes)
  })
}
