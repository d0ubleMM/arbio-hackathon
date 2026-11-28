import { describe, expect, it } from 'vitest'
import { isCloudModelName, isLocalHost, resolveEndpoint } from './endpoint'
import { LocalModelError, type LocalModelErrorCode } from './errors'

function refusal(run: () => unknown): LocalModelErrorCode | undefined {
  try {
    run()
    return undefined
  } catch (error) {
    if (error instanceof LocalModelError) return error.code
    throw error
  }
}

describe('URL guard: what counts as inside', () => {
  const inside = [
    'http://localhost:11434',
    'http://LOCALHOST:1234/v1',
    'http://localhost.:11434',
    'http://127.0.0.1:1234/v1',
    'http://127.8.9.10/',
    'http://[::1]:11434/api/chat',
    'http://10.1.2.3:8000/v1',
    'http://172.16.0.1/',
    'http://172.31.255.255/',
    'http://192.168.178.20:11434',
    'http://169.254.10.20:11434',
    'http://[fd12:3456:789a::1]:11434',
    'http://[fe80::1]:11434',
    'https://192.168.1.5/v1',
    // Other spellings of loopback addresses are normalised by the URL parser before they are judged.
    'http://2130706433:11434/',
    'http://0x7f.1/',
    'http://[::ffff:127.0.0.1]:8080/',
  ]

  it.each(inside)('accepts %s', url => {
    expect(() => resolveEndpoint(url)).not.toThrow()
  })

  const outside = [
    'https://api.openai.com/v1',
    'https://ollama.com/api',
    'http://8.8.8.8/v1',
    'http://172.32.0.1/',
    'http://192.169.0.1/',
    'http://11.0.0.1/',
    'http://100.64.1.2:11434',
    'http://0.0.0.0:11434',
    'http://[::]:11434',
    'http://[2001:db8::1]/',
    'http://[::ffff:8.8.8.8]/',
    'http://gpu-box.local:11434',
    'http://ollama.internal/',
    'http://model-server/',
    'http://localhost.evil.example/',
    'http://evil.localhost/',
    'http://127.0.0.1.nip.io/',
    'http://192.168.1.5.evil.example/',
  ]

  it.each(outside)('refuses %s', url => {
    expect(refusal(() => resolveEndpoint(url))).toBe('url_not_allowed')
  })

  it('refuses other schemes and credentials in the URL', () => {
    expect(refusal(() => resolveEndpoint('ftp://localhost/'))).toBe('url_not_allowed')
    expect(refusal(() => resolveEndpoint('file:///etc/passwd'))).toBe('url_not_allowed')
    expect(refusal(() => resolveEndpoint('ws://localhost:11434'))).toBe('url_not_allowed')
    expect(refusal(() => resolveEndpoint('http://user:secret@localhost:11434'))).toBe('url_not_allowed')
  })

  it('refuses what is not a URL', () => {
    expect(refusal(() => resolveEndpoint(''))).toBe('invalid_config')
    expect(refusal(() => resolveEndpoint('not a url'))).toBe('invalid_config')
    expect(refusal(() => resolveEndpoint(undefined as unknown as string))).toBe('invalid_config')
  })

  it('refuses a URL without a scheme rather than guessing one', () => {
    expect(refusal(() => resolveEndpoint('localhost:11434'))).toBe('url_not_allowed')
    expect(refusal(() => resolveEndpoint('//localhost:11434/v1'))).toBe('invalid_config')
  })

  it('does not put credentials into the error message', () => {
    try {
      resolveEndpoint('http://user:secret@gpu-box.local:11434')
      expect.unreachable()
    } catch (error) {
      expect(String(error)).not.toContain('secret')
    }
  })
})

describe('URL guard: allow-list', () => {
  it('accepts exactly the listed host names', () => {
    const options = { allowedHosts: ['GPU-Box.local', ' models.example.internal '] }
    expect(resolveEndpoint('http://gpu-box.local:11434', options).host).toBe('gpu-box.local')
    expect(resolveEndpoint('http://models.example.internal/v1', options).host).toBe('models.example.internal')
    expect(refusal(() => resolveEndpoint('http://other.local:11434', options))).toBe('url_not_allowed')
    expect(refusal(() => resolveEndpoint('http://evil.gpu-box.local:11434', options))).toBe('url_not_allowed')
    expect(refusal(() => resolveEndpoint('http://gpu-box.local.evil.example:11434', options))).toBe('url_not_allowed')
  })

  it('ignores empty entries instead of matching everything', () => {
    expect(isLocalHost('example.com', ['', '  '])).toBe(false)
    expect(isLocalHost('', [''])).toBe(false)
  })

  it('answers the plain question for a host name', () => {
    expect(isLocalHost('localhost')).toBe(true)
    expect(isLocalHost('[::1]')).toBe(true)
    expect(isLocalHost('192.168.0.7')).toBe(true)
    expect(isLocalHost('example.com')).toBe(false)
  })
})

