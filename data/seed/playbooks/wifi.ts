import { WIFI_FIRST_STEP } from '../../../src/core/wifi'
import type { Condition, Playbook } from '@core/contracts'
import {
  allOf,
  anyOf,
  atLeast,
  is,
  isOneOf,
  known,
  neverSayAnywhere,
  NIGHTS_AFFECTED,
  not,
  unknown,
  WORKS_FROM_FLAT,
  worksFromFlatFact,
  expectedFixFact,
} from './shared'

/**
 * Wifi or internet does not work. HOW_WE_WORK #8, in its order:
 * 1. send the wifi name and password again (a system action; the password is a secret resolved at delivery);
 * 2. if the router is in the flat, the guest restarts it and enters the password again;
 * 3. share the wifi of a neighbouring flat where possible;
 * 4. report it to the local repair team and create a repair job;
 * 5. review compensation within the limits if the guest asks.
 * It is not a same-day fix (next working day, Monday on weekends) and it is more urgent for guests who work
 * from the flat and stay three nights or more.
 *
 * S09: the automatic reply told the guest to restart a "Vodafone Station" from a stale knowledge entry; the
 * flat has had a FRITZ!Box since 15 November. The router is therefore always named from the unit data
 * (equipment.router.brand / .model, router.location), never from an article. A provider outage in the area
 * (status page) explains a dark internet light: then nobody is sent, the guests are told the expected time.
 */

const STATUS = 'wifi.status'
const ROUTER_LIGHT = 'wifi.router_light'
const RESTARTED = 'wifi.router_restarted'
const RESTORED = 'wifi.restored'
const ROUTER_MODEL = 'wifi.router_model'
const MISMATCH = 'wifi.info_mismatch'
const AREA_OUTAGE = 'wifi.area_outage'
const NIGHTS = 'reservation.nights'

const noInternet: Condition = isOneOf(STATUS, ['no_internet', 'drops', 'slow'])
const stillDown: Condition = is(RESTORED, false)
/**
 * When restarting the router is worth a try: the network is there but nothing loads, or an earlier step did
 * not help (the guest's own "still not working" sets wifi.restored to false). Not for a refused password.
 */
const restartWorthATry: Condition = anyOf(noInternet, allOf(stillDown, not(is(STATUS, 'cannot_join'))))
const notAnAreaOutage: Condition = not(is(AREA_OUTAGE, true))
/** HOW_WE_WORK #8: "more urgent for guests who work from the flat and stay three nights or more". */
const dependsOnWifi: Condition = allOf(is(WORKS_FROM_FLAT, true), atLeast(NIGHTS, 3))

const routerEquipment = ['equipment.router.brand', 'equipment.router.model', 'router.location', 'wifi.ssid', 'wifi.instructions']

