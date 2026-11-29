import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { ReservationId, SecretResolver } from '@core/contracts'
import { createRedactor } from './redactor'
import { createSecretResolver } from './secrets'
import { fakeDirectory, OTHER_RESERVATION, RESERVATION, testClock, testReference } from './test-support'

function setup(options: { secrets?: SecretResolver } = {}) {
  const reference = testReference()
  const directory = fakeDirectory(reference)
  const secrets = options.secrets ?? createSecretResolver(reference.secrets, { clock: testClock() })
  const redactor = createRedactor({ directory, secrets })
  return { reference, redactor, redact: redactor.forReservation(RESERVATION) }
}

describe('forReservations: secret snapshots', () => {
  it('refreshes values from an external resolver when the directory records stay the same', () => {
    let password = 'secret-example-8453-old'
    const secrets: SecretResolver = { resolve: (ref) => ref.name === 'wifi_password' ? password : undefined }
    const { redactor } = setup({ secrets })
    const redact = (text: string) => redactor.forReservations!([RESERVATION, OTHER_RESERVATION])(text)
    expect(redact('Wi-Fi: ' + password)).toBe('Wi-Fi: [SECRET]')
    password = 'secret-example-7192-new'
    expect(redact('Wi-Fi: ' + password)).toBe('Wi-Fi: [SECRET]')
  })
})

describe('forReservation: the guest name', () => {
  const { redact } = setup()

  it.each([
    ['Jörg Köhler-Weiß', '[GUEST_NAME]'],
    ['Joerg Koehler-Weiss', '[GUEST_NAME]'],
    ['JORG KOHLER WEISS', '[GUEST_NAME]'],
    ['Herr Köhler', 'Herr [GUEST_NAME]'],
    ['Herr Koehler', 'Herr [GUEST_NAME]'],
    ['Frau Weiss', 'Frau [GUEST_NAME]'],
    ['weiß', '[GUEST_NAME]'],
    ['Jörgs Koffer', '[GUEST_NAME] Koffer'],
    ["Joerg's suitcase", '[GUEST_NAME] suitcase'],
  ])('replaces %j', (input, expected) => {
    expect(redact(input)).toBe(expected)
  })

  it('replaces only whole words', () => {
    expect(redact('Die Weißwurst ist kalt.')).toBe('Die Weißwurst ist kalt.')
    expect(redact('Wir sind in der Köhlerstraße.')).toBe('Wir sind in der Köhlerstraße.')
  })

  it('covers short names as a whole', () => {
    const reference = testReference()
    const redactor = createRedactor({ directory: fakeDirectory(reference), secrets: createSecretResolver([]) })
    expect(redactor.forReservation(OTHER_RESERVATION)('Hi, this is Li Wu from flat 12.')).toBe('Hi, this is [GUEST_NAME] from flat 12.')
  })
})

describe('forReservation: words that are particles in some names and the name itself in others', () => {
  function redactFor(displayName: string): (text: string) => string {
    const reference = testReference()
    const guest = reference.guests[0]
    if (guest === undefined) throw new Error('fixture')
    guest.displayName = displayName
    return createRedactor({ directory: fakeDirectory(reference), secrets: createSecretResolver([]) }).forReservation(RESERVATION)
  }

  it.each([
    ['Ben Fischer', 'Thanks, Ben', 'Thanks, [GUEST_NAME]'],
    ['Priya Das', 'Dear Mrs Das,', 'Dear Mrs [GUEST_NAME],'],
    ['Wang Bin', 'Mr Bin called', 'Mr [GUEST_NAME] called'],
    ['Van Nguyen', 'Van here', '[GUEST_NAME] here'],
    ['Les Dawson', 'cheers, les', 'cheers, [GUEST_NAME]'],
    ['Anna & Ben Fischer', 'Ben will come', '[GUEST_NAME] will come'],
    ['anna und ben fischer', 'ben kommt', '[GUEST_NAME] kommt'],
    ['BEN FISCHER', 'Ben hier', '[GUEST_NAME] hier'],
  ])('replaces the name of %j in %j', (displayName, input, expected) => {
    expect(redactFor(displayName)(input)).toBe(expected)
  })

  it('keeps them readable where they are particles inside a name', () => {
    expect(redactFor('Lena von Berg')('Ich bin von 10 bis 12 Uhr da, das passt.')).toBe('Ich bin von 10 bis 12 Uhr da, das passt.')
    expect(redactFor('Ahmed bin Salman')('Ich bin um 10 Uhr da. Ahmed')).toBe('Ich bin um 10 Uhr da. [GUEST_NAME]')
    expect(redactFor('Maria dos Santos')('dos and don’ts')).toBe('dos and don’ts')
    expect(redactFor('Ursula von der Leyen')('Frau von der Leyen ist von der Reise zurück')).toBe('Frau von der [GUEST_NAME] ist von der Reise zurück')
  })
})

