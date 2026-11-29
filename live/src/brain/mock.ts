/**
 * Scripted brain: runs without any API key. A small engine plays "beats" (wait for a trigger, then emit
 * tool calls). Scenarios follow Arbio's own situations so the demo is recognisable:
 *   heating       S01 gas boiler shows F.28 (Arbio knowledge: the guest may reset once, never refill)
 *   cleaning      S05 flat not clean on arrival, walk through the rooms
 *   mould         S03 mould on the bathroom ceiling and behind the washing machine
 *   plumbing_leak dripping tap with a coached fix ("close it fully") and a watch clip
 * Any other category gets a generic walk through brief.wantedEvidence.
 * Only fact keys, step ids and evidence ids that exist in the brief are emitted.
 */
import type { Brain, BrainContext, BrainEvent, LiveBox, LiveGuidance, LiveSessionBrief } from '../types.ts'

type When = 'start' | 'answer' | 'camera' | 'look' | 'captured' | 'now'
interface Answer {
  id?: string
  text: string
}
interface St {
  ok: boolean
  answer: Answer | null
}
type ActResult = unknown[] | { calls: unknown[]; goto: string }
interface Beat {
  id?: string
  when: When
  looks?: number
  act: (st: St) => ActResult
}

/** Tool-call builders bound to one brief (drops anything the brief does not allow). */
function kit(brief: LiveSessionBrief) {
  const en = brief.language.startsWith('en')
  const L = (de: string, english: string) => (en ? english : de)
  const factOk = (k: string) => brief.wantedFacts.some((f) => f.key === k)
  const evOk = (id: string) => brief.wantedEvidence.some((e) => e.id === id)
  const stepOk = (id: string) => brief.selfHelp.some((s) => s.id === id)
  return {
    en,
    L,
    say: (de: string, english: string) => ({ tool: 'say', text: L(de, english) }),
    camera: (de: string, english: string) => ({ tool: 'request_camera', reason: L(de, english) }),
    guide: (instruction: LiveGuidance, target?: [string, string]) => ({ tool: 'guide', instruction, ...(target ? { target: L(...target) } : {}) }),
    hl: (box: LiveBox, de: string, english: string) => ({ tool: 'highlight', box, label: L(de, english), ttlMs: 6000 }),
    clear: () => ({ tool: 'clear_highlight' }),
    still: (evidenceId: string, de: string, english: string, room?: [string, string]) => ({
      tool: 'capture_still',
      label: L(de, english),
      ...(evOk(evidenceId) ? { evidenceId } : {}),
      ...(room ? { room: L(...room) } : {}),
    }),
    clipStart: (evidenceId: string, de: string, english: string) => ({ tool: 'start_clip', label: L(de, english), ...(evOk(evidenceId) ? { evidenceId } : {}) }),
    clipStop: () => ({ tool: 'stop_clip' }),
    fact: (key: string, value: unknown, confidence: number) => (factOk(key) ? [{ tool: 'report_fact', key, value, confidence }] : []),
    instruct: (stepId: string) => (stepOk(stepId) ? [{ tool: 'instruct_step', stepId }] : []),
    result: (stepId: string, worked: boolean | null, de: string, english: string) =>
      stepOk(stepId) ? [{ tool: 'report_step_result', stepId, worked, observation: L(de, english) }] : [],
    steps: (labels: [string, string][], current: number) => ({
      tool: 'show_steps',
      steps: labels.map((l, i) => ({ label: L(...l), state: i < current ? 'done' : i === current ? 'current' : 'upcoming' })),
    }),
    choices: (prompt: [string, string], options: [string, string, string][]) => ({
      tool: 'offer_choices',
      prompt: L(...prompt),
      choices: options.map(([id, de, english]) => ({ id, label: L(de, english) })),
    }),
    finish: (lines: [string, string][]) => ({ tool: 'finish', summary: lines.map((l) => L(...l)), reason: 'complete' }),
  }
}

const yes = (a: Answer | null) => !!a && (a.id ? a.id === 'yes' : /\b(ja|yes|genau|stimmt|riecht)\b/i.test(a.text) && !/\b(nein|no|nicht|not)\b/i.test(a.text))

