import type { CaseId, GuestCaseView, GuestHomeView, GuestMessage, GuestStep, MediaId, MessageId, PlanId } from '@core/contracts'
import { at, eur, id } from './helpers'

/*
 * Guest fixtures, written from Arbio's situations (data/arbio-pack/SITUATIONS.md). Names are the invented
 * names of the pack. No codes, phone numbers, contractor names or internal team names appear in guest views.
 */

const HEAT = id<CaseId>('cas-heat-31')
const WASH = id<CaseId>('cas-wash-41')
const CLEAN = id<CaseId>('cas-clean-41')
const NET = id<CaseId>('cas-net-12')
const COLD = id<CaseId>('cas-cold-11')
const COT = id<CaseId>('cas-cot-31')

function msg(key: string, from: GuestMessage['from'], time: string, text: string, extra: Partial<GuestMessage> = {}): GuestMessage {
  return { id: id<MessageId>(`msg-${key}`), from, text, at: time as GuestMessage['at'], mediaIds: [], ...extra }
}

const media = (value: string) => id<MediaId>(value)

// ---- S01 · heating, Lindenhof Loft 31 ------------------------------------------------------------------

const heatHistory: GuestMessage[] = [
  msg('h1', 'guest', at(28, 7, 48), 'Guten Morgen, die Heizung ist aus und der Kessel zeigt F.28. Es sind nur 15 Grad in der Wohnung.', { historical: true, mediaIds: [media('med-boiler-f28')] }),
  msg('h2', 'assistant', at(28, 7, 49), 'Bitte halte die Reset-Taste am Kessel 5 Sekunden gedrückt und warte zwei Minuten.', { historical: true }),
  msg('h3', 'team', at(28, 9, 4), 'Hallo Anna, wir organisieren einen Techniker. Im Flurschrank steht ein Heizlüfter, den kannst du gern nutzen. Viele Grüße, Lena', { historical: true }),
  msg('h4', 'guest', at(28, 9, 12), 'Danke, aber ein Heizlüfter reicht nicht für das Schlafzimmer unter dem Dach. Unser Sohn ist zwei.', { historical: true }),
]

const heatOpening: GuestMessage[] = [
  ...heatHistory,
  msg('n1', 'guest', at(28, 10, 20), 'Gibt es etwas Neues? Es wird kälter. Der Heizlüfter wärmt nur das Wohnzimmer.'),
  msg('n2', 'assistant', at(28, 10, 20), 'Hallo Anna, ich bin der Arbio-Assistent und kümmere mich jetzt darum. Ich habe alles von heute Morgen gelesen, du musst nichts wiederholen.'),
]

const heatQuestion: GuestMessage[] = [
  ...heatOpening,
  msg('n3', 'assistant', at(28, 10, 21), 'Eine kurze Frage, damit der Techniker gleich das Richtige mitbringt: Zeigt die Druckanzeige am Kessel zwischen 1 und 2 bar?'),
]

const heatSelfHelp: GuestMessage[] = [
  ...heatQuestion,
  msg('n4', 'guest', at(28, 10, 22), 'Ja, zwischen 1 und 2'),
  msg('n5', 'assistant', at(28, 10, 23), 'Danke. Bitte prüf noch eines: Unter dem Kessel ist ein gelber Gashahn. Steht der Griff längs zur Leitung? Wenn nicht, dreh ihn längs und drück danach einmal die Reset-Taste.'),
]

const heatWaiting: GuestMessage[] = [
  ...heatSelfHelp,
  msg('n6', 'guest', at(28, 10, 25), 'Der Griff stand schon richtig. Nach dem Reset kommt wieder F.28.'),
  msg('n7', 'assistant', at(28, 10, 26), 'Danke fürs Ausprobieren. Ich kläre jetzt mit unserem Team vor Ort, wann ein Techniker kommen kann. Spätestens um 10:40 hast du hier eine Antwort von mir.'),
]

const heatPlan: GuestMessage[] = [
  ...heatWaiting,
  msg('n8', 'assistant', at(28, 10, 38), 'Gute Nachricht: Ein Heizungstechniker kann heute noch kommen. Bitte schau einmal drüber, ob ich alles richtig verstanden habe.'),
]

