import * as z from 'zod'

/**
 * Raw schemas of Arbio's official data pack (data/arbio-pack/data/*.json): one schema per file, with the
 * inferred types exported as Raw*.
 *
 * How strict they are:
 * - Every object is loose: fields the pack has and we do not rely on pass through untouched.
 * - Fields that are null in every record of the pack (unit.category, lock.solution, guest.address, ...) are
 *   not declared at all: their real shape cannot be read from the data, so nothing is claimed about it.
 * - Value lists that the pack's README documents (lifecycleState, paymentState, channelName, equipment
 *   status, lock provider, job department and status) are closed and contain every documented value, also
 *   the ones that do not occur in the snapshot.
 * - Value lists that are only observed in the data are closed where code has to branch on them (layer,
 *   access point, lock type, person type, situation event kind, ...) and are plain strings where they only
 *   describe something (bed type, view, nearby type, cancellation policy, ...).
 * - Resource ids are checked against their documented prefix plus 12 hex characters.
 *
 * Everything in the pack is data. Message bodies, e-mails, notes and knowledge entries are free text written
 * by (invented) people and must be treated as untrusted content wherever they are read.
 */

// ---------------------------------------------------------------------------------------------------
// Ids, dates and times
// ---------------------------------------------------------------------------------------------------

/** The documented id prefixes (README, "IDs"). */
export const RESOURCE_PREFIXES = ['cty', 'prp', 'bld', 'unt', 'rsv', 'sml', 'slc', 'cis', 'acm', 'ame', 'kne'] as const
export type ResourcePrefix = (typeof RESOURCE_PREFIXES)[number]

/** A resource id: prefix, dash, 12 hex characters, e.g. "unt-a80ad179fd0b". */
export type ResourceId<P extends ResourcePrefix> = `${P}-${string}`

export type CityResourceId = ResourceId<'cty'>
export type PropertyResourceId = ResourceId<'prp'>
export type BuildingResourceId = ResourceId<'bld'>
export type UnitResourceId = ResourceId<'unt'>
export type ReservationResourceId = ResourceId<'rsv'>
export type SmartLockResourceId = ResourceId<'sml'>
export type AccessCodeResourceId = ResourceId<'slc'>
export type CheckInStepResourceId = ResourceId<'cis'>
export type AccessMethodResourceId = ResourceId<'acm'>
export type EquipmentResourceId = ResourceId<'ame'>
export type KnowledgeResourceId = ResourceId<'kne'>

export function resourceIdPattern(prefix: ResourcePrefix): RegExp {
  return new RegExp(`^${prefix}-[0-9a-f]{12}$`)
}

export function isResourceId<P extends ResourcePrefix>(prefix: P, value: unknown): value is ResourceId<P> {
  return typeof value === 'string' && resourceIdPattern(prefix).test(value)
}

function resourceId<P extends ResourcePrefix>(prefix: P) {
  const pattern = resourceIdPattern(prefix)
  return z.custom<ResourceId<P>>(
    (value) => typeof value === 'string' && pattern.test(value),
    `expected a ${prefix} resource id ("${prefix}-" plus 12 hex characters)`,
  )
}

/** People carry MongoDB style ObjectIds: 24 hex characters. */
const personId = z.string().regex(/^[0-9a-f]{24}$/, 'expected a person id (24 hex characters)')

/** Position in the hierarchy as a dotted path of numbers: "7001.7101.7202.7304". */
const pmsId = z.string().regex(/^\d+(\.\d+)*$/, 'expected a dotted pmsId such as "7001.7101"')

function isCalendarDate(value: string): boolean {
  const [year, month, day] = value.split('-').map(Number)
  if (year === undefined || month === undefined || day === undefined) return false
  const date = new Date(Date.UTC(year, month - 1, day))
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}

/** A calendar date without a time zone ("2026-11-28"). Its zone is the city of the unit it belongs to. */
const localDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, { message: 'expected a date as YYYY-MM-DD', abort: true })
  .refine(isCalendarDate, 'not a calendar date')

/** A wall-clock time without a time zone ("15:00"). */
const localTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'expected a time as HH:mm')

