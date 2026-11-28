import { asId, type ContractorId } from '@core/contracts'

/** Explicitly enrolled business handsets; fixture phone numbers in the seed never enable this channel. */
export function enrolledCrew(raw: string | undefined, guestPhone?: string): Map<string, ContractorId> {
  const result = new Map<string, ContractorId>()
  if (!raw?.trim()) return result
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    throw Error('ARBIO_WHATSAPP_CREW_PHONES must be a contractor-to-E.164 JSON object')
  }
  if (!data || typeof data !== 'object' || Array.isArray(data))
    throw Error('Expected a map of contractor IDs to verified handsets')
  for (const [id, value] of Object.entries(data)) {
    if (!/^[a-zA-Z0-9][\w.:-]{0,127}$/.test(id) || typeof value !== 'string' || !/^\+[1-9]\d{6,14}$/.test(value))
      throw Error('Each WhatsApp crew enrollment needs a valid contractor ID and an international phone number')
    const phone = value.slice(1)
    if (result.has(phone) || phone === guestPhone)
      throw Error('Each crew handset needs its own number, separate from the guest handset')
    result.set(phone, asId<ContractorId>(id))
  }
  return result
}