const heatScheduled: GuestMessage[] = [
  ...heatPlan,
  msg('n9', 'guest', at(28, 10, 41), 'Stimmt so. Wir sind zu Hause.'),
  msg('n10', 'assistant', at(28, 10, 41), 'Danke! Der Auftrag ist raus. Ein zweiter Heizlüfter ist auf dem Weg zu euch.'),
  msg('n11', 'assistant', at(28, 11, 44), 'Der Termin steht jetzt genauer fest: Der Techniker kommt heute zwischen 16:00 und 17:00.'),
]

const heatOnTheWay: GuestMessage[] = [
  ...heatScheduled,
  msg('n12', 'assistant', at(28, 15, 58), 'Der Techniker ist losgefahren und gegen 16:10 bei euch. Er klingelt unten an der Haustür.'),
]

const heatDone: GuestMessage[] = [
  ...heatOnTheWay,
  msg('n13', 'assistant', at(28, 17, 4), 'Der Techniker meldet: Die Zündelektrode war defekt und ist getauscht, der Kessel läuft wieder. Ist es bei euch wieder warm?'),
]

const heatResolved: GuestMessage[] = [
  ...heatDone,
  msg('n14', 'guest', at(28, 17, 18), 'Ja, alles warm und das Wasser auch. Danke!'),
  msg('n15', 'assistant', at(28, 17, 18), 'Wunderbar, das freut mich. Falls noch etwas ist, schreib einfach hier. Ich bin rund um die Uhr da.'),
]

const reported: GuestStep = { id: 'reported', label: 'Gemeldet', state: 'done', detail: 'Heizung und Warmwasser aus, Kessel zeigt F.28' }
const understood: GuestStep = { id: 'understood', label: 'Verstanden', state: 'done', detail: 'Reset und Gashahn helfen nicht' }
const solvedUpcoming: GuestStep = { id: 'solved', label: 'Wieder warm?', state: 'upcoming', detail: 'Danach frage ich dich kurz' }

const heatBase = {
  caseId: HEAT,
  language: 'de',
  handledBy: 'assistant' as const,
  canRequestHuman: true,
  canStartLiveSession: false,
  resolved: false,
}

export const guestFirstMessage: GuestCaseView = {
  ...heatBase,
  headline: 'Ich schaue mir das gerade an',
  steps: [
    reported,
    { id: 'understood', label: 'Verstanden', state: 'current', detail: 'In weniger als einer Minute weiß ich, was als Nächstes passiert' },
    { id: 'work', label: 'Techniker kommt', state: 'upcoming' },
    solvedUpcoming,
  ],
  messages: heatOpening,
  updatedAt: at(28, 10, 20),
}

export const guestQuestion: GuestCaseView = {
  ...heatBase,
  headline: 'Eine kurze Frage an dich',
  steps: [
    reported,
    { id: 'understood', label: 'Verstanden', state: 'current', detail: 'Danach organisiere ich sofort den Techniker' },
    { id: 'work', label: 'Techniker kommt', state: 'upcoming' },
    solvedUpcoming,
  ],
  messages: heatQuestion,
  pendingAsk: {
    kind: 'answer',
    factKey: 'heating.pressure_ok',
    question: 'Zeigt die Druckanzeige am Kessel zwischen 1 und 2 bar?',
    options: [
      { id: 'in_range', label: 'Ja, zwischen 1 und 2' },
      { id: 'low', label: 'Unter 1' },
      { id: 'unknown', label: 'Weiß ich nicht' },
    ],
  },
  updatedAt: at(28, 10, 21),
}

export const guestSelfHelp: GuestCaseView = {
  ...heatBase,
  headline: 'Probier bitte einen Handgriff',
  steps: [
    reported,
    { id: 'understood', label: 'Verstanden', state: 'current', detail: 'Ein Handgriff am Gashahn, dann weiß ich mehr' },
    { id: 'work', label: 'Techniker kommt', state: 'upcoming' },
    solvedUpcoming,
  ],
  messages: heatSelfHelp,
  pendingAsk: { kind: 'self_help_result', stepId: 'gas_valve_check', question: 'Läuft der Kessel jetzt wieder, ohne F.28?' },
  updatedAt: at(28, 10, 23),
}

