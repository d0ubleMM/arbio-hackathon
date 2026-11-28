import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { asId, type CaseId } from '@core/contracts'
import { createCallAudioRelay, MAX_AUDIO_PACKET } from './audio-relay'

it('duplex audio is bound to the room, connection and cursor; replaced or departed participants cannot hear buffered speech', async () => {
  let time = 1000
  const r = createCallAudioRelay(() => time),
    id = asId<CaseId>('one'),
    other = asId<CaseId>('two')
  const guest = randomUUID(),
    staff = randomUUID()
  const exchange = (
    side: 'guest' | 'staff',
    connection: string,
    sequence: number,
    bytes: Uint8Array,
    idValue = id,
    cursor = 0,
    stream = '',
    leave = false,
  ) => {
    time += 35
    return r.exchange(
      idValue,
      'session-1',
      side,
      new Headers({
        'x-audio-connection': connection,
        'x-audio-cursor': String(cursor),
        'x-audio-sequence': String(sequence),
        'x-audio-stream': stream,
      }),
      bytes,
      leave,
    )
  }
  const empty = Buffer.alloc(0),
    a = Uint8Array.of(1, 2),
    b = Uint8Array.of(3, 4)
  try {
    expect(exchange('guest', guest, 1, Uint8Array.of(5, 6)).status).toBe(204)
    expect(exchange('staff', staff, 1, empty).status).toBe(204)
    expect(exchange('guest', guest, 2, a).status).toBe(204)
    const received = exchange('staff', staff, 2, b)
    expect([...new Uint8Array(await received.arrayBuffer())]).toEqual([1, 2])
    expect(received.headers.get('cache-control')).toContain('no-store')
    expect((await exchange('guest', guest, 3, empty).arrayBuffer()).byteLength).toBe(2)
    expect(exchange('staff', randomUUID(), 3, empty).status).toBe(409)
    expect(exchange('staff', staff, 2, empty, other).status).toBe(204)
    expect(exchange('staff', staff, 3, empty, id, 2, received.headers.get('x-audio-stream')!).status).toBe(
      204,
    )
    expect(a).toEqual(Uint8Array.of(0, 0))
    exchange('staff', staff, 4, empty, id, 0, '', true)
    expect(b).toEqual(Uint8Array.of(0, 0))
    expect(exchange('staff', randomUUID(), 1, empty).status).toBe(204)
    expect(exchange('guest', guest, 4, new Uint8Array(MAX_AUDIO_PACKET + 2)).status).toBe(400)
    expect(exchange('guest', guest, 4, Uint8Array.of(1)).status).toBe(400)
    const stale = Uint8Array.of(8, 9)
    exchange('guest', guest, 5, stale)
    time += 1000
    expect(exchange('guest', guest, 6, empty).status).toBe(204)
    r.clear(id)
    expect(stale).toEqual(Uint8Array.of(0, 0))
    expect(exchange('staff', staff, 5, empty).status).toBe(204)
  } finally {
    r.close()
  }
})
