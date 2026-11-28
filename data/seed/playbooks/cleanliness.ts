import type { Condition, Playbook } from '@core/contracts'
import {
  acceptsMoveFact,
  allOf,
  anyOf,
  cancelWithFullRefund,
  carryOutMove,
  fact,
  holdReplacementFlat,
  is,
  isOneOf,
  known,
  NEVER_SAY_STAY,
  nightsRemainingFact,
  not,
  unknown,
  wantsToMoveFact,
} from './stay-facts'

/**
 * The apartment is not clean when the guest arrives (HOW_WE_WORK #9).
 *
 * Apologise and ask for photos or a short video; they are compared with the cleaning reference pictures and
 * only count within a window after check-in. The cleaning partner decides which of three cases it is:
 * a quick clean (the guest gets a time when the flat is ready, can leave the luggage and gets a café tip),
 * a move (closest flat, same building first; a refused move means cancellation with a full refund), or
 * neither (cancellation with a full refund, and the case goes to Guest Experience). Never ask a guest to
 * wait without saying until when.
 */

const ISSUE = fact('cleanliness.issue')
const VERDICT = fact('cleanliness.media_verdict')
const OUTCOME = fact('cleanliness.outcome')
const READY_TIME = fact('cleanliness.ready_time')
const ACCEPTS_MOVE = fact('guest.accepts_move')
// Set by the proactive layer from the job plan (HOW_WE_WORK #1, #3, #9: the cleaning does not follow the stay).
const BEFORE_CHECKOUT = fact('cleanliness.cleaning_before_checkout')
const AFTER_ARRIVAL = fact('cleanliness.cleaning_after_arrival')

/** The guest's confirmed report counts unless the pictures show the flat as it should be. */
const reportStands: Condition = allOf(known(ISSUE), not(isOneOf(VERDICT, ['normal', 'suspicious'])))
const moveDeclined: Condition = allOf(is(OUTCOME, 'move_possible'), is(ACCEPTS_MOVE, false))
const noFixNoMove: Condition = anyOf(is(OUTCOME, 'neither'), moveDeclined)

