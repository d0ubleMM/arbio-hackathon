const MAX_ENTRIES = 16
const MAX_AUDIO_BYTES = 512 * 1024
const TTL_MS = 2 * 60 * 1000

/** Keep small, complete clips briefly in memory. The first listener receives the provider stream immediately. */
export function createReplyCache() {
  const clips = new Map<string, { bytes: Buffer<ArrayBuffer>; expires: NodeJS.Timeout }>()
  const pending = new Map<string, Promise<'ready' | 'too_large' | 'failed'>>()

  function forget(key: string) {
    const entry = clips.get(key)
    if (entry) clearTimeout(entry.expires)
    clips.delete(key)
  }

  async function capture(key: string, copy: ReadableStream<Uint8Array>) {
    const reader = copy.getReader()
    const chunks: Uint8Array[] = []
    let length = 0
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        length += value.byteLength
        if (length > MAX_AUDIO_BYTES) {
          // The listener still owns the other tee branch and can finish long replies normally.
          void reader.cancel().catch(() => {})
          return 'too_large' as const
        }
        chunks.push(value)
      }
      if (!length) return 'failed' as const
      const oldest = clips.keys().next().value
      if (clips.size >= MAX_ENTRIES && oldest !== undefined) forget(oldest)
      const expires = setTimeout(() => forget(key), TTL_MS).unref()
      clips.set(key, { bytes: Buffer.concat(chunks, length), expires })
      return 'ready' as const
    } finally { reader.releaseLock() }
  }

  return {
    get: (key: string) => clips.get(key)?.bytes,
    waiting: (key: string) => pending.get(key),
    full: () => pending.size >= MAX_ENTRIES,
    async stream(key: string, signal: AbortSignal, render: () => Promise<ReadableStream<Uint8Array>>) {
      const rendered = render().then(source => {
        const pass = new TransformStream<Uint8Array, Uint8Array>()
        // Keep the render slot until the provider finishes even when the clip outgrows the cache.
        // Once the cache reader drops its tee branch, only the playing listener drives the stream.
        const ended = source.pipeTo(pass.writable, { signal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]) })
          .then(() => true, () => false)
        const [listener, copy] = pass.readable.tee()
        const result = capture(key, copy).then(async status => {
          if (status === 'too_large' && !await ended) return 'failed' as const
          return status
        })
        return { listener, result }
      })
      const finished = rendered.then(({ result }) => result).catch(() => 'failed' as const)
        .finally(() => pending.delete(key))
      pending.set(key, finished)
      return (await rendered).listener
    },
  }
}
