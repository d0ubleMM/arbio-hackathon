import { asId, isoTime } from '@core/contracts'
import type {
  Building,
  BuildingId,
  Contractor,
  ContractorId,
  Guest,
  GuestId,
  IsoTime,
  MediaId,
  ReferenceMedia,
  Reservation,
  ReservationId,
  SecretName,
  SeedReference,
  SeedSecret,
  StaffId,
  Unit,
  UnitAttributeValue,
  UnitId,
  WeeklyHours,
} from '@core/contracts'

/**
 * SEED REFERENCE DATA
 *
 * Two invented buildings in Berlin with their apartments, guests, reservations, contractors and back-office
 * staff. Everything is fictional: streets, names, e-mail addresses (reserved .example domain), phone numbers
 * (range +49 155 5550 1xx), codes and passwords. Real phone numbers for a demo come from the environment
 * (applyDemoPhones in src/server/directory), never from this file.
 *
 * The company's own data replaces this seed later. Therefore buildSeedReference is a pure function of
 * "now", and nothing but the composition root reads the result directly; every module goes through the
 * Directory.
 *
 * Reservations are laid out relative to "now" in the buildings' time zone, so that the same situations
 * exist whenever the system starts (see SEED_ANCHORS):
 * - Amselhof has central heating and central hot water and five guests in house: one fault there is a
 *   building incident. Weidenufer has a gas boiler in every apartment: a fault there concerns one unit.
 * - Amselhof 11 is back to back: the guest leaves tomorrow morning and the next one arrives tomorrow
 *   afternoon, so repairs have to be done before that check-in.
 * - Amselhof 12 was checked in at the most recent check-in time, at most a day ago (complaints about the
 *   state of the apartment only count shortly after arrival).
 * - Amselhof 22 has a past stay, a cancelled booking that would cover today, and an upcoming stay.
 *
 * Unit attributes are written like the company's unit data: enumerations as lower-case tokens, fixtures as
 * "<brand> <model>", places as short English phrases that fit into a sentence ("The router is ...").
 * Deliberate gaps, so that the agent has real reasons to ask the back office once and remember the answer:
 * - water.main_valve_location is unknown in Amselhof 12, Amselhof Loft 31 and Weidenufer Loft 3;
 * - bathroom.tap.model is unknown in Amselhof Balcony 21;
 * - boiler.model is unknown in Weidenufer Studio 2;
 * - router.location is unknown in Amselhof Loft 31;
 * - Weidenufer Studio 2 has no backup key (lock.backup.type "none", no lockbox_code).
 *
 * Reference pictures: each unit lists one picture per room, taken after the last cleaning. The image files
 * are not part of this module; they are supplied later as data/seed/media/<mediaId>.jpg.
 */

// ---------------------------------------------------------------------------------------------------
// Time: wall-clock arithmetic in the buildings' time zone
// ---------------------------------------------------------------------------------------------------

const TIMEZONE = 'Europe/Berlin'

interface CalendarDay {
  year: number
  month: number
  day: number
}

interface ClockTime {
  hour: number
  minute: number
}

const CHECK_IN: ClockTime = { hour: 15, minute: 0 }
const CHECK_OUT: ClockTime = { hour: 11, minute: 0 }
/** Reference pictures are taken when the cleaning before an arrival is finished. */
const CLEANING_DONE: ClockTime = { hour: 13, minute: 30 }

const wallClock = new Intl.DateTimeFormat('en-US', {
  timeZone: TIMEZONE,
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
})

function wallClockOf(instant: Date): CalendarDay & ClockTime & { second: number } {
  const parts = wallClock.formatToParts(instant)
  const read = (type: Intl.DateTimeFormatPartTypes): number => Number(parts.find((part) => part.type === type)?.value)
  return { year: read('year'), month: read('month'), day: read('day'), hour: read('hour'), minute: read('minute'), second: read('second') }
}

/** Offset of the time zone from UTC at an instant, in milliseconds (positive east of Greenwich). */
function utcOffsetMs(instant: Date): number {
  const wall = wallClockOf(instant)
  const wallAsUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second)
  return wallAsUtc - Math.floor(instant.getTime() / 1000) * 1000
}

/** The instant at which the clocks in the time zone show the given day and time. */
function localTime(day: CalendarDay, time: ClockTime): Date {
  const wallAsUtc = Date.UTC(day.year, day.month - 1, day.day, time.hour, time.minute)
  // The offset is looked up twice because the first guess can fall on the other side of a clock change.
  const guess = wallAsUtc - utcOffsetMs(new Date(wallAsUtc))
  return new Date(wallAsUtc - utcOffsetMs(new Date(guess)))
}