// ---------------------------------------------------------------------------------------------
// S01 heating: boiler shows F.28
// ---------------------------------------------------------------------------------------------
function heating(b: LiveSessionBrief): Beat[] {
  if (b.knownFacts.some(f => f.key === 'heating.scope' && f.value === 'building')) return generic(b)
  const k = kit(b)
  const STEPS: [string, string][] = [['Display', 'Display'], ['Druck', 'Pressure'], ['Reset', 'Reset'], ['Typenschild', 'Type plate'], ['Fertig', 'Done']]
  return [
    {
      when: 'start',
      act: () => [
        k.steps(STEPS, 0),
        k.say('Hallo, ich bin der digitale Assistent deiner Unterkunft. Du hast geschrieben, dass die Therme F.28 zeigt. Das schauen wir uns kurz zusammen an.', 'Hi, I am the digital assistant of your apartment. You wrote that the boiler shows F.28. Let us take a quick look together.'),
        k.say('Magst du die Kamera einschalten und zur Therme gehen?', 'Could you turn on your camera and go to the boiler?'),
        k.camera('Damit ich das Display der Therme sehen kann.', 'So I can see the boiler display.'),
      ],
    },
    { when: 'camera', act: () => [k.say('Danke. Zeig mir bitte das Display, ganz nah.', 'Thanks. Please show me the display, up close.'), k.guide('closer', ['Display', 'Display'])] },
    {
      when: 'look',
      act: () => [
        k.hl({ x: 0.3, y: 0.3, w: 0.4, h: 0.22 }, 'Fehlercode', 'Error code'),
        k.say('Ich sehe F.28, das heißt: Die Therme zündet nicht. Halt bitte still, ich mache ein Foto vom Display.', 'I can see F.28, which means the boiler does not ignite. Please hold still, I am taking a photo of the display.'),
        k.guide('hold_still'),
        k.still('display_photo', 'Display mit F.28', 'Display showing F.28', ['Abstellraum', 'Utility room']),
        ...k.fact('error_code', 'F.28', 0.9),
      ],
    },
    {
      when: 'captured',
      act: () => [
        k.steps(STEPS, 1),
        k.say('Jetzt noch kurz das Manometer, die runde Anzeige mit dem Zeiger. Der Zeiger sollte zwischen 1 und 2 bar stehen.', 'Now the pressure gauge please, the round dial with the needle. It should point between 1 and 2 bar.'),
        k.guide('closer', ['Manometer', 'Pressure gauge']),
      ],
    },
    {
      when: 'look',
      act: () => [
        k.hl({ x: 0.38, y: 0.34, w: 0.24, h: 0.24 }, 'Druck', 'Pressure'),
        ...k.fact('pressure_bar', 1.4, 0.6),
        k.still('pressure_photo', 'Manometer', 'Pressure gauge'),
        k.say('Der Druck ist in Ordnung, etwa 1,4 bar. Daran liegt es also nicht. Bitte kein Wasser nachfüllen, das macht der Techniker.', 'The pressure is fine, about 1.4 bar, so that is not the cause. Please do not refill any water, the technician does that.'),
      ],
    },
    {
      when: 'captured',
      act: () => [
        k.steps(STEPS, 2),
        k.choices(['Hast du heute schon einmal die Reset-Taste gedrückt?', 'Have you pressed the reset button today already?'], [
          ['already', 'Ja, schon gemacht', 'Yes, already did'],
          ['not_yet', 'Nein, noch nicht', 'No, not yet'],
        ]),
        k.say('Hast du heute schon einmal die Reset-Taste gedrückt?', 'Have you pressed the reset button today already?'),
      ],
    },
    {
      when: 'answer',
      act: (st) => {
        const notYet = st.answer?.id ? st.answer.id === 'not_yet' : /noch nicht|not yet|nein|\bno\b/i.test(st.answer?.text ?? '')
        if (!notYet)
          return {
            calls: [
              ...k.fact('reset_done', true, 0.9),
              ...k.fact('fault_returns', true, 0.8),
              k.say('Danke. Dann versuchen wir es nicht noch einmal. Wenn F.28 nach einem Reset wiederkommt, muss ein Techniker ran.', 'Thanks. Then we will not try again. If F.28 comes back after a reset, a technician has to fix it.'),
            ],
            goto: 'plate',
          }
        return [
          ...k.instruct('reset_once'),
          k.say('Dann probieren wir es einmal. Drück die Reset-Taste mit dem Flammensymbol etwa drei Sekunden lang. Ich schaue zu und nehme das Display auf.', 'Then let us try once. Press the reset button with the flame symbol for about three seconds. I am watching and recording the display.'),
          k.guide('hold_still'),
          k.clipStart('restart_clip', 'Display nach dem Reset', 'Display after the reset'),
        ]
      },
    },
    { when: 'look', looks: 6, act: () => [k.clipStop()] },
    {
      when: 'captured',
      act: () => [
        ...k.result('reset_once', false, 'Nach dem Reset springt der Brenner kurz an, dann steht wieder F.28 im Display.', 'After the reset the burner starts briefly, then F.28 is back on the display.'),
        ...k.fact('reset_done', true, 0.95),
        ...k.fact('fault_returns', true, 0.8),
        k.say('F.28 ist wieder da. Damit ist klar: Das muss ein Techniker reparieren. Bitte nicht noch einmal resetten.', 'F.28 is back. So it is clear: a technician has to repair it. Please do not reset it again.'),
      ],
    },
    {
      id: 'plate',
      when: 'now',
      act: () => [
        k.steps(STEPS, 3),
        k.say('Als Letztes brauche ich das Typenschild, meistens unten an der Therme oder hinter der Klappe.', 'Last, I need the type plate, usually at the bottom of the boiler or behind the cover.'),
        k.guide('show_label'),
      ],
    },
    {
      when: 'look',
      act: () => [
        k.hl({ x: 0.22, y: 0.4, w: 0.56, h: 0.2 }, 'Typenschild', 'Type plate'),
        k.say('Gut lesbar, danke. Ich mache ein Foto.', 'Nicely readable, thanks. Taking a photo.'),
        k.guide('hold_still'),
        k.still('type_plate', 'Typenschild der Therme', 'Boiler type plate'),
      ],
    },
    {
      when: 'captured',
      act: () => [
        k.steps(STEPS, 5),
        k.clear(),
        k.say('Danke dir. Ich habe alles, was der Techniker braucht: Fehlercode, Druck und Typenschild. Gleich siehst du, wie es weitergeht.', 'Thank you. I have everything the technician needs: error code, pressure and type plate. You will see the next steps in a moment.'),
        k.finish([
          ['Die Therme zeigt F.28 (keine Zündung).', 'The boiler shows F.28 (no ignition).'],
          ['Der Wasserdruck liegt bei etwa 1,4 bar und ist in Ordnung.', 'Water pressure is about 1.4 bar and fine.'],
          ['F.28 kommt nach einem Reset zurück. Ein Techniker ist nötig.', 'F.28 returns after a reset. A technician is needed.'],
          ['Fotos von Display, Manometer und Typenschild sind gespeichert.', 'Photos of display, gauge and type plate are saved.'],
        ]),
      ],
    },
  ]
}

