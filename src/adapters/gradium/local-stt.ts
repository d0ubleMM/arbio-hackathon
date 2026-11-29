import { execFile } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, join, sep } from 'node:path'

export interface LocalWhisperConfig {
  /** Local whisper.cpp model file selected by the operator. */
  modelPath: string
  executable?: string
}

function readableFile(path: string, mode: number): boolean {
  try {
    accessSync(path, mode)
    return statSync(path).isFile()
  } catch { return false }
}

export function canExecuteLocally(file: string): boolean {
  const paths = file.includes(sep) ? [file] : (process.env.PATH ?? '').split(delimiter).filter(Boolean).map(dir => join(dir, file))
  return paths.some(path => readableFile(path, constants.X_OK))
}

export function localSpeechReady(config?: LocalWhisperConfig): config is LocalWhisperConfig {
  return !!config && readableFile(config.modelPath, constants.R_OK) && canExecuteLocally(config.executable?.trim() || 'whisper-cli')
}

export interface LocalSpeechResult {
  text: string
  detectedLanguage?: { language: string; confidence: number }
}

interface LocalSpeechOptions {
  sampleRate?: 16_000 | 24_000
  signal?: AbortSignal
}

const minimumLanguageConfidence = 0.80

export function speechLanguage(hint: string | undefined, detected: LocalSpeechResult['detectedLanguage']): string | undefined {
  return detected && /^[a-z]{2,3}$/i.test(detected.language) && detected.confidence >= minimumLanguageConfidence && detected.confidence <= 1
    ? detected.language
    : hint
}

export function spokenWords(text: string): string {
  const cleaned = text
    .replace(/\[\s*(?:blank[_ ]audio|no speech|silence|music|noise|musik|stille)\s*\]/gi, ' ')
    .replace(/\(\s*(?:blank[_ ]audio|no speech|silence|music|noise|musik|stille)\s*\)|<\|nospeech\|>/gi, ' ')
    .trim()
  const speech = cleaned.replace(/\[[^\]\r\n]{1,160}\]|\([^)\r\n]{1,160}\)/g, '')
  return /[\p{L}\p{N}]/u.test(speech) ? cleaned : ''
}

/** Build a PCM16 mono WAV stream for whisper.cpp's stdin. No recording is written to disk. */
function wavHeader(pcmBytes: number, sampleRate: number): Buffer {
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + pcmBytes, 4)
  header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(pcmBytes, 40)
  return header
}

function runWhisper(
  config: LocalWhisperConfig, pcm: Buffer, languageHint?: string,
  options: LocalSpeechOptions & { detectLanguage?: boolean } = {},
): Promise<LocalSpeechResult> {
  const lang = languageHint?.toLowerCase().split('-')[0]
  const language = !options.detectLanguage && lang && /^[a-z]{2,3}$/.test(lang) ? lang : 'auto'
  return new Promise((resolve, reject) => {
    const child = execFile(config.executable?.trim() || 'whisper-cli', [
      // A regular output basename keeps the stdout segment callback active on piped input.
      // Output files are disabled by leaving all output-format switches unset.
      '-m', config.modelPath, '-l', language, ...(options.detectLanguage ? [] : ['-np']), '-nt', '-of', 'speech', '-f', '-',
    ], { timeout: 120_000, killSignal: 'SIGKILL', maxBuffer: 512_000, signal: options.signal }, (error, stdout, stderr) => {
      if (error) { reject(new Error('Local speech transcription failed')); return }
      const detection = options.detectLanguage && !/model is not multilingual/i.test(stderr)
        ? /^whisper_full(?:_with_state)?: auto-detected language: ([a-z]{2,3}) \(p\s*=\s*(\d(?:\.\d+)?)\)\s*$/m.exec(stderr)
        : null
      resolve({ text: stdout.trim(), ...(detection && { detectedLanguage: { language: detection[1], confidence: Number(detection[2]) } }) })
    })
    // A decoder can exit before consuming the input, e.g. if the model cannot be loaded.
    child.stdin?.on('error', () => {})
    child.stdin?.write(wavHeader(pcm.byteLength, options.sampleRate ?? 24_000))
    child.stdin?.end(pcm)
  })
}

export async function transcribeLocally(
  config: LocalWhisperConfig, pcm: Buffer, languageHint?: string,
  options?: LocalSpeechOptions,
): Promise<string> {
  return (await runWhisper(config, pcm, languageHint, options)).text
}

export async function transcribeGuestLocally(
  config: LocalWhisperConfig, pcm: Buffer, options?: LocalSpeechOptions & { languageHint?: string },
): Promise<LocalSpeechResult> {
  const result = await runWhisper(config, pcm, undefined, { ...options, detectLanguage: true })
  const language = options?.languageHint?.toLowerCase().split('-')[0]
  const detected = result.detectedLanguage
  if (!detected || !language || !/^[a-z]{2,3}$/.test(language) ||
      detected.confidence >= minimumLanguageConfidence || detected.language === language) return result
  try {
    const text = await transcribeLocally(config, pcm, language, options)
    return spokenWords(text) ? { ...result, text } : result
  } catch (error) {
    if (options?.signal?.aborted) throw error
    return result
  }
}
