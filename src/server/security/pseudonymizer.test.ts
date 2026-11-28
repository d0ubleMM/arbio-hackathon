import { randomBytes, createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { createPseudonymizer } from './pseudonymizer'

const SECRET = randomBytes(32).toString('hex')

describe('createPseudonymizer', () => {
  it('is HMAC-SHA-256 over kind and id, as hex, cut to 16 characters', () => {
    const expected = createHmac('sha256', SECRET).update('guest:guest_test_1').digest('hex').slice(0, 16)
    expect(createPseudonymizer(SECRET).pseudonym('guest', 'guest_test_1')).toBe(expected)
  })

  it('gives the same id the same pseudonym, and different kinds, ids and keys different ones', () => {
    const pseudonyms = createPseudonymizer(SECRET)
    const value = pseudonyms.pseudonym('reservation', 'rsv-1')
    expect(value).toMatch(/^[0-9a-f]{16}$/)
    expect(pseudonyms.pseudonym('reservation', 'rsv-1')).toBe(value)
    expect(createPseudonymizer(SECRET).pseudonym('reservation', 'rsv-1')).toBe(value)
    expect(pseudonyms.pseudonym('guest', 'rsv-1')).not.toBe(value)
    expect(pseudonyms.pseudonym('reservation', 'rsv-2')).not.toBe(value)
    expect(createPseudonymizer('another-secret-0123456789').pseudonym('reservation', 'rsv-1')).not.toBe(value)
  })

  it('does not contain the id', () => {
    expect(createPseudonymizer(SECRET).pseudonym('contractor', 'c_1234')).not.toContain('1234')
  })

  it('refuses an empty key', () => {
    expect(() => createPseudonymizer('')).toThrow(/PSEUDONYM_SECRET/)
    expect(() => createPseudonymizer('  ')).toThrow(/PSEUDONYM_SECRET/)
  })
})
