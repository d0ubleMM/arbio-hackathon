import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import type { Logger } from '@core/contracts'
import { transcribeLocally } from '../../adapters/gradium/local-stt'
import { createGradiumSpeechToText } from '../../adapters/gradium/stt'
import { createPracticeDesk } from './call'

const noopLogger: Logger = { info() {}, warn() {}, error() {} }
const input = z.object({scenario:z.enum(['S05','S09']), answers:z.array(z.string().trim().min(1).max(720)).max(24)}).strict()
export function practiceRoutes(take: () => boolean) {
  const app = new Hono()
  let desk: ReturnType<typeof createPracticeDesk> | undefined
  let decoding = false
  app.use('*', async (c,next) => {
    if (c.req.header('x-requested-with') !== 'backoffice') return c.body(null,403)
    if (!take()) return c.body(null,429)
    await next()
  })
  app.post('/turn', bodyLimit({maxSize:32_768}), async c => {
    const body = input.safeParse(await c.req.json().catch(() => null))
    if (!body.success) return c.body(null,400)
    desk ??= createPracticeDesk()
    return c.json({...desk(body.data.scenario,body.data.answers), voiceAvailable:Boolean(process.env.GRADIUM_API_KEY?.trim() || process.env.LOCAL_WHISPER_MODEL?.trim())})
  })
  app.post('/speech', bodyLimit({maxSize:1_100_000}), async c => {
    if (c.req.header('content-type') !== 'audio/wav') return c.body(null,415)
    const gradiumKey = process.env.GRADIUM_API_KEY?.trim()
    const modelPath = process.env.LOCAL_WHISPER_MODEL?.trim()
    if (!gradiumKey && !modelPath) return c.body(null,503)
    const wave = Buffer.from(await c.req.arrayBuffer())
    // Only accept the single PCM format emitted by the call microphone. No external decoder or disk upload.
    if (wave.length < 46 || wave.length % 2 || wave.toString('ascii',0,4) !== 'RIFF' ||
        wave.readUInt32LE(4) !== wave.length-8 || wave.toString('ascii',8,16) !== 'WAVEfmt ' ||
        wave.readUInt32LE(16) !== 16 || wave.readUInt16LE(20) !== 1 || wave.readUInt16LE(22) !== 1 ||
        wave.readUInt32LE(24) !== 24000 || wave.readUInt16LE(34) !== 16 ||
        wave.toString('ascii',36,40) !== 'data' || wave.readUInt32LE(40) !== wave.length-44) return c.body(null,422)
    if (decoding) return c.body(null,429)
    decoding = true
    try {
      const raw = gradiumKey
        ? (await createGradiumSpeechToText({ apiKey: gradiumKey }, { logger: noopLogger }, { maxInputBytes: 1_100_000, maxAudioSeconds: 35 }).transcribe({ audio: wave, mime: 'audio/wav', languageHint: 'en' })).text
        : await transcribeLocally({modelPath: modelPath!},wave.subarray(44),'en')
      const text = raw.trim()
      if (!text || /^\s*[[(].*[\])]\s*$/.test(text)) return c.body(null,422)
      return c.json({text:text.slice(0,720)})
    } catch { return c.body(null,422) }
    finally { decoding = false }
  })
  return app
}