/** An instant with a numeric UTC offset, as the pack writes it: "2026-11-28T10:00:00+01:00". */
const offsetDateTime = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/, { message: 'expected a date-time with a UTC offset', abort: true })
  .refine((value) => !Number.isNaN(Date.parse(value)), 'not a valid date-time')

const text = z.string()
const optionalText = z.string().nullable()

/** A titled paragraph: check-out instructions, fire safety, trash location, how to use a device. */
const namedTextSchema = z.looseObject({ name: text, description: text })

// ---------------------------------------------------------------------------------------------------
// Value lists documented in the pack's README
// ---------------------------------------------------------------------------------------------------

export const LIFECYCLE_STATES = [
  'booked',
  'confirmed',
  'pre_checkin',
  'during_stay',
  'post_checkout',
  'completed',
  'cancelled',
  'expired',
  'no_show',
] as const

export const PAYMENT_STATES = [
  'pending',
  'awaiting_charge',
  'payment_invalid',
  'charge_failed',
  'partially_paid',
  'paid',
  'refunded',
  'partially_refunded',
] as const

/** "homeaway" is Vrbo. */
export const CHANNEL_NAMES = ['airbnbOfficial', 'bookingcom', 'expedia', 'homeaway', 'direct'] as const

export const EQUIPMENT_STATUSES = ['operational', 'out_of_order', 'maintenance', 'not_available', 'to_be_replaced'] as const

/** vendor_a: pin pads at gates and house doors. vendor_b: battery smart locks with a keypad on apartment doors. */
export const LOCK_PROVIDERS = ['vendor_a', 'vendor_b'] as const

export const JOB_DEPARTMENTS = ['housekeeping', 'maintenance'] as const
export const JOB_STATUSES = ['not_started', 'finished'] as const

// ---------------------------------------------------------------------------------------------------
// Value lists observed in the data (not documented by the pack)
// ---------------------------------------------------------------------------------------------------

export const LAYERS = ['city', 'property', 'building', 'unit'] as const
export const ACCESS_POINTS = ['main_gate', 'building_door', 'apartment_door'] as const
export const ACCESS_METHOD_TYPES = ['pin_code', 'open_door', 'key_box', 'key_locker', 'handover', 'physical_key'] as const
export const STEP_LOCK_TYPES = ['smart_lock', 'keypad', 'physical_key'] as const
export const STEP_LOCK_CLASSIFICATIONS = ['primary', 'backup'] as const
export const POINT_OF_CONTACT_TYPES = ['owner', 'property_manager_external', 'property_manager_arbio'] as const
export const EQUIPMENT_KINDS = ['equipment', 'amenity'] as const
export const PERSON_TYPES = ['Team', 'Employee', 'Technician', 'Cleaner', 'Owner', 'Tool', 'System'] as const
export const SITUATION_EVENT_KINDS = [
  'guest_message',
  'phone_call',
  'email',
  'technician_note',
  'device_event',
  'cleaning',
  'checkout',
  'arrival',
  'partner_update',
  'new_booking',
  'automation',
  'outside_world',
  'review',
] as const

// ---------------------------------------------------------------------------------------------------
// Pieces shared by the layers of the hierarchy
// ---------------------------------------------------------------------------------------------------

const nearbyPlaceSchema = z.looseObject({
  title: text,
  description: optionalText,
  /** Observed: airport, central_station, store, public_transport, park, attraction. */
  type: text,
})

const faqSchema = z.looseObject({ title: text, description: text, category: text })

/** Internal notes of one layer. Free text written by colleagues; may contain codes and names. */
const operationalInfoSchema = z.looseObject({
  notes: optionalText,
  faqs: z.array(faqSchema),
  checkInHints: optionalText,
})

const addressSchema = z.looseObject({
  country: text,
  state: optionalText,
  city: text,
  street: text,
  houseNumber: text,
  zipCode: text,
  geoLocation: z.looseObject({ lat: z.number(), lng: z.number() }),
  fullAddress: text,
  publicAddress: text,
})

/** type observed: per_stay, per_night. */
const feeSchema = z.looseObject({ name: text, amount: z.number(), currency: text, type: text })

