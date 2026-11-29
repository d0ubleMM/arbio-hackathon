import { execFile } from 'node:child_process'

export interface LocalWhisperConfig {
  /** Local whisper.cpp model file selected by the operator. */
  modelPath: string
  executable?: string
}

/** Build a PCM16 mono WAV stream for whisper.cpp's stdin. No recording is written to disk. */
function wavHeader(pcmBytes: number): Buffer {
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + pcmBytes, 4)
  header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(24_000, 24)
  header.writeUInt32LE(48_000, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(pcmBytes, 40)
  return header
}

export function transcribeLocally(config: LocalWhisperConfig, pcm: Buffer, languageHint?: string): Promise<string> {
  const lang = languageHint?.toLowerCase().split('-')[0]
  const language = lang && /^[a-z]{2,3}$/.test(lang) ? lang : 'auto'
  return new Promise((resolve, reject) => {
    const child = execFile(config.executable ?? 'whisper-cli', [
      // A regular output basename keeps the stdout segment callback active on piped input.
      // Output files are disabled by leaving all output-format switches unset.
      '-m', config.modelPath, '-l', language, '-np', '-nt', '-of', 'speech', '-f', '-',
    ], { timeout: 120_000, killSignal: 'SIGKILL', maxBuffer: 512_000 }, (error, stdout) => {
      if (error) reject(new Error('Local speech transcription failed'))
      else resolve(stdout.trim())
    })
    // A decoder can exit before consuming the input, e.g. if the model cannot be loaded.
    child.stdin?.on('error', () => {})
    child.stdin?.write(wavHeader(pcm.byteLength))
    child.stdin?.end(pcm)
  })
}
