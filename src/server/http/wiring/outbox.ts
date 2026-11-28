import type { Directory, MockMessagingChannel, Redactor, ResolvedOutbound } from '@core/contracts'

export interface OutboxEntry {
  at: string
  to: string
  kind: string
  text: string
  quickReplies: string[]
}

function textOf(content: ResolvedOutbound): string {
  if (content.kind === 'image') return content.caption ?? ''
  return content.text
}

/**
 * What the mock channel "sent". Code-like digit runs are masked (a job message may carry an access code).
 * recipient 'address' keeps the number for the replayer, which maps it to a party on the server and never
 * passes it on; 'id' is for anything a client sees: the contractor id, never a phone number.
 */
export function mockOutbox(channel: MockMessagingChannel, directory: Directory, redactor: Redactor, recipient: 'address' | 'id'): OutboxEntry[] {
  return channel.sent().map((entry) => ({
    at: entry.at,
    to: recipient === 'address' ? entry.toE164 : (directory.findContractorByAddress(entry.toE164)?.id ?? 'unknown'),
    kind: entry.content.kind,
    text: redactor.generic(textOf(entry.content)),
    quickReplies: entry.content.kind === 'interactive' ? entry.content.quickReplies.map((reply) => reply.label) : [],
  }))
}