function addDays(day: CalendarDay, days: number): CalendarDay {
  const shifted = new Date(Date.UTC(day.year, day.month - 1, day.day + days))
  return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate() }
}

// ---------------------------------------------------------------------------------------------------
// Buildings
// ---------------------------------------------------------------------------------------------------

const AMSELHOF = asId<BuildingId>('bld_amselhof')
const WEIDENUFER = asId<BuildingId>('bld_weidenufer')

function buildings(): Building[] {
  return [
    {
      id: AMSELHOF,
      name: 'Amselhof',
      address: { street: 'Amselhofstraße 14', postalCode: '10435', city: 'Berlin', country: 'DE' },
      timezone: TIMEZONE,
      operatingLanguage: 'de',
      notes:
        'Front building with six apartments on four floors, no lift. Central gas heating and central hot water for the whole building, run by the building management; the boiler room in the basement is locked and we have no key. The house door is open during the day and needs the code from 22:00 to 06:00.',
    },
    {
      id: WEIDENUFER,
      name: 'Weidenufer',
      address: { street: 'Am Weidenufer 6', postalCode: '10999', city: 'Berlin', country: 'DE' },
      timezone: TIMEZONE,
      operatingLanguage: 'de',
      notes:
        'Converted coach house in the courtyard with three apartments, no lift. Every apartment has its own gas boiler for heating and hot water. The courtyard gate is open from 07:00 to 20:00.',
    },
  ]
}

// ---------------------------------------------------------------------------------------------------
// Units
// ---------------------------------------------------------------------------------------------------

type Attributes = Record<string, UnitAttributeValue>

interface UnitSpec {
  id: string
  buildingId: BuildingId
  label: string
  floor: string
  attributes: Attributes
  /**
   * Obviously fake demo values; in production secrets come from the company's vault. The digits are
   * arbitrary on purpose: the redactor removes a code's digits from every text in any spelling, and a code
   * like 210021 would also take "21:00, 21 degrees" with it.
   */
  secrets: Partial<Record<SecretName, string>>
}

const ROOMS = ['bathroom', 'kitchen', 'living', 'bedroom'] as const

function amselhofAttributes(own: Attributes): Attributes {
  return {
    'lock.type': 'smart_lock_keypad',
    'lock.model': 'Nuki Smart Lock 4 Pro with Keypad 2',
    'lock.backup.type': 'key_box',
    'lock.backup.location': 'in the bike room in the courtyard, on the left wall',
    'heating.type': 'central',
    'heating.thermostat.location': 'on each radiator (valve with the numbers 1 to 5)',
    'hot_water.supply': 'central',
    'boiler.location': 'in the locked boiler room in the basement (central system of the building, building management only)',
    'boiler.model': 'Viessmann Vitocrossal 300 (central gas boiler of the building, run by the building management)',
    'router.model': 'AVM FRITZ!Box 7530 AX',
    'trash.location': 'in the courtyard, behind the bike racks',
    'building.lift': false,
    ...own,
  }
}

const WEIDENUFER_KEY_BOX: Attributes = {
  'lock.backup.type': 'key_box',
  'lock.backup.location': 'next to the letterboxes in the gateway',
}

function weidenuferAttributes(own: Attributes): Attributes {
  return {
    'lock.type': 'smart_lock_keypad',
    'lock.model': 'Nuki Smart Lock 4 Pro with Keypad 2',
    'heating.type': 'gas_boiler',
    'heating.thermostat.location': 'in the hallway next to the bathroom door',
    'hot_water.supply': 'boiler',
    'router.model': 'AVM FRITZ!Box 6660 Cable',
    'trash.location': 'in the wooden shed to the right of the courtyard gate',
    'building.lift': false,
    ...own,
  }
}

