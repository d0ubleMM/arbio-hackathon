import { describe, expect, it } from 'vitest'
import { CLOUD_IDLE_HINT, failureMessage, isConnectionFailure, qualify } from './client'
import { networkError, serverError } from './testing'

describe('connection failures', () => {
  it('recognises refused, reset, timed-out and unresolvable connections', () => {
    for (const code of ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']) {
      expect(isConnectionFailure(Object.assign(new Error('x'), { code }))).toBe(true)
    }
    expect(isConnectionFailure(new Error('Timeout error.'))).toBe(true)
  })

  it('looks through wrapped errors', () => {
    expect(isConnectionFailure(new Error('outer', { cause: new Error('middle', { cause: networkError() }) }))).toBe(true)
  })

  it('does not treat an answer from the server or a non-error as a connection failure', () => {
    expect(isConnectionFailure(serverError('UNKNOWN_TABLE'))).toBe(false)
    expect(isConnectionFailure(new Error('Timeout while reading'))).toBe(false)
    expect(isConnectionFailure('ECONNREFUSED')).toBe(false)
    expect(isConnectionFailure(undefined)).toBe(false)
  })

  it('adds the idling hint only for connection failures and never the original text', () => {
    expect(failureMessage('ClickHouse x', networkError())).toBe(`ClickHouse x failed: the server could not be reached. ${CLOUD_IDLE_HINT}`)
    expect(failureMessage('ClickHouse x', serverError('UNKNOWN_TABLE'))).toBe('ClickHouse x failed')
    expect(failureMessage('ClickHouse x', networkError())).not.toContain('127.0.0.1')
  })
})

it('accepts only known tables and valid database identifiers at runtime', () => {
  expect(() => qualify('demo', 'other_table' as never)).toThrow(/Unknown ClickHouse table/)
  expect(() => qualify('name with spaces', 'events')).toThrow(/database name/)
})
