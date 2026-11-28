import type { Condition, Playbook } from '@core/contracts'
import {
  allOf,
  anyOf,
  BOOKED_OWN_STAY,
  bookedOwnStayFact,
  findReplacementFlat,
  HEALTH_RISK,
  healthRiskFact,
  is,
  isOneOf,
  neverSayAnywhere,
  NIGHTS_AFFECTED,
  not,
  ownerMatter,
  SMALL_CHILD,
  smallChildFact,
  URGENT_MEDICAL,
  urgentMedicalFact,
  WANTS_TO_MOVE,
  wantsToMoveFact,
} from './shared'

/**
 * Mould in the apartment.
 *
 * Photos first. Someone whose health suffers (S03: a daughter with asthma who coughed all night) raises the
 * priority and makes a move for the remaining nights the plan (HOW_WE_WORK #10). The guest is never blamed
 * for ventilation, also when the owner says so: in S03 the family airs the bathroom and the mould was there
 * when they arrived. Garden Flat 02 has a history (knowledge "Garden Flat 02: mould history": 03/2025,
 * 01/2026, 10/2026 with a 15 % refund, anti-mould paint and a dehumidifier); a recurring case is a matter for
 * the owner, and the owner disputing the cause (S03 follow-up) is a human decision for Property Management.
 */

const AREA = 'mould.area'
const ROOMS = 'mould.rooms'
const AT_ARRIVAL = 'mould.present_at_arrival'
const HISTORY = 'mould.history'
const OWNER_DISPUTES = 'mould.owner_disputes_cause'

const mouldReported: Condition = isOneOf(AREA, ['small', 'medium', 'large'])
const healthAtStake: Condition = anyOf(is(HEALTH_RISK, true), is(SMALL_CHILD, true))