export const cleanlinessPlaybook: Playbook = {
  id: 'cleanliness',
  version: 1,
  category: 'cleanliness',
  title: { en: 'Apartment not clean', de: 'Wohnung nicht sauber' },
  description:
    'The apartment is not clean when the guest arrives or soon after: hair in the shower, dust, a dirty bathroom or kitchen, trash or dirty dishes left by the previous guests, used bed linen, stains.',
  examples: [
    'There is hair in the shower and the floor is dusty. Not nice after a long trip.',
    'A full trash bag in the kitchen and dirty dishes in the sink.',
    'The bathroom is dirty, the toilet was not cleaned.',
    'The apartment was not cleaned before we arrived.',
    'The bed sheets look used, there are stains.',
    'Die Wohnung ist schmutzig, im Bad liegen Haare.',
    'Der Müll der Vorgänger steht noch in der Küche.',
    'Bonjour, il y a des cheveux dans la douche et le sol est poussiéreux.',
    'L’appartamento non è pulito, il bagno è sporco.',
    'El apartamento está sucio, hay pelos en la ducha.',
  ],
  safety: { emergency: false, alwaysHuman: false },

  facts: [
    {
      key: ISSUE,
      type: 'enum',
      options: ['dust_or_hair', 'bathroom_dirty', 'kitchen_dirty', 'trash_left', 'bedding_used', 'stains'],
      description:
        'What is not clean, the most serious one if several. dust_or_hair: dust on floors or surfaces, hair. bathroom_dirty: toilet, shower or basin not cleaned. kitchen_dirty: dirty dishes, food left, greasy surfaces. trash_left: trash of previous guests. bedding_used: bed linen or towels look used. stains: stains on furniture, floor or textiles.',
      source: 'guest',
      askGuest: { en: 'What is not clean?', de: 'Was ist nicht sauber?' },
      summary: { en: 'Not clean: {{value}}', de: 'Nicht sauber: {{value}}' },
      optionLabels: {
        dust_or_hair: { en: 'dust or hair', de: 'Staub oder Haare' },
        bathroom_dirty: { en: 'the bathroom', de: 'das Bad' },
        kitchen_dirty: { en: 'the kitchen', de: 'die Küche' },
        trash_left: { en: 'trash left behind', de: 'zurückgelassener Müll' },
        bedding_used: { en: 'used bed linen or towels', de: 'benutzte Bettwäsche oder Handtücher' },
        stains: { en: 'stains', de: 'Flecken' },
      },
      requiredFor: ['plan'],
    },
    {
      key: VERDICT,
      type: 'enum',
      options: ['significant', 'minor', 'normal', 'unclear', 'suspicious'],
      description:
        'What the guest’s photos or video show, compared with the cleaning reference pictures. significant: clearly not clean. minor: a small spot. normal: as clean as the reference. unclear: cannot tell. suspicious: does not look like a fresh recording of this apartment.',
      source: 'media',
      // No summary: the verdict is for staff. "Your photos show: clean" would doubt the guest, and the
      // authenticity verdict must not tell anyone that their pictures are being checked.
      optionLabels: {
        significant: { en: 'clearly visible on your photos', de: 'auf Ihren Fotos deutlich zu sehen' },
        minor: { en: 'visible on your photos', de: 'auf Ihren Fotos zu sehen' },
        normal: { en: 'a colleague takes a look', de: 'eine Kollegin oder ein Kollege schaut es sich an' },
        unclear: { en: 'hard to see on the photos', de: 'auf den Fotos schwer zu erkennen' },
        suspicious: { en: 'a colleague takes a look', de: 'eine Kollegin oder ein Kollege schaut es sich an' },
      },
      requiredFor: [],
    },
    {
      key: OUTCOME,
      type: 'enum',
      options: ['quick_clean', 'move_possible', 'neither'],
      description:
        'Decided by the cleaning partner. quick_clean: a cleaner can come and finish soon. move_possible: no quick clean, but another clean flat is free. neither: no quick clean and no flat to move to.',
      source: 'contractor',
      summary: { en: 'What we can do: {{value}}', de: 'Was wir tun können: {{value}}' },
      optionLabels: {
        quick_clean: { en: 'a cleaner comes to clean', de: 'eine Reinigungskraft kommt zum Putzen' },
        move_possible: { en: 'a move to another clean apartment', de: 'ein Umzug in eine andere, saubere Wohnung' },
        neither: { en: 'neither a quick clean nor a move', de: 'weder schnelle Reinigung noch Umzug' },
      },
      requiredFor: [],
    },
    {
      key: READY_TIME,
      type: 'text',
      description: 'Stated by the cleaning partner: local time (HH:mm) at which the apartment will be clean.',
      source: 'contractor',
      summary: { en: 'Clean by {{value}}', de: 'Sauber bis {{value}} Uhr' },
      requiredFor: [],
    },
    acceptsMoveFact,
    wantsToMoveFact,
    nightsRemainingFact,
    {
      key: BEFORE_CHECKOUT,
      type: 'boolean',
      description: 'From the job plan: true if the departure cleaning is planned while the departing guest is still in the flat.',
      source: 'reservation',
      requiredFor: [],
    },
    {
      key: AFTER_ARRIVAL,
      type: 'boolean',
      description: 'From the job plan: true if the departure cleaning is not done and planned after the next guest checks in.',
      source: 'reservation',
      requiredFor: [],
    },
  ],

  selfHelp: [
    {
      id: 'leave_luggage_cafe_tip',
      when: allOf(is(OUTCOME, 'quick_clean'), known(READY_TIME)),
      instruction: {
        en: 'You are welcome to leave your luggage in the apartment while the cleaner is there. If you would like to sit down somewhere in the meantime: {{unit.area.cafe_tip}}',
        de: 'Sie können Ihr Gepäck gern in der Wohnung lassen, während die Reinigungskraft da ist. Falls Sie in der Zwischenzeit irgendwo sitzen möchten: {{unit.area.cafe_tip}}',
      },
      requiresAttributes: ['area.cafe_tip'],
      maxAttempts: 1,
      liveCoachable: false,
    },
  ],

  evidence: [
    {
      id: 'dirt_photos',
      description: { en: 'Photos of what is not clean', de: 'Fotos von dem, was nicht sauber ist' },
      kind: 'still',
      required: true,
      hint: { en: 'One photo per spot, from close enough to see it.', de: 'Ein Foto pro Stelle, nah genug, dass man es erkennt.' },
    },
    {
      id: 'room_clip',
      description: { en: 'A short video walking through the rooms', de: 'Ein kurzes Video durch die Räume' },
      kind: 'clip',
      required: false,
      hint: { en: 'About 30 seconds is enough.', de: 'Etwa 30 Sekunden reichen.' },
    },
  ],

  work: [
    {
      id: 'cleaning_partner_decides',
      when: allOf(reportStands, unknown(OUTCOME)),
      team: 'cleaning',
      skill: 'cleaning',
      scopeLevel: 'reservation',
      title: {
        en: 'Guest found the flat not clean on arrival (photos on the ticket) – decide within 30 minutes: quick clean (give a time when the flat is ready), no quick clean but a move is possible, or neither. Tell Guest Communication.',
        de: 'Gast hat die Wohnung bei Ankunft nicht sauber vorgefunden (Fotos am Ticket) – innerhalb von 30 Minuten entscheiden: schnelle Nachreinigung (Uhrzeit nennen, wann die Wohnung fertig ist), keine Nachreinigung, aber Umzug möglich, oder beides nicht. Guest Communication informieren.',
      },
      guestLabel: { en: 'The cleaning team tells us how quickly they can come', de: 'Das Reinigungsteam sagt uns, wie schnell es kommen kann' },
      priority: 'high',
      due: { kind: 'within_hours', hours: 1 },
      needsAccess: false,
      actFirst: false,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: ['dirt_photos', 'room_clip'],
    },
    {
      id: 'quick_clean',
      when: is(OUTCOME, 'quick_clean'),
      team: 'cleaning',
      skill: 'cleaning',
      scopeLevel: 'reservation',
      title: {
        en: 'Quick clean agreed – clean the spots on the photos by the stated ready time; the guests may be inside or have left their luggage. Report when done.',
        de: 'Nachreinigung vereinbart – die Stellen auf den Fotos bis zur genannten Uhrzeit reinigen; die Gäste sind evtl. da oder haben ihr Gepäck abgestellt. Fertigmeldung schicken.',
      },
      guestLabel: { en: 'A cleaner comes to clean the apartment', de: 'Eine Reinigungskraft kommt und reinigt die Wohnung' },
      priority: 'high',
      due: { kind: 'within_hours', hours: 2 },
      needsAccess: true,
      actFirst: false,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: ['dirt_photos', 'room_clip'],
    },
    holdReplacementFlat({
      id: 'hold_clean_flat',
      when: is(OUTCOME, 'move_possible'),
      reason: { en: 'flat not clean and no quick clean possible', de: 'Wohnung nicht sauber und keine schnelle Nachreinigung möglich' },
    }),
    carryOutMove({ id: 'move_to_clean_flat', when: allOf(is(OUTCOME, 'move_possible'), is(ACCEPTS_MOVE, true)) }),
    cancelWithFullRefund({
      id: 'cancel_not_clean',
      when: noFixNoMove,
      reason: { en: 'Flat not clean, no quick clean, and no move possible or the move was declined', de: 'Wohnung nicht sauber, keine Nachreinigung, und kein Umzug möglich oder Umzug abgelehnt' },
    }),
    {
      id: 'move_cleaning_after_checkout',
      when: is(BEFORE_CHECKOUT, true),
      team: 'cleaning',
      skill: 'cleaning_plan',
      scopeLevel: 'unit',
      title: {
        en: 'The departure cleaning is planned while the guest is still in the flat – move it to after the check-out (or tell the cleaner to wait), so that nobody walks in on the guest; tell Guest Communication the new time.',
        de: 'Die Abreisereinigung ist geplant, während der Gast noch in der Wohnung ist – auf nach dem Check-out verschieben (oder der Reinigungskraft sagen, dass sie warten soll), damit niemand beim Gast hereinplatzt; Guest Communication die neue Zeit sagen.',
      },
      guestLabel: { en: 'The cleaning team comes only after you have checked out', de: 'Das Reinigungsteam kommt erst nach Ihrem Check-out' },
      priority: 'high',
      due: { kind: 'within_hours', hours: 1 },
      needsAccess: false,
      actFirst: true,
      equipment: ['checkout.time'],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      id: 'clean_before_next_arrival',
      when: is(AFTER_ARRIVAL, true),
      team: 'cleaning',
      skill: 'cleaning_plan',
      scopeLevel: 'unit',
      title: {
        en: 'The departure cleaning is not done and planned after the next guest checks in – move it before the arrival or send a second cleaner, and tell Guest Communication by when the flat is ready, so that the guest knows until when to wait.',
        de: 'Die Abreisereinigung ist nicht erledigt und erst nach dem Check-in der nächsten Gäste geplant – vor die Anreise legen oder eine zweite Reinigungskraft schicken und Guest Communication sagen, bis wann die Wohnung fertig ist, damit der Gast weiß, bis wann er warten muss.',
      },
      guestLabel: { en: 'We make sure the apartment is ready when you arrive', de: 'Wir sorgen dafür, dass die Wohnung bei Ihrer Ankunft fertig ist' },
      priority: 'high',
      due: { kind: 'within_hours', hours: 2 },
      needsAccess: true,
      actFirst: true,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      id: 'cleaning_quality_review',
      when: reportStands,
      team: 'local_ops',
      skill: 'quality',
      scopeLevel: 'unit',
      title: {
        en: 'Arrival complaint about cleanliness – review the departure cleaning with the cleaning partner (photos against the reference pictures).',
        de: 'Beschwerde über Sauberkeit bei Ankunft – Abreisereinigung mit dem Reinigungspartner nachbesprechen (Fotos gegen die Referenzbilder).',
      },
      guestLabel: { en: 'We pass your photos on to the cleaning team', de: 'Wir geben Ihre Fotos an das Reinigungsteam weiter' },
      priority: 'low',
      due: { kind: 'within_hours', hours: 24 },
      needsAccess: false,
      actFirst: false,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: ['dirt_photos'],
    },
  ],

  compensation: [
    {
      id: 'full_refund_not_clean',
      when: noFixNoMove,
      kind: 'refund',
      basis: { type: 'percent_of_nightly_rate', percent: 100, nightsFact: fact('stay.nights_remaining') },
      offer: 'proactive',
    },
  ],

  systemActions: [],

  media: { purpose: 'cleanliness', request: 'always', windowHoursAfterCheckIn: 24, offerLiveSessionWhenUnclear: true },

  guestMessaging: {
    neverSay: [
      ...NEVER_SAY_STAY,
      'that the previous guests or the cleaner are to blame',
      'that the photos do not show dirt, in a way that doubts the guest',
      'a ready time before the cleaning partner has given one',
    ],
    tone: 'apologise first, then ask for photos; the guest just arrived after a trip',
  },

  // A report whose pictures look as clean as the reference is not dropped silently: a person looks at it.
  handoverWhen: [isOneOf(VERDICT, ['suspicious', 'normal']), is(OUTCOME, 'neither')],
}