function unitSpecs(): UnitSpec[] {
  return [
    {
      id: 'unit_amsel_01',
      buildingId: AMSELHOF,
      label: 'Amselhof Garden Flat 01',
      floor: 'EG',
      attributes: amselhofAttributes({
        'wifi.ssid': 'Amselhof-01',
        'router.location': 'in the living room, on the sideboard behind the TV',
        'fusebox.location': 'in the hallway, in the grey cabinet above the entrance door',
        'water.main_valve_location': 'in the bathroom, behind the white service hatch next to the toilet',
        'bathroom.tap.model': 'Hansgrohe Focus 100 (single-lever basin mixer)',
        'kitchen.tap.model': 'Grohe Minta (kitchen mixer)',
        'shower.fitting.model': 'Hansgrohe Ecostat Comfort (thermostatic shower mixer)',
        'toilet.cistern.model': 'Geberit Sigma 12 cm UP320 (concealed cistern)',
        'washing_machine.model': 'Bosch Serie 4 WAN28K43',
        'washing_machine.location': 'in the bathroom',
        'capacity.max_guests': 4,
        'layout.bedrooms': 2,
        'layout.area_sqm': 68,
        'layout.balcony': false,
      }),
      secrets: { door_code: 'DEMO-583914', wifi_password: 'demo-wifi-amselhof-01', lockbox_code: 'DEMO-7384' },
    },
    {
      id: 'unit_amsel_11',
      buildingId: AMSELHOF,
      label: 'Amselhof 11',
      floor: '1. OG links',
      attributes: amselhofAttributes({
        'wifi.ssid': 'Amselhof-11',
        'router.location': 'in the hallway, in the white box on the wall above the coat rack',
        'fusebox.location': 'in the hallway, behind the mirror door next to the entrance',
        'water.main_valve_location': 'in the kitchen, under the sink (red lever on the left)',
        'bathroom.tap.model': 'Grohe Eurosmart (single-lever basin mixer)',
        'kitchen.tap.model': 'Grohe Eurosmart Cosmopolitan (kitchen mixer)',
        'shower.fitting.model': 'Grohe Grohtherm 800 (thermostatic shower mixer)',
        'toilet.cistern.model': 'Geberit Sigma 12 cm UP320 (concealed cistern)',
        'washing_machine.model': 'Bosch Serie 4 WAN28K43',
        'washing_machine.location': 'in the bathroom',
        'capacity.max_guests': 2,
        'layout.bedrooms': 1,
        'layout.area_sqm': 46,
        'layout.balcony': false,
      }),
      secrets: { door_code: 'DEMO-274069', wifi_password: 'demo-wifi-amselhof-11', lockbox_code: 'DEMO-8629' },
    },
    {
      id: 'unit_amsel_12',
      buildingId: AMSELHOF,
      label: 'Amselhof 12',
      floor: '1. OG rechts',
      // Gap: water.main_valve_location
      attributes: amselhofAttributes({
        'wifi.ssid': 'Amselhof-12',
        'router.location': 'in the living room, on the shelf next to the TV',
        'fusebox.location': 'in the hallway, above the entrance door',
        'bathroom.tap.model': 'Grohe Eurosmart (single-lever basin mixer)',
        'kitchen.tap.model': 'Grohe Eurosmart Cosmopolitan (kitchen mixer)',
        'shower.fitting.model': 'Grohe Grohtherm 800 (thermostatic shower mixer)',
        'toilet.cistern.model': 'Geberit AP140 (exposed cistern)',
        'washing_machine.model': 'Siemens iQ300 WM14N0K5',
        'washing_machine.location': 'in the kitchen, under the worktop',
        'capacity.max_guests': 2,
        'layout.bedrooms': 1,
        'layout.area_sqm': 44,
        'layout.balcony': false,
      }),
      secrets: { door_code: 'DEMO-916357', wifi_password: 'demo-wifi-amselhof-12', lockbox_code: 'DEMO-9457' },
    },
    {
      id: 'unit_amsel_21',
      buildingId: AMSELHOF,
      label: 'Amselhof Balcony 21',
      floor: '2. OG links',
      // Gap: bathroom.tap.model
      attributes: amselhofAttributes({
        'wifi.ssid': 'Amselhof-21',
        'router.location': 'in the hallway, in the white box on the wall next to the fuse box',
        'fusebox.location': 'in the hallway, to the right of the entrance door at eye level',
        'water.main_valve_location': 'in the bathroom, under the washbasin behind the access panel',
        'kitchen.tap.model': 'Blanco Mida (kitchen mixer)',
        'shower.fitting.model': 'Hansgrohe Ecostat Comfort (thermostatic shower mixer)',
        'toilet.cistern.model': 'Geberit Sigma 12 cm UP320 (concealed cistern)',
        'washing_machine.model': 'Siemens iQ300 WM14N0K5',
        'washing_machine.location': 'in the bathroom',
        'capacity.max_guests': 3,
        'layout.bedrooms': 1,
        'layout.area_sqm': 54,
        'layout.balcony': true,
      }),
      secrets: { door_code: 'DEMO-640825', wifi_password: 'demo-wifi-amselhof-21', lockbox_code: 'DEMO-6183' },
    },
    {
      id: 'unit_amsel_22',
      buildingId: AMSELHOF,
      label: 'Amselhof 22',
      floor: '2. OG rechts',
      attributes: amselhofAttributes({
        'wifi.ssid': 'Amselhof-22',
        'router.location': 'in the living room, in the TV cabinet behind the left door',
        'fusebox.location': 'in the kitchen, above the fridge',
        'water.main_valve_location': 'in the kitchen, under the sink behind the waste bin',
        'bathroom.tap.model': 'Hansgrohe Logis 70 (single-lever basin mixer)',
        'kitchen.tap.model': 'Grohe Concetto (kitchen mixer with pull-out spray)',
        'shower.fitting.model': 'Grohe Tempesta 100 (shower rail set)',
        'toilet.cistern.model': 'Geberit AP140 (exposed cistern)',
        'washing_machine.model': 'AEG Serie 6000 ProSense',
        'washing_machine.location': 'in the kitchen, under the worktop',
        'capacity.max_guests': 2,
        'layout.bedrooms': 1,
        'layout.area_sqm': 48,
        'layout.balcony': false,
      }),
      secrets: { door_code: 'DEMO-395172', wifi_password: 'demo-wifi-amselhof-22', lockbox_code: 'DEMO-5796' },
    },
    {
      id: 'unit_amsel_31',
      buildingId: AMSELHOF,
      label: 'Amselhof Loft 31',
      floor: '3. OG (Dachgeschoss)',
      // Gaps: water.main_valve_location, router.location
      attributes: amselhofAttributes({
        'wifi.ssid': 'Amselhof-31',
        'router.model': 'AVM FRITZ!Box 7590',
        'fusebox.location': 'next to the entrance door, behind the coat hooks',
        'bathroom.tap.model': 'Ideal Standard Ceraplan (single-lever basin mixer)',
        'kitchen.tap.model': 'Hansgrohe Focus M41 (kitchen mixer)',
        'shower.fitting.model': 'Hansgrohe Croma Select S 280 Showerpipe',
        'toilet.cistern.model': 'Geberit Duofix Sigma (concealed cistern)',
        'washing_machine.model': 'Miele WCA 030 WCS',
        'washing_machine.location': 'in the bathroom',
        'capacity.max_guests': 4,
        'layout.bedrooms': 1,
        'layout.area_sqm': 58,
        'layout.balcony': false,
      }),
      secrets: { door_code: 'DEMO-807436', wifi_password: 'demo-wifi-amselhof-31', lockbox_code: 'DEMO-4967' },
    },
    {
      id: 'unit_weide_1',
      buildingId: WEIDENUFER,
      label: 'Weidenufer Studio 1',
      floor: '1. OG',
      attributes: weidenuferAttributes({
        ...WEIDENUFER_KEY_BOX,
        'boiler.location': 'in the bathroom, behind the door',
        'boiler.model': 'Vaillant ecoTEC plus VCW 206/5-5',
        'wifi.ssid': 'Weidenufer-1',
        'router.location': 'on the shelf under the TV',
        'fusebox.location': 'in the hallway, above the entrance door',
        'water.main_valve_location': 'in the bathroom, below the boiler (blue handle)',
        'bathroom.tap.model': 'Hansgrohe Focus 100 (single-lever basin mixer)',
        'kitchen.tap.model': 'Grohe Minta (kitchen mixer)',
        'shower.fitting.model': 'Grohe Grohtherm 800 (thermostatic shower mixer)',
        'toilet.cistern.model': 'Geberit Sigma 12 cm UP320 (concealed cistern)',
        'washing_machine.model': 'Bosch Serie 4 WAN28K43',
        'washing_machine.location': 'in the kitchen, under the worktop',
        'capacity.max_guests': 2,
        'layout.bedrooms': 0,
        'layout.area_sqm': 32,
        'layout.balcony': false,
      }),
      secrets: { door_code: 'DEMO-462918', wifi_password: 'demo-wifi-weidenufer-1', lockbox_code: 'DEMO-3859' },
    },
    {
      id: 'unit_weide_2',
      buildingId: WEIDENUFER,
      label: 'Weidenufer Studio 2',
      floor: '2. OG',
      // Gap: boiler.model. This apartment has no backup key, hence no lock.backup.location and no lockbox_code.
      attributes: weidenuferAttributes({
        'lock.backup.type': 'none',
        'boiler.location': 'in the bathroom, behind the door',
        'wifi.ssid': 'Weidenufer-2',
        'router.model': 'Vodafone Station',
        'router.location': 'on the windowsill behind the sofa',
        'fusebox.location': 'in the hallway, above the entrance door',
        'water.main_valve_location': 'in the bathroom, below the boiler (blue handle)',
        'bathroom.tap.model': 'Hansgrohe Focus 100 (single-lever basin mixer)',
        'kitchen.tap.model': 'Grohe Minta (kitchen mixer)',
        'shower.fitting.model': 'Grohe Tempesta 100 (shower rail set)',
        'toilet.cistern.model': 'Geberit Sigma 12 cm UP320 (concealed cistern)',
        'washing_machine.model': 'Siemens iQ300 WM14N0K5',
        'washing_machine.location': 'in the kitchen, under the worktop',
        'capacity.max_guests': 2,
        'layout.bedrooms': 0,
        'layout.area_sqm': 32,
        'layout.balcony': false,
      }),
      secrets: { door_code: 'DEMO-759203', wifi_password: 'demo-wifi-weidenufer-2' },
    },
    {
      id: 'unit_weide_3',
      buildingId: WEIDENUFER,
      label: 'Weidenufer Loft 3',
      floor: '3. OG (Dachgeschoss)',
      // Gap: water.main_valve_location
      attributes: weidenuferAttributes({
        ...WEIDENUFER_KEY_BOX,
        'heating.thermostat.location': 'in the living room, next to the stairs to the gallery',
        'boiler.location': 'in the kitchen, in the tall cabinet to the right of the window',
        'boiler.model': 'Vaillant atmoTEC plus VCW 194/4-5',
        'wifi.ssid': 'Weidenufer-3',
        'router.location': 'on the gallery, on the desk',
        'fusebox.location': 'next to the entrance door, behind the wardrobe door',
        'bathroom.tap.model': 'Grohe Eurosmart Cosmopolitan (single-lever basin mixer)',
        'kitchen.tap.model': 'Hansgrohe Focus M41 (kitchen mixer)',
        'shower.fitting.model': 'Hansgrohe Ecostat Comfort (thermostatic shower mixer)',
        'toilet.cistern.model': 'Geberit Duofix Sigma (concealed cistern)',
        'washing_machine.model': 'Miele WCA 030 WCS',
        'washing_machine.location': 'in the bathroom',
        'capacity.max_guests': 4,
        'layout.bedrooms': 1,
        'layout.area_sqm': 61,
        'layout.balcony': false,
      }),
      secrets: { door_code: 'DEMO-138675', wifi_password: 'demo-wifi-weidenufer-3', lockbox_code: 'DEMO-8274' },
    },
  ]
}

