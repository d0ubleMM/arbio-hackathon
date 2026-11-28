import { describe, expect, it } from 'vitest'
import type { ChannelMediaRef, VonageConfig } from '@core/contracts'
import { VonageError } from './errors'
import { VONAGE_MEDIA_HOST_SUFFIXES, allowedMediaUrl } from './media'
import { createVonageMessaging, type VonageMessagingOptions } from './messaging'
import { decodeBearer, fakeFetch, fixedNow, keyReader, recordingLogger, testConfig, testKeys, type FetchHandler } from './testing'

/** The URL of the Secure Inbound Media guide. */
const DOCUMENTED_URL = 'https://api-us.nexmo.com/v3/media/1b456509-974c-458b-aafa-45fc48a4d976'
const OGG = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0, 2, 0, 0])

const voiceNote = (url: string = DOCUMENTED_URL): ChannelMediaRef => ({ kind: 'audio', url })
const bytesResponse = (bytes: Uint8Array, headers: Record<string, string> = { 'content-type': 'audio/ogg; codecs=opus' }, status = 200) =>
  new Response(Buffer.from(bytes), { status, headers })

function setup(handler: FetchHandler, options: VonageMessagingOptions = {}, config: Partial<VonageConfig> = {}) {
  const logger = recordingLogger()
  const http = fakeFetch(handler)
  const channel = createVonageMessaging(testConfig(config), { logger }, { fetch: http.fetch, readPrivateKey: keyReader().read, now: fixedNow, ...options })
  return { channel, logger, http }
}

async function failure(promise: Promise<unknown>): Promise<VonageError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof VonageError) return error
    throw error
  }
  throw new Error('expected the download to fail')
}

describe('media host allow-list', () => {
  it('is one constant with the provider domains', () => {
    expect(VONAGE_MEDIA_HOST_SUFFIXES).toEqual(['.nexmo.com', '.vonage.com'])
  })

  it('allows https URLs on provider hosts', () => {
    for (const url of [
      DOCUMENTED_URL,
      'https://api.nexmo.com/v3/media/1b456509-974c-458b-aafa-45fc48a4d976',
      'https://api-eu.nexmo.com/v3/media/abc',
      'https://api-eu.vonage.com/v3/media/abc',
      'https://API-US.NEXMO.COM/v3/media/abc',
      'https://api.nexmo.com:443/v3/media/abc',
    ]) {
      expect(allowedMediaUrl(url)?.protocol).toBe('https:')
    }
  })

  it('refuses everything else', () => {
    for (const url of [
      'http://api.nexmo.com/v3/media/abc',
      'https://example.com/image.jpg',
      'https://169.254.169.254/latest/meta-data/',
      'https://127.0.0.1/v3/media/abc',
      'https://[::1]/v3/media/abc',
      'https://localhost/v3/media/abc',
      'https://internal.service/v3/media/abc',
      'https://api.nexmo.com.evil.example/v3/media/abc',
      'https://evilnexmo.com/v3/media/abc',
      'https://nexmo.com/v3/media/abc',
      'https://nexmo.com.evil.example/v3/media/abc',
      'https://api.nexmo.com@evil.example/v3/media/abc',
      'https://user:pass@api.nexmo.com/v3/media/abc',
      'https://api.nexmo.com:8443/v3/media/abc',
      'https://evil.example/.nexmo.com/v3/media/abc',
      'https://evil.example/?x=.nexmo.com',
      'https://evil.example#.nexmo.com',
      'file:///etc/passwd',
      'ftp://api.nexmo.com/v3/media/abc',
      'data:text/plain,hello',
      '//api.nexmo.com/v3/media/abc',
      '/v3/media/abc',
      'not a url',
      '',
    ]) {
      expect(allowedMediaUrl(url), url).toBeUndefined()
    }
  })
})