describe('forReservation: contact data and address', () => {
  const { redact } = setup()

  it.each([
    '+49 155 5550 142',
    '+49 (0)155 5550142',
    '+49-155-5550-142',
    '0049 155 5550142',
    '0155-5550-142',
    '0155 555 01 42',
    '(0155) 5550142',
    '0155/5550142',
    '+491555550142',
    '491555550142',
  ])('replaces the phone number written as %j', (phone) => {
    expect(redact(`Ruf mich an: ${phone}, danke`)).toBe('Ruf mich an: [PHONE], danke')
  })

  it.each(['joerg.koehler@guest.example', 'JOERG.KOEHLER@GUEST.EXAMPLE', 'joerg dot koehler at guest dot example', 'joerg.koehler (at) guest.example'])(
    'replaces the e-mail address written as %j',
    (email) => {
      expect(redact(`Mail: ${email}`)).toBe('Mail: [EMAIL]')
    },
  )

  it.each(['Amselhofstraße 14', 'Amselhofstrasse 14', 'Amselhofstr. 14', 'Amselhof-Straße 14', 'Amselhofstraße 14, 10435 Berlin', '10435'])(
    'replaces the street address written as %j',
    (address) => {
      expect(redact(`Adresse: ${address}`)).toBe('Adresse: [ADDRESS]')
    },
  )

  it('keeps the city on its own', () => {
    expect(redact('Wir sind zum ersten Mal in Berlin.')).toBe('Wir sind zum ersten Mal in Berlin.')
  })
})

describe('forReservation: secrets', () => {
  const { redact } = setup()

  it.each([
    ['the personal door code', 'Der Code 482913 geht nicht'],
    ['the code split by spaces', 'Der Code 48 29 13 geht nicht'],
    ['the code split by dashes', 'Der Code 4-8-2-9-1-3 geht nicht'],
    ['the code split by dots', 'Der Code 482.913 geht nicht'],
    ['the code one digit per line', 'Der Code\n4\n8\n2\n9\n1\n3\ngeht nicht'],
    ['the code glued to a word', 'Der Code482913geht nicht'],
  ])('replaces %s', (_label, input) => {
    const output = redact(input)
    expect(output).toContain('[SECRET]')
    expect(output.replace(/\D/g, '')).toBe('')
  })

  it('replaces the wifi password in any spelling and case', () => {
    for (const spelling of ['Sommer-Regen-2024', 'sommer regen 2024', 'SOMMERREGEN2024', 'Sommer_Regen_2024']) {
      expect(redact(`Das WLAN-Passwort ${spelling} stimmt nicht`)).toBe('Das WLAN-Passwort [SECRET] stimmt nicht')
    }
  })

  it('replaces the digits of a password on their own as well', () => {
    expect(redact('Ich habe 2024 eingegeben')).toBe('Ich habe [SECRET] eingegeben')
  })

  it('replaces a code that is spoken digit by digit', () => {
    expect(redact('Die Box: vier sieben eins eins')).toBe('Die Box: [SECRET]')
    expect(redact('the box: four seven one one')).toBe('the box: [SECRET]')
  })

  it("replaces an earlier guest's code of the unit and the house codes, wherever they are filed", () => {
    expect(redact('Alt: 36 01 74, Haus: 73 95, neu: 80-26, Tor: 615 243')).toBe('Alt: [SECRET], Haus: [SECRET], neu: [SECRET], Tor: [SECRET]')
  })

  it('works with a resolver of another make that only answers resolve()', () => {
    const reference = testReference()
    const inner = createSecretResolver(reference.secrets, { clock: testClock('2026-12-15T12:00:00.000Z') })
    const foreign: SecretResolver = { resolve: (ref, at) => inner.resolve(ref, at) }
    const { redact: viaForeign } = setup({ secrets: foreign })
    // The personal code is valid only during the stay, which is long over on the resolver's clock.
    expect(viaForeign('Code 48 29 13 und WLAN sommer regen 2024')).toBe('Code [SECRET] und WLAN [SECRET]')
  })
})