// ---------------------------------------------------------------------------------------------
// S05 cleaning: flat not ready on arrival
// ---------------------------------------------------------------------------------------------
function cleaning(b: LiveSessionBrief): Beat[] {
  const k = kit(b)
  const STEPS: [string, string][] = [['Küche', 'Kitchen'], ['Schlafzimmer', 'Bedroom'], ['Handtücher', 'Towels'], ['Waschmaschine', 'Washing machine'], ['Fertig', 'Done']]
  return [
    {
      when: 'start',
      act: () => [
        k.steps(STEPS, 0),
        k.say('Hallo, ich bin der digitale Assistent deiner Unterkunft. Tut mir leid, dass die Wohnung nicht fertig ist.', 'Hi, I am the digital assistant of your apartment. Sorry that the flat is not ready.'),
        k.say('Damit das Reinigungsteam genau weiß, was fehlt, gehen wir kurz zusammen durch. Schaltest du bitte die Kamera ein?', 'So the cleaning team knows exactly what is missing, let us walk through it together. Could you turn on your camera?'),
        k.camera('Damit ich sehe, was noch zu tun ist.', 'So I can see what still needs doing.'),
      ],
    },
    { when: 'camera', act: () => [k.say('Danke. Fangen wir in der Küche an. Zeig mir bitte den Müll.', 'Thanks. Let us start in the kitchen. Please show me the trash.'), k.guide('closer', ['Müllbeutel', 'Trash bag'])] },
    {
      when: 'look',
      act: () => [
        k.hl({ x: 0.3, y: 0.35, w: 0.4, h: 0.45 }, 'Voller Müll', 'Full trash'),
        k.say('Ich sehe den vollen Müllbeutel. Ein Foto für das Reinigungsteam.', 'I can see the full trash bag. A photo for the cleaning team.'),
        k.still('kitchen_trash', 'Voller Müllbeutel in der Küche', 'Full trash bag in the kitchen', ['Küche', 'Kitchen']),
        ...k.fact('trash_left', true, 0.9),
      ],
    },
    {
      when: 'captured',
      act: () => [k.steps(STEPS, 1), k.say('Jetzt bitte das zweite Schlafzimmer, einmal den ganzen Raum.', 'Now the second bedroom please, the whole room once.'), k.guide('show_whole_room')],
    },
    {
      when: 'look',
      act: () => [
        k.hl({ x: 0.1, y: 0.45, w: 0.8, h: 0.45 }, 'Nicht bezogen', 'Not made'),
        k.say('Zwei Betten sind nicht bezogen. Ich halte das fest.', 'Two beds are not made. I am recording that.'),
        k.still('bedroom_beds', 'Unbezogene Betten im zweiten Schlafzimmer', 'Unmade beds in the second bedroom', ['Schlafzimmer 2', 'Bedroom 2']),
        ...k.fact('beds_unmade', 2, 0.8),
      ],
    },
    {
      when: 'captured',
      act: () => [
        k.steps(STEPS, 2),
        k.choices(['Wie viele Handtücher habt ihr gefunden?', 'How many towels did you find?'], [
          ['three', 'Drei', 'Three'],
          ['more', 'Mehr als drei', 'More than three'],
        ]),
        k.say('Wie viele Handtücher habt ihr insgesamt gefunden?', 'How many towels did you find in total?'),
      ],
    },
    {
      when: 'answer',
      act: (st) => [
        ...k.fact('towels_count', st.answer?.id === 'more' ? 4 : 3, 0.8),
        k.say('Danke. Zeig sie mir bitte kurz.', 'Thanks. Please show them to me briefly.'),
        k.guide('closer', ['Handtücher', 'Towels']),
      ],
    },
    { when: 'look', act: () => [k.still('towels', 'Vorhandene Handtücher', 'Towels present', ['Bad', 'Bathroom'])] },
    {
      when: 'captured',
      act: () => [k.steps(STEPS, 3), k.say('Und zum Schluss die Waschmaschine im Bad, mit dem Zettel.', 'And finally the washing machine in the bathroom, with the note.'), k.guide('closer', ['Zettel an der Waschmaschine', 'Note on the washing machine'])],
    },
    {
      when: 'look',
      act: () => [
        k.hl({ x: 0.32, y: 0.3, w: 0.36, h: 0.25 }, 'defekt', 'out of order'),
        k.say('Ich sehe den Zettel mit „defekt“. Bitte die Maschine nicht benutzen.', 'I can see the note saying it is broken. Please do not use the machine.'),
        k.still('washing_machine', 'Waschmaschine mit Zettel „defekt“', 'Washing machine with "defekt" note', ['Bad', 'Bathroom']),
        ...k.fact('washing_machine_defect_label', true, 0.9),
      ],
    },
    {
      when: 'captured',
      act: () => [
        k.steps(STEPS, 5),
        k.clear(),
        k.say('Danke. Ich habe alles festgehalten: Müll, zwei Betten, die Handtücher und die Waschmaschine. Gleich siehst du, wie es weitergeht.', 'Thanks. I have recorded everything: trash, two beds, the towels and the washing machine. You will see the next steps in a moment.'),
        k.finish([
          ['Voller Müllbeutel in der Küche.', 'Full trash bag in the kitchen.'],
          ['Zwei Betten im zweiten Schlafzimmer nicht bezogen.', 'Two beds in the second bedroom not made.'],
          ['Zu wenige Handtücher für fünf Personen.', 'Too few towels for five people.'],
          ['Waschmaschine mit Zettel „defekt“.', 'Washing machine labelled out of order.'],
        ]),
      ],
    },
  ]
}

