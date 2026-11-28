// Run: node --env-file-if-exists=.env --import tsx scripts/gradium-audition.ts de
import { mkdir, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { createGradiumTextToSpeech } from '../src/adapters/gradium/guest-speech'

const lines = {
  de: 'Hi, ich bin für dich da. Erzähl mir kurz, was in deiner Wohnung los ist. Dann schauen wir gemeinsam, wie wir dir helfen können.',
  en: 'Hi, I’m here to help. Tell me what’s happening in your apartment, and we’ll work through it together.',
}
const language = process.argv[2] ?? 'de'
if (language !== 'de' && language !== 'en') throw new Error('Choose de or en.')
const apiKey = process.env.GRADIUM_API_KEY?.trim()
if (!apiKey) throw new Error('Set GRADIUM_API_KEY in the project .env to generate a voice sample.')

const voice = createGradiumTextToSpeech({ apiKey, voiceId: process.env.GRADIUM_VOICE_ID || undefined }, {
  logger: { info() {}, warn() {}, error() {} },
})
const { audio } = await voice.synthesize({ language, text: lines[language] })
const dir = new URL('../var/voice/', import.meta.url)
await mkdir(dir, { recursive: true })
const file = new URL(`arbio-${language}.wav`, dir)
await writeFile(file, audio)
console.log(fileURLToPath(file))