describe('forReservation: other ways of writing the same thing', () => {
  const { redact, redactor } = setup()

  it.each([
    ['full-width digits', 'Code ４８２９１３', 'Code [SECRET]'],
    ['Arabic-Indic digits', 'Code ٤٨٢٩١٣', 'Code [SECRET]'],
    ['Devanagari digits', 'Code ४८२९१३', 'Code [SECRET]'],
    ['full-width letters', 'ＪＯＥＲＧ ＫＯＥＨＬＥＲ', '[GUEST_NAME] [GUEST_NAME]'],
    ['a zero-width space inside a name', 'Jö​rg', '[GUEST_NAME]'],
    ['a soft hyphen inside a name', 'Köh­ler', '[GUEST_NAME]'],
    ['a Unicode hyphen in a double name', 'Köhler‐Weiß', '[GUEST_NAME]'],
    ['a full-width phone number', 'Tel ０１５５ ５５５０１４２', 'Tel [PHONE]'],
    ['a full-width at sign', 'joerg.koehler＠guest.example', '[EMAIL]'],
  ])('replaces %s', (_label, input, expected) => {
    expect(redact(input)).toBe(expected)
  })

  it('applies the same to the generic patterns', () => {
    expect(redactor.generic('PIN ４７１１, Tel ٠١٧٠ ١٢٣٤٥٦٧')).toBe('PIN [CODE], Tel [PHONE]')
  })

  it('leaves text in other scripts readable', () => {
    expect(redact('部屋が寒いです。暖房が動きません。')).toBe('部屋が寒いです。暖房が動きません。')
    expect(redact('Отопление не работает')).toBe('Отопление не работает')
  })
})

describe('forReservation: other people', () => {
  const { redact } = setup()

  it.each([
    ['Lena Hartmann hat mir geschrieben', '[STAFF_NAME] hat mir geschrieben'],
    ['Viele Grüße, Lena', 'Viele Grüße, [STAFF_NAME]'],
    ['Tomas hat angerufen', '[STAFF_NAME] hat angerufen'],
    ['Olena war zum Putzen da', '[CLEANER_NAME] war zum Putzen da'],
    ['Frau Kovac hat geputzt', 'Frau [CLEANER_NAME] hat geputzt'],
    ['Die Eigentümerin Sabine Reiter stimmt zu', 'Die Eigentümerin [OWNER_NAME] stimmt zu'],
    ['Marek kommt vorbei', '[STAFF_NAME] kommt vorbei'],
  ])('replaces %j', (input, expected) => {
    expect(redact(input)).toBe(expected)
  })

  it('keeps company names and team names', () => {
    const text = 'Haustechnik Kowalczyk kommt, CleanCrew Berlin putzt, Hausverwaltung Petersen informiert, Amselhof Grundbesitz GmbH zahlt. guest_comm_de_at'
    expect(redact(text)).toBe(text)
  })

  it('also covers other people when the reservation is unknown', () => {
    const { redactor } = setup()
    expect(redactor.forReservation(asId<ReservationId>('res_unknown'))('Lena ruft an: 0151 2345678')).toBe('[STAFF_NAME] ruft an: [PHONE]')
  })
})

describe('generic', () => {
  const { redactor } = setup()
  const generic = redactor.generic

  it.each([
    ['anna.becker@example.com', '[EMAIL]'],
    ['+49 170 1234567', '[PHONE]'],
    ['+43 664 123 45 67', '[PHONE]'],
    ['0170/1234567', '[PHONE]'],
    ['030 12345678', '[PHONE]'],
    ['DE89 3704 0044 0532 0130 00', '[IBAN]'],
    ['AT61 1904 3002 3457 3201', '[IBAN]'],
    ['4111 1111 1111 1111', '[CARD]'],
    ['4111-1111-1111-1111', '[CARD]'],
  ])('replaces %j', (input, expected) => {
    expect(generic(`x ${input} y`)).toBe(`x ${expected} y`)
  })

  it('replaces code-like digit runs and announced codes in any grouping', () => {
    expect(generic('Der Türcode ist 4711.')).toBe('Der Türcode ist [CODE].')
    expect(generic('PIN: 12 34')).toBe('PIN: [CODE]')
    expect(generic('Probiert habe ich 583914 und 77881122')).toBe('Probiert habe ich [CODE] und [CODE]')
  })

  it('keeps dates, times, amounts, error codes and short numbers', () => {
    const text = 'Am 30.11.2026 um 14:30 kommt er, 180 EUR Anfahrt, Fehlercode 1234, Wohnung 12, 21 Grad, 2026-11-28T10:00:00.000Z'
    expect(generic(text)).toBe(text)
  })

  it('keeps a year that the text names as a year, and still takes a code that looks like one', () => {
    const text = 'Gastherme Vaillant ecoTEC, Bj. 2009 (Baujahr 2009), seit 2019 im Haus, Batterien getauscht 10/2026, im Jahr 2026 schon zweimal'
    expect(generic(text)).toBe(text)
    expect(generic('Der Code ist 1987, PIN 2009, Tor 2026')).toBe('Der Code ist [CODE], PIN [CODE], Tor [CODE]')
    // A Vienna number begins like a month and a year.
    expect(generic('Tel. 01/2025 678 90, oder 01/2019 4567')).toBe('Tel. [PHONE], oder [PHONE]')
  })

  it('knows nothing about the reservation', () => {
    expect(generic('Jörg Köhler, Amselhofstraße 14')).toBe('Jörg Köhler, Amselhofstraße 14')
  })

  it('returns an empty text for something that is not text', () => {
    expect(generic(undefined as never)).toBe('')
  })
})

