import type { Money } from '@core/contracts'

/** 4500 -> "45,00 €" (German format, the back-office language). */
export function formatEuro(money: Money): string {
  const negative = money.amountMinor < 0
  const minor = Math.abs(Math.round(money.amountMinor))
  const euros = Math.floor(minor / 100)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, '.')
  const cents = (minor % 100).toString().padStart(2, '0')
  return `${negative ? '-' : ''}${euros},${cents} €`
}

/** German names of the case categories, as the back office would say them. */
const CATEGORY_LABELS_DE: Record<string, string> = {
  heating: 'Heizungsausfall',
  hot_water: 'kein Warmwasser',
  tap: 'tropfende oder defekte Wasserhähne',
  water_leak: 'Wasserschäden',
  electricity: 'Stromausfall',
  appliance: 'defekte Geräte',
  wifi: 'WLAN-Ausfall',
  access: 'Probleme beim Reinkommen',
  cleanliness: 'nicht saubere Wohnung',
  missing_item: 'fehlende Ausstattung',
  item_request: 'Ausstattungswünsche',
  late_checkout: 'späten Check-out',
  early_checkin: 'frühen Check-in',
  stay_extension: 'Verlängerungen',
  parking: 'Parken',
  luggage_storage: 'Gepäckaufbewahrung',
  pets: 'Haustiere',
  noise: 'Lärm',
  mould: 'Schimmel',
  pests: 'Ungeziefer',
  smoke_detector: 'piepende Rauchmelder',
  double_booking: 'Doppelbuchungen',
  compensation_claim: 'Entschädigungsforderungen',
  payment: 'Zahlungsfragen',
  arrival_info: 'Anreisefragen',
  gas_or_fire: 'Gas oder Feuer',
  other: 'sonstige Fälle',
}

export function categoryLabelDe(category: string): string {
  return CATEGORY_LABELS_DE[category] ?? category.replace(/[_.]+/g, ' ')
}
