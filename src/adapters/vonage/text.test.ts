import { describe, expect, it } from 'vitest'
import { VonageError, safeCode, scrubDetail } from './errors'
import { phoneDigits, toE164 } from './phone'
import { clip, singleLine, truncate, truncateAtWord, uniqueLabels } from './text'

describe('text limits', () => {
  it('leaves short text alone', () => {
    expect(truncate('Annehmen', 20)).toBe('Annehmen')
    expect(truncate('x'.repeat(20), 20)).toBe('x'.repeat(20))
    expect(truncateAtWord('kurz', 1024)).toBe('kurz')
  })

  it('cuts to the limit and marks the cut', () => {
    const cut = truncate('x'.repeat(21), 20)
    expect(cut).toBe(`${'x'.repeat(19)}…`)
    expect(cut).toHaveLength(20)
  })

  it('never cuts inside a grapheme cluster', () => {
    const family = '👨‍👩‍👧‍👦'
    expect(clip(`ab${family}`, 5)).toBe('ab')
    expect(clip(`ab${family}`, 2 + family.length)).toBe(`ab${family}`)
    expect(clip('ééé', 3)).toBe('é')
    expect(clip('🚐', 1)).toBe('')
  })

  it('prefers a word boundary near the end for long bodies', () => {
    const text = `${'wort '.repeat(30)}unaussprechlichlang`
    const cut = truncateAtWord(text, 160)
    expect(cut.endsWith('wort…')).toBe(true)
    expect(cut.length).toBeLessThanOrEqual(160)
    const unbroken = truncateAtWord('x'.repeat(500), 100)
    expect(unbroken).toHaveLength(100)
  })

  it('flattens labels to one line', () => {
    expect(singleLine('  Ja,\n\tkomme   morgen ')).toBe('Ja, komme morgen')
  })

  it('makes labels unique within the limit', () => {
    expect(uniqueLabels(['Ja', 'Nein'], 20)).toEqual(['Ja', 'Nein'])
    expect(uniqueLabels(['Ja', 'Ja', 'Ja'], 20)).toEqual(['Ja', 'Ja 2', 'Ja 3'])
    const labels = uniqueLabels(['x'.repeat(30), 'x'.repeat(31)], 20)
    expect(new Set(labels).size).toBe(2)
    expect(labels.every((label) => label.length <= 20)).toBe(true)
  })
})

describe('phone numbers', () => {
  it('reads E.164 in the usual spellings', () => {
    for (const value of ['+4915112345678', '4915112345678', '004915112345678', '+49 151 1234-5678', '+49 (151) 12345678']) {
      expect(phoneDigits(value)).toBe('4915112345678')
      expect(toE164(value)).toBe('+4915112345678')
    }
  })

  it('refuses what is not a phone number', () => {
    for (const value of ['', '+', '0151 12345678', '+49', '12345', '+4915112345678901234', 'US.13491208655302741918', '+49151abc45678', 'guest@example.com']) {
      expect(phoneDigits(value)).toBeUndefined()
      expect(toE164(value)).toBeUndefined()
    }
  })
})

describe('error wording', () => {
  it('builds the message from the closed vocabulary only', () => {
    const error = new VonageError({ kind: 'rate_limited', retryable: true, operation: 'messages.send', status: 429, code: 'throttled', detail: 'secret words' })
    expect(error.message).toBe('vonage messages.send failed: rate_limited, http 429, code throttled, retryable')
    expect(error.name).toBe('VonageError')
    expect(error).toBeInstanceOf(Error)
    expect(error.logFields()).toMatchObject({ operation: 'messages.send', kind: 'rate_limited', retryable: true, status: 429, code: 'throttled' })
  })

  it('keeps only short tokens as codes', () => {
    expect(safeCode('invalid-code')).toBe('invalid-code')
    expect(safeCode('1340')).toBe('1340')
    expect(safeCode('call +4915112345678 now')).toBeUndefined()
    expect(safeCode('')).toBeUndefined()
    expect(safeCode(undefined)).toBeUndefined()
  })

  it('masks digits and e-mail addresses in provider wording and cuts it short', () => {
    expect(scrubDetail('Invalid recipient', 'Number +49 151 123 45 678 is blocked, ask a@b.example')).toBe('Invalid recipient | Number +# # # # # is blocked, ask [email]')
    expect(scrubDetail(undefined, '')).toBeUndefined()
    expect(scrubDetail('x'.repeat(500))).toHaveLength(200)
  })
})
