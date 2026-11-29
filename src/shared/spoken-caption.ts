const enUnits = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine',
  'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen']
const deUnits = ['null', 'eins', 'zwei', 'drei', 'vier', 'fünf', 'sechs', 'sieben', 'acht', 'neun',
  'zehn', 'elf', 'zwölf', 'dreizehn', 'vierzehn', 'fünfzehn', 'sechzehn', 'siebzehn', 'achtzehn', 'neunzehn']
const enTens = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety']
const deTens = ['', '', 'zwanzig', 'dreißig', 'vierzig', 'fünfzig', 'sechzig', 'siebzig', 'achtzig', 'neunzig']

function buildCardinals(de: boolean) {
  const units = de ? deUnits : enUnits
  const cardinals = new Map(units.map((word, n) => [word, String(n)]))
  for (let n = 20; n < 100; n++) {
    const tens = (de ? deTens : enTens)[Math.floor(n / 10)]!, unit = n % 10
    const prefix = de && unit === 1 ? 'ein' : units[unit]
    const word = !unit ? tens : de ? prefix + 'und' + tens : tens + ' ' + prefix
    cardinals.set(word, String(n))
  }
  return cardinals
}

const german = buildCardinals(true), english = buildCardinals(false)

function spokenForm(text: string, language: string) {
  const base = text.normalize('NFKC').toLowerCase().replace(/\bwi[-‐‑ ]fi\b/gu, 'wifi')
    .replace(/\p{Pd}/gu, '-')
    .replace(/(\p{L})-(?=\p{L})/gu, '$1 ')
  // Keep signs, currencies, percentages and punctuation inside numbers. Ordinary sentence punctuation is inaudible.
  const tokens = [...base.matchAll(/\d+(?:[.,:/-]\d+)+|[\p{L}\p{M}\p{N}]+|[\p{Sc}\p{Sm}%‰‱°()-]/gu)]
  const cardinals = /^de(?:-|$)/i.test(language) ? german : /^en(?:-|$)/i.test(language) ? english : undefined
  if (!cardinals) return tokens.map(match => match[0]).join(' ')
  const out: string[] = []
  for (let i = 0; i < tokens.length; i++) {
    const match = tokens[i]!, token = match[0], next = tokens[i + 1]
    // Only two written English words can form one compound. Distinct digit tokens remain distinct.
    const compound = cardinals === english && next && /^\s+$/.test(base.slice(match.index + token.length, next.index))
      ? english.get(token + ' ' + next[0]) : undefined
    out.push(compound ?? cardinals.get(token) ?? token)
    if (compound) i++
  }
  return out.join(' ')
}

/** Compare the local audio transcript with an independently redacted and policy-checked caption. */
export function matchesSpokenCaption(caption: string, speech: string, language: string): boolean {
  const expected = spokenForm(caption, language)
  return /[\p{L}\p{N}]/u.test(expected) && expected === spokenForm(speech, language)
}