export const guestWaitingTeam: GuestCaseView = {
  ...heatBase,
  headline: 'Wir klären das gerade mit dem Team',
  steps: [
    reported,
    understood,
    { id: 'work', label: 'Techniker organisieren', state: 'current', detail: 'Antwort bis spätestens 10:40' },
    solvedUpcoming,
  ],
  messages: heatWaiting,
  updatedAt: at(28, 10, 26),
}

const HEAT_PLAN = id<PlanId>('pln-heat-31-v1')

export const guestPlan: GuestCaseView = {
  ...heatBase,
  headline: 'Passt der Plan so?',
  steps: [
    reported,
    { id: 'understood', label: 'Verstanden', state: 'current', detail: 'Bitte kurz bestätigen, dann geht der Auftrag raus' },
    { id: 'work', label: 'Techniker kommt', state: 'upcoming', window: { from: at(28, 14), to: at(28, 17) } },
    solvedUpcoming,
  ],
  plan: {
    planId: HEAT_PLAN,
    version: 1,
    status: 'awaiting_confirmation',
    understanding: [
      'Der Gaskessel zeigt F.28: keine Heizung, kein Warmwasser.',
      'Reset und Gashahn haben nicht geholfen.',
      'Ihr seid zu dritt mit einem Zweijährigen, in der Wohnung sind 15 °C.',
    ],
    steps: [
      { label: 'Ein Heizungstechniker kommt heute Nachmittag', window: { from: at(28, 14), to: at(28, 17) } },
      { label: 'Bis dahin bringen wir einen zweiten Heizlüfter', window: { from: at(28, 11, 30), to: at(28, 12, 30) } },
      { label: 'Danach frage ich dich, ob es wieder warm ist' },
    ],
    asks: [
      {
        id: 'presence',
        kind: 'presence_window',
        question: 'Ist heute zwischen 14:00 und 17:00 jemand von euch da?',
        options: [
          { id: 'present', label: 'Ja, wir sind da' },
          { id: 'away', label: 'Nein' },
        ],
      },
    ],
    findings: [{ mediaId: media('med-boiler-f28'), index: 0, label: 'Fehlercode F.28 am Display', box: { x: 0.385, y: 0.565, w: 0.23, h: 0.155 } }],
  },
  messages: heatPlan,
  pendingAsk: { kind: 'plan', planId: HEAT_PLAN, version: 1 },
  updatedAt: at(28, 10, 38),
}

const heaterDone: GuestStep = { id: 'heater', label: 'Zweiter Heizlüfter', state: 'done', detail: 'Um 12:05 gebracht' }
const planDone: GuestStep = { id: 'understood', label: 'Verstanden', state: 'done', detail: 'Plan um 10:41 bestätigt' }

export const guestScheduled: GuestCaseView = {
  ...heatBase,
  headline: 'Der Techniker kommt heute zwischen 16:00 und 17:00',
  steps: [
    reported,
    planDone,
    heaterDone,
    { id: 'work', label: 'Techniker kommt', state: 'changed', detail: 'Jetzt genauer: 16:00 bis 17:00 statt 14:00 bis 17:00', window: { from: at(28, 16), to: at(28, 17) } },
    solvedUpcoming,
  ],
  plan: { ...guestPlan.plan!, status: 'confirmed' },
  messages: heatScheduled,
  updatedAt: at(28, 12, 5),
}

export const guestOnTheWay: GuestCaseView = {
  ...heatBase,
  headline: 'Der Techniker ist unterwegs',
  steps: [
    reported,
    planDone,
    heaterDone,
    { id: 'work', label: 'Techniker unterwegs', state: 'current', detail: 'Ankunft gegen 16:10', window: { from: at(28, 16, 10), to: at(28, 16, 10) } },
    solvedUpcoming,
  ],
  plan: { ...guestPlan.plan!, status: 'confirmed' },
  messages: heatOnTheWay,
  updatedAt: at(28, 15, 58),
}

