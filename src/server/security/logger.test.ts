import { randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createLogger } from './logger'
import { testClock } from './test-support'

function capture(level?: 'info' | 'warn' | 'error') {
  const lines: string[] = []
  const logger = createLogger({ level, clock: testClock('2026-11-28T12:00:00.000Z'), write: (line) => void lines.push(line) })
  const entries = (): Record<string, unknown>[] => lines.map((line) => JSON.parse(line) as Record<string, unknown>)
  return { logger, lines, entries }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('createLogger: format', () => {
  it('writes one JSON object per line with time, level, message and fields', () => {
    const { logger, lines, entries } = capture()
    logger.info('case opened', { caseId: 'case_1', attempt: 2, live: false, skipped: undefined })
    expect(lines).toHaveLength(1)
    expect(lines[0]?.endsWith('\n')).toBe(true)
    expect(entries()[0]).toEqual({ time: '2026-11-28T12:00:00.000Z', level: 'info', msg: 'case opened', caseId: 'case_1', attempt: 2, live: false })
  })

  it('drops messages below the configured level', () => {
    const { logger, entries } = capture('warn')
    logger.info('noise')
    logger.warn('slow provider', { ms: 4200 })
    logger.error('provider failed')
    expect(entries().map((entry) => entry['level'])).toEqual(['warn', 'error'])
  })

  it('writes to stderr by default', () => {
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    createLogger().error('boom', { code: 'E_TEST' })
    expect(write).toHaveBeenCalledTimes(1)
    expect(String(write.mock.calls[0]?.[0])).toContain('"msg":"boom"')
  })

  it('keeps its own keys and cannot be tricked by a field named like them', () => {
    const { logger, entries } = capture()
    logger.warn('x', { level: 'error', time: 'never', msg: 'other', __proto__: 'polluted' } as never)
    const [entry] = entries()
    expect(entry).toMatchObject({ level: 'warn', time: '2026-11-28T12:00:00.000Z', msg: 'x', field_level: 'error', field_time: 'never', field_msg: 'other' })
    expect(Object.getPrototypeOf(entry)).toBe(Object.prototype)
  })

  it('accepts only strings, numbers and booleans as field values', () => {
    const { logger, entries } = capture()
    logger.info('x', { body: { text: 'Mein Code ist 4711' }, list: ['a'], big: 10n, ratio: Number.NaN } as never)
    expect(entries()[0]).toMatchObject({ body: '[UNSUPPORTED]', list: '[UNSUPPORTED]', big: '[UNSUPPORTED]', ratio: 'NaN' })
  })

  it('cuts very long text', () => {
    const { logger, entries } = capture()
    logger.info('x', { detail: 'a'.repeat(5000) })
    const detail = String(entries()[0]?.['detail'])
    expect(detail.length).toBeLessThan(2100)
    expect(detail.endsWith('[truncated]')).toBe(true)
  })

  it('never keeps the piece of a token or an e-mail address that the cut falls into', () => {
    const { logger, entries } = capture()
    const token = randomBytes(32).toString('base64url')
    // Both start 20 characters before the cut at 2000, too few for either to be recognised as what it is.
    logger.info('x', { detail: `${'ok '.repeat(660)}${token} more`, other: `${'ok '.repeat(660)}anna.becker@example.com more` })
    const [entry] = entries()
    expect(String(entry?.['detail'])).not.toContain(token.slice(0, 12))
    expect(String(entry?.['other'])).not.toContain('anna.becker')
    expect(String(entry?.['detail']).endsWith('ok …[truncated]')).toBe(true)
  })

  it('never throws into the caller', () => {
    const logger = createLogger({
      write: () => {
        throw new Error('disk full')
      },
    })
    expect(() => logger.error('x')).not.toThrow()
  })
})

describe('createLogger: redaction', () => {
  it('replaces phone numbers, e-mail addresses and tokens in field values and in the message', () => {
    const { logger, entries } = capture()
    const token = randomBytes(32).toString('base64url')
    logger.warn('delivery to +49 170 1234567 failed', {
      error: 'recipient anna.becker@example.com rejected, call 0170 1234567',
      url: `/api/g/${token}/cases`,
      header: `Bearer ${token}`,
      raw: token,
      query: 'exp=1764331200&aud=contractor&sig=AbCdEf0123456789_-AbCdEf0123456789_-AbCdEf0',
    })
    const [entry] = entries()
    expect(entry?.['msg']).toBe('delivery to [PHONE] failed')
    expect(entry?.['error']).toBe('recipient [EMAIL] rejected, call [PHONE]')
    expect(entry?.['url']).toBe('/api/g/[TOKEN]/cases')
    expect(entry?.['header']).toBe('Bearer [TOKEN]')
    expect(entry?.['raw']).toBe('[TOKEN]')
    expect(entry?.['query']).toBe('exp=1764331200&aud=contractor&sig=[TOKEN]')
    expect(JSON.stringify(entry)).not.toContain(token)
  })

  it('drops the value of every field whose name says it is a credential', () => {
    const { logger, entries } = capture()
    logger.info('x', {
      token: 'abc',
      guestToken: 'abc',
      sessionId: 'abc',
      session_id: 'abc',
      apiKey: 'abc',
      'x-signature': 'abc',
      doorCode: '4711',
      wifiPassword: 'Sommer',
      authorization: 'Basic abc',
      otp: '123456',
      appSecret: 'abc',
    })
    const entry = entries()[0] ?? {}
    for (const key of ['token', 'guestToken', 'sessionId', 'session_id', 'apiKey', 'x-signature', 'doorCode', 'wifiPassword', 'authorization', 'otp', 'appSecret']) {
      expect(entry[key], key).toBe('[REDACTED]')
    }
  })

  it('still takes a phone number without any separator for one', () => {
    const { logger, entries } = capture()
    logger.info('inbound', { from: '491701234567', fromNational: '01701234567' })
    expect(entries()[0]).toMatchObject({ from: '[PHONE]', fromNational: '[PHONE]' })
  })

  it('keeps ids, counts, durations, times and closed-vocabulary values readable', () => {
    const { logger, entries } = capture()
    const fields = {
      caseId: 'case_01JD8Z3K7Q',
      inputTokens: 1234,
      tokenCount: 77,
      durationMs: 4321,
      at: '2026-11-28T12:00:00.000Z',
      unixSeconds: '1764331200',
      unixMillis: '1764331200000',
      reason: 'model_output_rejected',
      port: '3000',
      eventId: '0f8fad5b-d9cb-469f-a165-70867728950e',
    }
    logger.info('turn done', fields)
    expect(entries()[0]).toMatchObject(fields)
  })
})