// ---------------------------------------------------------------------------------------------
// S03 mould
// ---------------------------------------------------------------------------------------------
function mould(b: LiveSessionBrief): Beat[] {
  const k = kit(b)
  const STEPS: [string, string][] = [['Decke', 'Ceiling'], ['Nahaufnahme', 'Close-up'], ['Waschmaschine', 'Washing machine'], ['Fertig', 'Done']]
  return [
    {
      when: 'start',
      act: () => [
        k.steps(STEPS, 0),
        k.say('Hallo, ich bin der digitale Assistent deiner Unterkunft. Danke für die Fotos. Für eine genaue Einschätzung brauche ich noch ein paar Aufnahmen.', 'Hi, I am the digital assistant of your apartment. Thanks for the photos. For a proper assessment I need a few more shots.'),
        k.say('Magst du die Kamera einschalten und ins Bad gehen?', 'Could you turn on your camera and go to the bathroom?'),
        k.camera('Damit ich die Stellen sehen kann.', 'So I can see the spots.'),
      ],
    },
    { when: 'camera', act: () => [k.say('Danke. Zeig mir bitte erst die ganze Decke im Bad.', 'Thanks. Please first show me the whole bathroom ceiling.'), k.guide('show_whole_room')] },
    {
      when: 'look',
      act: () => [
        k.hl({ x: 0.45, y: 0.15, w: 0.4, h: 0.3 }, 'Schimmel', 'Mould'),
        k.say('Ich sehe die dunkle Stelle über der Dusche. Ich mache ein Übersichtsfoto.', 'I can see the dark area above the shower. Taking an overview photo.'),
        k.guide('hold_still'),
        k.still('ceiling_overview', 'Badezimmerdecke, Übersicht', 'Bathroom ceiling, overview', ['Bad', 'Bathroom']),
      ],
    },
    { when: 'captured', act: () => [k.steps(STEPS, 1), k.say('Jetzt bitte ganz nah an die Stelle, so dass man die Oberfläche sieht.', 'Now please get very close to the spot so the surface is visible.'), k.guide('closer')] },
    {
      when: 'look',
      act: () => [
        k.still('ceiling_closeup', 'Schimmel an der Decke, Nahaufnahme', 'Mould on the ceiling, close-up', ['Bad', 'Bathroom']),
        ...k.fact('mould_area', 'medium', 0.6),
      ],
    },
    {
      when: 'captured',
      act: () => [
        k.steps(STEPS, 2),
        k.say('Und jetzt noch hinter die Waschmaschine. Bitte nichts verschieben, nur mit der Kamera hineinschauen, gern mit Licht.', 'And now behind the washing machine. Please do not move anything, just look in with the camera, with a light if you can.'),
        k.guide('more_light'),
      ],
    },
    {
      when: 'look',
      act: () => [
        k.hl({ x: 0.2, y: 0.3, w: 0.35, h: 0.5 }, 'Schimmel', 'Mould'),
        k.still('behind_machine', 'Schimmel hinter der Waschmaschine', 'Mould behind the washing machine', ['Bad', 'Bathroom']),
        ...k.fact('locations', ['bathroom_ceiling', 'behind_washing_machine'], 0.8),
      ],
    },
    {
      when: 'captured',
      act: () => [
        k.choices(['Riecht es im Bad muffig?', 'Does the bathroom smell musty?'], [
          ['yes', 'Ja', 'Yes'],
          ['no', 'Nein', 'No'],
        ]),
        k.say('Eine Frage noch: Riecht es im Bad muffig?', 'One more question: does the bathroom smell musty?'),
      ],
    },
    {
      when: 'answer',
      act: (st) => [
        ...k.fact('damp_smell', yes(st.answer), 0.7),
        k.steps(STEPS, 4),
        k.clear(),
        k.say('Danke, das hilft sehr. Ich habe alle Aufnahmen, die wir brauchen. Gleich siehst du, wie es weitergeht.', 'Thanks, that helps a lot. I have all the shots we need. You will see the next steps in a moment.'),
        k.finish([
          ['Dunkle Schimmelstelle an der Badezimmerdecke über der Dusche.', 'Dark mould area on the bathroom ceiling above the shower.'],
          ['Weiterer Schimmel hinter der Waschmaschine.', 'More mould behind the washing machine.'],
          ['Übersicht und Nahaufnahmen sind gespeichert.', 'Overview and close-ups are saved.'],
        ]),
      ],
    },
  ]
}

