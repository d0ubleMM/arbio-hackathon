/**
 * MANUFACTURER DOMAINS for appliance help.
 *
 * Verified by hand (docs/research/verify-partners.json, claim C7b): a search for a boiler fault restricted to
 * the manufacturer's domain returns the official manuals, while the same search on the open web returns
 * videos, news and forums first. So for a known brand the search is limited to its own sites, and every
 * result outside them is dropped again on the way back.
 *
 * Covers the brands in Arbio's unit data plus the usual heating and kitchen brands in Germany and Austria.
 * Keys are normalised brand names (lower case, letters and digits only).
 */
const MANUFACTURER_DOMAINS: Readonly<Record<string, readonly string[]>> = {
  vaillant: ['vaillant.de', 'vaillant.at'],
  viessmann: ['viessmann.de', 'viessmann.at'],
  buderus: ['buderus.de', 'buderus.at'],
  junkers: ['bosch-homecomfort.com'],
  bosch: ['bosch-home.com', 'bosch-homecomfort.com'],
  siemens: ['siemens-home.bsh-group.com'],
  neff: ['neff-home.com'],
  miele: ['miele.de', 'miele.at'],
  aeg: ['aeg.de', 'aeg.at'],
  beko: ['beko.com'],
  liebherr: ['home.liebherr.com'],
  delonghi: ['delonghi.com'],
  krups: ['krups.de', 'krups.at'],
  rowenta: ['rowenta.de', 'rowenta.at'],
  daikin: ['daikin.de', 'daikin.at'],
  avm: ['avm.de', 'fritz.com'],
  fritz: ['avm.de', 'fritz.com'],
  fritzbox: ['avm.de', 'fritz.com'],
  dell: ['dell.com'],
  marshall: ['marshall.com'],
}

/** Sites that rank high for error codes but are no manual: left out when no manufacturer domain is known. */
export const OPEN_WEB_EXCLUDED_DOMAINS: readonly string[] = ['youtube.com', 'tiktok.com', 'facebook.com', 'instagram.com', 'pinterest.com']

const DOMAIN = /^(?=.{4,100}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/

export function normalizeBrand(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
}

/** Only well-formed lower-case host names; anything else in a configured map is ignored. */
function cleanDomains(domains: readonly unknown[]): string[] {
  const valid = domains.flatMap(domain => (typeof domain === 'string' && DOMAIN.test(domain.trim().toLowerCase()) ? [domain.trim().toLowerCase()] : []))
  return [...new Set(valid)]
}

export type ManufacturerDomainMap = Readonly<Record<string, readonly string[]>>

/** Built-in map, extended or overridden by configured entries (keys are normalised the same way). */
export function buildDomainMap(extra: ManufacturerDomainMap | undefined): Map<string, string[]> {
  const map = new Map<string, string[]>()
  const add = (source: ManufacturerDomainMap): void => {
    for (const [brand, domains] of Object.entries(source)) {
      const key = normalizeBrand(brand)
      const cleaned = Array.isArray(domains) ? cleanDomains(domains) : []
      if (key !== '' && cleaned.length > 0) map.set(key, cleaned)
    }
  }
  add(MANUFACTURER_DOMAINS)
  if (extra) add(extra)
  return map
}

/**
 * The manufacturer's domains for a brand, or undefined. If the brand is unknown, the first word of the
 * model is tried as well, because a type plate often reads "AVM" or nothing above "FRITZ!Box 7590".
 */
export function manufacturerDomainsFor(map: ReadonlyMap<string, string[]>, brand: string, model: string): string[] | undefined {
  const byBrand = map.get(normalizeBrand(brand))
  if (byBrand) return [...byBrand]
  const firstWord = model.trim().split(/\s+/)[0] ?? ''
  const byModel = map.get(normalizeBrand(firstWord))
  return byModel ? [...byModel] : undefined
}

/** host comes from hostOf (no "www."); it belongs to a domain if it is the domain or one of its subdomains. */
export function hostWithin(host: string, domains: readonly string[]): boolean {
  const bare = host.toLowerCase()
  return domains.some(domain => bare === domain || bare.endsWith(`.${domain}`))
}
