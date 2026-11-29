import { createHmac, timingSafeEqual } from 'node:crypto'
import type { Clock } from '@core/contracts'

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const STEP_MS = 30_000

/** Unpadded Base32 as used by authenticator applications. Require at least 160 bits. */
export function decodeStaffVoiceTotpSecret(value: string): Buffer {
  const encoded = value.toUpperCase()
  if (!/^[A-Z2-7]{32,128}$/.test(encoded) || ![0, 2, 4, 5, 7].includes(encoded.length % 8)) {
    throw new Error('STAFF_VOICE_TOTP_SECRET must be unpadded Base32 with at least 160 bits.')
  }
  const key = Buffer.alloc(Math.floor(encoded.length * 5 / 8))
  let bits = 0
  let buffer = 0
  let index = 0
  for (const character of encoded) {
    buffer = (buffer << 5) | BASE32.indexOf(character)
    bits += 5
    if (bits >= 8) {
      bits -= 8
      key[index++] = buffer >>> bits
      buffer &= (1 << bits) - 1
    }
  }
  if (buffer !== 0) throw new Error('STAFF_VOICE_TOTP_SECRET must use canonical Base32.')
  return key
}

function codeFor(key: Buffer, step: number): Buffer {
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(step))
  const digest = createHmac('sha1', key).update(counter).digest()
  const offset = digest[digest.length - 1] & 0x0f
  const number = (digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000
  return Buffer.from(String(number).padStart(6, '0'))
}

/** RFC 6238, using the same clock for verification across all sessions of the current staff account. */
export function createStaffVoiceTotpVerifier(key: Buffer, clock: Clock): (code: string) => boolean {
  let lastUsedStep = -1
  return (code) => {
    if (!/^\d{6}$/.test(code)) return false
    const step = Math.floor(clock.now().getTime() / STEP_MS)
    if (!Number.isSafeInteger(step) || step < 0) return false
    const supplied = Buffer.from(code)
    for (const candidate of [step, step - 1]) {
      if (candidate <= lastUsedStep || !timingSafeEqual(supplied, codeFor(key, candidate))) continue
      lastUsedStep = candidate
      return true
    }
    return false
  }
}
