import { describe, expect, it } from 'vitest'
import { isDirectLocalRequest } from './client-address'

const env = (remoteAddress: string) => ({ incoming: { socket: { remoteAddress } } })

describe('demo routes are local-only without a staff session', () => {
  it('treats a loopback request without proxy headers as local', () => {
    expect(isDirectLocalRequest(env('127.0.0.1'), new Headers())).toBe(true)
    expect(isDirectLocalRequest(env('::1'), new Headers())).toBe(true)
  })

  it('treats a request through a tunnel or proxy as remote', () => {
    expect(isDirectLocalRequest(env('127.0.0.1'), new Headers({ 'cf-connecting-ip': '203.0.113.7' }))).toBe(false)
    expect(isDirectLocalRequest(env('127.0.0.1'), new Headers({ 'x-forwarded-for': '203.0.113.7' }))).toBe(false)
    expect(isDirectLocalRequest(env('203.0.113.7'), new Headers())).toBe(false)
    expect(isDirectLocalRequest({}, new Headers())).toBe(false)
  })
})
