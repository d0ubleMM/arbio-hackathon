import { createHash } from 'node:crypto'
import { stripImageMetadata } from '../../../adapters/gemini/metadata'
import { createFfmpegTranscoder } from '../../../adapters/gemini/transcode'

const convertPhoto = createFfmpegTranscoder()
const verifiedPhotos = new Set<string>()
const MAX_VERIFIED_DIGESTS = 1024
let activeHeifConversions = 0

/** A warm digest lets HEAD and Range use the stored representation without reparsing the image. */
export function isVerifiedPhotoDigest(mime: string, digest: string): boolean {
  return verifiedPhotos.has(mime + '/' + digest)
}

export function isCleanPhoto(bytes: Uint8Array, mime: string): boolean {
  const cleaned = stripImageMetadata(bytes, mime)
  return cleaned !== undefined && cleaned.length === bytes.length && cleaned.every((value, index) => value === bytes[index])
}

/** Only the display picture is stored or served. Historic receipts keep their original digest. */
export async function prepareStoredPhoto(bytes: Uint8Array, mime: string) {
  if (mime === 'image/heic' || mime === 'image/heif') {
    if (activeHeifConversions >= 2) return undefined
    activeHeifConversions++
    try {
      const jpeg = await convertPhoto({ bytes, mime }, AbortSignal.timeout(15_000))
      bytes = jpeg.bytes
      mime = jpeg.mime
    } catch {
      return undefined
    } finally {
      activeHeifConversions--
    }
  }
  const cleaned = stripImageMetadata(bytes, mime)
  if (!cleaned) return undefined
  const key = mime + '/' + createHash('sha256').update(cleaned).digest('hex')
  if (!verifiedPhotos.has(key) && verifiedPhotos.size >= MAX_VERIFIED_DIGESTS) {
    const oldest = verifiedPhotos.values().next().value
    if (oldest !== undefined) verifiedPhotos.delete(oldest)
  }
  verifiedPhotos.add(key)
  return { bytes: cleaned, mime }
}
