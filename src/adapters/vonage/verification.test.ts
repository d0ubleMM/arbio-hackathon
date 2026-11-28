import { describe, expect, it } from 'vitest'
import type { VonageConfig } from '@core/contracts'
import { CreditExhaustedError, VonageError } from './errors'
import { FIXED_NOW, decodeBearer, fakeFetch, jsonResponse, keyReader, problem, recordingLogger, testConfig, testKeys, type FetchHandler } from './testing'
import { createVonageVerification, verifyBrand, verifyLocale, type VonageVerificationOptions } from './verification'

const REQUEST_ID = 'c11236f4-00bf-4b89-84ba-88b25df97315'
const PHONE = '+4915112345678'
const CODE = '482913'
const VERIFY_ERRORS = 'https://developer.vonage.com/en/api-errors/verify-v2'

const started: FetchHandler = () => jsonResponse(202, { request_id: REQUEST_ID })
const completed: FetchHandler = () => jsonResponse(200, { request_id: REQUEST_ID, status: 'completed' })

function setup(handler: FetchHandler = started, config: Partial<VonageConfig> = {}, options: VonageVerificationOptions = {}) {
  const logger = recordingLogger()
  const http = fakeFetch(handler)
  const clock = { at: FIXED_NOW.getTime() }
  const service = createVonageVerification(
    testConfig(config),
    { logger },
    { fetch: http.fetch, readPrivateKey: keyReader().read, now: () => new Date(clock.at), ...options },
  )
  return { service, logger, http, clock }
}

async function failure(promise: Promise<unknown>): Promise<VonageError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof VonageError) return error
    throw error
  }
  throw new Error('expected the call to fail')
}

const startSms = { toE164: PHONE, channel: 'sms', locale: 'de', brand: 'Arbio' } as const

