import type { Hono } from 'hono'
import type { HttpDeps } from '@core/contracts'
import { isGradiumError } from '../../adapters/gradium/errors'
import { transcribeLocally } from '../../adapters/gradium/local-stt'
import { createLocalSpeechToText } from '../../adapters/gradium/offline-stt'
import { mediaType, readLimited } from './body'
import { staffGrant } from './guards'
import { fail, rateLimited } from './respond'
import { on, type Handler } from './route'
import type { AppEnv } from './types'

// Three audible 20 ms windows keep a silent microphone from producing invented Whisper captions.
function hasVoiceLevel(pcm: Buffer): boolean {
  const windowBytes = 480 * 2
  let audible = 0
  for (let start = 0; start + windowBytes <= pcm.length; start += windowBytes) {
    let square = 0
    for (let i = start; i < start + windowBytes; i += 2) square += pcm.readInt16LE(i) ** 2
    if (square > 480 * 80 ** 2 && ++audible >= 3) return true
  }
  return false
}

/** Transcription only. No question, events or retained audio. Share the local decoder budget across both routes. */
export function registerDictation(app: Hono<AppEnv>, deps: HttpDeps) {
  const maxInputBytes = Math.min(8 * 1024 * 1024, deps.policyRules.media.maxUploadBytes)
  const stt = deps.config.localWhisper && createLocalSpeechToText(deps.config.localWhisper, { logger: deps.logger }, {
    maxInputBytes, maxAudioSeconds: 125,
    transcribe: (config, pcm, lang) => hasVoiceLevel(pcm) ? transcribeLocally(config, pcm, lang) : Promise.resolve(''),
  })
  let busy = 0
  const transcribe: Handler = async c => {
    const lang = c.req.query('lang')
    if (lang !== 'de' && lang !== 'en') return fail(c, 'invalid_request')
    if (!stt) return fail(c, 'unavailable')
    if (busy >= (c.req.query('preview') === '1' ? 1 : 2)) return rateLimited(c, 1)
    const mime = mediaType(c.req.header('content-type'))
    if (!mime.startsWith('audio/')) return fail(c, 'invalid_request', 415)
    busy++
    try {
      const body = await readLimited(c.req.raw, maxInputBytes)
      if (!body.ok) return fail(c, body.reason === 'too_large' ? 'too_large' : 'invalid_request')
      const checked = deps.uploadValidator.validate({ bytes: body.bytes, declaredMime: mime, kind: 'audio' })
      if (!checked.ok) return fail(c, checked.reason === 'too_large' ? 'too_large' : 'invalid_request')
      const { text } = await stt.transcribe({ audio: body.bytes, mime: checked.mime, languageHint: lang })
      // A noise annotation, such as [BLANK_AUDIO], is not a staff answer.
      const words = text.replace(/\[[^\]]*\]|\([^)]*\)/gu, '')
      return c.json({ text: /[\p{L}\p{N}]/u.test(words) ? text : '' })
    } catch (error) {
      if (isGradiumError(error) && error.kind === 'too_large') return fail(c, 'too_large')
      return fail(c, 'unavailable')
    } finally {
      busy--
    }
  }
  on(app, 'staffDictation', c => {
    const grant = staffGrant(c, deps, { mutating: true })
    return grant.ok ? transcribe(c) : grant.response
  })
  // registerDevRoutes installs the direct-loopback guard before this handler.
  if (deps.config.demoMode && deps.demo) on(app, 'devDictation', c =>
    c.req.header('x-requested-with') === 'backoffice' ? transcribe(c) : fail(c, 'forbidden'))
}
