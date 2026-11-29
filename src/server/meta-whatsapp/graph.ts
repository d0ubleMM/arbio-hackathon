import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { SendError } from '../whatsapp/provider'

const digits = /^[1-9]\d{6,14}$/
export const metaWebhookPath = '/webhooks/meta-whatsapp'
export type IceServer = { urls: string; username?: string; credential?: string }
export type MetaConfig = {
  accountId: string
  phoneId: string
  number: string
  token: string
  appSecret: string
  verifyToken: string
  version: string
  testPhone: string
  testStay: string
  language: string
  iceServers: IceServer[]
}

export function metaConfig(env: NodeJS.ProcessEnv): MetaConfig | undefined {
  if (env.ARBIO_META_WHATSAPP !== '1') return
  const value = (name: string) => env[name]?.trim() ?? ''
  const config = {
    accountId: value('META_WA_ACCOUNT_ID'),
    phoneId: value('META_WA_PHONE_ID'),
    number: value('META_WA_NUMBER').replace(/^\+/, ''),
    token: value('META_WA_ACCESS_TOKEN'),
    appSecret: value('META_WA_APP_SECRET'),
    verifyToken: value('META_WA_VERIFY_TOKEN'),
    version: value('META_WA_GRAPH_VERSION') || 'v27.0',
    testPhone: value('ARBIO_WHATSAPP_TEST_PHONE').replace(/^\+/, ''),
    testStay: value('ARBIO_WHATSAPP_TEST_STAY'),
    language: value('ARBIO_WHATSAPP_TEST_LANGUAGE') || 'de',
  }
  if (
    !/^\d{5,30}$/.test(config.accountId) ||
    !/^\d{5,30}$/.test(config.phoneId) ||
    !digits.test(config.number) ||
    !digits.test(config.testPhone) ||
    config.number === config.testPhone ||
    !config.testStay ||
    !config.token ||
    !config.appSecret ||
    config.verifyToken.length < 16 ||
    !/^v[1-9]\d*\.\d+$/.test(config.version) ||
    !/^[a-z]{2}(?:-[A-Z]{2})?$/.test(config.language)
  )
    throw Error('Incomplete Meta WhatsApp test number configuration')
  const iceServers: IceServer[] = []
  const iceUrl = value('META_WA_ICE_URL')
  if (iceUrl) {
    if (!/^(?:stun|turns?):[^\s@/]+(?:\?transport=(?:tcp|udp))?$/.test(iceUrl))
      throw Error('Invalid Meta ICE server')
    iceServers.push({
      urls: iceUrl,
      username: value('META_WA_ICE_USER'),
      credential: value('META_WA_ICE_PASSWORD'),
    })
  }
  return { ...config, iceServers }
}

export function validMetaSignature(bytes: Uint8Array, header: string, appSecret: string): boolean {
  if (!/^sha256=[a-f\d]{64}$/i.test(header)) return false
  return timingSafeEqual(
    createHmac('sha256', appSecret).update(bytes).digest(),
    Buffer.from(header.slice(7), 'hex'),
  )
}

// The existing desk uses UUIDs for message receipts, quotations and attachments.
export function metaMessageId(wamid: string) {
  const bytes = createHash('sha256')
    .update('meta-whatsapp:' + wamid)
    .digest()
    .subarray(0, 16)
  bytes[6] = (bytes[6]! & 15) | 128
  bytes[8] = (bytes[8]! & 63) | 128
  const hex = bytes.toString('hex')
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
}

export function sameToken(a: string, b: string) {
  const hash = (value: string) => createHash('sha256').update(value).digest()
  return timingSafeEqual(hash(a), hash(b))
}

const sentMessage = z.object({ messages: z.array(z.object({ id: z.string().min(1).max(512) })).min(1) })
export function createMetaGraph(cfg: MetaConfig, request: typeof fetch = fetch) {
  const base = 'https://graph.facebook.com/' + cfg.version + '/' + cfg.phoneId
  async function post(path: 'calls' | 'messages', body: object) {
    return request(base + '/' + path, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(7000),
      headers: { authorization: 'Bearer ' + cfg.token, 'content-type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', ...body }),
    })
  }
  return {
    async send(to: string, text: string, ref: string) {
      if (to !== cfg.testPhone) throw new SendError('rejected')
      let response: Response
      try {
        response = await post('messages', {
          to,
          type: 'text',
          text: { body: text },
          biz_opaque_callback_data: ref,
        })
      } catch {
        throw new SendError('unknown')
      }
      if (!response.ok) {
        await response.body?.cancel()
        throw new SendError(
          response.status === 429 ? 'retry' : response.status >= 500 ? 'unknown' : 'rejected',
          response.status,
        )
      }
      const sent = sentMessage.safeParse(await response.json().catch(() => null))
      if (!sent.success) throw new SendError('unknown')
      return metaMessageId(sent.data.messages[0]!.id)
    },
    async call(id: string, action: 'pre_accept' | 'accept' | 'reject' | 'terminate', sdp?: string) {
      const result = await post('calls', {
        call_id: id,
        action,
        ...(sdp && { session: { sdp_type: 'answer', sdp } }),
      })
      if (!result.ok) {
        await result.body?.cancel()
        throw Error('Meta call control HTTP ' + result.status)
      }
      const ack = await result.json().catch(() => null)
      if (!z.object({ success: z.literal(true) }).safeParse(ack).success)
        throw Error('Unconfirmed Meta call action')
    },
  }
}
export type MetaGraph = ReturnType<typeof createMetaGraph>