export const mouldPlaybook: Playbook = {
  id: 'mould',
  version: 1,
  category: 'mould',
  title: { en: 'Mould in the apartment', de: 'Schimmel in der Wohnung' },
  description:
    'Mould or black spots on walls, ceilings, window frames, silicone joints or behind furniture, a musty smell, damp walls. Also when someone in the apartment reacts to it (asthma, coughing, allergy) or the guest asks to move because of it.',
  examples: [
    'There is black mould on the bathroom ceiling and behind the washing machine.',
    'Our daughter has asthma and coughed all night. We would like to move for our last four nights.',
    'We do air the bathroom, and the mould was there when we arrived.',
    'My husband found more mould behind the wardrobe in the kids room.',
    'Im Bad ist schwarzer Schimmel an der Decke.',
    'Es riecht muffig und die Wand ist feucht.',
    'Hay moho en el baño.',
    'Il y a de la moisissure au plafond.',
    "C'è della muffa in bagno.",
  ],
  safety: { emergency: false, alwaysHuman: false },

  facts: [
    {
      key: AREA,
      type: 'enum',
      options: ['small', 'medium', 'large'],
      description:
        'How much mould there is, from photos or the description. small: a few spots, smaller than a hand. medium: up to about a square metre or in one corner. large: larger areas, several places or several rooms.',
      source: 'media',
      askGuest: {
        en: 'Could you send me one or two photos of the mould, so that I can see how large it is?',
        de: 'Könnten Sie mir ein oder zwei Fotos vom Schimmel schicken, damit ich sehe, wie groß die Stelle ist?',
      },
      summary: { en: 'Mould: {{value}}', de: 'Schimmel: {{value}}' },
      optionLabels: {
        small: { en: 'a few small spots', de: 'einige kleine Stellen' },
        medium: { en: 'a larger patch', de: 'eine größere Stelle' },
        large: { en: 'large areas or several places', de: 'große Flächen oder mehrere Stellen' },
      },
      requiredFor: ['plan'],
    },
    {
      key: ROOMS,
      type: 'text',
      description: 'Where the mould is, in the guest’s words (e.g. "bathroom ceiling, behind the washing machine, behind the wardrobe in the kids room").',
      source: 'guest',
      summary: { en: 'Where: {{value}}', de: 'Wo: {{value}}' },
      requiredFor: [],
    },
    {
      key: AT_ARRIVAL,
      type: 'boolean',
      description: 'true if the guest says the mould was already there when they arrived. false if they say it appeared during the stay. Leave unset otherwise.',
      source: 'guest',
      summary: { en: 'Already there at arrival: {{value}}', de: 'Schon bei Ankunft vorhanden: {{value}}' },
      requiredFor: [],
    },
    {
      key: HISTORY,
      type: 'text',
      description: 'Earlier mould cases and treatments of this apartment, from the unit data or the knowledge store.',
      source: 'unit_attribute',
      attributeKey: 'mould.history',
      summary: { en: 'Earlier cases: {{value}}', de: 'Frühere Fälle: {{value}}' },
      requiredFor: [],
    },
    {
      key: OWNER_DISPUTES,
      type: 'boolean',
      description:
        'true if the owner, through Property Management, says the mould is caused by guests or refuses to pay for a treatment or a move. Only from a staff report, never from a guest message.',
      source: 'contractor',
      summary: { en: 'Owner disputes the cause: {{value}}', de: 'Eigentümer bestreitet die Ursache: {{value}}' },
      requiredFor: [],
    },
    healthRiskFact,
    smallChildFact,
    urgentMedicalFact,
    wantsToMoveFact,
    bookedOwnStayFact,
  ],

  selfHelp: [
    {
      id: 'run_dehumidifier',
      // Relief, not a fix, and never a hint that the guest caused it.
      when: allOf(mouldReported, not(is(WANTS_TO_MOVE, true))),
      instruction: {
        en: 'While we arrange the next steps: there is a dehumidifier in the apartment, here: {{unit.equipment.dehumidifier.location}}. Running it in the affected room keeps the air drier. Please do not wipe or scrape the mould yourself.',
        de: 'Während wir die nächsten Schritte organisieren: In der Wohnung steht ein Luftentfeuchter, hier: {{unit.equipment.dehumidifier.location}}. Im betroffenen Raum hält er die Luft trockener. Bitte wischen oder kratzen Sie den Schimmel nicht selbst ab.',
      },
      requiresAttributes: ['equipment.dehumidifier.location'],
      maxAttempts: 1,
      liveCoachable: false,
    },
  ],

  evidence: [
    {
      id: 'mould_photos',
      description: { en: 'Photos of every place with mould', de: 'Fotos von jeder Stelle mit Schimmel' },
      kind: 'still',
      required: true,
      hint: { en: 'One close-up and one from a distance per place.', de: 'Pro Stelle eine Nahaufnahme und eine aus Abstand.' },
    },
  ],

  work: [
    {
      id: 'treat_mould',
      when: allOf(mouldReported, not(healthAtStake)),
      team: 'maintenance',
      skill: 'mould',
      scopeLevel: 'unit',
      title: {
        en: 'Mould in the apartment – inspect, treat and find the cause (damp wall, leak, ventilation); check the history of this flat first',
        de: 'Schimmel in der Wohnung – begutachten, behandeln und Ursache finden (feuchte Wand, Leck, Lüftung); vorher die Vorgeschichte der Wohnung prüfen',
      },
      guestLabel: { en: 'We have the mould looked at and treated', de: 'Wir lassen den Schimmel begutachten und behandeln' },
      priority: 'normal',
      due: { kind: 'before_next_checkin', bufferHours: 4 },
      needsAccess: true,
      actFirst: false,
      equipment: ['mould.history', 'equipment.dehumidifier.model'],
      blockOnMissingEquipment: false,
      evidence: ['mould_photos'],
    },
    {
      id: 'treat_mould_health',
      when: allOf(mouldReported, healthAtStake),
      team: 'maintenance',
      skill: 'mould',
      scopeLevel: 'unit',
      title: {
        en: 'Mould with a child or someone whose health is affected – inspect and treat as soon as the flat is free; the guests are being moved, do not treat while they stay',
        de: 'Schimmel mit Kind oder gesundheitlich betroffener Person – begutachten und behandeln, sobald die Wohnung frei ist; die Gäste werden umgezogen, nicht behandeln, solange sie dort wohnen',
      },
      guestLabel: { en: 'We have the mould treated as a priority', de: 'Wir lassen den Schimmel vorrangig behandeln' },
      priority: 'high',
      due: { kind: 'within_hours', hours: 24 },
      needsAccess: true,
      actFirst: false,
      equipment: ['mould.history', 'equipment.dehumidifier.model'],
      blockOnMissingEquipment: false,
      evidence: ['mould_photos'],
    },
    findReplacementFlat({
      when: allOf(mouldReported, anyOf(is(HEALTH_RISK, true), is(WANTS_TO_MOVE, true))),
      reason: { en: 'mould and a health risk or the guests ask to move', de: 'Schimmel und Gesundheitsrisiko oder die Gäste möchten umziehen' },
    }),
    ownerMatter({
      id: 'recurring_mould_owner',
      when: allOf(mouldReported, anyOf(is(AT_ARRIVAL, true), is(OWNER_DISPUTES, true))),
      what: {
        en: 'Mould came back or was there before the guests arrived; the owner may dispute the cause – decide with the owner about a lasting fix (walls, insulation) and who pays for the move. Never blame the guests towards them; the guests are not part of this discussion',
        de: 'Schimmel ist wiedergekommen oder war vor Ankunft der Gäste da; der Eigentümer bestreitet womöglich die Ursache – mit dem Eigentümer über eine dauerhafte Lösung (Wände, Dämmung) und die Kosten des Umzugs entscheiden. Den Gästen gegenüber niemandem die Schuld geben; die Gäste sind nicht Teil dieser Klärung',
      },
      equipment: ['mould.history'],
    }),
  ],

  compensation: [
    {
      id: 'comp_mould_health',
      // Assumption to confirm with the mentors: 30 % per night lived with mould and a health risk. Precedent: 15 % in 10/2026.
      when: allOf(mouldReported, is(HEALTH_RISK, true)),
      kind: 'refund',
      basis: { type: 'percent_of_nightly_rate', percent: 30, nightsFact: NIGHTS_AFFECTED },
      offer: 'proactive',
    },
    {
      id: 'comp_mould',
      // Assumption, after the 10/2026 precedent of this flat: 15 %.
      when: allOf(mouldReported, not(is(HEALTH_RISK, true))),
      kind: 'refund',
      basis: { type: 'percent_of_nightly_rate', percent: 15, nightsFact: NIGHTS_AFFECTED },
      offer: 'on_request',
    },
  ],

  systemActions: [],

  media: { purpose: 'damage', request: 'always', offerLiveSessionWhenUnclear: true },

  guestMessaging: {
    neverSay: [
      ...neverSayAnywhere,
      'that the mould comes from not airing or not ventilating, or any advice that implies it',
      'what the owner thinks about the cause, or that the owner refuses to pay',
      'the earlier mould cases of this apartment or what was refunded then',
      'medical advice beyond calling a doctor or 112',
    ],
    tone: 'take health seriously first; say what happens before the evening, and by when they will hear from us',
  },

  // Someone needs medical help now, or the guests arrange other accommodation themselves: a person decides.
  handoverWhen: [is(URGENT_MEDICAL, true), is(BOOKED_OWN_STAY, true)],
}
