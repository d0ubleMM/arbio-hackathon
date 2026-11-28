import type { MediaAuthenticity } from '@core/contracts'

/** No provenance check at all. It says so ('unavailable') instead of pretending that nothing was found. */
export function createNoopAuthenticity(): MediaAuthenticity {
  return {
    async check() {
      return { verdict: 'unavailable', detail: 'Authenticity check is not configured.' }
    },
  }
}
