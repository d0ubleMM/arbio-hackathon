import { generateKeyPairSync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { JWT_TTL_SECONDS, createVonageAuth } from './auth'
import { VonageError } from './errors'
import { FIXED_NOW, decodeBearer, fixedNow, keyReader, recordingLogger, testConfig, testKeys } from './testing'

function setup(overrides: Parameters<typeof testConfig>[0] = {}, reader = keyReader()) {
  const logger = recordingLogger()
  const auth = createVonageAuth(testConfig(overrides), { logger, now: fixedNow }, reader.read)
  return { auth, logger, reader }
}

describe('vonage auth', () => {
  it('reads the private key at first use, from the configured path, and only once', () => {
    const { auth, reader } = setup()
    expect(reader.paths).toEqual([])
    auth.apiAuthorization('messages.send')
    auth.apiAuthorization('messages.send')
    auth.mediaAuthorization()
    expect(reader.paths).toEqual(['/keys/private.key'])
  })

  it('signs an RS256 application JWT with the documented claims', () => {
    const { auth } = setup()
    const jwt = decodeBearer(auth.apiAuthorization('messages.send'), testKeys().publicKey)
    const issuedAt = Math.floor(FIXED_NOW.getTime() / 1000)

    expect(jwt.signatureValid).toBe(true)
    expect(jwt.header).toEqual({ alg: 'RS256', typ: 'JWT' })
    expect(jwt.claims).toEqual({
      application_id: 'aaaaaaaa-bbbb-cccc-dddd-0123456789ab',
      iat: issuedAt,
      exp: issuedAt + JWT_TTL_SECONDS,
      jti: expect.stringMatching(/^[0-9a-f-]{36}$/),
    })
  })

  it('gives every token its own jti', () => {
    const { auth } = setup()
    const first = decodeBearer(auth.apiAuthorization('x'), testKeys().publicKey).claims.jti
    const second = decodeBearer(auth.apiAuthorization('x'), testKeys().publicKey).claims.jti
    expect(first).not.toBe(second)
  })

  it('falls back to basic auth when the key cannot be read, and says so once', () => {
    const unreadable = () => {
      throw new Error('ENOENT: no such file')
    }
    const logger = recordingLogger()
    const auth = createVonageAuth(testConfig({ apiKey: 'a1b2c3d', apiSecret: 's3cret' }), { logger, now: fixedNow }, unreadable)

    expect(auth.apiAuthorization('verify.start')).toBe(`Basic ${Buffer.from('a1b2c3d:s3cret').toString('base64')}`)
    auth.apiAuthorization('verify.start')
    expect(logger.entries).toEqual([
      { level: 'warn', message: 'vonage private key not usable', fields: { reason: 'private_key_unreadable', fallback: 'basic_auth' } },
    ])
    expect(auth.mediaAuthorization()).toBeUndefined()
  })

  it('throws a config error that is not retryable when no credential is usable', () => {
    const { auth } = setup({}, keyReader('this is not a key'))
    try {
      auth.apiAuthorization('messages.send')
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(VonageError)
      expect(error).toMatchObject({ kind: 'config', retryable: false, code: 'private_key_invalid', operation: 'messages.send' })
    }
  })

  it('refuses a key that is not RSA', () => {
    const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const pem = ec.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const { auth } = setup({}, keyReader(pem))
    expect(() => auth.apiAuthorization('messages.send')).toThrow(expect.objectContaining({ kind: 'config', code: 'private_key_not_rsa' }))
  })

  it('picks up a key that becomes readable later', () => {
    let pem = 'broken'
    const logger = recordingLogger()
    const auth = createVonageAuth(testConfig(), { logger, now: fixedNow }, () => pem)
    expect(() => auth.apiAuthorization('messages.send')).toThrow(VonageError)
    pem = testKeys().privatePem
    expect(auth.apiAuthorization('messages.send')).toMatch(/^Bearer /)
  })

  it('never puts key material into logs or error messages', () => {
    const pem = testKeys().privatePem
    const keyBody = pem.split('\n')[1] ?? ''
    expect(keyBody.length).toBeGreaterThan(20)

    const broken = pem.replace(/A/g, '!')
    const { auth, logger } = setup({ apiSecret: undefined }, keyReader(broken))
    let message = ''
    try {
      auth.apiAuthorization('messages.send')
    } catch (error) {
      message = `${String(error)} ${JSON.stringify(error)}`
    }
    const brokenBody = broken.split('\n')[1] ?? ''
    for (const haystack of [message, logger.text()]) {
      expect(haystack).not.toContain('PRIVATE KEY')
      expect(haystack).not.toContain(brokenBody.slice(0, 16))
    }

    const working = setup()
    working.auth.apiAuthorization('messages.send')
    expect(working.logger.text()).not.toContain(keyBody.slice(0, 16))
  })
})