export const guestWorkDone: GuestCaseView = {
  ...heatBase,
  headline: 'Der Techniker ist fertig',
  steps: [
    reported,
    planDone,
    heaterDone,
    { id: 'work', label: 'Reparatur', state: 'done', detail: 'Zündelektrode getauscht, um 17:02 fertig' },
    { id: 'solved', label: 'Wieder warm?', state: 'current', detail: 'Sag mir bitte kurz, ob alles läuft' },
  ],
  messages: heatDone,
  pendingAsk: { kind: 'resolution', question: 'Läuft die Heizung wieder und kommt warmes Wasser?' },
  updatedAt: at(28, 17, 4),
}

export const guestResolved: GuestCaseView = {
  ...heatBase,
  headline: 'Erledigt: Heizung und Warmwasser laufen wieder',
  steps: [
    reported,
    planDone,
    heaterDone,
    { id: 'work', label: 'Reparatur', state: 'done', detail: 'Zündelektrode getauscht, um 17:02 fertig' },
    { id: 'solved', label: 'Wieder warm', state: 'done', detail: 'Von dir um 17:18 bestätigt' },
  ],
  messages: heatResolved,
  resolved: true,
  updatedAt: at(28, 17, 18),
}

export const guestHandedOver: GuestCaseView = {
  ...heatBase,
  handledBy: 'team',
  teamState: 'with_person',
  canRequestHuman: false,
  headline: 'Eine Kollegin aus unserem Team übernimmt',
  steps: [
    reported,
    planDone,
    { id: 'stay', label: 'Lösung für heute Nacht', state: 'current', detail: 'Sie meldet sich bis spätestens 13:50 hier' },
    { id: 'work', label: 'Techniker kommt', state: 'upcoming', window: { from: at(28, 16), to: at(28, 17) } },
    solvedUpcoming,
  ],
  messages: [
    ...heatScheduled,
    msg('t1', 'guest', at(28, 13, 30), 'Unser Sohn hat jetzt Schnupfen. Könnt ihr uns ein Hotel für heute Nacht buchen? Sonst zahlen wir es später.'),
    msg('t2', 'assistant', at(28, 13, 31), 'Das verstehe ich gut. Über eine andere Unterkunft entscheidet bei uns ein Mensch. Ich habe deine Nachricht mit allem, was wir wissen, an unser Team gegeben. Du musst nichts wiederholen.'),
    msg('t3', 'team', at(28, 13, 36), 'Hallo Anna, hier ist Lena. Ich schaue gerade, was wir heute Nacht für euch tun können, und melde mich spätestens um 13:50.'),
  ],
  updatedAt: at(28, 13, 36),
}

/** Handed over, but nobody from the team has taken it yet: the card must not say that a person took over. */
export const guestHandedOverWaiting: GuestCaseView = {
  ...heatBase,
  handledBy: 'team',
  teamState: 'waiting',
  canRequestHuman: false,
  headline: 'Unser Team meldet sich bis spätestens 13:50',
  steps: [
    reported,
    planDone,
    { id: 'stay', label: 'Lösung für heute Nacht', state: 'current', detail: 'Antwort bis spätestens 13:50' },
    { id: 'work', label: 'Techniker kommt', state: 'upcoming', window: { from: at(28, 16), to: at(28, 17) } },
    solvedUpcoming,
  ],
  messages: [
    ...heatScheduled,
    msg('t1', 'guest', at(28, 13, 30), 'Unser Sohn hat jetzt Schnupfen. Könnt ihr uns ein Hotel für heute Nacht buchen? Sonst zahlen wir es später.'),
    msg('t2', 'assistant', at(28, 13, 31), 'Das verstehe ich gut. Über eine andere Unterkunft entscheidet bei uns ein Mensch. Ich habe deine Nachricht mit allem, was wir wissen, an unser Team gegeben. Du musst nichts wiederholen.'),
  ],
  updatedAt: at(28, 13, 31),
}

// ---- S02/S04 · night, Lindenhof Studio 11 (English guest) -----------------------------------------------

