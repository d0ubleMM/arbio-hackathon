import type { VonageConfig } from '../core/contracts/config'

export function verifyCredentials(env: Record<string, string | undefined>): VonageConfig | undefined {
  const applicationId = env.VONAGE_APPLICATION_ID?.trim() ?? ''
  const privateKeyPath = env.VONAGE_PRIVATE_KEY_PATH?.trim() ?? ''
  const apiKey = env.VONAGE_API_KEY?.trim()
  const apiSecret = env.VONAGE_API_SECRET?.trim()
  if (!(applicationId && privateKeyPath) && !(apiKey && apiSecret)) return
  return {
    applicationId: apiKey && apiSecret ? '' : applicationId,
    privateKeyPath: apiKey && apiSecret ? '' : privateKeyPath,
    apiKey,
    apiSecret,
    whatsappNumber: '',
    sandbox: false,
  }
}
