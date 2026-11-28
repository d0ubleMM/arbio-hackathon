import { createHmac } from 'node:crypto'
import type { PseudonymKind, Pseudonymizer } from '@core/contracts'

const PSEUDONYM_LENGTH = 16

/**
 * Keyed, one-way pseudonyms for the analytics store: HMAC-SHA-256 over kind and id, as hex, cut to 16
 * characters (64 bits). The same id always gives the same pseudonym; without the key it can neither be
 * reversed nor recomputed from a list of known ids.
 */
export function createPseudonymizer(secret: string): Pseudonymizer {
  if (typeof secret !== 'string' || secret.trim() === '') {
    throw new Error('The pseudonym secret is empty. Set PSEUDONYM_SECRET to a random value (openssl rand -hex 32).')
  }
  return {
    pseudonym(kind: PseudonymKind, id: string): string {
      // No kind contains a colon, so "guest" + "a:b" and another kind + id can never produce the same input.
      return createHmac('sha256', secret).update(`${kind}:${id}`).digest('hex').slice(0, PSEUDONYM_LENGTH)
    },
  }
}
