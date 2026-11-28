import { afterEach, expect, it, vi } from 'vitest'
import { privateLink } from './api'

const local = 'http://127.0.0.1:8801'
const publicOrigin = 'https://guest.example'
afterEach(() => vi.unstubAllGlobals())

it('allows a configured public grant from the local staff desk and rejects unrelated hosts and paths', () => {
  vi.stubGlobal('location', new URL(local))
  expect(privateLink(local + '/g/abc-12/case_1', '/g/')).toBe(local + '/g/abc-12/case_1')
  expect(privateLink(publicOrigin + '/pilot/g/abc-12/case_1', '/g/', publicOrigin)).toBe(publicOrigin + '/pilot/g/abc-12/case_1')
  expect(privateLink(publicOrigin + '/t/abc-12', '/t/', publicOrigin)).toBe(publicOrigin + '/t/abc-12')
  for (const link of [publicOrigin + '.other.test/t/abc', 'https://name@guest.example/t/abc',
    publicOrigin + '/t/abc?callback=other.test', publicOrigin + '/t/abc#x', publicOrigin+'/t/abc/other',
    publicOrigin + '/pilot/g/abc/case', 'http://guest.example/t/abc']) {
    expect(() => privateLink(link, '/t/', publicOrigin)).toThrow()
  }
})
