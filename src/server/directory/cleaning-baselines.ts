import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import { z } from 'zod'
import { asId, isoTime, type MediaId, type MediaStore, type ReferenceMedia, type ReferenceSnapshot } from '@core/contracts'
import { cleaningScreenJpeg } from '../engine/io/cleaning-screen-jpeg'

const photoName = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,90}\.jpe?g$/i
const registry = z.array(z.strictObject({
  unitId: z.string().min(1).max(160),
  room: z.enum(['kitchen', 'bathroom', 'bedroom', 'living_room', 'dining_room', 'hallway', 'balcony']),
  subject: z.enum(['worktop', 'sink', 'shower', 'toilet', 'floor', 'table', 'mattress', 'linen', 'sofa', 'cabinet', 'room_overview']),
  file: z.string().regex(photoName),
  takenAt: z.iso.datetime({ offset: true }),
  approvedCleanReference: z.literal(true),
})).max(32)

async function readCatalogFile(root: string, name: string, limit: number): Promise<Buffer> {
  if (name !== 'references.json' && !photoName.test(name)) throw new Error('Invalid cleaning reference filename')
  const path = await realpath(resolve(root, name))
  if (dirname(path) !== root || basename(path) !== name) throw new Error('Cleaning reference must be a direct catalog file')
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size <= 0 || stat.size > limit) throw new Error('Invalid cleaning reference file')
    const buffer = Buffer.alloc(stat.size + 1)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    if (offset !== stat.size) throw new Error('Cleaning reference file changed while reading')
    return buffer.subarray(0, offset)
  } finally { await handle.close() }
}

/** The operator supplies a private catalog of approved property photos; no network fetch or client path is involved. */
export async function cleaningBaselines(snapshot: ReferenceSnapshot, dir?: string) {
  const files = new Map<MediaId, { bytes: Uint8Array; digest: string }>()
  const refs = new Map<string, ReferenceMedia[]>()
  if (dir) {
    const root = await realpath(dir)
    const entries = registry.parse(JSON.parse((await readCatalogFile(root, 'references.json', 48 * 1024)).toString('utf8')))
    const units = new Set<string>(snapshot.units.map(unit => unit.id))
    const photoUnits = new Map<string, string>()
    let size = 0
    for (const entry of entries) {
      if (!units.has(entry.unitId)) throw new Error('Cleaning reference links to an unknown unit')
      const bytes = await cleaningScreenJpeg(await readCatalogFile(root, entry.file, 3 * 1024 * 1024))
      if (!bytes) throw new Error('Cleaning reference could not be prepared for the local image screen')
      size += bytes.byteLength
      if (size > 32 * 1024 * 1024) throw new Error('Cleaning reference registry exceeds the size limit')
      const digest = createHash('sha256').update(bytes).digest('hex')
      if (photoUnits.has(digest) && photoUnits.get(digest) !== entry.unitId) throw new Error('The same cleaning photo is assigned to different units')
      photoUnits.set(digest, entry.unitId)
      const key = createHash('sha256').update(JSON.stringify([entry.unitId, entry.room, entry.subject, digest])).digest('hex')
      const mediaId = asId<MediaId>('clean-ref-' + key)
      if (files.has(mediaId)) throw new Error('Duplicate cleaning reference')
      files.set(mediaId, { bytes, digest })
      const rows = refs.get(entry.unitId) ?? []
      rows.push({ mediaId, room: entry.room, subject: entry.subject, source: 'cleaning',
        takenAt: isoTime(new Date(entry.takenAt)), cleaningComparisonApproved: true })
      refs.set(entry.unitId, rows)
    }
  }
  const reference = refs.size ? { ...snapshot, units: snapshot.units.map(unit => refs.has(unit.id)
    ? { ...unit, referenceMedia: [...unit.referenceMedia, ...refs.get(unit.id)!] } : unit) } : snapshot
  async function install(media: MediaStore) {
    for (const [id, file] of files) {
      const installed = async () => {
        const existing = await media.getMeta(id)
        if (!existing) return false
        if (existing.origin !== 'reference' || existing.kind !== 'photo' || existing.mime !== 'image/jpeg' ||
            existing.caseId !== undefined || existing.sha256 !== file.digest || existing.bytes !== file.bytes.byteLength)
          throw new Error('Cleaning reference storage conflict')
        return true
      }
      if (!await installed()) {
        try { await media.put({ id, kind: 'photo', origin: 'reference', mime: 'image/jpeg', bytes: file.bytes, capturedLive: false }) }
        catch (error) { if (!await installed()) throw error }
      }
    }
  }
  return { reference, install }
}
