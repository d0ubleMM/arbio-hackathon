import { describe, expect, it } from 'vitest'
import { securityHeaders } from './headers'

function directives(csp: string | undefined): Map<string, string[]> {
  const map = new Map<string, string[]>()
  for (const part of (csp ?? '').split(';')) {
    const [name, ...values] = part.trim().split(/\s+/)
    if (name !== undefined && name !== '') map.set(name, values)
  }
  return map
}

describe('securityHeaders', () => {
  const headers = securityHeaders({ publicBaseUrl: 'https://arbio-demo.example.net' })
  const csp = directives(headers['Content-Security-Policy'])

  it('sends the fixed headers with their exact values', () => {
    expect(headers).toMatchObject({
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Strict-Transport-Security': 'max-age=31536000',
    })
  })

  it('allows camera and microphone for the own origin only and switches the rest off', () => {
    const policy = headers['Permissions-Policy'] ?? ''
    expect(policy.split(', ')).toEqual(expect.arrayContaining(['camera=(self)', 'microphone=(self)', 'geolocation=()', 'payment=()', 'display-capture=()']))
    expect(policy).not.toContain('*')
  })

  it('has a Content-Security-Policy for one origin without inline script, eval, plugins or framing', () => {
    expect(csp.get('default-src')).toEqual(["'self'"])
    expect(csp.get('script-src')).toEqual(["'self'"])
    expect(csp.get('style-src')).toEqual(["'self'"])
    expect(csp.get('object-src')).toEqual(["'none'"])
    expect(csp.get('frame-ancestors')).toEqual(["'none'"])
    expect(csp.get('frame-src')).toEqual(["'none'"])
    expect(csp.get('base-uri')).toEqual(["'self'"])
    expect(csp.get('form-action')).toEqual(["'self'"])
    expect(csp.has('upgrade-insecure-requests')).toBe(true)
    const all = [...csp.values()].flat()
    for (const forbidden of ["'unsafe-inline'", "'unsafe-eval'", '*', 'http:', 'https:', 'ws:', 'wss:']) {
      expect(all, forbidden).not.toContain(forbidden)
    }
  })

  it('lets the page reach its own origin, including its WebSocket, and nothing else', () => {
    expect(csp.get('connect-src')).toEqual(["'self'", 'wss://arbio-demo.example.net', 'blob:', 'data:'])
    expect(csp.get('media-src')).toEqual(["'self'", 'blob:'])
    expect(csp.get('img-src')).toEqual(["'self'", 'data:', 'blob:'])
  })

  it('fits a plain-HTTP local server', () => {
    const local = securityHeaders({ publicBaseUrl: 'http://localhost:3000' })
    const localCsp = directives(local['Content-Security-Policy'])
    expect(localCsp.get('connect-src')).toContain('ws://localhost:3000')
    expect(localCsp.has('upgrade-insecure-requests')).toBe(false)
    expect(local['Strict-Transport-Security']).toBeUndefined()
  })

  it('stays strict when the base URL cannot be read', () => {
    const broken = directives(securityHeaders({ publicBaseUrl: 'not a url' })['Content-Security-Policy'])
    expect(broken.get('connect-src')).toEqual(["'self'", 'blob:', 'data:'])
  })

  it('opens single directives for named outside origins only', () => {
    const withVideo = securityHeaders({
      publicBaseUrl: 'https://arbio-demo.example.net',
      allow: { script: ['https://video.standard.vonage.com'], connect: ['https://*.vonage.com', 'wss://*.vonage.com:443'] },
    })
    const videoCsp = directives(withVideo['Content-Security-Policy'])
    expect(videoCsp.get('script-src')).toEqual(["'self'", 'https://video.standard.vonage.com'])
    expect(videoCsp.get('connect-src')).toEqual(expect.arrayContaining(['https://*.vonage.com', 'wss://*.vonage.com:443']))
    expect(videoCsp.get('style-src')).toEqual(["'self'"])
  })

  it.each(["'unsafe-inline'", '*', 'https:', 'http://plain.example.com', 'https://cdn.example.com/path', 'https://a.example.com; script-src *', 'data:'])(
    'refuses %j as an extra source',
    (source) => {
      expect(() => securityHeaders({ publicBaseUrl: 'https://arbio-demo.example.net', allow: { script: [source] } })).toThrow(TypeError)
    },
  )
})