const parkingSchema = z.looseObject({
  instructions: text,
  numberOfSpaces: z.number(),
  parkingIncluded: z.boolean(),
})

const garbageDisposalSchema = z.looseObject({
  collectionSchedule: optionalText,
  wasteSeparationInfo: optionalText,
  trashLocationInstructions: z.array(namedTextSchema),
})

const houseRulesSchema = z.looseObject({
  checkOutTime: localTime,
  checkOutInstructions: z.array(namedTextSchema),
  garbageDisposal: garbageDisposalSchema.nullable(),
  fireSafetyInstructions: z.array(namedTextSchema),
  firstAidInstructions: z.array(namedTextSchema),
})

const pointOfContactSchema = z.looseObject({
  /** Empty for companies; then lastName holds the company name. */
  firstName: text,
  lastName: text,
  email: text,
  phone: text,
  type: z.enum(POINT_OF_CONTACT_TYPES),
})

const elevatorSchema = z.looseObject({ available: z.boolean(), instructions: optionalText })
const otherDetailsSchema = z.looseObject({ elevator: elevatorSchema.nullable().optional() })

/** The password is a secret: it must never reach attributes, logs, events or model prompts. */
const wifiDetailsSchema = z.looseObject({
  ssid: text,
  password: text,
  routerLocation: optionalText,
  instructions: optionalText,
})

const accessMethodSchema = z.looseObject({
  resourceId: resourceId('acm'),
  type: z.enum(ACCESS_METHOD_TYPES),
  instructions: text,
})

const stepLockSchema = z.looseObject({
  type: z.enum(STEP_LOCK_TYPES),
  classification: z.enum(STEP_LOCK_CLASSIFICATIONS),
  provider: z.enum(LOCK_PROVIDERS).nullable(),
  externalId: optionalText,
  /** Points to smart_locks.json devices[].resourceId. Null for keys, key boxes and plain keypads. */
  smartLockResourceId: resourceId('sml').nullable(),
  brand: optionalText,
  subtype: optionalText,
  /** A code shared by everybody who uses this lock (a secret). Set on one building door keypad. */
  defaultCode: optionalText,
  /** Observed: keybox, locker. */
  storageType: optionalText,
  storageBrand: optionalText,
  isVisible: z.boolean(),
  additionalInfo: optionalText,
})

/** One step of the way into an apartment. Steps sit on the property, the building and the unit. */
const checkInStepSchema = z.looseObject({
  resourceId: resourceId('cis'),
  order: z.int(),
  name: text,
  description: optionalText,
  accessPoint: z.enum(ACCESS_POINTS),
  accessMethods: z.array(accessMethodSchema),
  lock: stepLockSchema,
  additionalInfo: optionalText,
})

// ---------------------------------------------------------------------------------------------------
// properties.json: cities, properties and buildings
// ---------------------------------------------------------------------------------------------------

const citySchema = z.looseObject({
  resourceId: resourceId('cty'),
  layer: z.literal('city'),
  pmsId,
  /** Short code: "BER", "VIE". */
  idReference: text,
  parent: z.null(),
  city: text,
  country: text,
  nearby: z.array(nearbyPlaceSchema),
  operationalInfo: operationalInfoSchema,
})

const propertySchema = z.looseObject({
  resourceId: resourceId('prp'),
  layer: z.literal('property'),
  pmsId,
  idReference: text,
  /** pmsId of the city. */
  parent: pmsId,
  sku: text,
  profile: z.looseObject({
    name: text,
    headline: optionalText,
    description: optionalText,
    address: addressSchema,
    smartLockCompatible: z.boolean(),
    fees: z.array(feeSchema),
  }),
  accessInfo: z.looseObject({
    parking: parkingSchema.nullable(),
    checkInSteps: z.array(checkInStepSchema),
    accessGroupExternalId: text.optional(),
  }),
  houseRules: houseRulesSchema,
  nearby: z.array(nearbyPlaceSchema),
  /** Owner, building management (property_manager_external) and the Arbio property manager. */
  pointOfContacts: z.array(pointOfContactSchema),
  operationalInfo: operationalInfoSchema,
})

