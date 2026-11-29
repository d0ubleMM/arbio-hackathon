import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * The example configuration is what a new installation copies. Only .env.example is read here, never .env.
 */
function exampleValue(name: string): string | undefined {
  const text = readFileSync(resolve(process.cwd(), '.env.example'), 'utf8')
  const lines = text.split('\n').filter(line => line.startsWith(`${name}=`))
  expect(lines, `${name} is set once in .env.example`).toHaveLength(1)
  return lines[0]?.slice(name.length + 1).trim()
}

describe('.env.example', () => {
  it('leaves the public Wi-Fi look-up off: it asks outside news sources and is switched on deliberately', () => {
    expect(exampleValue('WIFI_PUBLIC_LOOKUP')).toBe('0')
  })
})