const SECRET_NAMES: readonly SecretName[] = ['door_code', 'wifi_password', 'lockbox_code']

function secretsOf(spec: UnitSpec): SeedSecret[] {
  return SECRET_NAMES.flatMap((name) => {
    const value = spec.secrets[name]
    return value === undefined ? [] : [{ unitId: asId<UnitId>(spec.id), name, value }]
  })
}

/** One picture per room. The file for a picture is data/seed/media/<mediaId>.jpg (supplied later). */
function referenceMediaOf(spec: UnitSpec, takenAt: IsoTime): ReferenceMedia[] {
  const slug = spec.id.replace(/^unit_/, '')
  return ROOMS.map((room) => ({ mediaId: asId<MediaId>(`ref_${slug}_${room}`), room, takenAt, source: 'cleaning' }))
}

function toUnit(spec: UnitSpec, cleanedAt: IsoTime): Unit {
  return {
    id: asId<UnitId>(spec.id),
    buildingId: spec.buildingId,
    label: spec.label,
    floor: spec.floor,
    attributes: spec.attributes,
    secrets: secretsOf(spec).map((secret) => secret.name),
    referenceMedia: referenceMediaOf(spec, cleanedAt),
  }
}

// ---------------------------------------------------------------------------------------------------
// Guests and reservations
// ---------------------------------------------------------------------------------------------------

