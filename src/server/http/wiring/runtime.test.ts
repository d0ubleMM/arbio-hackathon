import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import { createLogger } from '@server/security'
import { recordingLogger } from '@server/security/test-support'
import { guestLinks } from '../dev'
import { createHarness } from '../test-support'
import { bannerMode, demoBanner } from './banner'
import { listenHost } from './listen'
import { keepServing } from './process-guard'
import { stopEngineAfterLive } from './shutdown'

describe('live-voice-1: an error nobody catches does not end the server', () => {
  it('logs the name and code of an uncaught exception and of an unhandled rejection, never the message', () => {
    const logger = recordingLogger()
    const target = new EventEmitter()
    keepServing(logger, target)
    expect(target.listenerCount('uncaughtException')).toBe(1)
    expect(target.listenerCount('unhandledRejection')).toBe(1)
    const invalidUrl = Object.assign(new TypeError('Invalid URL: //guest-supplied text'), { code: 'ERR_INVALID_URL' })
    expect(() => target.emit('uncaughtException', invalidUrl, 'uncaughtException')).not.toThrow()
    expect(() => target.emit('unhandledRejection', new RangeError('+491555550151 is not valid'), Promise.resolve())).not.toThrow()
    expect(() => target.emit('unhandledRejection', 'a string someone rejected with', Promise.resolve())).not.toThrow()
    expect(logger.calls).toEqual([
      { level: 'error', message: 'process.uncaught_exception', fields: { error: 'TypeError', code: 'ERR_INVALID_URL' } },
      { level: 'error', message: 'process.unhandled_rejection', fields: { error: 'RangeError' } },
      { level: 'error', message: 'process.unhandled_rejection', fields: { error: 'unknown' } },
    ])
  })
})

describe('live-voice-4: on stop, live sessions finish before the engine stops', () => {
  /** An engine as the stop sees it: a result that arrives after stop() is lost. */
  function engine() {
    const state = { stopped: false, absorbed: [] as string[], lost: [] as string[] }
    return {
      state,
      absorb: (result: string) => void (state.stopped ? state.lost : state.absorbed).push(result),
      stop: async () => {
        state.stopped = true
      },
    }
  }

  it('closes the live service first and waits for it, so the results of running sessions reach the case', async () => {
    const e = engine()
    const logger = recordingLogger()
    const live = {
      close: async () => {
        // Ending a session stops the recording at the provider and only then delivers the result.
        await new Promise((resolve) => setTimeout(resolve, 20))
        e.absorb('session 1')
        e.absorb('session 2')
      },
    }
    await stopEngineAfterLive({ live, engine: e, logger })
    expect(e.state).toEqual({ stopped: true, absorbed: ['session 1', 'session 2'], lost: [] })
    expect(logger.calls.map((call) => call.message)).toEqual(['stop.live_sessions_closed'])
  })

  it('stops the engine also when the live service fails or does not answer in time', async () => {
    const failing = engine()
    const failed = recordingLogger()
    await stopEngineAfterLive({ live: { close: async () => Promise.reject(new TypeError('provider said no')) }, engine: failing, logger: failed })
    expect(failing.state.stopped).toBe(true)
    expect(failed.calls).toEqual([{ level: 'error', message: 'stop.live_sessions_failed', fields: { error: 'TypeError' } }])

    const hanging = engine()
    const late = recordingLogger()
    await stopEngineAfterLive({ live: { close: () => new Promise<void>(() => undefined) }, engine: hanging, logger: late, liveCloseTimeoutMs: 20 })
    expect(hanging.state.stopped).toBe(true)
    expect(late.calls.map((call) => call.message)).toEqual(['stop.live_sessions_timeout'])
  })

  it('just stops the engine when the live feature is off', async () => {
    const e = engine()
    const logger = recordingLogger()
    await stopEngineAfterLive({ live: undefined, engine: e, logger })
    expect(e.state.stopped).toBe(true)
    expect(logger.calls).toEqual([])
  })
})