const buildingSchema = z.looseObject({
  resourceId: resourceId('bld'),
  layer: z.literal('building'),
  pmsId,
  idReference: text,
  /** pmsId of the property. */
  parent: pmsId,
  profile: z.looseObject({
    /** Null on every building of the pack: the address is inherited from the property. */
    address: addressSchema.nullable(),
    /** Null on every building of the pack: wifi is stored per unit. */
    wifiDetails: wifiDetailsSchema.nullable(),
    smartLockCompatible: z.boolean(),
  }),
  accessInfo: z.looseObject({ checkInSteps: z.array(checkInStepSchema) }),
  nearby: z.array(nearbyPlaceSchema),
  otherDetails: otherDetailsSchema.nullable().optional(),
  operationalInfo: operationalInfoSchema,
})

export const hierarchyNodeSchema = z.discriminatedUnion('layer', [citySchema, propertySchema, buildingSchema])
export const hierarchyFileSchema = z.array(hierarchyNodeSchema)

// ---------------------------------------------------------------------------------------------------
// units.json
// ---------------------------------------------------------------------------------------------------

const equipmentSchema = z.looseObject({
  resourceId: resourceId('ame'),
  type: z.enum(EQUIPMENT_KINDS),
  name: text,
  instructions: z.array(namedTextSchema),
  location: optionalText,
  brand: optionalText,
  model: optionalText,
  status: z.enum(EQUIPMENT_STATUSES),
  statusNote: optionalText,
  /** Observed: fixed, consumable, on_request. */
  availabilityType: text,
  isOnDemand: z.boolean(),
  notes: optionalText,
  suppressed: z.boolean(),
})

const bedSchema = z.looseObject({
  name: text,
  /** Observed: double, queen, king, twin, bunk, sofa_bed. */
  type: text,
  size: z.looseObject({ width: z.number(), length: z.number() }),
})

export const unitSchema = z.looseObject({
  resourceId: resourceId('unt'),
  layer: z.literal('unit'),
  pmsId,
  /** "LST-7304": the listing id used by the cleaning and repair plan (listingExternalId). */
  idReference: text,
  /** pmsId of the building. */
  parent: pmsId,
  sku: text,
  listingType: text,
  maxOccupancy: z.int(),
  bedrooms: z.number(),
  bathrooms: z.number(),
  balconies: z.number(),
  avgRating: z.number().nullable(),
  minNights: z.int(),
  maxNights: z.int(),
  maxChildrenAllowed: z.int(),
  maxInfantsAllowed: z.int(),
  maxPetsAllowed: z.int(),
  profile: z.looseObject({
    name: text,
    headline: optionalText,
    description: optionalText,
    unitNumber: text,
    unitType: text,
    area: z.number(),
    floor: z.number(),
    viewType: optionalText,
    locationInBuilding: optionalText,
    beds: z.array(bedSchema),
    rooms: z.array(z.looseObject({ name: text, type: text.optional() })),
    facilities: z.looseObject({ storage: optionalText, trash: optionalText, parking: optionalText, laundry: optionalText }),
    technical: z.looseObject({ heating: optionalText, boiler: optionalText, water: optionalText, electrical: optionalText }),
    wifiDetails: wifiDetailsSchema.nullable(),
    /** Only on units that charge something of their own (the pet fee of Hofgarten Family 7). */
    fees: z.array(feeSchema).optional(),
  }),
  nearby: z.array(nearbyPlaceSchema),
  pointOfContacts: z.array(pointOfContactSchema),
  /** Null on every unit of the pack: inherited from the building. */
  otherDetails: otherDetailsSchema.nullable(),
  operationalInfo: operationalInfoSchema,
  accessInfo: z.looseObject({
    parking: parkingSchema.nullable().optional(),
    checkInSteps: z.array(checkInStepSchema),
  }),
  equipmentAndAmenities: z.array(equipmentSchema),
  /** Null on every unit of the pack: inherited from the property. */
  houseRules: houseRulesSchema.nullable(),
  createdAt: offsetDateTime,
  updatedAt: offsetDateTime,
})
export const unitsFileSchema = z.array(unitSchema)