export const guestNight: GuestCaseView = {
  caseId: COLD,
  language: 'en',
  handledBy: 'assistant',
  headline: 'Our team is back at 07:00',
  steps: [
    { id: 'reported', label: 'Reported', state: 'done', detail: 'No heating and no hot water' },
    { id: 'understood', label: 'Understood', state: 'done', detail: 'The central heating of the whole front building is being repaired' },
    { id: 'night', label: 'Until the morning', state: 'current', detail: 'You will hear from us by 07:30 at the latest' },
    { id: 'work', label: 'Team checks the central heating', state: 'upcoming', window: { from: at(29, 7), to: at(29, 8) } },
    { id: 'solved', label: 'Warm again?', state: 'upcoming' },
  ],
  messages: [
    msg('d1', 'guest', at(29, 0, 40), 'I got in, thanks. But it is very cold in here and the shower has no hot water.'),
    msg('d2', 'assistant', at(29, 0, 41), 'Welcome, Daniel, and sorry for the cold start. The central heating of the whole front building is being repaired; there is a notice about it in the staircase. There is an electric heater in the hallway cupboard and extra blankets on the top shelf of the wardrobe.'),
    msg('d3', 'assistant', at(29, 0, 41), 'Our team on site starts at 07:00. I will write to you here by 07:30 at the latest with a plan for the day. If anything gets worse tonight, tap “Talk to a person” below: someone is on night duty.'),
  ],
  canRequestHuman: true,
  canStartLiveSession: false,
  resolved: false,
  updatedAt: at(29, 0, 41),
}

// ---- S05 · Kanalblick Loft 4.1: washing machine and cleanliness --------------------------------------------

export const guestMediaAsk: GuestCaseView = {
  caseId: WASH,
  language: 'de',
  handledBy: 'assistant',
  headline: 'Zeig mir bitte die Waschmaschine',
  steps: [
    { id: 'reported', label: 'Gemeldet', state: 'done', detail: 'Zettel „defekt“ an der Waschmaschine' },
    { id: 'understood', label: 'Verstanden', state: 'current', detail: 'Ein Foto vom Display hilft mir am meisten' },
    { id: 'work', label: 'Reparatur oder Ausweichlösung', state: 'upcoming' },
    { id: 'solved', label: 'Trikots sauber?', state: 'upcoming', detail: 'Euer Spiel ist morgen um 13:00' },
  ],
  messages: [
    msg('w1', 'guest', at(28, 15, 48), 'Und die Waschmaschine geht nicht, da klebt ein Zettel „defekt“ dran. Ihr habt doch gesagt, es gibt eine!'),
    msg('w2', 'assistant', at(28, 15, 49), 'Das tut mir leid, da hätten wir euch vorher Bescheid geben müssen. Ich finde heute noch eine Lösung für eure Trikots. Zeigst du mir kurz das Display der Maschine?'),
  ],
  pendingAsk: { kind: 'media', purpose: 'device_error', prompt: 'Ein Foto vom Display reicht. Mit einem kurzen Video siehst du gleich, was passiert, wenn du sie einschaltest.', maxVideoSeconds: 45 },
  canRequestHuman: true,
  canStartLiveSession: true,
  resolved: false,
  updatedAt: at(28, 15, 49),
}

export const guestLive: GuestCaseView = {
  ...guestMediaAsk,
  headline: 'Schauen wir es uns kurz live an?',
  steps: [
    { id: 'reported', label: 'Gemeldet', state: 'done', detail: 'Zettel „defekt“ an der Waschmaschine' },
    { id: 'understood', label: 'Verstanden', state: 'current', detail: 'Live geht es am schnellsten, etwa 3 Minuten' },
    { id: 'work', label: 'Reparatur oder Ausweichlösung', state: 'upcoming' },
    { id: 'solved', label: 'Trikots sauber?', state: 'upcoming', detail: 'Euer Spiel ist morgen um 13:00' },
  ],
  messages: [
    ...guestMediaAsk.messages,
    msg('w3', 'guest', at(28, 15, 52), '', { mediaIds: [media('med-washer')] }),
    msg('w4', 'assistant', at(28, 15, 53), 'Danke! Auf dem Foto sehe ich das Display nicht gut. Wollen wir es kurz zusammen live anschauen? Ich sage dir, wohin du die Kamera halten sollst.'),
  ],
  pendingAsk: {
    kind: 'live_session',
    prompt: 'Ich sage dir, wohin du die Kamera halten sollst. Das dauert etwa 3 Minuten.',
    openPoints: ['Welche Meldung zeigt das Display?', 'Geht die Tür zu und rastet sie ein?', 'Läuft Wasser ein, wenn du startest?'],
  },
  updatedAt: at(28, 15, 53),
}