// ---------------------------------------------------------------------------------------------
// Dripping tap with a coached fix
// ---------------------------------------------------------------------------------------------
function tap(b: LiveSessionBrief): Beat[] {
  const k = kit(b)
  const STEPS: [string, string][] = [['Problem beschreiben', 'Describe the problem'], ['Zeigen', 'Show it'], ['Selbst versuchen', 'Try a fix'], ['Fertig', 'Done']]
  return [
    { when: 'start', act: () => [k.steps(STEPS, 0), k.say('Hallo, ich bin der digitale Assistent deiner Unterkunft. Was ist passiert?', 'Hi, I am the digital assistant of your apartment. What happened?')] },
    {
      when: 'answer',
      act: () => [
        ...k.fact('fixture', 'bathroom_tap', 0.6),
        k.steps(STEPS, 1),
        k.say('Danke, das hilft. Wenn ich es sehen kann, bekommt der Handwerker genau die richtigen Infos. Magst du kurz deine Kamera einschalten?', 'Thanks, that helps. If I can see it, the craftsman gets exactly the right details. Could you turn on your camera?'),
        k.camera('Damit ich den Wasserhahn sehen kann.', 'So I can see the tap.'),
      ],
    },
    { when: 'camera', act: () => [k.say('Super, ich sehe das Bild. Geh bitte etwas näher an den Wasserhahn.', 'Great, I can see the picture. Please move a bit closer to the tap.'), k.guide('closer', ['Auslauf', 'Spout'])] },
    {
      when: 'look',
      act: () => [
        k.hl({ x: 0.36, y: 0.28, w: 0.28, h: 0.34 }, 'Auslauf', 'Spout'),
        k.say('Da, am Auslauf tropft es. Halt bitte kurz still, ich mache ein Foto für den Handwerker.', 'There, it drips at the spout. Please hold still, I am taking a photo for the craftsman.'),
        k.guide('hold_still'),
        k.still('tap_photo', 'Wasserhahn mit Tropfen', 'Tap with drip', ['Bad', 'Bathroom']),
        ...k.fact('drip_rate', 'fast_drip', 0.6),
      ],
    },
    {
      when: 'captured',
      act: (st) => [
        ...(st.ok ? [] : [k.say('Das Foto hat nicht geklappt, macht aber nichts. Ich beschreibe es im Bericht.', 'The photo did not work, no problem. I will describe it in the report.')]),
        k.steps(STEPS, 2),
        ...k.instruct('close_fully'),
        k.say('Probier bitte einmal, den Hahn ganz fest zuzudrehen. Ich schaue zu.', 'Please try to close the tap fully, as far as it goes. I am watching.'),
        k.choices(['Hast du ihn ganz zugedreht?', 'Is it closed all the way?'], [
          ['closed', 'Ja, ganz zu', 'Yes, fully closed'],
          ['stuck', 'Geht nicht weiter', 'It will not go further'],
        ]),
      ],
    },
    {
      when: 'answer',
      act: () => [
        k.say('Danke. Halt die Kamera bitte ein paar Sekunden auf den Auslauf, ich nehme einen kurzen Clip auf.', 'Thanks. Please keep the camera on the spout for a few seconds, I am recording a short clip.'),
        k.guide('hold_still'),
        k.clipStart('drip_clip', 'Tropfen bei zugedrehtem Hahn', 'Drip with tap closed'),
      ],
    },
    { when: 'look', looks: 4, act: () => [k.clipStop()] },
    {
      when: 'captured',
      act: () => [
        ...k.result('close_fully', false, 'Auch ganz zugedreht tropft es weiter, etwa ein Tropfen pro Sekunde.', 'Still dripping when fully closed, about one drop per second.'),
        ...k.fact('tap_type', 'single_lever', 0.5),
        k.say('Es tropft weiter, auch wenn der Hahn ganz zu ist. Dann ist vermutlich eine Dichtung oder die Kartusche verschlissen. Das muss ein Handwerker machen.', 'It keeps dripping even when fully closed. Most likely a washer or the cartridge is worn. That needs a craftsman.'),
        k.choices(['Steht irgendwo Wasser auf dem Boden?', 'Is there any water on the floor?'], [
          ['yes', 'Ja', 'Yes'],
          ['no', 'Nein, alles trocken', 'No, all dry'],
        ]),
        k.say('Eine Frage noch: Steht irgendwo Wasser auf dem Boden?', 'One more question: is there any water on the floor?'),
      ],
    },
    {
      when: 'answer',
      act: (st) => [
        ...k.fact('water_on_floor', yes(st.answer), st.answer?.id ? 0.9 : 0.6),
        k.steps(STEPS, 4),
        k.clear(),
        k.say('Danke dir. Ich habe alles, was der Handwerker braucht. Gleich siehst du, wie es weitergeht.', 'Thank you. I have everything the craftsman needs. You will see the next steps in a moment.'),
        k.finish([
          ['Der Wasserhahn im Bad tropft am Auslauf.', 'The bathroom tap drips at the spout.'],
          ['Ganz zugedreht tropft er weiter, etwa ein Tropfen pro Sekunde.', 'Fully closed it keeps dripping, about one drop per second.'],
          ['Foto und kurzer Clip sind für den Handwerker gespeichert.', 'A photo and a short clip are saved for the craftsman.'],
        ]),
      ],
    },
  ]
}