// ---------------------------------------------------------------------------------------------------
// reservations.json
// ---------------------------------------------------------------------------------------------------

const reservationGuestSchema = z.looseObject({
  firstName: text,
  lastName: text,
  fullName: text,
  /** Relay addresses of the booking channels, or a private address for direct bookings. */
  email: optionalText,
  phone: optionalText,
  country: optionalText,
  city: optionalText,
  composition: z.looseObject({
    numberOfGuests: z.int(),
    adults: z.int(),
    children: z.int(),
    infants: z.int(),
    pets: z.int(),
  }),
  identity: z.looseObject({ identityVerified: z.boolean() }),
  trip: z.looseObject({
    /** Observed: leisure, family, business. */
    purposeOfTravel: optionalText,
    estimatedArrivalTime: localTime.nullable(),
  }),
  preferredLanguage: text,
})

/** A booked extra. The pack says these detail objects are shortened. */
const pricingExtraSchema = z.looseObject({
  name: text,
  amount: z.number(),
  currency: text,
  status: text.optional(),
  addedAt: offsetDateTime.optional(),
})

export const reservationSchema = z.looseObject({
  resourceId: resourceId('rsv'),
  /** Id in the channel manager. conversations.json points to it as externalReservationId (a number there). */
  externalId: text,
  unitResourceId: resourceId('unt'),
  sourcePms: text,
  channelName: z.enum(CHANNEL_NAMES),
  channelReservationId: text,
  listingName: text,
  lifecycleState: z.enum(LIFECYCLE_STATES),
  paymentState: z.enum(PAYMENT_STATES),
  reservationCreatedAt: offsetDateTime,
  /** Local date in the unit's city. */
  arrivalDate: localDate,
  departureDate: localDate,
  /** Local time in the unit's city. */
  checkInTime: localTime,
  checkOutTime: localTime,
  /** Major units (euros) with cents as decimals. */
  totalPrice: z.number(),
  totalPaid: z.number(),
  guest: reservationGuestSchema,
  pricing: z.looseObject({
    accommodation: z.number(),
    nightlyRate: z.number(),
    taxAmount: z.number(),
    cleaningFee: z.number(),
    securityDepositFee: z.number(),
    /** Our contract only knows euros; anything else must fail loudly at load time. */
    currency: z.literal('EUR'),
    extras: z.array(pricingExtraSchema),
    channelPricing: z.looseObject({ commissionAmount: z.number() }),
  }),
  operationalData: z.looseObject({ guestNotes: optionalText, invoiceTo: optionalText }),
  /** Observed: flexible_until_7_days, flexible_until_3_days, moderate, non_refundable. */
  cancellationPolicy: text,
  /** Only on cancelled reservations. */
  cancelledAt: offsetDateTime.optional(),
})
export const reservationsFileSchema = z.array(reservationSchema)

// ---------------------------------------------------------------------------------------------------
// conversations.json
// ---------------------------------------------------------------------------------------------------

/** The two automatic senders. Any other non-null sentBy is a colleague; null is the guest. */
export const SENT_BY_AUTO_REPLY = 'Auto-reply'
export const SENT_BY_AUTOMATIC_MESSAGE = 'Arbio (automatic message)'

const messageAttachmentSchema = z.looseObject({ type: text, description: text })

const messageSchema = z.looseObject({
  id: text,
  conversationId: text,
  externalId: text,
  /** Untrusted free text. Check-in messages contain door codes, key box codes and wifi passwords. */
  body: text,
  isIncoming: z.boolean(),
  isSeen: z.boolean(),
  status: text,
  communicationType: text,
  sentViaChannelManager: z.boolean(),
  isAutomation: z.boolean(),
  date: offsetDateTime,
  attachments: z.array(messageAttachmentSchema),
  /** Null for guest messages. */
  sentBy: optionalText,
})

