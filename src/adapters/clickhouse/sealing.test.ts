import { createDecipheriv, hkdfSync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { createPayloadSealer, SealError } from './sealing'

const SECRET = 'a3f1c9e07b2d4f6a8c0e1b3d5f7a9c1e3b5d7f9a1c3e5b7d9f1a3c5e7b9d1f3a'
const CONTEXT = { id: 'event_7', seq: 7 }
const PLAINTEXT = JSON.stringify({ payload: { type: 'guest.message_received', text: 'Der Wasserhahn tropft 💧' } })

function flipBit(sealed: string, byteIndex: number): string {
  const raw = Buffer.from(sealed, 'base64')
  const index = byteIndex < 0 ? raw.length + byteIndex : byteIndex
  raw[index] = (raw[index] ?? 0) ^ 0x01
  return raw.toString('base64')
}

describe('payload sealing', () => {
  const sealer = createPayloadSealer(SECRET)

  it('opens what it sealed, including text outside ASCII', () => {
    expect(sealer.open(sealer.seal(PLAINTEXT, CONTEXT), CONTEXT)).toBe(PLAINTEXT)
    expect(sealer.open(sealer.seal('', CONTEXT), CONTEXT)).toBe('')
  })

  it('stores base64 of a 12-byte nonce, the ciphertext and a 16-byte tag', () => {
    const sealed = sealer.seal(PLAINTEXT, CONTEXT)
    const raw = Buffer.from(sealed, 'base64')
    expect(raw.toString('base64')).toBe(sealed)
    expect(raw.length).toBe(12 + Buffer.byteLength(PLAINTEXT, 'utf8') + 16)
    expect(sealed).not.toContain('Wasserhahn')
    expect(raw.toString('latin1')).not.toContain('guest.message_received')
  })

  it('uses a fresh nonce for every event', () => {
    const nonces = new Set<string>()
    const sealedValues = new Set<string>()
    for (let i = 0; i < 200; i += 1) {
      const sealed = sealer.seal(PLAINTEXT, CONTEXT)
      sealedValues.add(sealed)
      nonces.add(Buffer.from(sealed, 'base64').subarray(0, 12).toString('hex'))
    }
    expect(nonces.size).toBe(200)
    expect(sealedValues.size).toBe(200)
  })

  // Pins the stored format. If this test has to change, existing logs can no longer be read.
  it('is AES-256-GCM under an HKDF-SHA256 key with id and seq as additional authenticated data', () => {
    const raw = Buffer.from(sealer.seal(PLAINTEXT, CONTEXT), 'base64')
    const key = Buffer.from(hkdfSync('sha256', Buffer.from(SECRET, 'utf8'), 'arbio-case-engine/clickhouse/events', 'payload_enc/aes-256-gcm/v1', 32))
    const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12), { authTagLength: 16 })
    decipher.setAAD(Buffer.from('arbio-event-v1\n7\nevent_7', 'utf8'))
    decipher.setAuthTag(raw.subarray(raw.length - 16))
    const opened = Buffer.concat([decipher.update(raw.subarray(12, raw.length - 16)), decipher.final()]).toString('utf8')
    expect(opened).toBe(PLAINTEXT)
    expect(key.equals(Buffer.from(SECRET, 'utf8').subarray(0, 32))).toBe(false)
  })

  it('does not open for another id or another seq', () => {
    const sealed = sealer.seal(PLAINTEXT, CONTEXT)
    expect(() => sealer.open(sealed, { id: 'event_8', seq: 7 })).toThrow(SealError)
    expect(() => sealer.open(sealed, { id: 'event_7', seq: 8 })).toThrow(SealError)
    // id and seq cannot be shifted into one another
    expect(() => sealer.open(sealer.seal(PLAINTEXT, { id: '2\nx', seq: 1 }), { id: 'x', seq: 12 })).toThrow(SealError)
  })

  it('does not open after any change to nonce, ciphertext or tag', () => {
    const sealed = sealer.seal(PLAINTEXT, CONTEXT)
    for (const index of [0, 11, 12, 30, -17, -16, -1]) {
      expect(() => sealer.open(flipBit(sealed, index), CONTEXT), `byte ${index}`).toThrow(SealError)
    }
  })

  it('does not open truncated, extended, empty or non-base64 values', () => {
    const sealed = sealer.seal(PLAINTEXT, CONTEXT)
    const raw = Buffer.from(sealed, 'base64')
    const candidates = [
      '',
      'AAAA',
      raw.subarray(0, 27).toString('base64'),
      raw.subarray(0, raw.length - 1).toString('base64'),
      Buffer.concat([raw, Buffer.from([0])]).toString('base64'),
      `${sealed} `,
      `*${sealed.slice(1)}`,
      PLAINTEXT,
    ]
    for (const candidate of candidates) expect(() => sealer.open(candidate, CONTEXT)).toThrow(SealError)
  })

  it('does not open with a key derived from another secret', () => {
    const other = createPayloadSealer(`${SECRET.slice(0, -1)}b`)
    expect(() => other.open(sealer.seal(PLAINTEXT, CONTEXT), CONTEXT)).toThrow(SealError)
  })

  it('says nothing about why a value did not open', () => {
    try {
      sealer.open('AAAA', CONTEXT)
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(SealError)
      expect(String(error)).toBe('SealError: sealed value failed authentication')
    }
  })

  it('refuses a missing or short secret and flags a weak one', () => {
    expect(() => createPayloadSealer('')).toThrow(/at least 16 characters/)
    expect(() => createPayloadSealer('short')).toThrow(/at least 16 characters/)
    const notAString: unknown = undefined
    expect(() => createPayloadSealer(notAString as string)).toThrow(/at least 16 characters/)
    expect(createPayloadSealer('sixteen-chars-ok').weakSecret).toBe(true)
    expect(sealer.weakSecret).toBe(false)
  })

  it('never puts the secret into an error', () => {
    const short = 'hunter2-hunter2'
    expect(() => createPayloadSealer(short)).toThrow()
    try {
      createPayloadSealer(short)
    } catch (error) {
      expect(String(error)).not.toContain(short)
    }
  })
})
