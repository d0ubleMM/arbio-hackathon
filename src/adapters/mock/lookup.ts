import type { ApplianceHelp, ExternalLookup, ExternalProvider, OutageHint } from '@core/contracts'
import { fold } from './text'

/**
 * Canned web lookups. Results depend only on the query, use reserved example domains and never contain a
 * person: the same contract as the real lookup, without the network.
 */

function slug(text: string): string {
  return fold(text).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'unknown'
}

function titleCase(text: string): string {
  return text.trim().replace(/\s+/g, ' ').replace(/(^|\s)\p{L}/gu, letter => letter.toUpperCase())
}

const TRADE_NAMES: [RegExp, { de: string; en: string }][] = [
  [/heiz|heat|boiler|therme|gas/, { de: 'Heizungsnotdienst', en: 'Heating emergency service' }],
  [/sanit|plumb|klempner|installat|wasser|water/, { de: 'Sanitärnotdienst', en: 'Plumbing emergency service' }],
  [/elektr|electric/, { de: 'Elektronotdienst', en: 'Electrician on call' }],
  [/schl|lock/, { de: 'Schlüsseldienst', en: 'Locksmith' }],
  [/schaed|pest|kammerj/, { de: 'Schädlingsbekämpfung', en: 'Pest control' }],
  [/reinig|clean/, { de: 'Reinigungsservice', en: 'Cleaning service' }],
]

function tradeName(trade: string): string {
  const folded = fold(trade)
  const hit = TRADE_NAMES.find(([pattern]) => pattern.test(folded))
  return hit === undefined ? titleCase(trade) : hit[1].de
}

const SYMPTOM_HELP: [RegExp, string][] = [
  [/f\.?\s?28|zuend|ignition/, 'F.28 means the boiler did not detect a flame at start-up. Check that the gas tap under the boiler is open, then press the reset button once. If F.28 returns, a technician must check the gas supply and the ignition electrode.'],
  [/f\.?\s?22|druck|pressure/, 'F.22 means the water pressure is too low. The pressure gauge should show between 1 and 2 bar. Refilling is done at the filling tap; if pressure drops again there is a leak.'],
  [/e\s?20|abpump|drain/, 'Error E20 points to a blocked drain pump. Switch off, empty the remaining water through the emergency drain hose and clean the pump filter at the bottom front.'],
  [/tuer|door|verriegel|lock/, 'If the door does not unlock, wait two minutes after the end of the programme. The door lock releases once the drum is empty and has cooled down.'],
]

function symptomHelp(symptom: string): string {
  const folded = fold(symptom)
  return SYMPTOM_HELP.find(([pattern]) => pattern.test(folded))?.[1] ?? 'The manual lists the error codes on its troubleshooting page. Switch the device off for a minute, then on again; if the error persists, contact service.'
}

export function createMockLookup(): ExternalLookup {
  return {
    async findTradespeople({ trade, city, urgent }): Promise<ExternalProvider[]> {
      const name = tradeName(trade)
      const place = titleCase(city)
      const base = `${slug(trade)}-${slug(city)}`
      return [
        {
          name: `${name} ${place} 24/7`,
          url: `https://${base}-24h.example.org`,
          summary: urgent ? `Emergency call-outs in ${place}, also at weekends and at night.` : `Service in ${place} on working days.`,
          source: `https://${base}-24h.example.org/kontakt`,
        },
        {
          name: `${place}er ${name}`,
          url: `https://${base}-meister.example.org`,
          summary: `Local company in ${place}, appointments usually within two working days.`,
          source: `https://directory.example.org/${base}`,
        },
      ]
    },

    async findApplianceHelp({ brand, model, symptom }): Promise<ApplianceHelp[]> {
      const product = `${titleCase(brand)} ${model.trim()}`.trim()
      return [
        {
          title: `${product}: troubleshooting`,
          url: `https://manuals.example.org/${slug(brand)}/${slug(model)}`,
          extract: symptomHelp(symptom),
        },
      ]
    },

    async checkAreaOutage({ kind, city, postalCode }): Promise<OutageHint[]> {
      // Deterministic: internet outages are reported for Berlin 12047 (Arbio's situation S09), nothing else.
      const area = `${postalCode ?? ''} ${titleCase(city)}`.trim()
      if (kind !== 'internet' || postalCode !== '12047') return []
      return [
        {
          title: `Fiber outage in ${area}`,
          url: 'https://status.example.org/incidents/fiber-12047',
          extract: `A fiber outage affects customers in ${area}. Technicians are working on it; expected fix 13:00.`,
          publishedAt: '2026-11-28T09:30:00.000Z',
        },
      ]
    },
  }
}