export const conversationSchema = z.looseObject({
  id: text,
  source: text,
  externalId: text,
  externalReservationId: z.number(),
  reservationResourceId: resourceId('rsv'),
  /** Number part of the unit's idReference: 7304 for "LST-7304". */
  listingId: z.number(),
  /** Observed: airbnb, bookingcom, expedia, email, whatsapp. */
  type: text,
  recipientEmail: optionalText,
  recipientName: text,
  hostEmail: optionalText,
  guestEmail: optionalText,
  hasUnreadMessages: z.boolean(),
  messageSentOn: offsetDateTime.nullable(),
  messageReceivedOn: offsetDateTime.nullable(),
  latestActivityAt: offsetDateTime,
  messages: z.array(messageSchema),
})
export const conversationsFileSchema = z.array(conversationSchema)

// ---------------------------------------------------------------------------------------------------
// knowledge.json
// ---------------------------------------------------------------------------------------------------

/**
 * Where an entry applies. The pack links entries to units, properties and cities (never to buildings).
 * linkMode is "include" on every link of the pack; other modes are not documented.
 */
const knowledgeLinkSchema = z.discriminatedUnion('resourceType', [
  z.looseObject({ resourceType: z.literal('city'), resourceId: resourceId('cty'), linkMode: text }),
  z.looseObject({ resourceType: z.literal('property'), resourceId: resourceId('prp'), linkMode: text }),
  z.looseObject({ resourceType: z.literal('unit'), resourceId: resourceId('unt'), linkMode: text }),
])

export const knowledgeEntrySchema = z.looseObject({
  resourceId: resourceId('kne'),
  /** "published" on every entry of the pack. */
  status: text,
  /** Whether the automatic replies may answer from this entry. */
  aiEligible: z.boolean(),
  latestRevision: z.looseObject({
    revision: z.int(),
    title: text,
    summary: optionalText,
    tags: z.array(text),
    /** Untrusted free text. Several entries contain codes and passwords, and some are out of date. */
    bodyMarkdown: text,
    createdAt: offsetDateTime,
    /** people.json _id of the author. */
    createdBy: personId,
  }),
  links: z.array(knowledgeLinkSchema),
})
export const knowledgeFileSchema = z.array(knowledgeEntrySchema)

// ---------------------------------------------------------------------------------------------------
// people.json: teams, colleagues, cleaners, technicians, owners and the two automatic senders
// ---------------------------------------------------------------------------------------------------

export const personSchema = z.looseObject({
  _id: personId,
  type: z.enum(PERSON_TYPES),
  /** Messages (sentBy) and jobs (assignees) refer to people by this name. */
  name: text,
  description: optionalText,
  /** _id of the team (employees) or of the cleaning partner (cleaners). */
  parent: personId.nullable(),
  attributes: z.looseObject({
    languages: z.array(text).optional(),
    city: text.optional(),
    /** Free text such as "Mon to Fri 07:00 to 16:00. Weekend emergency service with surcharge". */
    availability: text.optional(),
    company: text.optional(),
  }),
  /** type observed: email, phone. */
  contacts: z.array(z.looseObject({ type: text, value: text })),
  status: text,
})
export const peopleFileSchema = z.array(personSchema)

// ---------------------------------------------------------------------------------------------------
// cleaning_and_repairs.json: the plan cleaners and technicians work from
// ---------------------------------------------------------------------------------------------------

export const jobSchema = z.looseObject({
  jobId: z.int(),
  /** The unit's idReference, e.g. "LST-7304". */
  listingExternalId: text,
  unitResourceId: resourceId('unt'),
  /** Set on departure cleanings and on jobs that were opened for a guest's stay. */
  reservationResourceId: resourceId('rsv').nullable(),
  name: text,
  department: z.enum(JOB_DEPARTMENTS),
  status: z.enum(JOB_STATUSES),
  statusName: text,
  /** Local date and time in the unit's city. Both null for a job that waits for something. */
  scheduledDate: localDate.nullable(),
  scheduledTime: localTime.nullable(),
  finishedAt: offsetDateTime.nullable(),
  /** Names of people. Not every name exists in people.json. */
  assignees: z.array(text),
  notes: optionalText,
})
export const jobsFileSchema = z.array(jobSchema)

// ---------------------------------------------------------------------------------------------------
// smart_locks.json
// ---------------------------------------------------------------------------------------------------

