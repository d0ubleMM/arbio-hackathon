import { readFile } from 'node:fs/promises'
import { describe, expect, it, vi } from 'vitest'
import { TICKET_ARTWORK_SHEET } from '../../shared/ticket-artwork'
import { artworkCacheNamespace, createArtworkProvider, MAX_TICKET_ARTWORK_IMAGE_BYTES } from './provider'
import { artworkDescription, type ArtworkBrief } from './subjects'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR0sAAAAASUVORK5CYII=', 'base64')
const positive: ArtworkBrief = { category: 'heating', subject: ['radiator'], work: [], action: ['repair quote'], stage: 'approval' }
const noFit: ArtworkBrief = { category: 'appliance', subject: ['oven door', 'hinge', 'broken'], work: [], action: [] }

function decision(choice: string, confidence: number, fit: number, probability = confidence) {
  return Response.json({ answers: {
    best_match: { type: 'choice', choice, confidence, probabilities: { [choice]: probability } },
    close_fit: { type: 'noul', noul: fit, confidence: Math.max(fit, 1 - fit) },
  } })
}

function inlineImage(data = png.toString('base64'), mimeType = 'image/png') {
  return { type: 'image', mime_type: mimeType, data }
}

function generated(...parts: object[]) {
  return Response.json({ status: 'completed', steps: [
    { type: 'thought', content: [inlineImage()] },
    { type: 'model_output', content: parts },
  ] })
}