describe('access-11 and storage-5: the address the server listens on', () => {
  it('is the loopback address unless HOST names another one', () => {
    expect(listenHost(undefined)).toEqual({ hostname: '127.0.0.1', ignored: false })
    expect(listenHost('  ')).toEqual({ hostname: '127.0.0.1', ignored: false })
    expect(listenHost('0.0.0.0')).toEqual({ hostname: '0.0.0.0', ignored: false })
    expect(listenHost(' :: ')).toEqual({ hostname: '::', ignored: false })
    expect(listenHost('192.168.1.20')).toEqual({ hostname: '192.168.1.20', ignored: false })
    expect(listenHost('localhost')).toEqual({ hostname: 'localhost', ignored: false })
  })

  it('does not bind to a machine name a shell left in HOST', () => {
    expect(listenHost('Maxs-MacBook-Pro.local')).toEqual({ hostname: '127.0.0.1', ignored: true })
    expect(listenHost('example.com')).toEqual({ hostname: '127.0.0.1', ignored: true })
  })
})

describe('storage-6: the start-up text of demo mode', () => {
  function input(mode: 'full' | 'short', generated: boolean) {
    const h = createHarness()
    const links = guestLinks({ directory: h.deps.directory, tokens: h.deps.tokens, publicBaseUrl: 'https://demo.example' })
    const tokens = links.links.map((link) => decodeURIComponent(new URL(link.url).pathname.slice(3)))
    const names = links.links.map((link) => link.guestName).filter((name) => name !== '')
    const text = demoBanner({
      mode,
      links,
      openReservations: new Set(['r_now']),
      snapshotAt: '2026-11-28T12:00:00.000Z',
      port: 8787,
      passcode: { value: 'abcd-efgh-jkmn-pqrs', generated },
    })
    return { text, tokens, names, links }
  }

  it('shows links, names and a generated passcode on the operator\'s terminal', () => {
    const { text, tokens, names } = input('full', true)
    expect(tokens.length).toBeGreaterThan(0)
    for (const token of tokens) expect(text).toContain(encodeURIComponent(token))
    for (const name of names) expect(text).toContain(name)
    expect(text).toContain('abcd-efgh-jkmn-pqrs')
    expect(text).toContain('Back office: https://demo.example/staff')
  })

  it('shows no link token, no guest name and no passcode when the output is not a terminal or the short text is asked for', () => {
    const { text, tokens, names, links } = input('short', true)
    for (const token of tokens) expect(text).not.toContain(token)
    for (const name of names) expect(text).not.toContain(name)
    expect(text).not.toContain('abcd-efgh-jkmn-pqrs')
    expect(text).not.toContain('/c/')
    // It says where the operator gets them instead.
    expect(text).toContain(`Guest links: ${links.links.length}, not shown here. From this machine: http://127.0.0.1:8787/api/dev/links`)
    expect(text).toContain('DEMO_BANNER=full')
  })

  it('never prints a passcode that was configured', () => {
    expect(input('full', false).text).not.toContain('abcd-efgh-jkmn-pqrs')
    expect(input('full', false).text).toContain('as set in STAFF_PASSCODE')
  })

  it('shows sensitive output only on an explicitly enabled terminal', () => {
    expect(bannerMode(undefined, true)).toBe('short')
    expect(bannerMode(undefined, false)).toBe('short')
    expect(bannerMode('short', true)).toBe('short')
    expect(bannerMode(' FULL ', false)).toBe('short')
    expect(bannerMode(' FULL ', true)).toBe('full')
    expect(bannerMode('something', false)).toBe('short')
  })

  it('a guest link that reaches the structured logger anyway loses its token', () => {
    const { links, tokens } = input('full', true)
    const lines: string[] = []
    const logger = createLogger({ write: (line) => void lines.push(line) })
    logger.info(`link ${links.links[0]?.url ?? ''}`, { url: links.links[0]?.url, guestToken: tokens[0] })
    expect(lines).toHaveLength(1)
    for (const token of tokens) {
      expect(lines[0]).not.toContain(token)
      expect(lines[0]).not.toContain(encodeURIComponent(token))
    }
  })
})