describe('vonage media download', () => {
  it('returns bytes and mime type, authenticated with the application JWT', async () => {
    const { channel, http } = setup(() => bytesResponse(OGG))
    const media = await channel.downloadMedia(voiceNote())
    expect(media.mime).toBe('audio/ogg')
    expect(Array.from(media.bytes)).toEqual(Array.from(OGG))
    expect(http.calls).toHaveLength(1)
    expect(http.calls[0]).toMatchObject({ url: DOCUMENTED_URL, method: 'GET', redirect: 'manual' })
    expect(decodeBearer(http.calls[0]?.headers.authorization, testKeys().publicKey).signatureValid).toBe(true)
  })

  it('does not touch the network for a URL outside the allow-list', async () => {
    for (const url of ['https://example.com/image.jpg', 'http://169.254.169.254/latest/meta-data/', 'https://api.nexmo.com.evil.example/v3/media/x']) {
      const { channel, http, logger } = setup(() => bytesResponse(OGG))
      const error = await failure(channel.downloadMedia({ kind: 'image', url }))
      expect(error).toMatchObject({ kind: 'media_rejected', retryable: false, code: 'url_not_allowed', operation: 'media.download' })
      expect(http.calls).toEqual([])
      expect(logger.entries).toEqual([{ level: 'warn', message: 'vonage media download refused', fields: { reason: 'url_not_allowed' } }])
      expect(logger.text()).not.toContain('example')
    }
  })

  it('sends the token only to the documented media endpoint of an API host', async () => {
    const elsewhere = ['https://messages-sandbox.nexmo.com/v3/media/abc', 'https://api.nexmo.com/v2/applications', 'https://developer.vonage.com/v3/media/abc']
    for (const url of elsewhere) {
      const { channel, http } = setup(() => bytesResponse(OGG))
      await channel.downloadMedia(voiceNote(url))
      expect(http.calls[0]?.headers).not.toHaveProperty('authorization')
    }
  })

  it('tries once more without the token when it is refused (media of the shared sandbox)', async () => {
    const { channel, http } = setup((call) => (call.headers.authorization === undefined ? bytesResponse(OGG) : new Response('', { status: 401 })))
    const media = await channel.downloadMedia(voiceNote())
    expect(media.bytes).toHaveLength(OGG.length)
    expect(http.calls.map((call) => call.headers.authorization !== undefined)).toEqual([true, false])
  })

  it('reports rejected credentials when the download stays unauthorised', async () => {
    const { channel, http } = setup(() => new Response('', { status: 401 }))
    expect(await failure(channel.downloadMedia(voiceNote()))).toMatchObject({ kind: 'auth', retryable: false, status: 401 })
    expect(http.calls).toHaveLength(2)
  })

  it('downloads without a token when the private key is unusable', async () => {
    const { channel, http } = setup(() => bytesResponse(OGG), { readPrivateKey: () => 'broken' })
    await channel.downloadMedia(voiceNote())
    expect(http.calls[0]?.headers).not.toHaveProperty('authorization')
  })

  it('refuses a file whose declared length is over the limit before reading it', async () => {
    const { channel } = setup(() => bytesResponse(OGG, { 'content-length': '999999', 'content-type': 'video/mp4' }), { maxMediaBytes: 1000 })
    expect(await failure(channel.downloadMedia(voiceNote()))).toMatchObject({ kind: 'media_rejected', code: 'too_large', retryable: false })
  })

  it('stops reading when more arrives than the limit allows, whatever the header says', async () => {
    let pulled = 0
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1
        controller.enqueue(new Uint8Array(400))
      },
    })
    const { channel } = setup(() => new Response(endless, { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': '10' } }), { maxMediaBytes: 1000 })
    expect(await failure(channel.downloadMedia({ kind: 'video', url: DOCUMENTED_URL }))).toMatchObject({ kind: 'media_rejected', code: 'too_large' })
    expect(pulled).toBeLessThan(10)
  })

  it('accepts a file exactly at the limit', async () => {
    const { channel } = setup(() => bytesResponse(new Uint8Array(1000)), { maxMediaBytes: 1000 })
    expect((await channel.downloadMedia(voiceNote())).bytes).toHaveLength(1000)
  })

  it('normalises the served type and falls back when there is none', async () => {
    const served = async (headers: Record<string, string>, ref: ChannelMediaRef = voiceNote()) =>
      (await setup(() => bytesResponse(OGG, headers)).channel.downloadMedia(ref)).mime
    expect(await served({ 'content-type': 'IMAGE/JPEG' })).toBe('image/jpeg')
    expect(await served({ 'content-type': 'audio/ogg; codecs=opus' })).toBe('audio/ogg')
    expect(await served({})).toBe('application/octet-stream')
    expect(await served({ 'content-type': 'nonsense' }, { kind: 'audio', url: DOCUMENTED_URL, mime: 'audio/ogg' })).toBe('audio/ogg')
  })

  it('follows a redirect to another provider host', async () => {
    const target = 'https://api-eu.nexmo.com/v3/media/1b456509-974c-458b-aafa-45fc48a4d976'
    const { channel, http } = setup((call) =>
      call.url === DOCUMENTED_URL ? new Response(null, { status: 302, headers: { location: target } }) : bytesResponse(OGG),
    )
    await channel.downloadMedia(voiceNote())
    expect(http.calls.map((call) => call.url)).toEqual([DOCUMENTED_URL, target])
  })

  it('does not carry the token along when a redirect leaves the media endpoint', async () => {
    const target = 'https://files.nexmo.com/download/1b456509'
    const { channel, http } = setup((call) =>
      call.url === DOCUMENTED_URL ? new Response(null, { status: 302, headers: { location: '//files.nexmo.com/download/1b456509' } }) : bytesResponse(OGG),
    )
    await channel.downloadMedia(voiceNote())
    expect(http.calls.map((call) => [call.url, call.headers.authorization !== undefined])).toEqual([
      [DOCUMENTED_URL, true],
      [target, false],
    ])
  })

  it('refuses a redirect that leaves the allow-list', async () => {
    for (const location of ['http://169.254.169.254/latest/meta-data/', 'https://storage.example.com/file', 'http://api.nexmo.com/v3/media/abc']) {
      const { channel, http, logger } = setup(() => new Response(null, { status: 302, headers: { location } }))
      expect(await failure(channel.downloadMedia(voiceNote()))).toMatchObject({ kind: 'media_rejected', code: 'redirect_not_allowed', retryable: false })
      expect(http.calls).toHaveLength(1)
      expect(logger.entries).toContainEqual({ level: 'warn', message: 'vonage media download refused', fields: { reason: 'redirect_not_allowed' } })
    }
  })

  it('gives up on a redirect loop', async () => {
    const { channel, http } = setup(() => new Response(null, { status: 302, headers: { location: DOCUMENTED_URL } }))
    expect(await failure(channel.downloadMedia(voiceNote()))).toMatchObject({ kind: 'media_rejected', code: 'too_many_redirects' })
    expect(http.calls).toHaveLength(4)
  })

  it('maps provider answers: gone is final, overload and server errors can be retried', async () => {
    const status = async (code: number) => failure(setup(() => new Response('', { status: code })).channel.downloadMedia(voiceNote()))
    expect(await status(404)).toMatchObject({ kind: 'invalid_request', retryable: false, code: 'media_gone', status: 404 })
    expect(await status(410)).toMatchObject({ kind: 'invalid_request', retryable: false, code: 'media_gone' })
    expect(await status(429)).toMatchObject({ kind: 'rate_limited', retryable: true })
    expect(await status(500)).toMatchObject({ kind: 'provider', retryable: true })
  })

  it('treats a broken connection as retryable', async () => {
    const { channel } = setup(() => {
      throw new TypeError('fetch failed')
    })
    expect(await failure(channel.downloadMedia(voiceNote()))).toMatchObject({ kind: 'network', retryable: true })
  })
})
