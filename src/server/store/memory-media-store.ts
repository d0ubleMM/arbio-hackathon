import { isoTime } from '@core/contracts'
import type { Clock, IdGenerator, MediaId, MediaStore, StoredMedia } from '@core/contracts'
import { chooseMediaId, describeMedia, mediaAlreadyStored } from './media-meta'
import type { MediaPutInput } from './media-meta'

/**
 * The media store for tests. Same rules as the file store: ids come from the IdGenerator and must be usable
 * as file names (a predetermined id only for reference media), an id is never stored twice, and content and metadata go in and come out as copies.
 */
export function createMemoryMediaStore(options: { ids: IdGenerator; clock: Clock }): MediaStore {
  const items = new Map<string, { meta: StoredMedia; content: Uint8Array }>()

  return {
    async put(input: MediaPutInput): Promise<StoredMedia> {
      const meta = describeMedia(input, chooseMediaId(input, options.ids), isoTime(options.clock.now()))
      if (items.has(meta.id)) throw mediaAlreadyStored(meta.id)
      items.set(meta.id, { meta, content: Uint8Array.from(input.bytes) })
      return { ...meta }
    },

    async getMeta(id: MediaId): Promise<StoredMedia | undefined> {
      const item = items.get(id)
      return item === undefined ? undefined : { ...item.meta }
    },

    async read(id: MediaId): Promise<Uint8Array | undefined> {
      const item = items.get(id)
      return item === undefined ? undefined : Uint8Array.from(item.content)
    },

    async delete(id: MediaId): Promise<void> {
      items.delete(id)
    },

    async clear(): Promise<void> {
      items.clear()
    },
  }
}
