import { chmodSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { localPilotLoginKey, loginKeyForProxy } from './login-proxy-key'

it('starts with a persistent private key for loopback and requires explicit configuration on separate hosts', () => {
  const dir = mkdtempSync(join(tmpdir(),'pilot-peer-key-'))
  try {
    vi.stubEnv('PILOT_DATA_DIR',dir)
    vi.stubEnv('PILOT_LOGIN_PROXY_KEY',undefined)
    const key = localPilotLoginKey(dir)
    const path = join(dir,'login-proxy-key')
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(localPilotLoginKey(dir)).toBe(key)
    expect(loginKeyForProxy('http://127.0.0.1:8801')).toBe(key)
    expect(loginKeyForProxy('https://remote.example')).toBeUndefined()
    chmodSync(path,0o644)
    expect(loginKeyForProxy('http://localhost:8801')).toBeUndefined()
    vi.stubEnv('PILOT_LOGIN_PROXY_KEY','a-separately-configured-secret-of-32-chars')
    expect(loginKeyForProxy('https://remote.example')).toBe(process.env.PILOT_LOGIN_PROXY_KEY)
  } finally { vi.unstubAllEnvs(); rmSync(dir,{recursive:true,force:true}) }
})