// ---------------------------------------------------------------------------------------------
// Generic: collect the wanted evidence one by one
// ---------------------------------------------------------------------------------------------
function generic(b: LiveSessionBrief): Beat[] {
  const k = kit(b)
  const beats: Beat[] = [
    {
      when: 'start',
      act: () => [
        k.say('Hallo, ich bin der digitale Assistent deiner Unterkunft. Ich schaue mir das Problem kurz mit dir an.', 'Hi, I am the digital assistant of your apartment. Let us take a quick look at the problem together.'),
        k.say('Magst du die Kamera einschalten?', 'Could you turn on your camera?'),
        k.camera('Damit ich es sehen kann.', 'So I can see it.'),
      ],
    },
    { when: 'camera', act: () => [k.say('Danke, ich sehe das Bild.', 'Thanks, I can see the picture.')] },
  ]
  for (const e of b.wantedEvidence) {
    beats.push({ when: 'now', act: () => [k.say(`Zeig mir bitte: ${e.description}.`, `Please show me: ${e.description}.`), k.guide('closer')] })
    if (e.kind === 'still') beats.push({ when: 'look', act: () => [k.still(e.id, e.description, e.description)] })
    else {
      beats.push({ when: 'look', act: () => [k.guide('hold_still'), k.clipStart(e.id, e.description, e.description)] })
      beats.push({ when: 'look', looks: 4, act: () => [k.clipStop()] })
    }
    beats.push({ when: 'captured', act: () => [] })
  }
  beats.push({
    when: 'now',
    act: () => [
      k.say('Danke, ich habe alles aufgenommen. Gleich siehst du, wie es weitergeht.', 'Thanks, I have recorded everything. You will see the next steps in a moment.'),
      k.finish([['Die gewünschten Aufnahmen wurden gemacht.', 'The requested shots were taken.']]),
    ],
  })
  return beats
}

