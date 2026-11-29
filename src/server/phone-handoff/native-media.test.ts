import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RoomAudioEndpoint } from '../../../live/src/room-socket.ts'
import { guardUpgrades } from '../http/upgrade-guard'
import { attachNativeMedia, NATIVE_MEDIA_PATH, type NativeMedia } from './native-media'

type Client = Parameters<RoomAudioEndpoint['acceptAudioSocket']>[1]
const providerRequire = createRequire(new URL('../../../live/package.json', import.meta.url))
const ClientSocket = providerRequire('ws') as new (
  url: string,
  opts: { headers: Record<string, string> },
) => Client
const event = (value: unknown) => JSON.stringify(value)
const hello = event({ event: 'websocket:connected', 'content-type': 'audio/l16;rate=16000' })
const token = 'one-call-test-token'
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const finish of cleanup.splice(0)) await finish()
})

async function rig() {
  const server = createServer()
  const relay = guardUpgrades(server, {
    paths: [NATIVE_MEDIA_PATH],
    rateLimiter: { take: () => ({ ok: true }) },
    logger: { info() {}, warn() {}, error() {} },
  })
  let used = false
  let media: NativeMedia | undefined
  const audio = vi.fn<(pcm: Uint8Array) => void>()
  const digit = vi.fn<(key: string) => void>()
  const closed = vi.fn<() => void>()
  const activate = vi.fn((m: NativeMedia) => {
    media = m
    m.onAudio(audio)
    m.onDigit(digit)
    m.onClose(closed)
  })
  const authorize = vi.fn((value: string) => {
    if (value !== token || used) return
    used = true
    return activate
  })
  const wires = attachNativeMedia(relay, authorize)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = 'ws://127.0.0.1:' + (server.address() as AddressInfo).port + NATIVE_MEDIA_PATH
  const clients = new Set<Client>()
  function connect(header = 'Bearer ' + token) {
    const client = new ClientSocket(url, { headers: header ? { Authorization: header } : {} })
    clients.add(client)
    client.on('error', () => {})
    return client
  }
  const start = async () => {
    const client = connect()
    await once(client, 'open')
    client.send(hello)
    await vi.waitFor(() => expect(media).toBeDefined(), { interval: 5 })
    return { client, media: media! }
  }
  cleanup.push(async () => {
    for (const client of clients) client.terminate()
    for (const socket of wires.clients) socket.terminate()
    await new Promise<void>((resolve) => wires.close(() => resolve()))
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  return { start, connect, wires, audio, digit, closed, activate, authorize }
}

async function denied(client: Client) {
  const [req, res] = await once(client, 'unexpected-response')
  res.resume()
  req.destroy()
  return res.statusCode
}

describe('Vonage native voice socket', () => {
  it('claims the bearer on upgrade, starts only after the negotiated hello, and keeps the call grant single-use', async () => {
    const h = await rig()
    for (const auth of ['', token, 'Basic ' + token]) expect(await denied(h.connect(auth))).toBe(401)
    expect(h.authorize).not.toHaveBeenCalled()
    expect(await denied(h.connect('Bearer unknown'))).toBe(401)
    const client = h.connect()
    await once(client, 'open')
    expect(h.authorize).toHaveBeenLastCalledWith(token)
    expect(h.activate).not.toHaveBeenCalled()
    client.send(hello)
    await vi.waitFor(() => expect(h.activate).toHaveBeenCalledTimes(1))
    expect(await denied(h.connect())).toBe(401)
  })

  it('passes the caller’s PCM bytes and separate keypad events while playing resampled agent audio in paced 20 ms frames', async () => {
    const h = await rig(),
      { client, media } = await h.start()
    const output: { bytes: Buffer; at: number }[] = []
    client.on('message', (data, binary) => {
      if (binary && Buffer.isBuffer(data)) output.push({ bytes: data, at: performance.now() })
    })
    const mic = Buffer.alloc(640)
    for (let n = 0; n < 320; n++) mic.writeInt16LE(-4000 + n, n * 2)
    const speech = Buffer.alloc(4 * 480 * 2)
    for (let n = 0; n < 4 * 480; n++) speech.writeInt16LE(1000 + n, n * 2)
    media.write(speech.subarray(0, 999), 24_000)
    media.write(speech.subarray(999), 24_000)
    client.send(mic)
    for (const digit of ['0', '*', '#', '12', 'x'])
      client.send(event({ event: 'websocket:dtmf', digit, duration: 180 }))
    client.send(event({ event: 'websocket:cleared' }))
    client.send(event({ event: 'websocket:notify', payload: { id: 'fixture' } }))
    await vi.waitFor(() => expect(output).toHaveLength(4), { interval: 5 })
    expect(h.audio).toHaveBeenCalledTimes(1)
    expect(Buffer.from(h.audio.mock.calls[0][0])).toEqual(mic)
    expect(h.digit.mock.calls.flat()).toEqual(['0', '*', '#'])
    expect(output.map((frame) => frame.bytes.length)).toEqual([640, 640, 640, 640])
    const rendered = Buffer.concat(output.map((f) => f.bytes))
    for (const sample of [0, 1, 319, 320, 700, 1279])
      expect(rendered.readInt16LE(2 * sample)).toBe(1000 + Math.round(sample * 1.5))
    expect(output[3].at - output[0].at).toBeGreaterThan(25)
    const ended = once(client, 'close')
    media.close()
    expect((await ended)[0]).toBe(1000)
    expect(h.closed).toHaveBeenCalledTimes(1)
  })

  it('clears both queued audio and a partial sample on barge-in, then pads the final short reply', async () => {
    const h = await rig(),
      { client, media } = await h.start()
    const received: (Buffer | string)[] = []
    client.on('message', (data, binary) => {
      if (Buffer.isBuffer(data)) received.push(binary ? data : data.toString())
    })
    media.write(Buffer.alloc(12 * 640 + 1, 23), 16_000)
    media.clear()
    const reply = Buffer.from([0xba, 0xdf, 0x01, 0x02])
    media.write(reply, 16_000)
    await vi.waitFor(() => expect(received.length).toBe(2), { interval: 5 })
    expect(JSON.parse(received[0] as string)).toEqual({ action: 'clear' })
    expect(received[1]).toEqual(Buffer.concat([reply, Buffer.alloc(636)]))
  })

  it('waits for the matching provider playback acknowledgement after the final padded syllable', async () => {
    const h = await rig()
    const { client, media } = await h.start()
    const frames: Buffer[] = []
    const notifications: { playback: string }[] = []
    client.on('message', (data, binary) => {
      if (!Buffer.isBuffer(data)) return
      if (binary) frames.push(data)
      else {
        const command = JSON.parse(data.toString())
        if (command.action === 'notify') notifications.push(command.payload)
      }
    })
    const tail = Buffer.from([0x56, 0x34])
    media.write(Buffer.concat([Buffer.alloc(640, 23), tail]), 16000)
    const drain = media.flushPlayback!()
    const finished = vi.fn()
    void drain.then(finished)
    expect(media.flushPlayback!()).toBe(drain)
    await vi.waitFor(() => expect(notifications).toHaveLength(1))
    expect(frames).toEqual([Buffer.alloc(640, 23), Buffer.concat([tail, Buffer.alloc(638)])])
    expect(finished).not.toHaveBeenCalled()

    // More speech delivered while waiting invalidates the previous marker.
    media.write(tail, 16000)
    client.send(event({ event: 'websocket:notify', payload: notifications[0] }))
    await vi.waitFor(() => expect(notifications).toHaveLength(2))
    expect(finished).not.toHaveBeenCalled()
    expect(frames.at(-1)).toEqual(Buffer.concat([tail, Buffer.alloc(638)]))
    client.send(event({ event: 'websocket:notify', payload: notifications[1] }))
    await drain
    expect(finished).toHaveBeenCalledOnce()
    await media.flushPlayback!()
    expect(notifications).toHaveLength(2)
  })

  it.each(['clear', 'close', 'revoked'] as const)(
    'cancels the drain on %s and does not play pending frames',
    async (interruption) => {
      const h = await rig()
      const { client, media } = await h.start()
      let permitted = true
      const played = vi.fn()
      client.on('message', (_data, binary) => {
        if (binary) played()
      })
      media.write(Buffer.alloc(16 * 640), 16000)
      const drain = media.flushPlayback!(() => permitted)
      if (interruption === 'revoked') permitted = false
      else media[interruption]()
      await drain
      await new Promise((resolve) => setTimeout(resolve, 60))
      expect(played).not.toHaveBeenCalled()
    },
  )

  it('paces a thirteen-second closing message through its final partial frame before releasing the call', async () => {
    const h = await rig()
    const { client, media } = await h.start()
    const fullFrames = 650
    const tail = Buffer.from([0x34, 0x12, 0x78, 0x56])
    let count = 0
    let last: Buffer | undefined
    let marker: unknown
    client.on('message', (value, binary) => {
      if (!Buffer.isBuffer(value)) return
      if (binary) {
        count++
        last = value
      } else {
        const command = JSON.parse(value.toString())
        if (command.action === 'notify') marker = command.payload
      }
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    try {
      media.write(Buffer.concat([Buffer.alloc(fullFrames * 640, 23), tail]), 16_000)
      const done = media.flushPlayback!()
      const released = vi.fn()
      void done.then(released)
      await vi.advanceTimersByTimeAsync(8500)
      expect(count).toBeGreaterThan(400)
      expect(count).toBeLessThan(fullFrames)
      expect(released).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(5000)
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(count).toBe(fullFrames + 1)
      expect(last).toEqual(Buffer.concat([tail, Buffer.alloc(640 - tail.length)]))
      expect(marker).toBeDefined()
      expect(released).not.toHaveBeenCalled()
      client.send(event({ event: 'websocket:notify', payload: marker }))
      await done
      expect(released).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('releases a normal end if the provider never acknowledges playback', async () => {
    const h = await rig()
    const { client, media } = await h.start()
    const commands: string[] = []
    client.on('message', (data, binary) => {
      if (!binary && Buffer.isBuffer(data)) commands.push(JSON.parse(data.toString()).action)
    })
    media.write(Buffer.alloc(640), 16000)
    const drain = media.flushPlayback!()
    await vi.waitFor(() => expect(commands).toContain('notify'))
    // An empty local queue gets only the acknowledgement window.
    const jump = vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 2100)
    try {
      await drain
      await vi.waitFor(() => expect(commands).toContain('clear'))
    } finally {
      jump.mockRestore()
    }
  })

  it.each([
    Buffer.alloc(640),
    event({ event: 'websocket:connected', 'content-type': 'audio/l16;rate=8000' }),
    event({ event: 'websocket:connected' }),
    event({ event: 'websocket:dtmf', digit: '0' }),
    '{',
  ])('closes an unsupported first message without starting a conversation (%#)', async (first) => {
    const h = await rig(),
      client = h.connect()
    await once(client, 'open')
    const end = once(client, 'close')
    client.send(first)
    const [code] = await end
    expect([1002, 1003]).toContain(code)
    expect(h.activate).not.toHaveBeenCalled()
  })
  it('expires a connection that never negotiates its content type', async () => {
    const h = await rig(),
      client = h.connect()
    await once(client, 'open')
    expect((await once(client, 'close'))[0]).toBe(1008)
    expect(h.activate).not.toHaveBeenCalled()
  })
  it('keeps new speech paced when a blocked network resumes and clears up after remote hang-up', async () => {
    const h = await rig(),
      { client, media } = await h.start()
    const serverSocket = [...h.wires.clients][0]
    const backlog = vi.spyOn(serverSocket, 'bufferedAmount', 'get').mockReturnValue(64 * 1024)
    const played = vi.fn()
    client.on('message', played)
    media.write(Buffer.alloc(640), 16_000)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(played).not.toHaveBeenCalled()
    backlog.mockRestore()
    await vi.waitFor(() => expect(played).toHaveBeenCalledTimes(1))
    const end = once(client, 'close')
    client.close(1000)
    await end
    await vi.waitFor(() => expect(h.closed).toHaveBeenCalledTimes(1))
    media.clear()
    media.close()
    expect(h.closed).toHaveBeenCalledTimes(1)
  })
  it('closes a call that continues streaming multiples of real time beyond its jitter allowance', async () => {
    const h = await rig(),
      { client } = await h.start()
    const end = once(client, 'close')
    for (let n = 0; n < 32; n++) client.send(Buffer.alloc(4 * 640))
    expect((await end)[0]).toBe(1008)
    expect(h.closed).toHaveBeenCalledTimes(1)
  })
  it('ends a persistently blocked connection instead of retaining speech', async () => {
    const h = await rig(),
      { client, media } = await h.start()
    vi.spyOn([...h.wires.clients][0], 'bufferedAmount', 'get').mockReturnValue(64 * 1024)
    const end = once(client, 'close')
    media.write(Buffer.alloc(640), 16_000)
    expect((await end)[0]).toBe(1013)
    expect(h.closed).toHaveBeenCalledTimes(1)
  })
  it('notifies the coordinator and bridge once, including subscribers installed after close', async () => {
    const h = await rig(),
      { client, media } = await h.start()
    const bridge = vi.fn(),
      late = vi.fn()
    media.onClose(() => {
      throw Error('fixture owner already closed')
    })
    media.onClose(bridge)
    const end = once(client, 'close')
    media.close()
    await end
    media.onClose(late)
    media.close()
    expect(h.closed).toHaveBeenCalledTimes(1)
    expect(bridge).toHaveBeenCalledTimes(1)
    expect(late).toHaveBeenCalledTimes(1)
  })
  it('bounds the output queue and rejects malformed binary frames', async () => {
    const h = await rig(),
      { client, media } = await h.start()
    const end = once(client, 'close')
    media.write(Buffer.alloc(31 * 32_000), 16_000)
    expect((await end)[0]).toBe(1013)
    const second = await rig(),
      other = await second.start(),
      otherEnd = once(other.client, 'close')
    other.client.send(Buffer.alloc(641))
    expect((await otherEnd)[0]).toBe(1003)
    expect(second.audio).not.toHaveBeenCalled()
  })
})
