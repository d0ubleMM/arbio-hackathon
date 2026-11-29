import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createContactTransport, configuredContacts } from './provider'
import { createHarness } from '../http/test-support'

it('builds a native WhatsApp leg and starts scoped transcription only via the recording operation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'arbio-contact-test-'))
  try {
    const key = join(dir, 'fixture.pem'),
      leg = randomUUID(),
      id = randomUUID(),
      desk = randomUUID(),
      cid = 'CON-' + randomUUID()
    const pair = generateKeyPairSync('rsa', { modulusLength: 2048 })
    writeFileSync(key, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
    const requests: { url: string; body: Record<string, unknown> | undefined }[] = []
    const origin = 'https://desk.example'
    const provider = createContactTransport(
      {
        applicationId: 'fixture-app',
        apiKey: 'test',
        signature: 'test',
        privateKeyPath: key,
        origin,
        number: '447700900000',
        endpoint: { type: 'app', user: 'operator' },
      },
      createHarness().logger,
      async (url, options) => {
        expect(new Headers(options?.headers).get('authorization')).toMatch(/^Bearer /)
        requests.push({
          url: String(url),
          body: typeof options?.body === 'string' ? JSON.parse(options.body) : undefined,
        })
        return Response.json(
          String(url).includes('/v1/files/')
            ? {
                channels: [
                  { transcript: [{ timestamp: 1, sentence: 'The engineer is on the way.' }] },
                  { transcript: [{ timestamp: 0, sentence: 'When can you come?' }] },
                ],
              }
            : { uuid: leg, message_uuid: leg },
        )
      },
    )
    expect(await provider.permission('447700900001')).toBe(leg)
    expect(await provider.dial('447700900001', id)).toBe(leg)
    await provider.prompt(desk, '101010', 'de')
    await provider.record(cid, id, 'de')
    expect(requests[0]!.body).toMatchObject({ channel: 'whatsapp', custom: { type: 'call_permission_request' } })
    expect(requests[1]!.body).toMatchObject({
      to: [{ type: 'whatsapp', number: '447700900001' }],
      from: { type: 'whatsapp', number: '447700900000' },
    })
    expect(requests[2]!.url).toContain('/calls/' + desk + '/talk')
    expect(requests[3]).toMatchObject({
      url: 'https://api.nexmo.com/v1/conversations/' + cid + '/record',
      body: {
        action: 'start',
        split: 'conversation',
        transcription: { language: 'de-DE', event_url: [origin + '/api/contact-calls/provider/' + id + '/transcript'] },
      },
    })
    expect(await provider.transcript('https://api-eu.nexmo.com/v1/files/' + randomUUID())).toEqual([
      { speaker: 'staff', text: 'When can you come?' },
      { speaker: 'contact', text: 'The engineer is on the way.' },
    ])
    await expect(provider.transcript('https://invalid.example/v1/files/' + randomUUID())).rejects.toThrow()
    expect(requests).toHaveLength(5)
    expect(configuredContacts('{', createHarness().logger).size).toBe(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
