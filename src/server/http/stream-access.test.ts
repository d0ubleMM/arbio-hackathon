import { describe, expect, it } from 'vitest'
import { createHarness, json } from './test-support'

/** Reads SSE blocks until the stream ends; returns the event names seen. */
async function eventsUntilEnd(response: Response, limitMs: number): Promise<{ events: string[]; ended: boolean }> {
  const reader = (response.body as ReadableStream<Uint8Array>).getReader()
  const decoder = new TextDecoder()
  const events: string[] = []
  let text = ''
  const deadline = Date.now() + limitMs
  for (;;) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      await reader.cancel()
      return { events, ended: false }
    }
    const result = await Promise.race([
      reader.read(),
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), remaining)),
    ])
    if (result === 'timeout') continue
    if (result.done) return { events, ended: true }
    text += decoder.decode(result.value, { stream: true })
    let end = text.indexOf('\n\n')
    while (end >= 0) {
      const block = text.slice(0, end)
      text = text.slice(end + 2)
      events.push(/^event: (.*)$/m.exec(block)?.[1] ?? '')
      end = text.indexOf('\n\n')
    }
  }
}

describe('open event streams end with their access', () => {
  it('a staff inbox stream ends after a logout in another tab, before the next ping', async () => {
    const h = createHarness()
    const cookie = await h.staffCookie()
    const stream = await h.app.fetch(json('GET', '/api/staff/stream', undefined, { cookie }))
    expect(stream.status).toBe(200)
    const logout = await h.app.fetch(json('POST', '/api/staff/logout', undefined, { cookie, 'x-requested-with': 'backoffice' }))
    expect(logout.status).toBe(200)
    const seen = await eventsUntilEnd(stream, 1000)
    expect(seen.ended).toBe(true)
    // The first inbox view went out at subscription; after the logout nothing more, not even a ping.
    expect(seen.events.filter((event) => event === 'ping')).toEqual([])
    expect(seen.events.filter((event) => event === 'inbox').length).toBeLessThanOrEqual(1)
    // The client's reconnect gets the 401.
    const again = await h.app.fetch(json('GET', '/api/staff/stream', undefined, { cookie }))
    expect(again.status).toBe(401)
  })

  it('a staff inbox stream with a valid session keeps pinging', async () => {
    const h = createHarness()
    const cookie = await h.staffCookie()
    const stream = await h.app.fetch(json('GET', '/api/staff/stream', undefined, { cookie }))
    const seen = await eventsUntilEnd(stream, 300)
    expect(seen.ended).toBe(false)
    expect(seen.events).toContain('ping')
  })
})