/**
 * No name here is an everyday word: the redactor removes every part of a guest's name from the guest's own
 * messages, and a Mrs Vogel could no longer report a bird in the bedroom. Names with umlauts, a hyphen and
 * a leading non-ASCII letter are included because real guest lists have them.
 */
function guests(): Guest[] {
  const guest = (id: string, displayName: string, language: 'de' | 'en', phoneE164?: string, email?: string): Guest => ({
    id: asId<GuestId>(id),
    displayName,
    language,
    ...(phoneE164 === undefined ? {} : { phoneE164 }),
    ...(email === undefined ? {} : { email }),
  })
  return [
    guest('guest_01', 'Johanna Seidel', 'de', '+491555550101', 'johanna.seidel@guest.example'),
    guest('guest_02', 'Oliver Bennett', 'en', '+491555550102', 'oliver.bennett@guest.example'),
    guest('guest_03', 'Jörg Schröder', 'de', '+491555550103', 'joerg.schroeder@guest.example'),
    guest('guest_04', 'Carolin Brückner', 'de', '+491555550104', 'carolin.brueckner@guest.example'),
    guest('guest_05', 'Anjali Raman', 'en', '+491555550105', 'anjali.raman@guest.example'),
    guest('guest_06', 'Karl-Heinz Schuster', 'de', '+491555550106'),
    guest('guest_07', 'Isabelle Fournier', 'en', undefined, 'isabelle.fournier@guest.example'),
    guest('guest_08', 'Özlem Kaya', 'de', '+491555550108', 'oezlem.kaya@guest.example'),
    guest('guest_09', 'Samuel Adeyemi', 'en', '+491555550109', 'samuel.adeyemi@guest.example'),
    guest('guest_10', 'Ingrid Solberg', 'en', '+491555550110', 'ingrid.solberg@guest.example'),
    guest('guest_11', 'Matthias Reuter', 'de', '+491555550111', 'matthias.reuter@guest.example'),
    guest('guest_12', 'Eleanor Hughes', 'en', '+491555550112'),
    guest('guest_13', 'Yusuf Arslan', 'de', '+491555550113', 'yusuf.arslan@guest.example'),
  ]
}