describe('API detection and request URLs', () => {
  const cases: [string, 'ollama' | 'openai', string, string][] = [
    ['http://localhost:11434', 'ollama', 'http://localhost:11434/api/chat', 'http://localhost:11434/api/show'],
    ['http://localhost:11434/', 'ollama', 'http://localhost:11434/api/chat', 'http://localhost:11434/api/show'],
    ['http://localhost:11434/api', 'ollama', 'http://localhost:11434/api/chat', 'http://localhost:11434/api/show'],
    ['http://localhost:11434/api/chat', 'ollama', 'http://localhost:11434/api/chat', 'http://localhost:11434/api/show'],
    ['http://localhost:11434/api/generate', 'ollama', 'http://localhost:11434/api/chat', 'http://localhost:11434/api/show'],
    ['http://192.168.1.5:8080/ollama/api/chat', 'ollama', 'http://192.168.1.5:8080/ollama/api/chat', 'http://192.168.1.5:8080/ollama/api/show'],
    ['http://localhost:11434/v1', 'openai', 'http://localhost:11434/v1/chat/completions', 'http://localhost:11434/api/show'],
    ['http://localhost:1234', 'openai', 'http://localhost:1234/v1/chat/completions', 'http://localhost:1234/api/show'],
    ['http://localhost:1234/v1/', 'openai', 'http://localhost:1234/v1/chat/completions', 'http://localhost:1234/api/show'],
    ['http://localhost:8080/v1/chat/completions', 'openai', 'http://localhost:8080/v1/chat/completions', 'http://localhost:8080/api/show'],
    ['http://10.0.0.7:8000/llm/v1', 'openai', 'http://10.0.0.7:8000/llm/v1/chat/completions', 'http://10.0.0.7:8000/llm/api/show'],
    ['http://localhost:9000/gateway', 'openai', 'http://localhost:9000/gateway/chat/completions', 'http://localhost:9000/gateway/api/show'],
    ['http://[::1]:11434', 'ollama', 'http://[::1]:11434/api/chat', 'http://[::1]:11434/api/show'],
    ['http://localhost:1234/v1?api-version=1#frag', 'openai', 'http://localhost:1234/v1/chat/completions', 'http://localhost:1234/api/show'],
  ]

  it.each(cases)('%s is %s', (url, api, chatUrl, showUrl) => {
    expect(resolveEndpoint(url)).toMatchObject({ api, chatUrl, showUrl })
  })

  it('follows a hint over the URL', () => {
    expect(resolveEndpoint('http://localhost:11434', { api: 'openai' })).toMatchObject({ api: 'openai', chatUrl: 'http://localhost:11434/v1/chat/completions' })
    expect(resolveEndpoint('http://localhost:11434/api/chat', { api: 'openai' }).chatUrl).toBe('http://localhost:11434/v1/chat/completions')
    expect(resolveEndpoint('http://localhost:8080', { api: 'ollama' })).toMatchObject({ api: 'ollama', chatUrl: 'http://localhost:8080/api/chat' })
    expect(resolveEndpoint('http://localhost:11434/v1', { api: 'ollama' }).chatUrl).toBe('http://localhost:11434/api/chat')
  })

  it('treats an unknown hint as no hint', () => {
    const hint = 'lmstudio' as unknown as 'openai'
    expect(resolveEndpoint('http://localhost:11434', { api: hint }).api).toBe('ollama')
    expect(resolveEndpoint('http://localhost:1234', { api: hint }).api).toBe('openai')
  })
})

describe('cloud model names', () => {
  it.each(['gemma4:cloud', 'gpt-oss:120b-cloud', 'clef:cloud', 'qwen3-coder:480b-CLOUD', ' deepseek-v3.1:671b-cloud '])('%s is a cloud model', name => {
    expect(isCloudModelName(name)).toBe(true)
  })

  it.each(['gemma4', 'gemma4:latest', 'llama3.2:3b', 'qwen3:8b-q4_K_M', 'cloudy:7b', 'mistral-small'])('%s is not', name => {
    expect(isCloudModelName(name)).toBe(false)
  })
})