const SCENARIOS: Record<string, (b: LiveSessionBrief) => Beat[]> = { heating, cleaning, mould, plumbing_leak: tap }

export function scenarioFor(category: string | null): string {
  return category && SCENARIOS[category] ? category : 'generic'
}

export function createMockBrain(brief: LiveSessionBrief, opts: { looksScale?: number } = {}): Brain {
  const beats = (SCENARIOS[brief.category ?? ''] ?? generic)(brief)
  const scale = opts.looksScale ?? 1
  const k = kit(brief)
  const st: St = { ok: true, answer: null }
  let i = 0
  let looks = 0

  const needsCamera = (b: Beat | undefined) => !!b && (b.when === 'look' || b.when === 'captured')

  function run(b: Beat): unknown[] {
    const res = b.act(st)
    const calls = Array.isArray(res) ? res : res.calls
    i = !Array.isArray(res) ? beats.findIndex((x) => x.id === res.goto) : i + 1
    looks = 0
    return calls
  }

  function matches(b: Beat, ev: BrainEvent, ctx: BrainContext): boolean {
    switch (b.when) {
      case 'start':
        return ev.kind === 'start'
      case 'answer':
        if (ev.kind === 'choice') st.answer = { id: ev.id, text: ev.label }
        else if (ev.kind === 'utterance') st.answer = { text: ev.text }
        else return false
        return true
      case 'camera':
        return (ev.kind === 'camera' && ev.on) || (ev.kind === 'observe' && ctx.state.cameraOn)
      case 'look':
        if (ev.kind !== 'observe' || !ctx.frame) return false
        return ++looks >= Math.max(1, Math.round((b.looks ?? 2) * scale))
      case 'captured':
        if (ev.kind !== 'captured') return false
        st.ok = ev.ok
        return true
      case 'now':
        return true
    }
  }

  function pointBox(ev: Extract<BrainEvent, { kind: 'point' }>): LiveBox {
    if (ev.mode === 'circle' && ev.box) return ev.box
    const size = 0.22
    const x = Math.max(0, Math.min(1 - size, ev.x - size / 2))
    const y = Math.max(0, Math.min(1 - size, ev.y - size / 2))
    return { x: Math.round(x * 1000) / 1000, y: Math.round(y * 1000) / 1000, w: size, h: size }
  }

  return {
    name: 'mock',
    async decide(ev, ctx) {
      if (ev.kind === 'point') {
        const box = pointBox(ev)
        const label: [string, string] = ev.mode === 'circle' ? ['Eingekreister Bereich', 'Circled area'] : ['Gezeigte Stelle', 'Pointed spot']
        const reply: [string, string] =
          ev.mode === 'circle'
            ? ev.source === 'hand'
              ? ['Ich sehe den Bereich, den du mit der Hand eingekreist hast. Ich markiere ihn dir im Bild.', 'I see the area you circled with your hand. Let me mark it on the picture.']
              : ['Ich sehe den eingekreisten Bereich. Ich markiere ihn dir im Bild.', 'I see the area you circled. Let me mark it on the picture.']
            : ev.source === 'hand'
              ? ['Ich sehe die Stelle, auf die du mit dem Finger zeigst. Ich markiere sie kurz im Bild.', 'I see the spot you are pointing at with your finger. Let me mark it on the picture.']
              : ['Ich sehe die Stelle, die du markiert hast. Ich hebe sie kurz im Bild hervor.', 'I see the spot you pointed to. Let me highlight it on the picture.']
        return [k.hl(box, ...label), k.say(...reply)]
      }
      const b = beats[i]
      if (!b) return []
      if (ev.kind === 'camera' && !ev.on && needsCamera(b))
        return [k.say('Ich sehe kein Bild mehr. Schaltest du die Kamera bitte wieder ein?', 'I cannot see the picture any more. Could you turn the camera back on?'), k.camera('Damit ich weiter schauen kann.', 'So I can keep looking.')]
      if (!matches(b, ev, ctx)) return []
      const out = run(b)
      while (beats[i]?.when === 'now') out.push(...run(beats[i]!))
      return out
    },
  }
}