export const wifiPlaybook: Playbook = {
  id: 'wifi',
  version: 1,
  category: 'wifi',
  title: { en: 'Wifi not working', de: 'WLAN funktioniert nicht' },
  description:
    'The wifi or the internet does not work: the guest cannot join the network, the network is there but there is no internet, it is very slow or keeps dropping. Also when the router or network name the guest sees differs from what they were told.',
  examples: [
    'The internet has been down since 08:30 and I have a client call at 11:00.',
    'There is no Vodafone Station but a FRITZ!Box, I restarted it anyway and the internet light stays off.',
    'Das WLAN funktioniert nicht.',
    'I cannot connect to the wifi, the password does not work.',
    'Das Internet ist extrem langsam.',
    'The wifi keeps dropping every few minutes.',
    'My phone shows a network I cannot join.',
    'El wifi no funciona.',
    'Le wifi ne marche pas.',
    'Il wifi non funziona.',
  ],
  safety: { emergency: false, alwaysHuman: false },

  facts: [
    {
      key: STATUS,
      type: 'enum',
      options: ['cannot_join', 'no_internet', 'slow', 'drops'],
      description:
        'What is wrong. cannot_join: the device cannot connect to the wifi network or the password is refused. no_internet: connected (or the router is on) but nothing loads. slow: works but very slowly. drops: keeps disconnecting.',
      source: 'guest',
      askGuest: {
        en: 'Can your device connect to the wifi at all, or is it connected but nothing loads?',
        de: 'Verbindet sich dein Gerät überhaupt mit dem WLAN, oder ist es verbunden, aber nichts lädt?',
      },
      summary: { en: 'Wifi: {{value}}', de: 'WLAN: {{value}}' },
      optionLabels: {
        cannot_join: { en: 'Cannot connect to the network', de: 'Keine Verbindung zum Netzwerk' },
        no_internet: { en: 'Connected, but no internet', de: 'Verbunden, aber kein Internet' },
        slow: { en: 'Very slow', de: 'Sehr langsam' },
        drops: { en: 'Keeps dropping', de: 'Bricht immer wieder ab' },
      },
      requiredFor: ['self_help', 'plan'],
    },
    {
      key: ROUTER_LIGHT,
      type: 'enum',
      options: ['internet_light_off', 'internet_light_red', 'all_normal', 'no_lights'],
      description:
        'What the lights on the router show. internet_light_off: the light for internet, DSL, fiber or "Online" stays off. internet_light_red: it is red or blinking. all_normal: the lights look normal (white or green). no_lights: the router shows no light at all.',
      source: 'media',
      askGuest: { en: 'What do the lights on the router show?', de: 'Was zeigen die Lämpchen am Router?' },
      summary: { en: 'Router lights: {{value}}', de: 'Lämpchen am Router: {{value}}' },
      optionLabels: {
        internet_light_off: { en: 'internet light off', de: 'Internet-Lämpchen aus' },
        internet_light_red: { en: 'internet light red or blinking', de: 'Internet-Lämpchen rot oder blinkend' },
        all_normal: { en: 'lights look normal', de: 'Lämpchen sehen normal aus' },
        no_lights: { en: 'no light at all', de: 'gar kein Lämpchen' },
      },
      requiredFor: [],
    },
    {
      key: RESTARTED,
      type: 'boolean',
      description: 'true if the guest already restarted the router (unplugged it and plugged it in again) during this problem. Leave unset otherwise.',
      source: 'guest',
      summary: { en: 'Router already restarted: {{value}}', de: 'Router schon neu gestartet: {{value}}' },
      requiredFor: [],
    },
    {
      key: RESTORED,
      type: 'boolean',
      description:
        'true if the internet works properly again ("it is back"). false if it still does not after what was tried, or the guest explicitly says so. An opening message can report recovery. Do not infer a failed attempt from an initial outage.',
      source: 'guest',
      askGuest: { en: 'Is the internet working now?', de: 'Funktioniert das Internet jetzt?' },
      summary: { en: 'Internet works again: {{value}}', de: 'Internet funktioniert wieder: {{value}}' },
      requiredFor: ['plan'],
    },
    {
      key: 'wifi.recovery_only',
      type: 'boolean',
      description:
        'For the latest guest message: true only if they personally confirm the connection is working again and the whole message is a resolution report. Thanks and saying no more help is needed are compatible. False if they mention any remaining fault, new problem, request or question alongside recovery. Leave unset for other messages.',
      source: 'guest',
      requiredFor: [],
    },
    {
      key: ROUTER_MODEL,
      type: 'text',
      description: 'Model of the router installed in the apartment, from the unit data (never from an older article or an automatic reply).',
      source: 'unit_attribute',
      attributeKey: 'equipment.router.model',
      summary: { en: 'Router: {{value}}', de: 'Router: {{value}}' },
      requiredFor: [],
    },
    {
      key: MISMATCH,
      type: 'boolean',
      description:
        'true if the guest says the router, the network name or the instructions they were given do not match what is in the apartment (for example "there is no Vodafone Station but a FRITZ!Box", or a different network name). Leave unset otherwise.',
      source: 'guest',
      summary: { en: 'Our information did not match the apartment: {{value}}', de: 'Unsere Angaben passten nicht zur Wohnung: {{value}}' },
      requiredFor: [],
    },
    {
      key: AREA_OUTAGE,
      type: 'boolean',
      description:
        "true if the internet provider's status page, the provider or the back office reports an outage in the area of the building. false if they report none. Leave unset otherwise. Never set from a guest's guess.",
      source: 'contractor',
      summary: { en: 'Outage in the area: {{value}}', de: 'Störung in der Gegend: {{value}}' },
      requiredFor: [],
    },
    worksFromFlatFact,
    {
      key: NIGHTS,
      type: 'number',
      description: 'Number of nights of the reservation, from the booking.',
      source: 'reservation',
      summary: { en: 'Nights booked: {{value}}', de: 'Gebuchte Nächte: {{value}}' },
      requiredFor: [],
    },
    expectedFixFact,
  ],

  selfHelp: [
    {
      id: WIFI_FIRST_STEP, when: allOf(not(is(RESTORED, true)), not(is(RESTARTED, true)), notAnAreaOutage),
      instruction: {
        de: 'Schalte das WLAN auf deinem Gerät einmal aus und wieder ein und öffne eine Webseite. Wenn du Hilfe möchtest, kannst du die Leuchten vorne am Router fotografieren oder im Videochat zeigen.',
        en: 'Turn Wi-Fi off and back on on your device, then open a web page. If you would like help, you can photograph the lights on the front of the router or show them in the video chat.',
      },
      requiresAttributes: [], successCheck: { de: 'Die Webseite lädt.', en: 'The page loads.' },
      resolves: { fact: RESTORED, value: true }, maxAttempts: 1, liveCoachable: true,
    },
    {
      id: 'join_network',
      // Comes with the resent credentials (system action resend_wifi_credentials). Network name only, never the password.
      // Also when our information did not match: S09's phone showed the old network "Kanalblick-12", the flat's is
      // the one in the unit data.
      when: anyOf(is(STATUS, 'cannot_join'), is(MISMATCH, true)),
      instruction: {
        en: 'Please choose the network "{{unit.wifi.ssid}}" in your wifi settings and enter the password from my separate message exactly as written (upper and lower case matter). If your device remembers an older network of this apartment, please tap "forget" first.',
        de: 'Wähl bitte in deinen WLAN-Einstellungen das Netzwerk „{{unit.wifi.ssid}}“ und gib das Passwort aus meiner separaten Nachricht genau so ein (Groß- und Kleinschreibung zählt). Wenn dein Gerät ein älteres Netzwerk dieser Wohnung gespeichert hat, tipp dort bitte zuerst auf „Ignorieren“.',
      },
      requiresAttributes: ['wifi.ssid'],
      successCheck: { en: 'The device shows it is connected and a web page loads.', de: 'Das Gerät zeigt eine Verbindung und eine Webseite lädt.' },
      resolves: { fact: RESTORED, value: true },
      maxAttempts: 1,
      liveCoachable: false,
    },
    {
      id: 'restart_named_router',
      // The router is named from the unit data only (S09: a stale article said "Vodafone Station").
      when: allOf(restartWorthATry, not(is(RESTARTED, true)), notAnAreaOutage, known(ROUTER_MODEL)),
      instruction: {
        en: 'The router of this apartment is a {{unit.equipment.router.brand}} {{unit.equipment.router.model}}, here: {{unit.router.location}}. Please pull its power plug, wait 30 seconds and plug it back in. It takes about five minutes until the lights are steady again.',
        de: 'Der Router dieser Wohnung ist ein {{unit.equipment.router.brand}} {{unit.equipment.router.model}}, hier: {{unit.router.location}}. Zieh bitte den Netzstecker, warte 30 Sekunden und steck ihn wieder ein. Es dauert etwa fünf Minuten, bis die Lämpchen wieder ruhig leuchten.',
      },
      requiresAttributes: ['equipment.router.brand', 'equipment.router.model', 'router.location'],
      successCheck: { en: 'The internet light is on and a web page loads.', de: 'Das Internet-Lämpchen leuchtet und eine Webseite lädt.' },
      resolves: { fact: RESTORED, value: true },
      maxAttempts: 1,
      liveCoachable: true,
    },
    {
      id: 'restart_router',
      when: allOf(restartWorthATry, not(is(RESTARTED, true)), notAnAreaOutage, unknown(ROUTER_MODEL)),
      instruction: {
        en: 'The router of this apartment is here: {{unit.router.location}}. Please pull its power plug, wait 30 seconds and plug it back in. It takes about five minutes until the lights are steady again.',
        de: 'Der Router dieser Wohnung ist hier: {{unit.router.location}}. Zieh bitte den Netzstecker, warte 30 Sekunden und steck ihn wieder ein. Es dauert etwa fünf Minuten, bis die Lämpchen wieder ruhig leuchten.',
      },
      requiresAttributes: ['router.location'],
      successCheck: { en: 'The internet light is on and a web page loads.', de: 'Das Internet-Lämpchen leuchtet und eine Webseite lädt.' },
      resolves: { fact: RESTORED, value: true },
      maxAttempts: 1,
      liveCoachable: true,
    },
  ],

  evidence: [
    {
      id: 'router_lights',
      description: { en: 'Front of the router with its lights', de: 'Vorderseite des Routers mit den Lämpchen' },
      kind: 'still',
      required: false,
      hint: { en: 'So that the lights and the brand can be seen.', de: 'So, dass Lämpchen und Marke zu erkennen sind.' },
    },
  ],

  work: [
    {
      id: 'repair_wifi',
      when: allOf(stillDown, notAnAreaOutage, not(dependsOnWifi)),
      team: 'maintenance',
      skill: 'network',
      scopeLevel: 'unit',
      title: {
        en: 'Wifi or internet does not work after resending the credentials and a router restart: check router and line, call the provider (router: see equipment)',
        de: 'WLAN bzw. Internet geht nach erneutem Senden der Zugangsdaten und Router-Neustart nicht: Router und Leitung prüfen, Provider anrufen (Router: siehe Ausstattung)',
      },
      guestLabel: { en: 'We have the internet connection repaired', de: 'Wir lassen die Internetverbindung reparieren' },
      priority: 'normal',
      due: { kind: 'within_hours', hours: 24 },
      needsAccess: true,
      actFirst: false,
      equipment: routerEquipment,
      blockOnMissingEquipment: false,
      evidence: ['router_lights'],
    },
    {
      id: 'repair_wifi_urgent',
      when: allOf(stillDown, notAnAreaOutage, dependsOnWifi),
      team: 'maintenance',
      skill: 'network',
      scopeLevel: 'unit',
      title: {
        en: 'URGENT for the guest: works from the apartment for three nights or more and the internet is down: check router and line today, call the provider',
        de: 'DRINGEND für den Gast: arbeitet drei Nächte oder länger von der Wohnung aus und das Internet ist ausgefallen: Router und Leitung heute prüfen, Provider anrufen',
      },
      guestLabel: { en: 'We have the internet connection repaired as a priority', de: 'Wir lassen die Internetverbindung vorrangig reparieren' },
      priority: 'high',
      due: { kind: 'asap' },
      needsAccess: true,
      actFirst: false,
      equipment: routerEquipment,
      blockOnMissingEquipment: false,
      evidence: ['router_lights'],
    },
    {
      id: 'share_neighbour_wifi',
      // HOW_WE_WORK #8, step 3. The other flat's password is a secret: it goes out through the secure channel only.
      // Not during an outage in the area: the neighbouring flats hang on the same line (S09: fiber outage in 12047).
      when: allOf(stillDown, is(WORKS_FROM_FLAT, true), notAnAreaOutage),
      team: 'guest_comms',
      skill: 'wifi',
      scopeLevel: 'reservation',
      title: {
        en: 'Guest works from the apartment and has no internet: check whether the wifi of a neighbouring flat of ours reaches it and can be shared; send its credentials through the secure channel only',
        de: 'Gast arbeitet von der Wohnung aus und hat kein Internet: prüfen, ob das WLAN einer unserer Nachbarwohnungen reicht und geteilt werden kann; Zugangsdaten nur über den sicheren Kanal senden',
      },
      guestLabel: { en: 'We check whether we can give you access to another wifi nearby', de: 'Wir prüfen, ob wir dir Zugang zu einem anderen WLAN in der Nähe geben können' },
      priority: 'high',
      due: { kind: 'asap' },
      needsAccess: false,
      actFirst: false,
      equipment: ['wifi.ssid'],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      id: 'follow_area_outage',
      when: allOf(is(AREA_OUTAGE, true), stillDown),
      team: 'guest_comms',
      skill: 'provider_outage',
      scopeLevel: 'building',
      title: {
        en: 'Provider reports an outage in the area: no technician; tell every affected guest the expected time from the status page and check again after it',
        de: 'Provider meldet eine Störung in der Gegend: kein Techniker; allen betroffenen Gästen die erwartete Zeit von der Statusseite nennen und danach erneut prüfen',
      },
      guestLabel: { en: 'We follow the provider’s repair and tell you when it should work again', de: 'Wir verfolgen die Reparatur des Anbieters und sagen dir, wann es wieder gehen soll' },
      priority: 'normal',
      due: { kind: 'asap' },
      needsAccess: false,
      actFirst: false,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      id: 'correct_wifi_knowledge',
      // S09: the knowledge entry "Kanalblick 1.2 internet" still describes the old router and network.
      when: is(MISMATCH, true),
      team: 'guest_comms',
      skill: 'knowledge',
      scopeLevel: 'unit',
      title: {
        en: 'A guest found that our wifi information does not match the apartment: compare the knowledge entries with the unit data (router, network name), retire the outdated entry',
        de: 'Ein Gast hat festgestellt, dass unsere WLAN-Angaben nicht zur Wohnung passen: Wissenseinträge mit den Wohnungsdaten (Router, Netzwerkname) abgleichen, den veralteten Eintrag zurückziehen',
      },
      guestLabel: { en: 'We correct our wifi information for the apartment', de: 'Wir korrigieren unsere WLAN-Angaben zur Wohnung' },
      priority: 'low',
      due: { kind: 'within_hours', hours: 24 },
      needsAccess: false,
      actFirst: false,
      equipment: ['equipment.router.brand', 'equipment.router.model', 'equipment.router.note', 'wifi.ssid', 'wifi.instructions'],
      blockOnMissingEquipment: false,
      evidence: [],
    },
  ],

  compensation: [
    {
      id: 'comp_wifi_working_guest',
      // HOW_WE_WORK #8, step 5 offers it. Assumption to confirm with the mentors: 20 % per affected night for a guest who works from the flat.
      when: allOf(isOneOf(STATUS, ['no_internet', 'cannot_join', 'drops']), is(WORKS_FROM_FLAT, true), atLeast(NIGHTS_AFFECTED, 1)),
      kind: 'refund',
      basis: { type: 'percent_of_nightly_rate', percent: 20, nightsFact: NIGHTS_AFFECTED },
      offer: 'on_request',
    },
    {
      id: 'comp_wifi_outage',
      // Assumption: 10 % per affected night otherwise, only if the guest asks.
      when: allOf(isOneOf(STATUS, ['no_internet', 'cannot_join', 'drops']), not(is(WORKS_FROM_FLAT, true))),
      kind: 'refund',
      basis: { type: 'percent_of_nightly_rate', percent: 10, nightsFact: NIGHTS_AFFECTED },
      offer: 'on_request',
    },
  ],

  systemActions: [
    {
      id: 'resend_wifi_credentials',
      when: isOneOf(STATUS, ['cannot_join', 'no_internet', 'drops', 'slow']),
      action: 'share_wifi_credentials',
      confirmation: {
        en: 'I have sent you the wifi name and password again in a separate message.',
        de: 'Ich habe dir WLAN-Name und Passwort noch einmal in einer separaten Nachricht geschickt.',
      },
    },
  ],

  media: { purpose: 'device_error', request: 'when_unclear', offerLiveSessionWhenUnclear: true },

  guestMessaging: {
    neverSay: [
      ...neverSayAnywhere,
      'a router brand, model or network name taken from a knowledge article instead of the unit data',
      'that the internet will work again by a time the provider or the technician has not stated',
      'instructions to reset the router to factory settings or press its reset button',
    ],
    tone: 'quick and practical; a guest with a call coming up needs to know what to try now and what we do meanwhile',
  },

  handoverWhen: [],

  // An outage in the area hits several of our flats in the same building.
  incident: { mergeScope: 'building', minReports: 2, withinHours: 6 },
}
