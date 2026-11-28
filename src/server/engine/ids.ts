import { randomBytes } from 'node:crypto'
import { asId } from '@core/contracts'
import type { IdGenerator, IdKinds } from '@core/contracts'

/** Short, readable prefixes so that an id in a log line says what it is. */
const PREFIX: { readonly [K in keyof IdKinds]: string } = {
  case: 'cas',
  ticket: 'tkt',
  question: 'qst',
  knowledge: 'kno',
  rule: 'rul',
  event: 'evt',
  message: 'msg',
  media: 'med',
  plan: 'pln',
  decision: 'dec',
  effect: 'eff',
}

const RANDOM_BYTES = 16

/**
 * Ids as "<prefix>_<16 random bytes in base64url>". The alphabet (letters, digits, "-", "_") and the leading
 * letter make every id usable as a file name, which the media store requires.
 */
export function createIdGenerator(): IdGenerator {
  return {
    next<K extends keyof IdKinds>(kind: K): IdKinds[K] {
      return asId<IdKinds[K]>(`${PREFIX[kind]}_${randomBytes(RANDOM_BYTES).toString('base64url')}`)
    },
  }
}
