import type { CaseId, IsoTime, VerificationPurpose, VerificationRequestStore } from '@core/contracts'

interface PendingRequest {
  requestId: string
  attempts: number
  createdAt: IsoTime
}

/** Beyond the contract: forgetting every pending request, for the demo reset. */
export interface ResettableVerificationRequestStore extends VerificationRequestStore {
  clearAll(): void
}

/**
 * Remembers which one-time-code request of the provider belongs to a case and purpose, so that the request
 * id never has to enter the event log. Memory only: after a restart the guest asks for a new code.
 */
export function createVerificationRequestStore(): ResettableVerificationRequestStore {
  const pending = new Map<string, PendingRequest>()
  // JSON keeps the two parts apart whatever characters an id contains.
  const keyOf = (caseId: CaseId, purpose: VerificationPurpose): string => JSON.stringify([caseId, purpose])

  return {
    /** A new request for the same case and purpose replaces the old one and starts counting again. */
    save({ caseId, purpose, requestId, createdAt }): void {
      pending.set(keyOf(caseId, purpose), { requestId, attempts: 0, createdAt })
    },

    find(caseId, purpose): { requestId: string; attempts: number; createdAt: IsoTime } | undefined {
      const request = pending.get(keyOf(caseId, purpose))
      return request === undefined ? undefined : { ...request }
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