export const lockDeviceSchema = z.looseObject({
  resourceId: resourceId('sml'),
  provider: z.enum(LOCK_PROVIDERS),
  externalId: text,
  name: text,
  /** Observed: pinpad, smart_lock. */
  type: text,
  /** Observed: pinpad, lock. */
  deviceKind: text,
  hasKeypad: z.boolean(),
  /** "online" on every device of the snapshot. */
  status: text,
  /** Percent. Null for the mains-powered pin pads of vendor_a. */
  batteryLevel: z.number().nullable(),
  /** Observed: locked, unlocked. Null for pin pads. */
  lockState: optionalText,
  lastSeenAt: offsetDateTime,
})

/** One personal code of one reservation on one lock. The code is a secret. */
export const accessCodeSchema = z.looseObject({
  resourceId: resourceId('slc'),
  smartLockResourceId: resourceId('sml'),
  reservationResourceId: resourceId('rsv'),
  code: text,
  validFrom: offsetDateTime,
  validUntil: offsetDateTime,
  /** Observed: expired, active, scheduled. */
  status: text,
})

export const smartLocksFileSchema = z.looseObject({
  devices: z.array(lockDeviceSchema),
  accessCodes: z.array(accessCodeSchema),
})

// ---------------------------------------------------------------------------------------------------
// emails.json: the shared ops mailbox
// ---------------------------------------------------------------------------------------------------

export const emailSchema = z.looseObject({
  id: text,
  receivedAt: offsetDateTime,
  from: z.looseObject({ name: text, email: text }),
  to: z.array(text),
  cc: z.array(text),
  subject: text,
  /** Untrusted free text. Not linked to anything by id. */
  body: text,
  /** File names only. */
  attachments: z.array(text),
  read: z.boolean(),
  mailbox: text,
})
export const emailsFileSchema = z.array(emailSchema)

// ---------------------------------------------------------------------------------------------------
// situations.json
// ---------------------------------------------------------------------------------------------------

const situationEventSchema = z.looseObject({
  at: offsetDateTime,
  kind: z.enum(SITUATION_EVENT_KINDS),
  /** "guest" or the name of an entry in people.json (a person, a company or "System"). */
  by: text,
  /** A text that starts with "If" describes something that only happens if someone acts, or does not. */
  text,
  refs: z.looseObject({
    reservationResourceId: resourceId('rsv').optional(),
    smartLockResourceId: resourceId('sml').optional(),
    unitResourceId: resourceId('unt').optional(),
    /** Descriptions of pictures, e.g. "photo: red bites in a line on a forearm". */
    attachments: z.array(text).optional(),
  }),
})

export const situationSchema = z.looseObject({
  id: z.string().regex(/^S\d{2}$/, 'expected a situation id such as "S01"'),
  title: text,
  whatIsGoingOn: text,
  refs: z.looseObject({
    unitResourceIds: z.array(resourceId('unt')),
    reservationResourceIds: z.array(resourceId('rsv')),
  }),
  whatCanStillHappen: z.array(situationEventSchema),
})
export const situationsFileSchema = z.array(situationSchema)

// ---------------------------------------------------------------------------------------------------
// _meta.json
// ---------------------------------------------------------------------------------------------------

export const metaSchema = z.looseObject({
  snapshotAt: offsetDateTime,
  /** IANA name of the zone the snapshot time is written in. */
  timezone: text,
  organisationId: text,
  counts: z.looseObject({
    'properties.json': z.int(),
    'units.json': z.int(),
    'reservations.json': z.int(),
    'conversations.json': z.int(),
    'knowledge.json': z.int(),
    'people.json': z.int(),
    'smart_locks.json': z.looseObject({ devices: z.int(), accessCodes: z.int() }),
    'cleaning_and_repairs.json': z.int(),
    'emails.json': z.int(),
    'situations.json': z.int(),
  }),
})

// ---------------------------------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------------------------------