interface StaySpec {
  id: string
  unitId: string
  guestId: string
  /** Local calendar days relative to today: check-in on day `arrive`, check-out on day `depart`. */
  arrive: number
  depart: number
  nightlyRateEur: number
  guestCount: number
  channel: Reservation['channel']
  cancelled?: true
}

/** freshArrival: the day on which the most recent check-in time lies (today or yesterday). */
function staySpecs(freshArrival: number): StaySpec[] {
  return [
    // Back to back: out tomorrow at 11:00, the next guest in tomorrow at 15:00. Listed first because most
    // demos start with this guest.
    { id: 'res_amsel11_inhouse', unitId: 'unit_amsel_11', guestId: 'guest_02', arrive: -4, depart: 1, nightlyRateEur: 129, guestCount: 2, channel: 'booking' },
    { id: 'res_amsel11_next', unitId: 'unit_amsel_11', guestId: 'guest_03', arrive: 1, depart: 4, nightlyRateEur: 129, guestCount: 2, channel: 'direct' },
    { id: 'res_amsel01_inhouse', unitId: 'unit_amsel_01', guestId: 'guest_01', arrive: -3, depart: 2, nightlyRateEur: 149, guestCount: 3, channel: 'airbnb' },
    { id: 'res_amsel12_arrival', unitId: 'unit_amsel_12', guestId: 'guest_04', arrive: freshArrival, depart: freshArrival + 3, nightlyRateEur: 129, guestCount: 1, channel: 'booking' },
    { id: 'res_amsel21_inhouse', unitId: 'unit_amsel_21', guestId: 'guest_05', arrive: -2, depart: 3, nightlyRateEur: 159, guestCount: 2, channel: 'airbnb' },
    { id: 'res_amsel22_past', unitId: 'unit_amsel_22', guestId: 'guest_06', arrive: -6, depart: -2, nightlyRateEur: 139, guestCount: 2, channel: 'booking' },
    // Cancelled at short notice: the apartment is empty today although this booking would cover it.
    { id: 'res_amsel22_cancelled', unitId: 'unit_amsel_22', guestId: 'guest_07', arrive: -1, depart: 1, nightlyRateEur: 139, guestCount: 1, channel: 'airbnb', cancelled: true },
    { id: 'res_amsel22_upcoming', unitId: 'unit_amsel_22', guestId: 'guest_08', arrive: 2, depart: 7, nightlyRateEur: 139, guestCount: 2, channel: 'direct' },
    { id: 'res_amsel31_longstay', unitId: 'unit_amsel_31', guestId: 'guest_09', arrive: -10, depart: 18, nightlyRateEur: 95, guestCount: 1, channel: 'direct' },
    { id: 'res_weide1_inhouse', unitId: 'unit_weide_1', guestId: 'guest_10', arrive: -1, depart: 4, nightlyRateEur: 99, guestCount: 2, channel: 'airbnb' },
    { id: 'res_weide2_inhouse', unitId: 'unit_weide_2', guestId: 'guest_11', arrive: -5, depart: 2, nightlyRateEur: 99, guestCount: 1, channel: 'booking' },
    { id: 'res_weide3_past', unitId: 'unit_weide_3', guestId: 'guest_12', arrive: -7, depart: -1, nightlyRateEur: 135, guestCount: 4, channel: 'other' },
    { id: 'res_weide3_upcoming', unitId: 'unit_weide_3', guestId: 'guest_13', arrive: 3, depart: 6, nightlyRateEur: 135, guestCount: 3, channel: 'airbnb' },
  ]
}

function statusAt(now: Date, checkIn: Date, checkOut: Date): Reservation['status'] {
  if (now.getTime() < checkIn.getTime()) return 'upcoming'
  return now.getTime() < checkOut.getTime() ? 'in_house' : 'checked_out'
}

