import { describe, expect, it } from 'vitest'
import { createSdkGeminiApi } from './client'
import { prepareMedia, selectItems } from './media'
import { TEST_API_KEY, video } from './testkit'

/**
 * The SDK-backed client over a fake transport: no network. The transport plays the Files API as the SDK
 * uses it (start of a resumable upload, upload and finalize, then GET until the file leaves PROCESSING).
 */
function filesTransport(stateAfterUpload: string, stateWhenPolled: string): { fetch: typeof fetch; calls: string[] } {
  const calls: string[] = []
  const file = { name: 'files/probe123', uri: 'https://generativelanguage.googleapis.com/v1beta/files/probe123', mimeType: 'video/mp4' }
  const json = (body: unknown, headers: Record<string, string> = {}): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', ...headers } })
  const fetchImpl: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : undefined
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const method = (init?.method ?? request?.method ?? 'GET').toUpperCase()
    expect(new URL(url).origin).toBe('https://generativelanguage.googleapis.com')
    expect(init?.redirect ?? request?.redirect).toBe('error')
    const command = new Headers(init?.headers ?? request?.headers).get('x-goog-upload-command') ?? ''
    calls.push(`${method} ${new URL(url).pathname} ${command}`.trim())
    if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError')
    if (command === 'start') return json({}, { 'x-goog-upload-url': 'https://generativelanguage.googleapis.com/upload/v1beta/files?upload_id=1' })
    if (command.includes('finalize')) return json({ file: { ...file, state: stateAfterUpload } }, { 'x-goog-upload-status': 'final' })
    if (method === 'GET') return json({ ...file, state: stateWhenPolled })
    return json({})
  }
  return { fetch: fetchImpl, calls }
}

describe('uploadFile of the SDK client (models-11)', () => {
  const clip = selectItems([video('clip')], 4)

  it('reports the file as soon as the provider has it, so a deadline during processing still leaves a name to delete', async () => {
    const transport = filesTransport('PROCESSING', 'PROCESSING')
    const api = createSdkGeminiApi(TEST_API_KEY, transport.fetch)
    const uploadedNames: string[] = []
    const controller = new AbortController()
    // Stands for runtime.timeouts.uploadMs (60 s in production): it passes after the first poll.
    const deadline = setTimeout(() => controller.abort(), 1400)
    try {
      await expect(prepareMedia(api, clip, uploadedNames, controller.signal)).rejects.toMatchObject({ kind: 'timeout' })
    } finally {
      clearTimeout(deadline)
    }
    expect(transport.calls.some((call) => call.includes('finalize'))).toBe(true)
    expect(transport.calls.some((call) => call.startsWith('GET') && call.includes('files/probe123'))).toBe(true)
    expect(uploadedNames).toEqual(['files/probe123'])

    // The name is what deleteFile needs.
    await api.deleteFile?.('files/probe123', { signal: new AbortController().signal })
    expect(transport.calls.some((call) => call.startsWith('DELETE') && call.includes('files/probe123'))).toBe(true)
  }, 10_000)

  it('reports the file also when the provider then fails to process it', async () => {
    const transport = filesTransport('PROCESSING', 'FAILED')
    const api = createSdkGeminiApi(TEST_API_KEY, transport.fetch)
    const uploadedNames: string[] = []
    await expect(prepareMedia(api, clip, uploadedNames, new AbortController().signal)).rejects.toMatchObject({ kind: 'bad_request', code: 'file_processing_failed' })
    expect(uploadedNames).toEqual(['files/probe123'])
  }, 10_000)

  it('returns name and address of a file that is ready, and reports it once', async () => {
    const transport = filesTransport('ACTIVE', 'ACTIVE')
    const api = createSdkGeminiApi(TEST_API_KEY, transport.fetch)
    const created: string[] = []
    const file = await api.uploadFile?.({ bytes: clip[0]?.input.bytes ?? new Uint8Array(), mimeType: 'video/mp4' }, { signal: new AbortController().signal, onCreated: (name) => created.push(name) })
    expect(file).toEqual({ name: 'files/probe123', uri: 'https://generativelanguage.googleapis.com/v1beta/files/probe123' })
    expect(created).toEqual(['files/probe123'])
  })
})