const CLEAN_PLAN = id<PlanId>('pln-clean-41-v1')

export const guestCleanliness: GuestCaseView = {
  caseId: CLEAN,
  language: 'de',
  handledBy: 'assistant',
  headline: 'Habe ich alles richtig gesehen?',
  steps: [
    { id: 'reported', label: 'Gemeldet', state: 'done', detail: 'Wohnung bei Ankunft nicht fertig' },
    { id: 'understood', label: 'Verstanden', state: 'current', detail: 'Bitte kurz bestätigen, dann schicke ich die Reinigung' },
    { id: 'work', label: 'Reinigung kommt', state: 'upcoming', window: { from: at(28, 17), to: at(28, 18) } },
    { id: 'solved', label: 'Alles in Ordnung?', state: 'upcoming' },
  ],
  plan: {
    planId: CLEAN_PLAN,
    version: 1,
    status: 'awaiting_confirmation',
    understanding: [
      'In der Küche steht ein voller Müllbeutel.',
      'Die Betten im zweiten Zimmer und das Schlafsofa sind nicht bezogen.',
      'Es gibt nur 3 Handtücher für 5 Personen.',
    ],
    steps: [
      { label: 'Die Reinigung kommt heute und macht alles fertig', window: { from: at(28, 17), to: at(28, 18) } },
      { label: 'Sie bringt 10 frische Handtücher mit' },
      { label: 'Danach frage ich dich, ob alles passt' },
    ],
    asks: [
      {
        id: 'entry',
        kind: 'entry_consent',
        question: 'Darf die Reinigung hinein, wenn ihr gerade nicht da seid?',
        options: [
          { id: 'consent', label: 'Ja, darf sie' },
          { id: 'present_only', label: 'Nur wenn wir da sind' },
        ],
      },
    ],
    findings: [
      { mediaId: media('med-kitchen-trash'), index: 0, label: 'Voller Müllbeutel', room: 'Küche', box: { x: 0.49, y: 0.3, w: 0.24, h: 0.24 } },
      { mediaId: media('med-bed-unmade'), index: 0, label: 'Bett nicht bezogen', room: 'Zweites Zimmer', box: { x: 0.15, y: 0.4, w: 0.7, h: 0.36 } },
      { mediaId: media('med-towels'), index: 0, label: 'Nur 3 Handtücher', room: 'Bad', box: { x: 0.2, y: 0.26, w: 0.49, h: 0.24 } },
    ],
  },
  messages: [
    msg('c1', 'guest', at(28, 15, 30), 'Wir sind jetzt in der Wohnung: ein voller Müllbeutel in der Küche, die Betten im zweiten Zimmer sind nicht bezogen, nur 3 Handtücher für 5 Leute und das Schlafsofa ist auch nicht bezogen.'),
    msg('c2', 'assistant', at(28, 15, 31), 'Das ist nicht, wie ihr ankommen solltet, entschuldige bitte. Mach mir bitte drei kurze Fotos: Küche, Betten, Handtücher.'),
    msg('c3', 'guest', at(28, 15, 34), '', { mediaIds: [media('med-kitchen-trash'), media('med-bed-unmade'), media('med-towels')] }),
    msg('c4', 'assistant', at(28, 15, 36), 'Danke! Ich habe die Stellen auf deinen Fotos markiert. Bitte schau, ob ich alles richtig gesehen habe.'),
  ],
  pendingAsk: { kind: 'plan', planId: CLEAN_PLAN, version: 1 },
  canRequestHuman: true,
  canStartLiveSession: false,
  resolved: false,
  updatedAt: at(28, 15, 36),
}

// ---- S09 · internet, Kanalblick Work and Stay (English guest) ---------------------------------------------