describe('Gemini ticket artwork', () => {
  it('sends the bundled WebP and exact safe description to Decisions and reuses a close match', async () => {
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(decision('heating_quote', 0.95, 0.98))
    const artwork = createArtworkProvider('test-artwork-key', 'gemini-decision-1', send)

    await expect(artwork(positive)).resolves.toEqual({ kind: 'motif', motif: 'heating_quote' })
    expect(send).toHaveBeenCalledTimes(1)
    const [url, request] = send.mock.calls[0]
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/decisions')
    expect(request).toMatchObject({
      method: 'POST', redirect: 'error', signal: expect.any(AbortSignal),
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': 'test-artwork-key' },
    })
    const sheet = await readFile(new URL('../../../web/src/assets/ticket-action.webp', import.meta.url), 'base64')
    const body = JSON.parse(String(request?.body))
    expect(body.input).toEqual([
      { type: 'text', text: artworkDescription(positive) },
      { type: 'image', mime_type: 'image/webp', data: sheet, resolution: 'high' },
    ])
    expect(body.model).toBe('gemini-decision-1')
    expect(Object.keys(body.questions.best_match.criteria)).toEqual([...TICKET_ARTWORK_SHEET.flat(), 'generate_new'])
    expect(body.questions.best_match.criteria.heating_quote).toMatch(/^Row 1, column 1\./)
    expect(body.questions.best_match.criteria.double_booking).toMatch(/^Row 8, column 4\./)
    expect(body.questions.close_fit.type).toBe('noul')
    expect(String(request?.body)).not.toContain('test-artwork-key')
  })

  it.each([
    { choice: 'generate_new', confidence: 0.94, fit: 0.02, probability: 0.94 },
    { choice: 'appliance', confidence: 0.94, fit: 0.10, probability: 0.94 },
    { choice: 'appliance', confidence: 0.34, fit: 0.97, probability: 0.34 },
    { choice: 'appliance', confidence: 0.88, fit: 0.97, probability: 0.30 },
  ])('generates a specific image for a weak catalog result ($choice at $confidence, fit $fit)', async ({ choice, confidence, fit, probability }) => {
    const send = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(decision(choice, confidence, fit, probability))
      .mockResolvedValueOnce(generated({ type: 'text', text: 'Caption' }, inlineImage()))
    const artwork = createArtworkProvider('test-artwork-key', undefined, send)

    await expect(artwork(noFit)).resolves.toEqual({ kind: 'image', bytes: png, mime: 'image/png' })
    expect(send).toHaveBeenCalledTimes(2)
    const [url, request] = send.mock.calls[1]
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/interactions')
    expect(request).toMatchObject({ method: 'POST', redirect: 'error', signal: expect.any(AbortSignal) })
    const body = JSON.parse(String(request?.body))
    expect(body).toMatchObject({
      model: 'gemini-3.1-flash-image',
      store: false,
      response_format: { type: 'image', aspect_ratio: '1:1', image_size: '512' },
    })
    expect(body.input).toContain(artworkDescription(noFit))
  })

  it('rebuilds both provider payloads from drawing terms even for an untyped caller', async () => {
    const send = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(decision('generate_new', 0.99, 0.01))
      .mockResolvedValueOnce(generated(inlineImage()))
    const artwork = createArtworkProvider('test-artwork-key', undefined, send)
    const unexpected = {
      ...noFit, category: 'Private Surname', subject: ['hinge', 'another-person@example.test'],
      action: ['replacement', 'sensitive-code'], stage: 'Guest Name', options: ['private operator memo'],
    }
    await artwork(unexpected as unknown as ArtworkBrief)
    for (const [, request] of send.mock.calls) {
      const body = String(request?.body)
      expect(body).toContain('hinge')
      expect(body).toContain('replacement')
      for (const raw of ['Private Surname', 'example.test', 'sensitive-code', 'Guest Name', 'private operator memo']) {
        expect(body).not.toContain(raw)
      }
    }
  })

  it('does not spend on generation when matching fails or answers are malformed', async () => {
    const send = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('synthetic confidential error detail', { status: 503 }))
      .mockResolvedValueOnce(Response.json({ answers: {} }))
      .mockResolvedValueOnce(decision('unknown', 0.95, 0.95))
    const artwork = createArtworkProvider('test-artwork-key', undefined, send)

    await expect(artwork(positive)).rejects.toThrow(/^Gemini artwork match failed \(HTTP 503\)$/)
    expect(send).toHaveBeenCalledTimes(1)
    await expect(artwork(positive)).rejects.toThrow('Invalid Gemini artwork match response')
    expect(send).toHaveBeenCalledTimes(2)
    await expect(artwork(positive)).rejects.toThrow('Invalid Gemini artwork match choice')
    expect(send).toHaveBeenCalledTimes(3)
  })

  it.each([
    { label: 'SVG', image: () => inlineImage(Buffer.from('<svg/>').toString('base64'), 'image/svg+xml') },
    { label: 'mismatched JPEG', image: () => inlineImage(png.toString('base64'), 'image/jpeg') },
    { label: 'oversized PNG', image: () => inlineImage(Buffer.concat([png, Buffer.alloc(MAX_TICKET_ARTWORK_IMAGE_BYTES)]).toString('base64')) },
    { label: 'image only in a thought step', image: () => ({ type: 'text', text: 'Caption' }) },
    { label: 'malformed base64', image: () => inlineImage(png.toString('base64') + '#') },
  ])('rejects $label output without retrying', async ({ image }) => {
    const send = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(decision('generate_new', 0.95, 0.03))
      .mockResolvedValueOnce(generated(image()))
    const artwork = createArtworkProvider('test-artwork-key', undefined, send)

    await expect(artwork(noFit)).rejects.toThrow('Gemini artwork generation returned no usable image')
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('rejects an oversized Decisions response before starting image generation', async () => {
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ excess: 'x'.repeat(65_536) }))
    const artwork = createArtworkProvider('test-artwork-key', undefined, send)

    await expect(artwork(noFit)).rejects.toThrow('Invalid Gemini artwork match response')
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('rejects an incomplete probability map before paying for image generation', async () => {
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ answers: {
      best_match: { type: 'choice', choice: 'wifi', confidence: 0.95, probabilities: { heating: 0.02 } },
      close_fit: { type: 'noul', noul: 0.95 },
    } }))
    await expect(createArtworkProvider('test', undefined, send)(positive)).rejects.toThrow('Missing Gemini artwork match probability')
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('uses default models for blank settings and skips an inactive second request', async () => {
    const send = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(decision('generate_new', 0.95, 0.02))
      .mockResolvedValueOnce(decision('generate_new', 0.95, 0.02))
      .mockResolvedValueOnce(generated(inlineImage()))
    const artwork = createArtworkProvider('test', ' ', send, '')
    const active = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false)
    await expect(artwork(noFit, active)).rejects.toMatchObject({ reason: 'inactive', phase: 'generation' })
    expect(send).toHaveBeenCalledTimes(1)

    await expect(artwork(noFit)).resolves.toMatchObject({ kind: 'image' })
    expect(JSON.parse(String(send.mock.calls[0]?.[1]?.body)).model).toBe('gemini-decision-1')
    expect(JSON.parse(String(send.mock.calls[2]?.[1]?.body)).model).toBe('gemini-3.1-flash-image')
  })

  it('invalidates persisted artwork when the models change', () => {
    const current = artworkCacheNamespace()
    expect(current).toMatch(/^[a-f0-9]{64}$/)
    expect(artworkCacheNamespace('', ' ')).toBe(current)
    expect(artworkCacheNamespace('other-decision-model')).not.toBe(current)
    expect(artworkCacheNamespace(undefined, 'other-image-model')).not.toBe(current)
  })
})
