import { z } from 'zod'
import type { ExternalTicket, TicketSystem } from '../../core/contracts/ports'

export const opaqueExternalId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/)
export function readTicketIntegration(env: Record<string, string | undefined>) {
  const prefix = ['URL', 'TOKEN', 'WEBHOOK_TOKEN'].some(key => env['ARBIO_TICKET_' + key]?.trim()) ? 'ARBIO_TICKET_' : 'PILOT_TICKET_'
  const [endpoint, token, webhookToken] = ['URL', 'TOKEN', 'WEBHOOK_TOKEN'].map(key => env[prefix + key]?.trim())
  if (!endpoint && !token && !webhookToken) return undefined
  if (!endpoint || !token || !webhookToken) throw new Error('Set ' + prefix + 'URL, ' + prefix + 'TOKEN and ' + prefix + 'WEBHOOK_TOKEN together')
  if (webhookToken === token || webhookToken.length < 24) throw new Error('Use a separate ticket webhook token of at least 24 characters')
  return { endpoint, token, webhookToken }
}
export type PilotTicketPatch = Partial<Omit<ExternalTicket, 'dueBy' | 'unitId'>> & {
  dueBy?: ExternalTicket['dueBy'] | null; unitId?: string | null
  planning?: {
    revision: number
    estimatedCompletionAt: string | null
    confidence: 'low' | 'medium' | 'high'
    waitingFor: string | null
    responsibleTeam: ExternalTicket['team']
  }
  appointment?: { offerReceiptId: string } & ({ window: { from: string; to: string } } | { requestAlternatives: true })
}
type CommandKey = { idempotencyKey: string }
/** Receiver must persist this key atomically with the effect and return the original result on retry. */
export interface PilotTicketConnector {
  name: TicketSystem['name']
  create(ticket: ExternalTicket, command: CommandKey): ReturnType<TicketSystem['create']>
  update(id: string, patch: PilotTicketPatch, command: CommandKey): ReturnType<TicketSystem['update']>
  close(id: string, reason: string, command: CommandKey): ReturnType<TicketSystem['close']>
}

export class PilotConnectorResponseError extends Error {
  constructor(readonly status: number) { super('Ticket integration did not acknowledge the command') }
}

/** Operator-configured integration endpoint implementing our transport contract. No default Arbio endpoint. */
export function createHttpPilotTicketConnector({ endpoint, token, fetch: send = fetch }: {
  endpoint: string; token: string; fetch?: typeof fetch
}): PilotTicketConnector {
  const url = new URL(endpoint)
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || !token.trim()) {
    throw new Error('Ticket connector requires an HTTPS endpoint and a separate credential')
  }
  async function call(message: object, command: CommandKey, expectsReference = false) {
    try {
      const result = await send(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token, 'idempotency-key': command.idempotencyKey },
        body: JSON.stringify(message) })
      if (!result.ok) { await result.body?.cancel(); throw new PilotConnectorResponseError(result.status) }
      if (expectsReference) return z.strictObject({ externalId: opaqueExternalId }).parse(await result.json())
      await result.body?.cancel()
    } catch (error) { if (error instanceof PilotConnectorResponseError) throw error; throw new Error('Ticket integration did not acknowledge the command') }
  }
  return { name: 'pilot-external',
    create: async (ticket, key) => (await call({ operation: 'create', ticket }, key, true))!,
    update: async (externalId, patch, key) => { await call({ operation: 'update', externalId, patch }, key) },
    close: async (externalId, reason, key) => { await call({ operation: 'close', externalId, reason }, key) },
  }
}
