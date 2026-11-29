import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto'

// An acknowledged webhook can outlive the worker. Protect code-shaped replies in the
// durable inbox; only the verification handler needs to recover the original digits.
export function guestCodeSpool(secret: string) {
  const key = createHmac('sha256', secret).update('arbio/whatsapp/guest-code-inbox/v1').digest()
  return {
    seal(text: string, receipt: string) {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      cipher.setAAD(Buffer.from(receipt))
      const bytes = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
      return Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString('base64url')
    },
    open(sealed: string, receipt: string): string | undefined {
      try {
        const bytes = Buffer.from(sealed, 'base64url')
        const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0,12))
        cipher.setAAD(Buffer.from(receipt))
        cipher.setAuthTag(bytes.subarray(12,28))
        return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8')
      } catch {
        return undefined
      }
    },
  }
}
