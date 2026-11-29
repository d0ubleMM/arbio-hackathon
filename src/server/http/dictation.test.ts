import { beforeEach, describe, expect, it, vi } from 'vitest'
import { encodeWav } from '../../adapters/gradium/audio'
import { transcribeLocally } from '../../adapters/gradium/local-stt'
import { createHarness, type Harness } from './test-support'

vi.mock('../../adapters/gradium/local-stt', () => ({ transcribeLocally: vi.fn() }))
const recognizer = vi.mocked(transcribeLocally)
const configured = { LOCAL_WHISPER_MODEL: 'test-model' }
const backoffice = { 'x-requested-with': 'backoffice' }
function audio(silent: boolean) {
  const pcm = Buffer.alloc(24_000 * 2)
  if (!silent) for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(i % 12 < 6 ? 1000 : -1000, i)
  return Uint8Array.from(encodeWav(pcm, 24_000))
}
function post(h: Harness, path: string, headers: Record<string, string>, silent = false) {
  return h.app.fetch(new Request('http://localhost/api/' + path, {
    method: 'POST', headers: { 'content-type': 'audio/wav', ...headers }, body: audio(silent),
  }))
}

describe('staff inbox dictation', () => {
  beforeEach(() => { recognizer.mockReset() })

  it('requires a staff session and the back-office header, and keeps fixture dictation local to demo mode', async () => {
    const h = createHarness({ env: configured })
    const cookie = await h.staffCookie()
    expect((await post(h, 'staff/dictation?lang=de', backoffice)).status).toBe(401)
    expect((await post(h, 'staff/dictation?lang=de', { cookie })).status).toBe(403)
    expect((await post(h, 'dev/dictation?lang=de', {})).status).toBe(403)
    expect((await post(h, 'dev/dictation?lang=de', { ...backoffice, host: 'desk.example' })).status).toBe(403)
    expect((await post(createHarness({ demo: false }), 'dev/dictation?lang=de', backoffice)).status).toBe(404)
    expect((await post(createHarness(), 'dev/dictation?lang=de', backoffice)).status).toBe(503)
    expect(recognizer).not.toHaveBeenCalled()
  })

  it('returns only recognized words and never changes a question on preview or final release', async () => {
    const h = createHarness({ env: configured })
    recognizer.mockResolvedValueOnce('Spoken words.')
    const cookie = await h.staffCookie()
    const response = await post(h, 'staff/dictation?lang=en', { cookie, ...backoffice })
    expect(await response.json()).toEqual({ text: 'Spoken words.' })
    expect(recognizer.mock.calls[0]?.[2]).toBe('en')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await (await post(h, 'dev/dictation?lang=de&preview=1', backoffice, true)).json()).toEqual({ text: '' })
    expect(recognizer).toHaveBeenCalledTimes(1)
    recognizer.mockResolvedValueOnce('[BLANK_AUDIO]')
    expect(await (await post(h, 'dev/dictation?lang=de', backoffice)).json()).toEqual({ text: '' })
    expect(h.engine.events).toHaveLength(0)
    expect(h.engine.calls).toHaveLength(0)
  })

  it('reserves capacity for the complete answer while a preview is decoding', async () => {
    const h = createHarness({ env: configured })
    let finishPreview!: (text: string) => void
    const first = new Promise<string>(resolve => { finishPreview = resolve })
    recognizer.mockReturnValueOnce(first).mockResolvedValueOnce('Full take.')
    const preview = post(h, 'dev/dictation?lang=en&preview=1', backoffice)
    await vi.waitFor(() => expect(recognizer).toHaveBeenCalledTimes(1))
    expect((await post(h, 'dev/dictation?lang=en&preview=1', backoffice)).status).toBe(429)
    expect(await (await post(h, 'dev/dictation?lang=en', backoffice)).json()).toEqual({ text: 'Full take.' })
    finishPreview('Preview.')
    expect(await (await preview).json()).toEqual({ text: 'Preview.' })
  })

  it('uses Gradium STT whenever GRADIUM_API_KEY is configured and skips silent audio', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        `${JSON.stringify({ type: 'text', text: 'Freigabe', start_s: 0.1 })}\n${JSON.stringify({ type: 'text', text: 'erteilt', start_s: 0.3 })}\n`,
        { status: 200, headers: { 'content-type': 'application/x-ndjson' } },
      ),
    )
    try {
      const h = createHarness({ env: { GRADIUM_API_KEY: 'test-gradium-key' } })
      const cookie = await h.staffCookie()
      const silent = await post(h, 'staff/dictation?lang=de', { cookie, ...backoffice }, true)
      expect(silent.status).toBe(200)
      expect(await silent.json()).toEqual({ text: '' })
      expect(fetchSpy).not.toHaveBeenCalled()

      const spoken = await post(h, 'staff/dictation?lang=de', { cookie, ...backoffice }, false)
      expect(spoken.status).toBe(200)
      expect(await spoken.json()).toEqual({ text: 'Freigabe erteilt' })
      expect(fetchSpy).toHaveBeenCalledTimes(1)
      expect(recognizer).not.toHaveBeenCalled()
    } finally {
      fetchSpy.mockRestore()
    }
  })
})
