import { createHmac, randomBytes } from 'node:crypto'
import type { CaseId, EventId, IsoTime, VerificationPurpose, VerificationRequestStore } from '@core/contracts'

interface PendingRequest {
  requestId: string
  attempts: number
  createdAt: IsoTime
  binding?: string
  requestEventId?: EventId
  entryConfirmationId?: EventId
}

/**
 * Remembers which one-time-code request of the provider belongs to a case and purpose, so that the request
 * id never has to enter the event log. Memory only: after a restart the guest asks for a new code.
 */
export function createVerificationRequestStore(): VerificationRequestStore {
  const pending = new Map<string, PendingRequest>()
  const secret = randomBytes(32)
  const bind = (recipient: string) => createHmac('sha256', secret).update(recipient).digest('hex')
  // JSON keeps the two parts apart whatever characters an id contains.
  const keyOf = (caseId: CaseId, purpose: VerificationPurpose): string => JSON.stringify([caseId, purpose])

  return {
    /** A new request for the same case and purpose replaces the old one and starts counting again. */
    save({ caseId, purpose, requestId, createdAt, recipient, requestEventId, entryConfirmationId }) {
      const key = keyOf(caseId, purpose)
      const binding = recipient === undefined ? undefined : bind(recipient)
      for (const [existingKey, request] of pending) {
        if (request.requestId === requestId) return existingKey === key && request.binding === binding && request.requestEventId === requestEventId && request.entryConfirmationId === entryConfirmationId
      }
      pending.set(key, { requestId, attempts: 0, createdAt, binding, requestEventId, entryConfirmationId })
      return true
    },

    find(caseId, purpose, recipient) {
      const key = keyOf(caseId, purpose)
      const request = pending.get(key)
      if (!request) return
      if (recipient !== undefined && bind(recipient) !== request.binding) {
        pending.delete(key)
        return
      }
      return { requestId: request.requestId, attempts: request.attempts, createdAt: request.createdAt, ...(request.requestEventId && { requestEventId: request.requestEventId }), ...(request.entryConfirmationId && { entryConfirmationId: request.entryConfirmationId }) }
    },

    /** Returns the new count. Without a pending request there is nothing to count: 0, and nothing is created. */
    bumpAttempts(caseId, purpose): number {
      const request = pending.get(keyOf(caseId, purpose))
      if (request === undefined) return 0
      request.attempts += 1
      return request.attempts
    },

    clear(caseId, purpose): void {
      pending.delete(keyOf(caseId, purpose))
    },

    clearAll(): void {
      pending.clear()
    },
  }
}