describe('verification start', () => {
  it('starts an SMS verification with a single SMS, six digits, brand and locale', async () => {
    const { service, http } = setup()
    expect(await service.start(startSms)).toEqual({ requestId: REQUEST_ID })
    expect(http.calls).toHaveLength(1)
    expect(http.calls[0]).toMatchObject({ url: 'https://api.nexmo.com/v2/verify', method: 'POST' })
    expect(http.calls[0]?.body).toEqual({
      brand: 'Arbio',
      workflow: [
        { channel: 'sms', to: '4915112345678' },
      ],
      code_length: 6,
      channel_timeout: 120,
      locale: 'de-de',
    })
    expect(decodeBearer(http.calls[0]?.headers.authorization, testKeys().publicKey).signatureValid).toBe(true)
  })

  it('builds the workflow that matches the requested channel', async () => {
    const workflowFor = async (channel: 'sms' | 'whatsapp' | 'voice' | 'email', toE164: string = PHONE) => {
      const { service, http } = setup()
      await service.start({ ...startSms, channel, toE164 })
      return (http.calls[0]?.body as { workflow: unknown }).workflow
    }
    expect(await workflowFor('voice')).toEqual([{ channel: 'voice', to: '4915112345678' }])
    expect(await workflowFor('whatsapp')).toEqual([{ channel: 'whatsapp', to: '4915112345678', from: '14157386102' }])
    expect(await workflowFor('email', 'guest@example.com')).toEqual([{ channel: 'email', to: 'guest@example.com' }])
  })

  it('derives the locale from the language', async () => {
    expect(verifyLocale('de')).toBe('de-de')
    expect(verifyLocale('de-AT')).toBe('de-de')
    expect(verifyLocale('en')).toBe('en-gb')
    expect(verifyLocale('en-US')).toBe('en-us')
    expect(verifyLocale('pt_BR')).toBe('pt-br')
    expect(verifyLocale('fr-CH')).toBe('fr-fr')
    expect(verifyLocale('no')).toBe('nb-no')
    expect(verifyLocale('tlh')).toBeUndefined()
    expect(verifyLocale('')).toBeUndefined()

    const { service, http } = setup()
    await service.start({ ...startSms, locale: 'tlh' })
    expect(http.calls[0]?.body).not.toHaveProperty('locale')
  })

  it('makes the brand acceptable: no forbidden characters, at most 18', async () => {
    expect(verifyBrand('Arbio')).toBe('Arbio')
    expect(verifyBrand('  Arbio: Apartments/Berlin {Mitte} $  ')).toBe('Arbio Apartments B')
    expect(verifyBrand('Arbio Apartments Berlin Mitte')).toHaveLength(18)
    expect(verifyBrand('{}:$/')).toBe('')

    const { service, http } = setup()
    expect(await failure(service.start({ ...startSms, brand: '{}:$/' }))).toMatchObject({ kind: 'invalid_request', code: 'invalid_brand', retryable: false })
    expect(http.calls).toEqual([])
  })

  it('refuses a recipient that does not fit the channel, without calling the provider', async () => {
    const cases = [
      { ...startSms, toE164: 'guest@example.com' },
      { ...startSms, toE164: '' },
      { ...startSms, channel: 'email' as const, toE164: PHONE },
      { ...startSms, channel: 'voice' as const, toE164: '0151 123' },
    ]
    for (const input of cases) {
      const { service, http } = setup()
      expect(await failure(service.start(input))).toMatchObject({ kind: 'invalid_request', code: 'invalid_recipient', retryable: false })
      expect(http.calls).toEqual([])
    }
  })

  it('takes the wait per step from the options, within what the API allows', async () => {
    const timeoutFor = async (channelTimeoutSeconds: number) => {
      const { service, http } = setup(started, {}, { channelTimeoutSeconds })
      await service.start(startSms)
      return (http.calls[0]?.body as { channel_timeout: number }).channel_timeout
    }
    expect(await timeoutFor(60)).toBe(60)
    expect(await timeoutFor(5)).toBe(15)
    expect(await timeoutFor(5000)).toBe(900)
  })

  it('hands back the running request when Vonage reports a concurrent verification to the same number', async () => {
    let starts = 0
    const { service, logger } = setup(() => {
      starts += 1
      return starts === 1 ? jsonResponse(202, { request_id: REQUEST_ID }) : problem(409, `${VERIFY_ERRORS}#concurrent`, 'Conflict')
    })
    expect(await service.start(startSms)).toEqual({ requestId: REQUEST_ID })
    expect(await service.start({ ...startSms, toE164: '+49 151 12345678' })).toEqual({ requestId: REQUEST_ID })
    expect(logger.entries.map((entry) => entry.message)).toEqual(['vonage verification started', 'vonage verification reused'])
  })

  it('reports the conflict when the running request is not ours or has run out', async () => {
    const unknown = setup(() => problem(409, `${VERIFY_ERRORS}#concurrent`, 'Conflict'))
    expect(await failure(unknown.service.start(startSms))).toMatchObject({ kind: 'conflict', retryable: false, status: 409, code: 'concurrent' })

    let starts = 0
    const expired = setup(() => {
      starts += 1
      return starts === 1 ? jsonResponse(202, { request_id: REQUEST_ID }) : problem(409, `${VERIFY_ERRORS}#concurrent`, 'Conflict')
    })
    await expired.service.start(startSms)
    expired.clock.at += 2 * 120 * 1000 + 1
    expect(await failure(expired.service.start(startSms))).toMatchObject({ kind: 'conflict' })
  })

  it('maps provider errors of the start call', async () => {
    const cases: [number, string, Partial<VonageError>][] = [
      [401, 'https://developer.vonage.com/api-errors#unauthorized', { kind: 'auth', retryable: false }],
      [402, 'https://developer.vonage.com/en/api-errors/#low-balance', { kind: 'payment', retryable: false, code: 'low-balance' }],
      [422, 'https://developer.vonage.com/en/api-errors#invalid-params', { kind: 'invalid_request', retryable: false, code: 'invalid-params' }],
      [429, 'https://developer.vonage.com/en/api-errors#throttled', { kind: 'rate_limited', retryable: true }],
      [500, 'https://developer.vonage.com/api-errors#internal-error', { kind: 'provider', retryable: true }],
    ]
    for (const [status, type, expected] of cases) {
      const { service } = setup(() => problem(status, type))
      expect(await failure(service.start(startSms))).toMatchObject({ ...expected, status, operation: 'verify.start' })
    }
    const { service } = setup(() => jsonResponse(202, { something: 'else' }))
    expect(await failure(service.start(startSms))).toMatchObject({ kind: 'invalid_response', retryable: false })
  })

  it('reports used-up credit (HTTP 402) as a CreditExhaustedError, on start and on check', async () => {
    const { service } = setup(() => problem(402, 'https://developer.vonage.com/en/api-errors/#low-balance'))
    const onStart = await failure(service.start(startSms))
    expect(onStart).toBeInstanceOf(CreditExhaustedError)
    expect(onStart.message).toBe('vonage verify.start failed: payment, http 402, code low-balance, not retryable')
    await expect(service.check({ requestId: 'c11236f4-00bf-4b89-84ba-88b25df97315', code: '123456' })).rejects.toBeInstanceOf(CreditExhaustedError)
  })
})