function toReservation(stay: StaySpec, now: Date, today: CalendarDay): Reservation {
  const checkIn = localTime(addDays(today, stay.arrive), CHECK_IN)
  const checkOut = localTime(addDays(today, stay.depart), CHECK_OUT)
  const nights = stay.depart - stay.arrive
  return {
    id: asId<ReservationId>(stay.id),
    unitId: asId<UnitId>(stay.unitId),
    guestId: asId<GuestId>(stay.guestId),
    checkIn: isoTime(checkIn),
    checkOut: isoTime(checkOut),
    channel: stay.channel,
    status: stay.cancelled ? 'cancelled' : statusAt(now, checkIn, checkOut),
    guestCount: stay.guestCount,
    nights,
    totalPrice: { amountMinor: nights * stay.nightlyRateEur * 100, currency: 'EUR' },
  }
}

/**
 * The day (relative to today) on which a unit was last cleaned: before the arrival of the guest who is in
 * house, otherwise after the last departure.
 */
function lastCleaningDay(unitId: string, stays: StaySpec[], now: Date, today: CalendarDay): number {
  const isPast = (day: number, time: ClockTime): boolean => localTime(addDays(today, day), time).getTime() <= now.getTime()
  const started = stays.filter((stay) => stay.unitId === unitId && !stay.cancelled && isPast(stay.arrive, CHECK_IN))
  const latest = started.reduce<StaySpec | undefined>((best, stay) => (best === undefined || stay.arrive > best.arrive ? stay : best), undefined)
  if (latest === undefined) return -1
  return isPast(latest.depart, CLEANING_DONE) ? latest.depart : latest.arrive
}

// ---------------------------------------------------------------------------------------------------
// Contractors and staff
// ---------------------------------------------------------------------------------------------------

type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6
type Slot = [from: string, to: string]

const MON_TO_THU: readonly Weekday[] = [1, 2, 3, 4]
const MON_TO_FRI: readonly Weekday[] = [1, 2, 3, 4, 5]
const MON_TO_SAT: readonly Weekday[] = [1, 2, 3, 4, 5, 6]
const EVERY_DAY: readonly Weekday[] = [0, 1, 2, 3, 4, 5, 6]

function on(days: readonly Weekday[], ...slots: Slot[]): WeeklyHours {
  const hours: WeeklyHours = {}
  for (const day of days) hours[day] = slots.map(([from, to]) => ({ from, to }))
  return hours
}

/**
 * Working hours have real gaps: nobody of the regular partners works on Sunday or after 18:00, the heating
 * and electrical technician is off on Saturday, the plumber has a lunch break. Only the external emergency
 * service covers evenings, nights and Sundays, and it is engaged only with back-office approval.
 */
function contractors(): Contractor[] {
  const whatsapp = (addressE164: string): Contractor['contact'] => ({ channel: 'whatsapp', addressE164, verified: true })
  return [
    {
      id: asId<ContractorId>('ctr_plumber'),
      name: 'Sanitär Petersen',
      team: 'maintenance',
      skills: ['plumbing', 'sanitary', 'drain', 'leak'],
      serviceBuildingIds: 'all',
      contact: whatsapp('+491555550151'),
      workingHours: { ...on(MON_TO_FRI, ['08:00', '12:00'], ['13:00', '17:00']), ...on([6], ['09:00', '13:00']) },
      external: false,
    },
    {
      id: asId<ContractorId>('ctr_heating_electric'),
      name: 'Heizung & Elektro Schubert',
      team: 'maintenance',
      skills: ['heating', 'boiler', 'hot_water', 'electrical'],
      serviceBuildingIds: 'all',
      contact: whatsapp('+491555550152'),
      workingHours: { ...on(MON_TO_THU, ['07:30', '16:30']), ...on([5], ['07:30', '14:00']) },
      external: false,
    },
    {
      id: asId<ContractorId>('ctr_handyman'),
      name: 'Hausmeisterservice Jankowski',
      team: 'maintenance',
      skills: ['general', 'handyman', 'carpentry', 'furniture', 'locks', 'appliance'],
      serviceBuildingIds: 'all',
      contact: whatsapp('+491555550153'),
      workingHours: { ...on(MON_TO_FRI, ['08:00', '18:00']), ...on([6], ['09:00', '14:00']) },
      external: false,
    },
    {
      id: asId<ContractorId>('ctr_cleaning_1'),
      name: 'Glanzwerk Reinigung, Team 1',
      team: 'cleaning',
      skills: ['cleaning', 'deep_cleaning', 'linen'],
      serviceBuildingIds: [AMSELHOF],
      contact: whatsapp('+491555550154'),
      workingHours: on(MON_TO_SAT, ['09:00', '16:00']),
      external: false,
    },
    {
      id: asId<ContractorId>('ctr_cleaning_2'),
      name: 'Glanzwerk Reinigung, Team 2',
      team: 'cleaning',
      skills: ['cleaning', 'deep_cleaning', 'linen'],
      // The main crew for Weidenufer and the stand-in for Amselhof.
      serviceBuildingIds: [WEIDENUFER, AMSELHOF],
      contact: whatsapp('+491555550155'),
      workingHours: on(MON_TO_SAT, ['10:00', '17:00']),
      external: false,
    },
    {
      id: asId<ContractorId>('ctr_local_ops'),
      name: 'Vor-Ort-Team Berlin',
      team: 'local_ops',
      skills: ['on_site_check', 'key_handover', 'lockout', 'wifi', 'supplies'],
      serviceBuildingIds: 'all',
      contact: whatsapp('+491555550156'),
      workingHours: { ...on(MON_TO_FRI, ['09:00', '18:00']), ...on([6], ['10:00', '16:00']) },
      external: false,
    },
    {
      id: asId<ContractorId>('ctr_emergency'),
      name: 'Notdienst Havel 24h',
      team: 'maintenance',
      skills: ['emergency', 'plumbing', 'heating', 'electrical', 'locksmith'],
      serviceBuildingIds: 'all',
      contact: whatsapp('+491555550157'),
      workingHours: on(EVERY_DAY, ['00:00', '23:59']),
      external: true,
    },
  ]
}