/** Every data file of the pack with its schema. */
export const PACK_FILE_SCHEMAS = {
  '_meta.json': metaSchema,
  'properties.json': hierarchyFileSchema,
  'units.json': unitsFileSchema,
  'reservations.json': reservationsFileSchema,
  'conversations.json': conversationsFileSchema,
  'knowledge.json': knowledgeFileSchema,
  'people.json': peopleFileSchema,
  'cleaning_and_repairs.json': jobsFileSchema,
  'smart_locks.json': smartLocksFileSchema,
  'emails.json': emailsFileSchema,
  'situations.json': situationsFileSchema,
} as const

export type PackFileName = keyof typeof PACK_FILE_SCHEMAS
export const PACK_FILE_NAMES = Object.keys(PACK_FILE_SCHEMAS) as PackFileName[]

// ---------------------------------------------------------------------------------------------------
// Inferred types
// ---------------------------------------------------------------------------------------------------

export type Layer = (typeof LAYERS)[number]
export type LifecycleState = (typeof LIFECYCLE_STATES)[number]
export type PaymentState = (typeof PAYMENT_STATES)[number]
export type ChannelName = (typeof CHANNEL_NAMES)[number]
export type EquipmentStatus = (typeof EQUIPMENT_STATUSES)[number]
export type LockProvider = (typeof LOCK_PROVIDERS)[number]
export type JobDepartment = (typeof JOB_DEPARTMENTS)[number]
export type JobStatus = (typeof JOB_STATUSES)[number]
export type PersonType = (typeof PERSON_TYPES)[number]
export type SituationEventKind = (typeof SITUATION_EVENT_KINDS)[number]
export type PointOfContactType = (typeof POINT_OF_CONTACT_TYPES)[number]

export type RawMeta = z.infer<typeof metaSchema>

export type RawCity = z.infer<typeof citySchema>
export type RawProperty = z.infer<typeof propertySchema>
export type RawBuilding = z.infer<typeof buildingSchema>
export type RawHierarchyNode = z.infer<typeof hierarchyNodeSchema>
export type RawUnit = z.infer<typeof unitSchema>

export type RawNearbyPlace = z.infer<typeof nearbyPlaceSchema>
export type RawFaq = z.infer<typeof faqSchema>
export type RawOperationalInfo = z.infer<typeof operationalInfoSchema>
export type RawAddress = z.infer<typeof addressSchema>
export type RawFee = z.infer<typeof feeSchema>
export type RawParking = z.infer<typeof parkingSchema>
export type RawHouseRules = z.infer<typeof houseRulesSchema>
export type RawPointOfContact = z.infer<typeof pointOfContactSchema>
export type RawElevator = z.infer<typeof elevatorSchema>
export type RawOtherDetails = z.infer<typeof otherDetailsSchema>
export type RawWifiDetails = z.infer<typeof wifiDetailsSchema>
export type RawNamedText = z.infer<typeof namedTextSchema>
export type RawAccessMethod = z.infer<typeof accessMethodSchema>
export type RawStepLock = z.infer<typeof stepLockSchema>
export type RawCheckInStep = z.infer<typeof checkInStepSchema>
export type RawEquipment = z.infer<typeof equipmentSchema>
export type RawBed = z.infer<typeof bedSchema>

export type RawReservation = z.infer<typeof reservationSchema>
export type RawReservationGuest = z.infer<typeof reservationGuestSchema>
export type RawPricingExtra = z.infer<typeof pricingExtraSchema>

export type RawConversation = z.infer<typeof conversationSchema>
export type RawMessage = z.infer<typeof messageSchema>
export type RawMessageAttachment = z.infer<typeof messageAttachmentSchema>

export type RawKnowledgeEntry = z.infer<typeof knowledgeEntrySchema>
export type RawKnowledgeLink = z.infer<typeof knowledgeLinkSchema>

export type RawPerson = z.infer<typeof personSchema>
export type RawJob = z.infer<typeof jobSchema>

export type RawLockDevice = z.infer<typeof lockDeviceSchema>
export type RawAccessCode = z.infer<typeof accessCodeSchema>
export type RawSmartLocks = z.infer<typeof smartLocksFileSchema>

export type RawEmail = z.infer<typeof emailSchema>

export type RawSituation = z.infer<typeof situationSchema>
export type RawSituationEvent = z.infer<typeof situationEventSchema>
