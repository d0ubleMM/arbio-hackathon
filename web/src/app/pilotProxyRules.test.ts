import { describe, expect, it } from 'vitest'
import { isPilotApiPath, pilotAuthorizationAllowed, pilotForwardedHeaderNames } from './pilotProxyRules'

describe('Vite dev proxy rules for the pilot', () => {
  it('passes the pilot guest, call and technician APIs through, never the main guest namespace', () => {
    expect(isPilotApiPath('/api/pilot/g/token/cases/c1/messages')).toBe(true)
    expect(isPilotApiPath('/api/pilot/cases/c1/call/turn')).toBe(true)
    expect(isPilotApiPath('/api/t/token')).toBe(true)
    expect(isPilotApiPath('/api/g/token/cases/c1')).toBe(false)
    expect(isPilotApiPath(new URL('/api/pilot/../g/token/cases/c1', 'http://dev.invalid').pathname)).toBe(false)
  })

  it('keeps the idempotency, language and voice turn headers', () => {
    const names = pilotForwardedHeaderNames('POST', '/api/pilot/cases/c1/call/turn')
    for (const name of ['idempotency-key', 'content-language', 'x-call-id', 'x-turn-id', 'x-question-id']) expect(names).toContain(name)
    expect(names).not.toContain('authorization')
    expect(names).not.toContain('cookie')
  })

  it('forwards Authorization only to the pilot integrations', () => {
    expect(pilotAuthorizationAllowed('POST', '/api/pilot/integrations/meetings')).toBe(true)
    expect(pilotAuthorizationAllowed('POST', '/api/pilot/integrations/jobs')).toBe(true)
    expect(pilotAuthorizationAllowed('GET', '/api/pilot/integrations/jobs/ext-1/entry-consent')).toBe(true)
    expect(pilotAuthorizationAllowed('GET', '/api/pilot/me')).toBe(false)
    expect(pilotAuthorizationAllowed('POST', '/api/t/token/report')).toBe(false)
    expect(pilotAuthorizationAllowed('POST', '/api/pilot/integrations/meetings/x')).toBe(false)
  })
})