describe('idempotence', () => {
  const { redact, redactor } = setup()
  const samples = [
    'Hallo, ich bin Jörg Köhler-Weiß aus der Amselhofstraße 14, 10435 Berlin. Tel. +49 155 5550 142, joerg.koehler@guest.example.',
    'Der Code 48 29 13 und das WLAN Sommer-Regen-2024 gehen nicht. Lena Hartmann sagte, Olena kommt um 14:30.',
    'IBAN DE89 3704 0044 0532 0130 00, Karte 4111 1111 1111 1111, PIN 12 34, Fehlercode 1234 am 30.11.2026.',
    'vier sieben eins eins [SECRET] [GUEST_NAME] [secret] ]]][[ 4711 [PHONE]4711',
    'Müller Muller MÜLLER Mueller Köhlers Café 0155-5550-142 Tor: 615 243.',
  ]

  it.each(samples)('redacting twice gives the same text: %j', (sample) => {
    const once = redact(sample)
    expect(redact(once)).toBe(once)
    const generic = redactor.generic(sample)
    expect(redactor.generic(generic)).toBe(generic)
  })

  it('is stable on random text built from the pieces that matter', () => {
    const pieces = ['4', '8', '2', '9', '1', '3', ' ', '-', '.', 'Köhler', 'Jörg', '@', 'x.de', '+49', '0155', '5555', '0142', 'Lena', '[', ']', 'SECRET', 'e', '\u0308', 'ß', 'Code', ':']
    let seed = 7
    const next = (): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return seed
    }
    for (let round = 0; round < 300; round += 1) {
      const length = 1 + (next() % 24)
      const text = Array.from({ length }, () => pieces[next() % pieces.length]).join('')
      const once = redact(text)
      expect(redact(once), JSON.stringify(text)).toBe(once)
    }
  })

  it('is stable on text in other scripts and with compatibility characters', () => {
    for (const sample of ['Code ４８２９１３ und ٤٧١١', 'ＪＯＥＲＧ ﬁxed ½ m² …', 'Köh­ler​', '日本語のテキスト 482913']) {
      const once = redact(sample)
      expect(redact(once), JSON.stringify(sample)).toBe(once)
    }
  })

  it('never lets the personal code through, however it is cut', () => {
    for (const separator of [' ', '-', '.', ' - ', '\u00a0', '/', '\t', '_', '\u200b']) {
      const split = [...'482913'].join(separator)
      expect(redact(`Code: ${split}!`), JSON.stringify(separator)).toBe('Code: [SECRET]!')
    }
  })
})


describe('spoken and mixed-script service intake', () => {
  const {redact, redactor} = setup()
  it('protects known reservation names in mixed script without changing ordinary Cyrillic words', () => {
    expect(redact('Јörg kommt an.')).toBe('[GUEST_NAME] kommt an.')
    expect(redact('Добрый день')).toBe('Добрый день')
  })
  it('recognizes a known contact number in separated and dictated forms', () => {
    const digits = [...'491555550142']
    const words = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine']
    const national = ['0', ...digits.slice(2)]
    expect(redact(digits.slice(2).map(digit => words[Number(digit)]).join(' '))).toBe('[PHONE]')
    expect(redact(national.map(digit => words[Number(digit)]).join(' '))).toBe('[PHONE]')
    expect(redact(digits.join('x'))).toBe('[PHONE]')
    const de = ['null', 'eins', 'zwei', 'drei', 'vier', 'fünf', 'sechs', 'sieben', 'acht', 'neun']
    const dictated = national.map((digit) => de[Number(digit)]).join(' ')
    for (const input of [dictated, dictated.normalize('NFD'), dictated.replaceAll('fünf', 'fuenf')]) {
      expect(redact(input)).toBe('[PHONE]')
    }
    expect(redact(digits.map(digit => words[Number(digit)]).join(' '))).toBe('[PHONE]')
  })
  it('redacts English and German dictated addresses and explicitly announced codes', () => {
    expect(redactor.generic('Mail jan dot test at host dot example')).toBe('Mail [EMAIL]')
    expect(redactor.generic('Mail lea klammeraffe firma punkt de')).toBe('Mail [EMAIL]')
    expect(redactor.generic('PIN ist acht zwei sechs')).toBe('PIN ist [CODE]')
    expect(redactor.generic('code is four six two')).toBe('code is [CODE]')
    expect(redactor.generic('Meet at five dot thirty.')).toBe('Meet at five dot thirty.')
    expect(redactor.generic('The router reports error code four zero four')).toBe('The router reports error code four zero four')
    expect(redactor.generic('We need two new taps.')).toBe('We need two new taps.')
  })
})
