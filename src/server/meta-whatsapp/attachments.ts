import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { HttpDeps } from '@core/contracts'
import { readLimitedMedia, type createWhatsAppMediaReader } from '../whatsapp/media'
import type { MetaConfig } from './graph'

const item = z.object({
  id: z.string(),
  url: z.url(),
  mime_type: z.string(),
  sha256: z.string().min(40).max(65),
})
export function metaMediaReader(
  deps: HttpDeps,
  cfg: MetaConfig,
  request: typeof fetch,
): ReturnType<typeof createWhatsAppMediaReader> {
  return async (message, authorized, limit) => {
    const type = message.message_type
    if (!authorized() || (type !== 'image' && type !== 'video' && type !== 'audio'))
      return { status: 'rejected' }
    const id = message[type]?.url
    if (!id || !/^\d{1,32}$/.test(id)) return { status: 'rejected' }
    const options = {
      headers: { authorization: 'Bearer ' + cfg.token },
      redirect: 'error' as const,
      signal: AbortSignal.timeout(15000),
    }
    try {
      const lookup = await request(
        'https://graph.facebook.com/' + cfg.version + '/' + id + '?phone_number_id=' + cfg.phoneId,
        options,
      )
      if (!lookup.ok) {
        await lookup.body?.cancel()
        return { status: lookup.status === 404 ? 'rejected' : 'retry' }
      }
      const result = item.safeParse(await lookup.json())
      if (!result.success || result.data.id !== id || !authorized()) return { status: 'rejected' }
      const url = new URL(result.data.url)
      if (
        url.protocol !== 'https:' ||
        url.username ||
        url.password ||
        url.port ||
        !['lookaside.fbsbx.com', 'lookaside.facebook.com'].includes(url.hostname) ||
        !url.pathname.startsWith('/whatsapp_business/attachments/')
      )
        return { status: 'rejected' }
      const response = await request(url, options)
      if (!response.ok) {
        await response.body?.cancel()
        return { status: 'retry' }
      }
      const bytes = await readLimitedMedia(
        response,
        Math.min(16 * 1024 * 1024, limit, deps.policyRules.media.maxUploadBytes),
      )
      if (!bytes || !authorized()) return { status: 'rejected' }
      const hash = createHash('sha256').update(bytes).digest()
      if (hash.toString('base64') !== result.data.sha256 && hash.toString('hex') !== result.data.sha256)
        return { status: 'rejected' }
      const valid = deps.uploadValidator.validate({
        bytes,
        kind: type === 'image' ? 'photo' : type,
        declaredMime: result.data.mime_type,
      })
      return valid.ok ? { status: 'ready', bytes, mime: valid.mime } : { status: 'rejected' }
    } catch {
      return { status: 'retry' }
    }
  }
}
