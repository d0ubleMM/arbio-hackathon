import { describe, expect, it, vi } from 'vitest'
import { startRuntimeFirewall } from './aikido'
import { recordingLogger } from './test-support'

const TOKEN = 'AIK_RUNTIME_test_token_value'

function missingModule(): Error {
  return Object.assign(new Error("Cannot find package '@aikidosec/firewall'"), { code: 'ERR_MODULE_NOT_FOUND' })
}

describe('startRuntimeFirewall', () => {
  it('stays off without a token and does not try to load anything', async () => {
    const logger = recordingLogger()
    const load = vi.fn(async () => ({}))
    expect(await startRuntimeFirewall(logger, { env: {}, execArgv: [], load })).toEqual({ active: false, reason: 'no_token' })
    expect(await startRuntimeFirewall(logger, { env: { AIKIDO_TOKEN: '  ' }, execArgv: [], load })).toEqual({ active: false, reason: 'no_token' })
    expect(load).not.toHaveBeenCalled()
    expect(logger.calls.map((call) => [call.level, call.message])).toEqual([
      ['info', 'runtime firewall inactive'],
      ['info', 'runtime firewall inactive'],
    ])
  })

  it('loads the package by name when a token is set and logs that it is active', async () => {
    const logger = recordingLogger()
    const load = vi.fn(async () => ({}))
    const status = await startRuntimeFirewall(logger, { env: { AIKIDO_TOKEN: TOKEN, AIKIDO_BLOCK: 'true' }, execArgv: [], load })
    expect(status).toEqual({ active: true, preloaded: false })
    expect(load).toHaveBeenCalledWith('@aikidosec/firewall')
    expect(logger.calls).toEqual([
      { level: 'info', message: 'runtime firewall active', fields: { package: '@aikidosec/firewall', preloaded: false, blocking: true } },
    ])
  })

  it('says whether the firewall was preloaded and therefore covers the whole application', async () => {
    const load = async (): Promise<unknown> => ({})
    const viaArgv = await startRuntimeFirewall(recordingLogger(), { env: { AIKIDO_TOKEN: TOKEN }, execArgv: ['-r', '@aikidosec/firewall/instrument'], load })
    const viaOptions = await startRuntimeFirewall(recordingLogger(), {
      env: { AIKIDO_TOKEN: TOKEN, NODE_OPTIONS: '--require @aikidosec/firewall/instrument' },
      execArgv: [],
      load,
    })
    expect(viaArgv).toEqual({ active: true, preloaded: true })
    expect(viaOptions).toEqual({ active: true, preloaded: true })
  })

  it('reports a missing package and a failing one apart, without throwing', async () => {
    const logger = recordingLogger()
    const notInstalled = await startRuntimeFirewall(logger, { env: { AIKIDO_TOKEN: TOKEN }, execArgv: [], load: async () => Promise.reject(missingModule()) })
    const broken = await startRuntimeFirewall(logger, { env: { AIKIDO_TOKEN: TOKEN }, execArgv: [], load: async () => Promise.reject(new Error('boom')) })
    expect(notInstalled).toEqual({ active: false, reason: 'not_installed' })
    expect(broken).toEqual({ active: false, reason: 'load_failed' })
    expect(logger.calls.map((call) => call.level)).toEqual(['warn', 'warn'])
  })

  it('never writes the token to the log', async () => {
    const logger = recordingLogger()
    await startRuntimeFirewall(logger, { env: { AIKIDO_TOKEN: TOKEN }, execArgv: [], load: async () => ({}) })
    await startRuntimeFirewall(logger, { env: { AIKIDO_TOKEN: TOKEN }, execArgv: [], load: async () => Promise.reject(missingModule()) })
    expect(JSON.stringify(logger.calls)).not.toContain(TOKEN)
  })

  it('stays inactive when the package is not installed in this project', async () => {
    const status = await startRuntimeFirewall(recordingLogger(), { env: { AIKIDO_TOKEN: TOKEN }, execArgv: [] })
    expect(status.active).toBe(false)
    expect(['not_installed', 'load_failed']).toContain(status.reason)
  })
})