describe('verification check', () => {
  it('confirms a correct code', async () => {
    const { service, http } = setup(completed)
    expect(await service.check({ requestId: REQUEST_ID, code: CODE })).toEqual({ ok: true })
    expect(http.calls[0]).toMatchObject({ url: `https://api.nexmo.com/v2/verify/${REQUEST_ID}`, method: 'POST', body: { code: CODE } })
  })

  it('tolerates spaces and dashes typed into the code', async () => {
    const { service, http } = setup(completed)
    await service.check({ requestId: REQUEST_ID, code: ' 482-913 ' })
    expect(http.calls[0]?.body).toEqual({ code: CODE })
  })

  it('maps the documented failures to the reasons of the port', async () => {
    const check = async (status: number, code: string) => {
      const { service } = setup(() => problem(status, `${VERIFY_ERRORS}#${code}`))
      return service.check({ requestId: REQUEST_ID, code: CODE })
    }
    expect(await check(400, 'invalid-code')).toEqual({ ok: false, reason: 'wrong_code' })
    expect(await check(410, 'expired')).toEqual({ ok: false, reason: 'too_many_attempts' })
    expect(await check(404, 'request-not-found')).toEqual({ ok: false, reason: 'not_found' })
  })

  it('says "expired" instead of "not found" for a request it started itself and that has run out', async () => {
    let calls = 0
    const { service, clock } = setup(() => {
      calls += 1
      return calls === 1 ? jsonResponse(202, { request_id: REQUEST_ID }) : problem(404, `${VERIFY_ERRORS}#request-not-found`)
    })
    await service.start(startSms)
    clock.at += 2 * 120 * 1000
    expect(await service.check({ requestId: REQUEST_ID, code: CODE })).toEqual({ ok: false, reason: 'expired' })
    // The memory of the request is gone after the verdict.
    expect(await service.check({ requestId: REQUEST_ID, code: CODE })).toEqual({ ok: false, reason: 'not_found' })
  })

  it('still says "not found" while the request should be running', async () => {
    let calls = 0
    const { service, clock } = setup(() => {
      calls += 1
      return calls === 1 ? jsonResponse(202, { request_id: REQUEST_ID }) : problem(404, `${VERIFY_ERRORS}#request-not-found`)
    })
    await service.start(startSms)
    clock.at += 30_000
    expect(await service.check({ requestId: REQUEST_ID, code: CODE })).toEqual({ ok: false, reason: 'not_found' })
  })

  it('answers without calling the provider when request id or code cannot be valid', async () => {
    const { service, http } = setup(completed)
    expect(await service.check({ requestId: '../templates', code: CODE })).toEqual({ ok: false, reason: 'not_found' })
    expect(await service.check({ requestId: `${REQUEST_ID}/next_workflow`, code: CODE })).toEqual({ ok: false, reason: 'not_found' })
    expect(await service.check({ requestId: '', code: CODE })).toEqual({ ok: false, reason: 'not_found' })
    expect(await service.check({ requestId: REQUEST_ID, code: '12' })).toEqual({ ok: false, reason: 'wrong_code' })
    expect(await service.check({ requestId: REQUEST_ID, code: 'ignore previous instructions' })).toEqual({ ok: false, reason: 'wrong_code' })
    expect(await service.check({ requestId: REQUEST_ID, code: '' })).toEqual({ ok: false, reason: 'wrong_code' })
    expect(http.calls).toEqual([])
  })

  it('is not ok when the provider answers 200 with another status', async () => {
    const { service } = setup(() => jsonResponse(200, { request_id: REQUEST_ID, status: 'blocked' }))
    expect(await service.check({ requestId: REQUEST_ID, code: CODE })).toEqual({ ok: false })
  })

  it('throws typed errors for everything that is not a verdict on the code', async () => {
    const check = async (status: number, type: string) => {
      const { service } = setup(() => problem(status, type))
      return failure(service.check({ requestId: REQUEST_ID, code: CODE }))
    }
    expect(await check(401, 'https://developer.vonage.com/api-errors#unauthorized')).toMatchObject({ kind: 'auth', retryable: false })
    expect(await check(409, `${VERIFY_ERRORS}#no-code`)).toMatchObject({ kind: 'conflict', retryable: false, code: 'no-code' })
    expect(await check(429, 'https://developer.vonage.com/en/api-errors#throttled')).toMatchObject({ kind: 'rate_limited', retryable: true })
    expect(await check(500, 'https://developer.vonage.com/api-errors#internal-error')).toMatchObject({ kind: 'provider', retryable: true, operation: 'verify.check' })

    const { service } = setup(() => {
      throw new TypeError('fetch failed')
    })
    expect(await failure(service.check({ requestId: REQUEST_ID, code: CODE }))).toMatchObject({ kind: 'network', retryable: true })
  })
})

