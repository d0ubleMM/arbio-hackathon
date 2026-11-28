/**
 * Phone numbers at the provider boundary. The contract speaks E.164 with a plus sign ("+4915112345678");
 * Vonage sends and expects E.164 without it ("4915112345678").
 */

/** The digits of an E.164 number (country code first, 7 to 15 digits), or undefined if it is not one. */
export function phoneDigits(value: string): string | undefined {
  const compact = value.replace(/[\s().-]/g, '')
  const digits = compact.startsWith('+') ? compact.slice(1) : compact.startsWith('00') ? compact.slice(2) : compact
  return /^[1-9]\d{6,14}$/.test(digits) ? digits : undefined
}

/** E.164 with a plus sign, or undefined if the value is not a phone number (e.g. a WhatsApp user id). */
export function toE164(value: string): string | undefined {
  const digits = phoneDigits(value)
  return digits === undefined ? undefined : `+${digits}`
}
