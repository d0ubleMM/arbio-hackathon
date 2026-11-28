import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { LiveInspectionResult, LiveProgressEvent, LiveSessionSink, Logger } from '../src/types.ts'

const EXT: Record<string, string> = { 'image/jpeg': 'jpg', 'video/webm': 'webm', 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'audio/wav': 'wav' }

/** Dev stand-in for the case engine: stores media under live/var/media and results under live/var/results. */
export function createFileSink(root: string, log: Logger): LiveSessionSink & { results: LiveInspectionResult[] } {
  const media = join(root, 'media')
  const results = join(root, 'results')
  const index = new Map<string, { file: string; mime: string }>()
  const done: LiveInspectionResult[] = []
  return {
    results: done,
    async storeMedia({ bytes, mime }) {
      await mkdir(media, { recursive: true })
      const id = randomUUID()
      const file = join(media, `${id}.${EXT[mime] ?? 'bin'}`)
      await writeFile(file, bytes)
      const mediaRef = `live-media:${id}`
      index.set(mediaRef, { file, mime })
      log.info('media stored', { mediaRef, mime, bytes: bytes.byteLength })
      return { mediaRef }
    },
    async loadMedia(mediaRef) {
      const e = index.get(mediaRef)
      if (!e) return undefined
      return { bytes: new Uint8Array(await readFile(e.file)), mime: e.mime }
    },
    progress(event: LiveProgressEvent) {
      const { type, sessionId, ...rest } = event
      log.info(`progress ${type}`, { sessionId: sessionId.slice(0, 8), ...rest })
    },
    async completed(result) {
      await mkdir(results, { recursive: true })
      await writeFile(join(results, `${result.sessionId}.json`), JSON.stringify(result, null, 2))
      done.push(result)
      log.info('result written', { sessionId: result.sessionId.slice(0, 8), endReason: result.endReason, facts: result.facts.length, stills: result.stills.length, clips: result.clips.length, missing: result.missingEvidence.join(',') || '-' })
    },
  }
}