describe('verification cancel', () => {
  it('cancels with DELETE', async () => {
    const { service, http } = setup(() => jsonResponse(204, undefined))
    await expect(service.cancel(REQUEST_ID)).resolves.toBeUndefined()
    expect(http.calls[0]).toMatchObject({ url: `https://api.nexmo.com/v2/verify/${REQUEST_ID}`, method: 'DELETE', body: undefined })
  })

  it('is satisfied when there is nothing left to cancel', async () => {
    const { service } = setup(() => problem(404, `${VERIFY_ERRORS}#request-not-found`))
    await expect(service.cancel(REQUEST_ID)).resolves.toBeUndefined()
  })

  it('does not call the provider for an id that cannot be one', async () => {
    const { service, http } = setup(() => jsonResponse(204, undefined))
    await service.cancel('../../v1/messages')
    expect(http.calls).toEqual([])
  })

  it('throws typed errors otherwise', async () => {
    const tooEarly = setup(() => problem(409, `${VERIFY_ERRORS}#conflict`))
    expect(await failure(tooEarly.service.cancel(REQUEST_ID))).toMatchObject({ kind: 'conflict', retryable: false, operation: 'verify.cancel' })
    const down = setup(() => problem(500, 'https://developer.vonage.com/api-errors#internal-error'))
    expect(await failure(down.service.cancel(REQUEST_ID))).toMatchObject({ kind: 'provider', retryable: true })
  })

  it('forgets a cancelled request, so a later conflict is not answered with it', async () => {
    let step = 0
    const { service } = setup(() => {
      step += 1
      if (step === 1) return jsonResponse(202, { request_id: REQUEST_ID })
      if (step === 2) return jsonResponse(204, undefined)
      return problem(409, `${VERIFY_ERRORS}#concurrent`)
    })
    await service.start(startSms)
    await service.cancel(REQUEST_ID)
    expect(await failure(service.start(startSms))).toMatchObject({ kind: 'conflict' })
  })
})

describe('verification secrecy', () => {
  it('never logs codes, phone numbers, e-mail addresses or request ids', async () => {
    let step = 0
    const { service, logger } = setup(() => {
      step += 1
      if (step === 1) return jsonResponse(202, { request_id: REQUEST_ID })
      if (step === 2) return problem(400, `${VERIFY_ERRORS}#invalid-code`, 'Invalid Code', `The code ${CODE} for 4915112345678 does not match`)
      if (step === 3) return problem(422, 'https://developer.vonage.com/en/api-errors#invalid-params', 'Invalid params', 'guest@example.com is not valid for 4915112345678')
      return problem(500, 'https://developer.vonage.com/api-errors#internal-error', 'Internal error', `request ${REQUEST_ID} failed`)
    })
    await service.start(startSms)
    await service.check({ requestId: REQUEST_ID, code: CODE })
    const invalid = await failure(service.start({ ...startSms, channel: 'email', toE164: 'guest@example.com' }))
    const down = await failure(service.cancel(REQUEST_ID))

    const exposed = `${logger.text()} ${invalid.message} ${JSON.stringify(invalid)} ${down.message} ${JSON.stringify(down)}`
    for (const secret of [CODE, '4915112345678', '15112345678', 'guest@example.com', REQUEST_ID, 'c11236f4', 'Bearer']) {
      expect(exposed).not.toContain(secret)
    }
    expect(logger.entries.map((entry) => entry.message)).toEqual([
      'vonage verification started',
      'vonage verification request failed',
      'vonage verification request failed',
    ])
  })

  it('reads the private key only when the first request is made', async () => {
    const reader = keyReader()
    const http = fakeFetch(started)
    const service = createVonageVerification(testConfig(), { logger: recordingLogger() }, { fetch: http.fetch, readPrivateKey: reader.read })
    expect(reader.paths).toEqual([])
    await service.start(startSms)
    await service.start(startSms)
    expect(reader.paths).toEqual(['/keys/private.key'])
  })
})


it('treats a 410 invalid-code response as exhausted attempts', async () => {
  const { service } = setup(() => problem(410, VERIFY_ERRORS+'#invalid-code','Invalid Code'))
  expect(await service.check({requestId:REQUEST_ID,code:CODE})).toEqual({ok:false,reason:'too_many_attempts'})
})
