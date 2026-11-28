import { describe, expect, it } from 'vitest'
import { ROUTES } from '@core/contracts'
import { codeForStatus, mediaHeaders, parseErrorBody, urls } from './client'
import { buildPath } from './path'
import { newerView, reconnectDelay } from './useEventStream'

describe('buildPath', () => {
  it('fills parameters and percent-encodes them', () => {
    expect(buildPath(ROUTES.guestCase.path, { token: 'a/b?c', caseId: 'cas 1' })).toBe('/api/g/a%2Fb%3Fc/cases/cas%201')
  })

  it('cannot be tricked into extra path segments', () => {
    expect(buildPath(ROUTES.staffCase.path, { caseId: '../../dev/reset' })).toBe('/api/staff/cases/..%2F..%2Fdev%2Freset')
  })

  it('adds a query and skips undefined values', () => {
    expect(buildPath(ROUTES.staffAnalytics.path, { report: 'coverage' }, { from: '2026-11-01', to: undefined })).toBe('/api/staff/analytics/coverage?from=2026-11-01')
  })

  it('refuses an empty parameter', () => {
    expect(() => buildPath(ROUTES.guestHome.path, { token: '' })).toThrow()
  })

  it('builds media and stream urls', () => {
    expect(urls.guestMedia('tok', 'med-1')).toBe('/api/g/tok/media/med-1')
    expect(urls.guestCaseStream('tok', 'cas-1')).toBe('/api/g/tok/cases/cas-1/stream')
    expect(urls.staffInboxStream()).toBe('/api/staff/stream')
  })
})

describe('errors', () => {
  it('reads a contract ErrorResponse', () => {
    expect(parseErrorBody(429, { error: { code: 'rate_limited', message: 'slow down' } })).toEqual({ status: 429, code: 'rate_limited', message: 'slow down' })
  })

  it('falls back to the status for unknown bodies', () => {
    expect(parseErrorBody(502, '<html>')).toEqual({ status: 502, code: 'unavailable', message: '' })
    expect(parseErrorBody(401, { error: { code: 'nope' } }).code).toBe('unauthorized')
    expect(codeForStatus(413)).toBe('too_large')
    expect(codeForStatus(500)).toBe('internal')
  })
})

describe('mediaHeaders', () => {
  it('sets the headers the media route expects', () => {
    const file = new Blob(['x'], { type: 'video/mp4' })
    expect(mediaHeaders(file, { kind: 'video', capturedLive: true, durationSeconds: 12.345 })).toEqual({
      'content-type': 'video/mp4',
      'x-media-kind': 'video',
      'x-captured-live': '1',
      'x-duration-seconds': '12.3',
    })
  })

  it('marks picked files as not captured live and omits an unknown duration', () => {
    const headers = mediaHeaders(new Blob(['x']), { kind: 'photo', capturedLive: false })
    expect(headers['x-captured-live']).toBe('0')
    expect(headers['content-type']).toBe('image/jpeg')
    expect('x-duration-seconds' in headers).toBe(false)
  })
})

describe('streams', () => {
  it('backs off and caps the delay', () => {
    const fixed = () => 0.5
    expect(reconnectDelay(0, fixed)).toBe(1000)
    expect(reconnectDelay(3, fixed)).toBe(8000)
    expect(reconnectDelay(20, fixed)).toBe(20000)
  })

  it('keeps the newer view', () => {
    const older = { updatedAt: '2026-11-28T10:00:00.000Z', n: 1 }
    const newer = { updatedAt: '2026-11-28T10:05:00.000Z', n: 2 }
    expect(newerView(newer, older)).toBe(newer)
    expect(newerView(older, newer)).toBe(newer)
    expect(newerView(undefined, older)).toBe(older)
  })
})