const netHistory: GuestMessage[] = [
  msg('i1', 'guest', at(28, 8, 52), 'The internet has been down since about 08:30 and I have a client call at 11:00.', { historical: true }),
  msg('i2', 'assistant', at(28, 8, 53), 'Please restart the Vodafone Station by unplugging it for 30 seconds.', { historical: true }),
  msg('i3', 'guest', at(28, 9, 1), 'There is no Vodafone Station, it is a FRITZ!Box. I restarted it anyway, the internet light stays off.', { historical: true }),
  msg('i4', 'assistant', at(28, 10, 51), 'Thank you, Henrik. The provider confirms a fibre outage in your area, expected fix at 13:00. This is not something in the flat.'),
  msg('i5', 'guest', at(28, 13, 15), 'It is back.'),
  msg('i6', 'guest', at(29, 9, 0), 'Can I get something back for yesterday? I paid for an apartment with internet to work from.'),
]

const netSteps: GuestStep[] = [
  { id: 'reported', label: 'Reported', state: 'done', detail: 'Internet down since 08:30' },
  { id: 'fixed', label: 'Internet back', state: 'done', detail: 'Outage in the area, fixed by the provider at 13:15' },
]

export const guestCompensation: GuestCaseView = {
  caseId: NET,
  language: 'en',
  handledBy: 'assistant',
  headline: 'We have an offer for yesterday’s outage',
  steps: [
    ...netSteps,
    { id: 'refund', label: 'Your refund', state: 'current', detail: 'Accept it here, the money follows within 5 working days' },
    { id: 'done', label: 'Done', state: 'upcoming' },
  ],
  messages: [
    ...netHistory,
    msg('i7', 'assistant', at(29, 9, 1), 'You are right, the flat is meant for working. The internet was down for almost five hours yesterday, during your working day.'),
  ],
  pendingAsk: {
    kind: 'compensation',
    ruleId: 'comp.internet_outage_workday',
    amount: eur(30),
    prompt: 'For the outage on Saturday we would like to refund €30 to your payment method.',
  },
  canRequestHuman: true,
  canStartLiveSession: false,
  resolved: false,
  updatedAt: at(29, 9, 1),
}

export const guestVerification: GuestCaseView = {
  ...guestCompensation,
  headline: 'Almost done: please confirm your refund',
  steps: [
    ...netSteps,
    { id: 'refund', label: 'Your refund', state: 'current', detail: 'Confirm with the code, then we pay it out' },
    { id: 'done', label: 'Done', state: 'upcoming' },
  ],
  messages: [
    ...guestCompensation.messages,
    msg('i8', 'guest', at(29, 9, 3), 'Yes, that is fair. Thank you.'),
    msg('i9', 'assistant', at(29, 9, 3), 'Great. So that the money goes to the right person, please confirm once with a code.'),
  ],
  pendingAsk: { kind: 'verification', purpose: 'accept_compensation', prompt: 'So that the refund goes to the right person, we text a one-time code to the phone number on your booking.' },
  updatedAt: at(29, 9, 3),
}

// ---- home -------------------------------------------------------------------------------------------------

const cotResolved: GuestCaseView = {
  caseId: COT,
  language: 'de',
  handledBy: 'assistant',
  headline: 'Erledigt: Das Reisebett steht im Schlafzimmer',
  steps: [
    { id: 'reported', label: 'Gewünscht', state: 'done' },
    { id: 'work', label: 'Gebracht', state: 'done' },
  ],
  messages: [],
  canRequestHuman: true,
  canStartLiveSession: false,
  resolved: true,
  updatedAt: at(26, 18, 10),
}

export const guestHome: GuestHomeView = {
  unitLabel: 'Lindenhof Loft 31',
  buildingName: 'Lindenhof, Berlin',
  checkIn: at(26, 15),
  checkOut: at(1, 11, 0, 12),
  language: 'de',
  cases: [guestOnTheWay, cotResolved],
}

export const guestHomeNew: GuestHomeView = {
  unitLabel: 'Kanalblick Loft 4.1',
  buildingName: 'Kanalblick, Berlin',
  checkIn: at(28, 15),
  checkOut: at(30, 11),
  language: 'de',
  cases: [],
}