function staff(): SeedReference['staff'] {
  return [
    { id: asId<StaffId>('staff_01'), name: 'Miriam Scholz' },
    { id: asId<StaffId>('staff_02'), name: 'Benedikt Lorenz' },
  ]
}

// ---------------------------------------------------------------------------------------------------

/** Every phone number of the seed starts with this prefix; none of them belongs to a real person. */
export const SEED_PHONE_PREFIX = '+4915555501'

/** Ids of the situations the seed is built around, for tests and demo scripts. */
export const SEED_ANCHORS = {
  /** Central heating and hot water, five guests in house: a fault here is a building incident. */
  centralSupplyBuildingId: AMSELHOF,
  /** A gas boiler in every apartment: a fault here concerns one unit. */
  ownBoilerBuildingId: WEIDENUFER,
  /** The guest leaves tomorrow morning, the next one arrives tomorrow afternoon. Every attribute is known. */
  backToBack: {
    unitId: asId<UnitId>('unit_amsel_11'),
    departingReservationId: asId<ReservationId>('res_amsel11_inhouse'),
    arrivingReservationId: asId<ReservationId>('res_amsel11_next'),
  },
  /** Checked in at the most recent check-in time: at most a day ago, whenever the system starts. */
  freshArrivalReservationId: asId<ReservationId>('res_amsel12_arrival'),
  /** In house in a unit whose bathroom tap is unknown. */
  unknownTapReservationId: asId<ReservationId>('res_amsel21_inhouse'),
  /** In house in a unit with its own boiler whose model is unknown and which has no backup key. */
  unknownBoilerReservationId: asId<ReservationId>('res_weide2_inhouse'),
  /** A unit with a past stay, a cancelled booking covering today and an upcoming stay. */
  vacantUnit: {
    unitId: asId<UnitId>('unit_amsel_22'),
    pastReservationId: asId<ReservationId>('res_amsel22_past'),
    cancelledReservationId: asId<ReservationId>('res_amsel22_cancelled'),
    upcomingReservationId: asId<ReservationId>('res_amsel22_upcoming'),
  },
} as const

/**
 * Builds the seed for a given moment. Pure and deterministic: the same `now` always yields the same data,
 * and every call returns new objects.
 */
export function buildSeedReference(now: Date): SeedReference {
  if (Number.isNaN(now.getTime())) throw new Error('buildSeedReference: now is not a valid date')
  const clock = wallClockOf(now)
  const today: CalendarDay = { year: clock.year, month: clock.month, day: clock.day }
  const checkedInToday = localTime(today, CHECK_IN).getTime() <= now.getTime()
  const stays = staySpecs(checkedInToday ? 0 : -1)
  const specs = unitSpecs()
  const cleanedAt = (spec: UnitSpec): IsoTime =>
    isoTime(localTime(addDays(today, lastCleaningDay(spec.id, stays, now, today)), CLEANING_DONE))
  return {
    buildings: buildings(),
    units: specs.map((spec) => toUnit(spec, cleanedAt(spec))),
    guests: guests(),
    reservations: stays.map((stay) => toReservation(stay, now, today)),
    contractors: contractors(),
    secrets: specs.flatMap(secretsOf),
    staff: staff(),
  }
}

/** The seed as of process start. */
export const seedReference: SeedReference = buildSeedReference(new Date())
