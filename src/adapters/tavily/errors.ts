/** The closed inputs a lookup query may be built from, plus 'query' for the assembled query as a whole. */
export type LookupField = 'trade' | 'city' | 'postalCode' | 'brand' | 'model' | 'symptom' | 'provider' | 'kind' | 'query'

export type LookupInputReason =
  | 'not_text'
  | 'empty'
  | 'too_long'
  | 'invalid_characters'
  | 'email_like'
  | 'phone_like'
  | 'street_address'
  | 'url_like'
  | 'person_like'
  | 'unknown_value'

/**
 * A lookup input that must not be sent to the search provider. The message names the field and the reason
 * only, never the rejected value: that value may be exactly the personal data that has to stay inside.
 */
export class LookupInputError extends Error {
  override readonly name = 'LookupInputError'
  readonly field: LookupField
  readonly reason: LookupInputReason

  constructor(field: LookupField, reason: LookupInputReason) {
    super(`lookup input rejected: ${field} (${reason})`)
    this.field = field
    this.reason = reason
  }
}

export type LookupProviderReason =
  | 'timeout'
  | 'unauthorized'
  | 'rate_limited'
  | 'quota_exceeded'
  | 'bad_request'
  | 'unavailable'
  | 'bad_response'

/** The search provider failed or answered with something unusable. Carries no query and no provider text. */
export class LookupProviderError extends Error {
  override readonly name = 'LookupProviderError'
  readonly reason: LookupProviderReason
  readonly status?: number

  constructor(reason: LookupProviderReason, status?: number) {
    super(`web lookup failed: ${reason}`)
    this.reason = reason
    if (status !== undefined) this.status = status
  }
}
