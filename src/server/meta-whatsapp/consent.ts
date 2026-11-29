import type { SpeechToText, TextToSpeech } from '@core/contracts'
import { encodeWav, parseWav } from '../../adapters/gradium/audio'
import type { NativeMedia } from '../phone-handoff/native-media'

const words = {
  de: {
    assistant:
      'Willkommen bei Arbio. Darf unser KI-Assistent Google Gemini deine Stimme für dieses Gespräch verarbeiten? Sag bitte Ja oder Nein.',
    staff:
      'Ich hole die Rezeption dazu. Dürfen wir für das Ticket mitschreiben, was ihr vereinbart? Du kannst später im Chat „Mitschrift stoppen“ schreiben. Sag bitte Ja oder Nein.',
    declined: 'Verstanden. Du erreichst das Team weiterhin in diesem WhatsApp-Chat.',
    noCase:
      'Willkommen bei Arbio. Dieser Anruf ist gerade nicht verfügbar. Schreib uns bitte in diesem WhatsApp-Chat.',
  },
  en: {
    assistant:
      'Welcome to Arbio. May our AI assistant Google Gemini process your voice for this call? Please say yes or no.',
    staff:
      'I will bring in reception. May we take notes of what you agree for the ticket? You can send “stop call notes” in this chat at any time. Please say yes or no.',
    declined: 'Understood. You can reach the team in this WhatsApp chat.',
    noCase: 'Welcome to Arbio. Calling is currently unavailable. Please reach us in this WhatsApp chat.',
  },
}
type Prompt = keyof typeof words.de
export function createMetaPrompts(tts: TextToSpeech) {
  const cache = new Map<string, Promise<{ pcm: Uint8Array; rate: number }>>()
  return async (media: NativeMedia, language: string, prompt: Prompt, active: () => boolean) => {
    const lang = language.startsWith('de') ? 'de' : 'en'
    const key = lang + '/' + prompt
    let audio = cache.get(key)
    if (!audio) {
      // Only these fixed announcements go to the speech synthesizer.
      audio = tts.synthesize({ text: words[lang][prompt], language: lang }).then(({ audio }) => {
        const wav = parseWav(audio)
        if (
          !wav ||
          wav.format !== 1 ||
          wav.channels !== 1 ||
          wav.bitsPerSample !== 16 ||
          wav.dataLength < 2 ||
          wav.dataLength > wav.sampleRate * 2 * 30
        )
          throw Error('Invalid phone announcement')
        return { pcm: audio.slice(wav.dataOffset, wav.dataOffset + wav.dataLength), rate: wav.sampleRate }
      })
      cache.set(key, audio)
      audio.catch(() => cache.delete(key))
    }
    const data = await audio
    if (!active()) return
    media.write(data.pcm, data.rate)
    await media.flushPlayback?.(active)
  }
}

// The consent answer stays on the desk machine. Only an explicit affirmative opens Gemini's microphone.
export async function spokenConsent(
  media: NativeMedia,
  local: SpeechToText,
  language: string,
  active: () => boolean,
) {
  if (!active() || local.ref.provider !== 'whisper.cpp') return false
  const bytes = await new Promise<Buffer | undefined>((resolve) => {
    let finished = false,
      speaking = false,
      silence = 0,
      duration = 0,
      leadBytes = 0
    const lead: Buffer[] = [],
      frames: Buffer[] = []
    const finish = () => {
      if (finished) return
      finished = true
      clearTimeout(deadline)
      media.onAudio(() => {})
      resolve(speaking && active() ? Buffer.concat(frames) : undefined)
    }
    const deadline = setTimeout(finish, 9000)
    media.onClose(finish)
    media.onAudio((frame) => {
      if (finished || !active()) return finish()
      const pcm = Buffer.from(frame)
      let power = 0
      for (let i = 0; i + 1 < pcm.length; i += 2) power += pcm.readInt16LE(i) ** 2
      const voiced = power / Math.max(1, pcm.length / 2) > 160 ** 2
      if (!speaking && !voiced) {
        lead.push(pcm)
        leadBytes += pcm.length
        while (leadBytes > 6400) leadBytes -= lead.shift()!.length
        return
      }
      if (!speaking) {
        speaking = true
        frames.push(...lead)
      }
      frames.push(pcm)
      duration += pcm.length
      silence = voiced ? 0 : silence + pcm.length
      if (silence >= 19_200 || duration >= 128_000) finish()
    })
  })
  if (!bytes?.length || !active()) return false
  const result = await local.transcribe({
    audio: encodeWav(bytes, 16000),
    mime: 'audio/wav',
    languageHint: language,
  })
  const text = result.text
    .toLowerCase()
    .replace(/[.,!?]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return (
    active() &&
    /^(?:ja(?: bitte| gerne| ich stimme zu)?|yes(?: please| i agree)?|ich stimme zu|i agree)$/.test(text)
  )
}
