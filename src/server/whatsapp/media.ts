import { createHash } from 'node:crypto'
import { z } from 'zod'
import { createVonageAuth } from '@adapters/vonage/auth'
import { asId, type CaseId, type HttpDeps, type MediaId, type MediaKind, type MessageId, type ServiceReplyContext } from '@core/contracts'
import { guestMediaReceipt, withinGuestMediaBudget } from '../engine/media-budget'
import type { WhatsAppConfig } from './provider'

const attachment = z.object({ url: z.string().min(1).max(2048), caption: z.string().max(6000).optional() })
export const whatsAppMediaFields = {
  image: attachment.optional(),
  audio: attachment.optional(),
  video: attachment.optional(),
}
export type WhatsAppMediaMessage = { message_uuid: string; message_type: string } & Partial<
  Record<'image' | 'audio' | 'video', z.infer<typeof attachment>>
>
export type WhatsAppAttachmentResult = { status: 'attached'; mediaId: MediaId } | { status: 'retry' | 'rejected' }

const messageId = z.uuid()
const hosts = new Set(['api-us.nexmo.com', 'api-eu.nexmo.com', 'api-ap.nexmo.com'])
const path = /^\/v3\/media\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const hardLimit = 16 * 1024 * 1024
const maxTransfers = 3
const retry = { status: 'retry' } as const
const rejected = { status: 'rejected' } as const

export function whatsAppMediaMessageId(providerMessageId: string): MessageId {
  return asId<MessageId>('wa-media-' + createHash('sha256').update(providerMessageId.toLowerCase()).digest('hex'))
}

export function mediaUrl(value: string, base?: URL): URL | undefined {
  let url: URL
  try {
    url = new URL(value, base)
  } catch {
    return
  }
  if (
    url.protocol === 'https:' &&
    hosts.has(url.hostname) &&
    !url.port &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    path.test(url.pathname)
  )
    return url
}

export async function readLimitedMedia(response: Response, limit: number) {
  if (!response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel()
    return
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > limit) {
        await reader.cancel()
        return
      }
      chunks.push(value)
    }
    return size ? Buffer.concat(chunks, size) : undefined
  } finally {
    reader.releaseLock()
  }
}

type MediaDeps = Pick<HttpDeps, 'logger' | 'clock' | 'uploadValidator' | 'policyRules'>
export function createWhatsAppMediaReader(deps: MediaDeps, config: WhatsAppConfig, request: typeof fetch = fetch) {
  const auth = createVonageAuth(config, { logger: deps.logger, now: () => deps.clock.now() })
  let active = 0
  return async function read(message: WhatsAppMediaMessage, open: () => boolean, limit: number) {
    const type = message.message_type
    if (
      !open() ||
      !messageId.safeParse(message.message_uuid).success ||
      (type !== 'image' && type !== 'audio' && type !== 'video')
    )
      return rejected

    const item = message[type]
    const initial = item && mediaUrl(item.url)
    if (!initial) return rejected
    let url: URL = initial
    if (active >= maxTransfers) return retry
    const kind: MediaKind = type === 'image' ? 'photo' : type
    const signal = AbortSignal.timeout(15_000)
    active++
    try {
      const authorization = config.applicationId && config.privateKeyPath ? auth.mediaAuthorization() : undefined
      for (let redirects = 0; redirects <= 2; redirects++) {
        if (!open()) return rejected
        const response = await request(url, {
          method: 'GET',
          redirect: 'manual',
          signal,
          headers: {
            accept: type === 'image' ? 'image/*' : type + '/*',
            ...(authorization && { authorization }),
          },
        })
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          const target = response.headers.get('location')
          await response.body?.cancel()
          const next: URL | undefined = target ? mediaUrl(target, url) : undefined
          if (!next || redirects === 2) return rejected
          url = next
          continue
        }
        if (response.status !== 200) {
          await response.body?.cancel()
          return response.status >= 500 || [401, 403, 408, 425, 429].includes(response.status) ? retry : rejected
        }
        const bytes = await readLimitedMedia(response, Math.min(limit, hardLimit, deps.policyRules.media.maxUploadBytes))
        if (!bytes || !open()) return rejected
        const valid = deps.uploadValidator.validate({
          bytes,
          kind,
          declaredMime: response.headers.get('content-type') ?? '',
        })
        if (!valid.ok) return rejected
        return { status: 'ready', bytes, mime: valid.mime } as const
      }
      return rejected
    } catch {
      return retry
    } finally {
      active--
    }
  }
}

/** Guest uploads use the same bounded provider download as a crew voice note. */
export function createWhatsAppMedia(
  deps: MediaDeps & Pick<HttpDeps, 'engine'>,
  config: WhatsAppConfig,
  request: typeof fetch = fetch,
) {
  return createWhatsAppAttachment(deps, createWhatsAppMediaReader(deps, config, request))
}

export function createWhatsAppAttachment(
  deps: MediaDeps & Pick<HttpDeps, 'engine'>,
  read: ReturnType<typeof createWhatsAppMediaReader>,
) {
  let attaching = 0
  return async function attach(
    caseId: CaseId,
    message: WhatsAppMediaMessage,
    stillPaired: () => boolean,
    serviceReply?: ServiceReplyContext,
  ): Promise<WhatsAppAttachmentResult> {
    const type = message.message_type
    const caseState = () => deps.engine.world().cases[caseId]
    const authorized = () => caseState()?.channel === 'whatsapp' && stillPaired()
    const open = () => authorized() && (caseState()?.status !== 'resolved' || serviceReply !== undefined && type === 'audio')
    if (
      !authorized() ||
      !messageId.safeParse(message.message_uuid).success ||
      (type !== 'image' && type !== 'audio' && type !== 'video')
    )
      return rejected
    const sourceMessageId = whatsAppMediaMessageId(message.message_uuid)
    const events = deps.engine.eventsOfCase(caseId)
    const saved = guestMediaReceipt(events, sourceMessageId)
    if (saved) return { status: 'attached', mediaId: saved }
    const maximum = deps.policyRules.media.maxUploadBytes
    if (!open() || !withinGuestMediaBudget(events, 0, maximum)) return rejected
    if (attaching >= maxTransfers) return retry
    attaching++
    try {
      const file = await read(message, open, maximum)
      if (file.status !== 'ready') return file
      const kind: MediaKind = type === 'image' ? 'photo' : type
      const result = await deps.engine.ingestGuestMedia(
        { caseId, bytes: file.bytes, kind, sourceMessageId, declaredMime: file.mime, capturedLive: false, serviceReply: serviceReply ?? false },
        open,
      )
      if (result.ok) return { status: 'attached', mediaId: result.mediaId }
      return ['processing_busy', 'store_failed', 'storage_failed'].includes(result.reason) ? retry : rejected
    } catch {
      return retry
    } finally {
      attaching--
    }
  }
}
