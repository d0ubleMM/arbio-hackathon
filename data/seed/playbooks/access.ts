import type { Condition, FactSpec, Playbook } from '@core/contracts'
import {
  acceptsMoveFact,
  allOf,
  anyOf,
  arrivesTodayFact,
  unavailableStayWork,
  fact,
  holdReplacementFlat,
  is,
  isOneOf,
  known,
  lateArrivalFact,
  lockTypeFact,
  NEVER_SAY_STAY,
  nightsRemainingFact,
  not,
  phoneBatteryLowFact,
  smallChildFact,
} from './stay-facts'

/**
 * The guest cannot get in (HOW_WE_WORK #6, situation S02).
 *
 * First the code: sent again by the system action, never typed into a message. If the lock itself does not
 * react (keypad blinks red, Studio 11 with a low lock battery), the backup key comes next: the guest is told
 * where the key box is and the system sends its code separately. A used backup key opens a job that stays
 * open until the cleaning partner finds the key back in its box. Still no way in: the on-call team, a
 * locksmith or a move, and Guest Experience owns the booking after a declined move. A child alone inside or a medical need
 * means emergency services first.
 */

const STATUS = fact('access.status')
const LAYER = fact('access.layer')
const SIGNAL = fact('access.keypad_signal')
const INSIDE = fact('access.inside')
const AT_BACKUP = fact('access.at_backup_key')
const BACKUP_USED = fact('access.backup_key_used')
const DANGER = fact('access.person_in_danger')
const BACKUP_STORAGE = fact('lock.backup.key_storage')
const LOCK_TYPE = fact('lock.type')
// Set by the decision module once the key box code was delivered to the verified guest (never the code itself).
const BACKUP_CODE_SENT = fact('access.backup_code_sent')

// Set by the proactive layer from the devices, the job plan and the codes, before any guest writes (S02, S05).
const BATTERY_LOW = fact('access.lock_battery_low')
const BATTERY_PERCENT = fact('access.lock_battery_percent')
const DEVICE_OFFLINE = fact('access.device_offline')
const CODE_CHANGE = fact('access.code_changes_during_stay')
const NO_BACKUP = fact('access.no_backup_key')
const TONIGHT = fact('stay.arrives_tonight')
const LATE_ARRIVAL = fact('stay.late_arrival')
const AT_DOOR = fact('access.guest_at_door')

/** Facts the proactive layer looks up. Internal: no summary, the guest never reads them back. */
function proactiveFact(key: FactSpec['key'], type: 'boolean' | 'number', description: string): FactSpec {
  return { key, type, description, source: 'reservation', requiredFor: [] }
}

const proactiveAccessFacts: FactSpec[] = [
  proactiveFact(BATTERY_LOW, 'boolean', 'From the lock devices: true if a battery lock on the way in is at or below the low-battery threshold.'),
  proactiveFact(BATTERY_PERCENT, 'number', 'From the lock devices: the battery level of that lock in percent.'),
  proactiveFact(DEVICE_OFFLINE, 'boolean', 'From the lock devices: true if a lock or pin pad on the way in is offline or not reachable.'),
  proactiveFact(CODE_CHANGE, 'boolean', 'From the codes: true if the shared house door code changes during this stay.'),
  proactiveFact(NO_BACKUP, 'boolean', 'From the unit data: true if the flat has no backup key, backup code or key box.'),
  proactiveFact(TONIGHT, 'boolean', 'From the booking: true if the stay starts today at or after 18:00 local time.'),
  proactiveFact(BACKUP_CODE_SENT, 'boolean', 'From the system: true once the code of the backup key box was delivered to the verified guest. Never set from what a guest says.'),
  proactiveFact(
    AT_DOOR,
    'boolean',
    'From the lock devices: true if the guest is standing at the failing door right now (an earlier door of the way in just opened with a code, then this door failed).',
  ),
]

const codeProblem: Condition = isOneOf(STATUS, ['code_not_working', 'no_code_received'])
const lockNotReacting: Condition = anyOf(is(STATUS, 'keypad_dead'), isOneOf(SIGNAL, ['blinks_red', 'no_light']))
const hasBackupKey: Condition = known(BACKUP_STORAGE)
const stillOutside: Condition = is(INSIDE, false)
/** The lock does not react (or the code keeps failing) at the apartment door and the flat has a backup key. */
const needsBackupKey: Condition = allOf(
  hasBackupKey,
  is(LAYER, 'apartment_door'),
  anyOf(lockNotReacting, is(STATUS, 'code_not_working')),
  not(is(INSIDE, true)),
)
/** The door fell shut behind the guest: the apartment door by definition, so nobody is asked which door. */
const lockedOut: Condition = allOf(is(STATUS, 'locked_out'), not(is(INSIDE, true)))
const codeOpensDoor: Condition = allOf(is(LOCK_TYPE, 'smart_lock'), not(lockNotReacting), not(is(DEVICE_OFFLINE, true)))
/** Locked out of a flat whose door only a key opens: the key is inside, so only the team on call gets the guest in. */
const lockedOutNeedsOnCall: Condition = allOf(lockedOut, not(is(LOCK_TYPE, 'smart_lock')))

export const accessPlaybook: Playbook = {
  id: 'access',
  version: 1,
  category: 'access',
  title: { en: 'Cannot get into the apartment', de: 'Kein Zugang zur Wohnung' },
  description:
    'The guest cannot get into the building or the apartment: the personal code does not work, the keypad blinks red or stays dark, no code arrived, the key box does not open, the guest is locked out, or the lock is broken. Also a building door code that stopped working.',
  examples: [
    'The door of the apartment does not open. The keypad blinks red.',
    'I am standing in the staircase with my suitcase and the door does not open.',
    'The code for the house door does not work, we are standing outside.',
    'I found the key box in the bike room. Which code?',
    'My code is not working on the keypad.',
    'We are locked out of the apartment.',
    'I never received a door code.',
    'The keypad does not react at all.',
    'The gate does not open with my code.',
    'Die Tür geht nicht auf, das Tastenfeld blinkt rot.',
    'Der Code für die Haustür funktioniert nicht, wir stehen draußen.',
    'Wir haben uns ausgesperrt, der Schlüssel ist drinnen.',
    'Ich komme nicht in die Wohnung.',
    'La puerta no se abre, el código no funciona.',
    'Le code ne marche pas, la porte ne s’ouvre pas.',
    'Il codice non funziona, la porta non si apre.',
  ],
  safety: {
    emergency: false,
    alwaysHuman: false,
    guestSafetyNote: {
      en: 'If a child is alone inside or someone needs medical help, please call 112 first and then tell me.',
      de: 'Wenn ein Kind allein in der Wohnung ist oder jemand medizinische Hilfe braucht, ruf bitte zuerst die 112 an und sag mir dann Bescheid.',
    },
  },

  facts: [
    {
      key: STATUS,
      type: 'enum',
      options: ['code_not_working', 'no_code_received', 'keypad_dead', 'key_box_problem', 'locked_out', 'lock_broken'],
      description:
        'What goes wrong. code_not_working: the guest types the code and the door stays shut. no_code_received: the guest has no code. keypad_dead: the keypad shows nothing at all. key_box_problem: the key box does not open or the key is not inside. locked_out: the guest was inside and the door fell shut with the key or phone inside. lock_broken: the lock or door is physically damaged or does not lock.',
      source: 'guest',
      askGuest: { en: 'What happens when you try to get in?', de: 'Was passiert, wenn du versuchst hineinzukommen?' },
      summary: { en: 'At the door: {{value}}', de: 'An der Tür: {{value}}' },
      optionLabels: {
        code_not_working: { en: 'the code does not open the door', de: 'der Code öffnet die Tür nicht' },
        no_code_received: { en: 'no code received', de: 'kein Code erhalten' },
        keypad_dead: { en: 'the keypad shows nothing', de: 'das Tastenfeld zeigt nichts an' },
        key_box_problem: { en: 'the key box does not open or is empty', de: 'die Schlüsselbox geht nicht auf oder ist leer' },
        locked_out: { en: 'locked out', de: 'ausgesperrt' },
        lock_broken: { en: 'the lock is broken', de: 'das Schloss ist kaputt' },
      },
      requiredFor: ['self_help', 'plan'],
    },
    {
      key: LAYER,
      type: 'enum',
      options: ['gate', 'building_door', 'apartment_door'],
      description:
        'Which door of the way in does not open: gate (courtyard or property gate), building_door (house door of the building) or apartment_door (the door of the flat itself). A guest standing in the staircase is at the apartment door.',
      source: 'guest',
      askGuest: {
        en: 'Which door is it: the courtyard gate, the house door or the door of the apartment?',
        de: 'Welche Tür ist es: das Hoftor, die Haustür oder die Wohnungstür?',
      },
      summary: { en: 'Door: {{value}}', de: 'Tür: {{value}}' },
      optionLabels: {
        gate: { en: 'courtyard gate', de: 'Hoftor' },
        building_door: { en: 'house door', de: 'Haustür' },
        apartment_door: { en: 'apartment door', de: 'Wohnungstür' },
      },
      requiredFor: ['self_help'],
    },
    {
      key: SIGNAL,
      type: 'enum',
      options: ['blinks_red', 'no_light', 'green_but_locked'],
      description:
        'What the keypad shows after the code is entered, as the guest says or a photo shows. blinks_red: red blinking (on these locks: lock not reached or wrong code). no_light: nothing lights up. green_but_locked: green light but the door stays shut.',
      source: 'guest',
      summary: { en: 'Keypad: {{value}}', de: 'Tastenfeld: {{value}}' },
      optionLabels: {
        blinks_red: { en: 'blinks red', de: 'blinkt rot' },
        no_light: { en: 'no light', de: 'leuchtet nicht' },
        green_but_locked: { en: 'green, but the door stays shut', de: 'grün, aber die Tür bleibt zu' },
      },
      requiredFor: [],
    },
    {
      key: INSIDE,
      type: 'boolean',
      description:
        'true once the guest says they are inside the apartment. false if the guest says they are still outside after trying what was suggested. Do not set from the first report alone.',
      source: 'guest',
      askGuest: { en: 'Are you inside the apartment now?', de: 'Bist du jetzt in der Wohnung?' },
      summary: { en: 'Inside the apartment: {{value}}', de: 'In der Wohnung: {{value}}' },
      requiredFor: [],
    },
    {
      key: AT_BACKUP,
      type: 'boolean',
      description: 'true if the guest says they are at the key box of the backup key or have found it (for example "I found the box in the bike room").',
      source: 'guest',
      summary: { en: 'At the key box: {{value}}', de: 'An der Schlüsselbox: {{value}}' },
      requiredFor: [],
    },
    {
      key: BACKUP_USED,
      type: 'boolean',
      description: 'true if the guest took the backup key out of its key box to get in.',
      source: 'guest',
      summary: { en: 'Backup key taken: {{value}}', de: 'Ersatzschlüssel genommen: {{value}}' },
      requiredFor: [],
    },
    {
      key: DANGER,
      type: 'boolean',
      description:
        'true if a child is alone inside the locked apartment, or someone outside or inside needs medical help or medicine that is in the flat. Leave unset otherwise.',
      source: 'guest',
      summary: { en: 'Someone needs help urgently: {{value}}', de: 'Jemand braucht dringend Hilfe: {{value}}' },
      requiredFor: [],
    },
    lockTypeFact,
    {
      key: BACKUP_STORAGE,
      type: 'text',
      description: 'Kind of backup for the apartment door from the unit data, for example keybox. Unset when the flat has no backup at all.',
      source: 'unit_attribute',
      attributeKey: 'lock.backup.key_storage',
      requiredFor: [],
    },
    phoneBatteryLowFact,
    smallChildFact,
    acceptsMoveFact,
    nightsRemainingFact,
    arrivesTodayFact,
    lateArrivalFact,
    ...proactiveAccessFacts,
  ],

  selfHelp: [
    {
      id: 'retype_code_slowly',
      // Not when the lock itself does not react or is reported unreachable: retyping cannot help then.
      when: allOf(is(STATUS, 'code_not_working'), not(is(SIGNAL, 'no_light')), not(lockNotReacting), not(is(DEVICE_OFFLINE, true))),
      // Generic on purpose: Lindenhof has one personal code for three doors, Kanalblick a monthly building code
      // with # and a key box, Hofgarten no gate. The arrival guide names the details per flat.
      instruction: {
        en: 'Please type the code for this door once more, slowly, exactly as in your check-in message, and finish with the confirm key (check mark, # or key symbol). Then wait about five seconds before you push the door.',
        de: 'Gib bitte den Code für diese Tür noch einmal langsam ein, genau wie in deiner Check-in-Nachricht, und drück am Ende die Bestätigungstaste (Haken, # oder Schlüsselsymbol). Warte dann etwa fünf Sekunden, bevor du gegen die Tür drückst.',
      },
      requiresAttributes: [],
      successCheck: { en: 'The lock turns and the door opens.', de: 'Das Schloss dreht sich und die Tür geht auf.' },
      resolves: { fact: INSIDE, value: true },
      maxAttempts: 1,
      liveCoachable: false,
    },
    {
      // Locked out of a flat with a keypad: the door still opens with the personal code, also at night.
      id: 'open_with_personal_code',
      when: allOf(lockedOut, codeOpensDoor),
      instruction: {
        en: 'Your apartment door opens with your personal code, also when the key or a card is inside: type the code from your check-in message on the keypad next to the door and finish with the confirm key (check mark or key symbol). If you do not have the code at hand, write "send code" and I will send it again after a short confirmation by text message.',
        de: 'Deine Wohnungstür öffnest du mit deinem persönlichen Code, auch wenn der Schlüssel oder eine Karte drinnen liegt: Gib den Code aus deiner Check-in-Nachricht am Tastenfeld neben der Tür ein und drück am Ende die Bestätigungstaste (Haken oder Schlüsselsymbol). Hast du den Code nicht zur Hand, schreib „Code senden“, dann schicke ich ihn dir nach einer kurzen Bestätigung per SMS noch einmal.',
      },
      requiresAttributes: [],
      successCheck: { en: 'The lock turns and the door opens.', de: 'Das Schloss dreht sich und die Tür geht auf.' },
      resolves: { fact: INSIDE, value: true },
      maxAttempts: 1,
      liveCoachable: false,
    },
    {
      id: 'go_to_backup_key',
      // The lock does not react: retyping cannot help, the backup key can.
      when: needsBackupKey,
      instruction: {
        en: 'There is a backup key for your apartment. Where to find it: {{unit.lock.backup.location}} Write to me when you are standing at the key box. You then confirm with a short code by text message that it is you, and the code of the box appears here in the chat.',
        de: 'Für deine Wohnung gibt es einen Ersatzschlüssel. So findest du ihn: {{unit.lock.backup.location}} Schreib mir, sobald du an der Schlüsselbox stehst. Dann bestätigst du mit einem kurzen Code per SMS, dass du es bist, und der Code der Box erscheint hier im Chat.',
      },
      requiresAttributes: ['lock.backup.location'],
      successCheck: { en: 'The guest stands at the key box.', de: 'Der Gast steht an der Schlüsselbox.' },
      resolves: { fact: AT_BACKUP, value: true },
      maxAttempts: 1,
      liveCoachable: false,
    },
    {
      id: 'open_key_box',
      // Only once the code was delivered: the text refers to it, and a code nobody sent cannot be set.
      when: allOf(is(AT_BACKUP, true), is(BACKUP_CODE_SENT, true), not(is(INSIDE, true))),
      instruction: {
        en: 'Please set the code that is now shown here in the chat on the key box and pull the lid. Take the key, open the apartment and keep the key with you during your stay.',
        de: 'Stell bitte den Code, der jetzt hier im Chat steht, an der Schlüsselbox ein und zieh den Deckel auf. Nimm den Schlüssel, öffne die Wohnung und behalte den Schlüssel während deines Aufenthalts bei dir.',
      },
      requiresAttributes: [],
      successCheck: { en: 'The guest is inside with the backup key.', de: 'Der Gast ist mit dem Ersatzschlüssel in der Wohnung.' },
      resolves: { fact: INSIDE, value: true },
      maxAttempts: 1,
      liveCoachable: false,
    },
  ],

  evidence: [
    {
      id: 'keypad_photo',
      description: { en: 'Keypad after entering the code', de: 'Tastenfeld nach der Code-Eingabe' },
      kind: 'still',
      required: false,
      hint: { en: 'Only if you can do it easily; never photograph a code.', de: 'Nur wenn es einfach geht; bitte nie einen Code fotografieren.' },
    },
    {
      id: 'lock_damage',
      description: { en: 'The damaged lock or door', de: 'Das beschädigte Schloss oder die Tür' },
      kind: 'still',
      required: false,
    },
  ],

  work: [
    {
      id: 'lock_not_reacting',
      when: allOf(is(LAYER, 'apartment_door'), lockNotReacting),
      team: 'local_ops',
      skill: 'smart_lock',
      scopeLevel: 'unit',
      title: {
        en: 'Smart lock of the apartment does not react (keypad blinks red or stays dark): most often the lock battery (4x AA inside the lock, not in the keypad): change the batteries, test with the guest’s code, check the lock log.',
        de: 'Smart Lock der Wohnung reagiert nicht (Tastenfeld blinkt rot oder bleibt dunkel): meist die Schlossbatterie (4x AA im Schloss, nicht im Tastenfeld): Batterien tauschen, mit dem Code des Gastes testen, Schlossprotokoll prüfen.',
      },
      guestLabel: { en: 'Our local team checks the door lock', de: 'Unser Team vor Ort prüft das Türschloss' },
      // The guest is inside with the backup key by then: the same working day, not within two hours.
      priority: 'normal',
      due: { kind: 'within_hours', hours: 12 },
      needsAccess: true,
      actFirst: false,
      equipment: ['lock.type', 'lock.subtype', 'lock.provider'],
      blockOnMissingEquipment: false,
      evidence: ['keypad_photo'],
      likelyParts: [{ en: '4x AA batteries for the lock', de: '4x AA-Batterien für das Schloss' }],
    },
    {
      id: 'backup_key_back',
      // The job stays open until the key is back; the cleaning partner checks at the next cleaning.
      // A guest who stood at the key box and is now inside used the key, even if nobody said "I took it".
      when: anyOf(is(BACKUP_USED, true), allOf(is(AT_BACKUP, true), is(INSIDE, true))),
      team: 'cleaning',
      skill: 'key_check',
      scopeLevel: 'unit',
      title: {
        en: 'Backup key was used: the guest leaves it in the apartment at check-out. At the next cleaning take it from the flat, put it back into the key box and close the box; report if it is missing.',
        de: 'Ersatzschlüssel wurde benutzt: der Gast lässt ihn beim Auschecken in der Wohnung. Bei der nächsten Reinigung aus der Wohnung nehmen, zurück in die Schlüsselbox legen und die Box schließen; melden, falls er fehlt.',
      },
      guestLabel: {
        en: 'Please leave the backup key in the apartment when you check out',
        de: 'Bitte lass den Ersatzschlüssel beim Auschecken in der Wohnung',
      },
      priority: 'normal',
      due: { kind: 'before_next_checkin', bufferHours: 2 },
      needsAccess: true,
      actFirst: false,
      equipment: ['lock.backup.key_storage'],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      id: 'no_way_in_on_call',
      // Also at once for a guest locked out of a flat with a key lock: there is nothing left to try first.
      when: anyOf(allOf(stillOutside, known(STATUS)), lockedOutNeedsOnCall),
      team: 'local_ops',
      skill: 'on_call',
      scopeLevel: 'reservation',
      title: {
        en: 'Guest still cannot get in after code and backup key: on call: open remotely or go there, a locksmith (needs approval) or a move. Stay in contact until the guest confirms being inside.',
        de: 'Gast kommt nach Code und Ersatzschlüssel immer noch nicht hinein: Rufbereitschaft: aus der Ferne öffnen oder hinfahren, Schlüsseldienst (Freigabe nötig) oder Umzug. In Kontakt bleiben, bis der Gast bestätigt, dass er drinnen ist.',
      },
      guestLabel: { en: 'Our team on call gets you in', de: 'Unser Bereitschaftsteam sorgt dafür, dass du hineinkommst' },
      priority: 'emergency',
      due: { kind: 'asap' },
      needsAccess: false,
      actFirst: true,
      equipment: ['lock.type', 'lock.backup.key_storage'],
      blockOnMissingEquipment: false,
      evidence: ['keypad_photo'],
    },
    holdReplacementFlat({
      id: 'hold_flat_no_way_in',
      when: allOf(stillOutside, known(STATUS)),
      reason: { en: 'guest cannot get into the flat', de: 'Gast kommt nicht in die Wohnung' },
    }),
    {
      id: 'repair_lock',
      when: is(STATUS, 'lock_broken'),
      team: 'maintenance',
      skill: 'locksmith',
      scopeLevel: 'unit',
      title: {
        en: 'Lock or door damaged, the flat cannot be locked or opened properly: repair or replace the lock; a change to the door needs the owner’s consent.',
        de: 'Schloss oder Tür beschädigt, die Wohnung lässt sich nicht richtig ab- oder aufschließen: Schloss reparieren oder tauschen; eine Änderung an der Tür braucht die Zustimmung des Eigentümers.',
      },
      guestLabel: { en: 'We send someone to repair the lock', de: 'Wir schicken jemanden, der das Schloss repariert' },
      priority: 'high',
      due: { kind: 'within_hours', hours: 2 },
      needsAccess: true,
      actFirst: false,
      equipment: ['lock.type', 'lock.subtype', 'lock.provider'],
      blockOnMissingEquipment: false,
      evidence: ['lock_damage'],
    },
    // Proactive work (S02): change the batteries in daylight, not at the door at midnight with a remote night phone.
    {
      id: 'change_lock_battery',
      when: allOf(is(BATTERY_LOW, true), not(is(TONIGHT, true))),
      team: 'local_ops',
      skill: 'smart_lock',
      scopeLevel: 'unit',
      title: {
        en: 'Lock battery low before the next guest gets in: change the batteries in the lock (4x AA inside the lock, not in the keypad), test the guest’s code on every door of the way in, and on the same visit check that the backup key box opens with the stored code and holds the key; correct the stored code if it differs.',
        de: 'Schlossbatterie schwach, bevor der nächste Gast hinein muss: Batterien im Schloss tauschen (4x AA im Schloss, nicht im Tastenfeld), den Code des Gastes an jeder Tür des Zugangs testen und beim selben Besuch prüfen, ob die Schlüsselbox mit dem hinterlegten Code aufgeht und der Schlüssel darin ist; abweichenden Code korrigieren.',
      },
      guestLabel: { en: 'Our local team checks the door lock before you arrive', de: 'Unser Team vor Ort prüft das Türschloss vor deiner Ankunft' },
      priority: 'high',
      due: { kind: 'within_hours', hours: 2 },
      needsAccess: true,
      actFirst: true,
      equipment: ['lock.type', 'lock.subtype', 'lock.provider', 'lock.backup.key_storage'],
      blockOnMissingEquipment: false,
      evidence: [],
      likelyParts: [{ en: '4x AA batteries for the lock', de: '4x AA-Batterien für das Schloss' }],
    },
    {
      id: 'change_lock_battery_tonight',
      when: allOf(is(BATTERY_LOW, true), is(TONIGHT, true)),
      team: 'local_ops',
      skill: 'smart_lock',
      scopeLevel: 'unit',
      title: {
        en: 'Lock battery low and the guest arrives this evening: on call: change the batteries in the lock now (4x AA inside the lock), test the code, check the backup key box; if nobody can go, brief the night phone and keep the spare key ready.',
        de: 'Schlossbatterie schwach und der Gast kommt heute Abend: Rufbereitschaft: Batterien im Schloss jetzt tauschen (4x AA im Schloss), Code testen, Schlüsselbox prüfen; kann niemand hin, den Nachtdienst informieren und den Ersatzschlüssel bereithalten.',
      },
      guestLabel: { en: 'Our local team checks the door lock before you arrive', de: 'Unser Team vor Ort prüft das Türschloss vor deiner Ankunft' },
      priority: 'emergency',
      due: { kind: 'asap' },
      needsAccess: true,
      actFirst: true,
      equipment: ['lock.type', 'lock.subtype', 'lock.provider', 'lock.backup.key_storage'],
      blockOnMissingEquipment: false,
      evidence: [],
      likelyParts: [{ en: '4x AA batteries for the lock', de: '4x AA-Batterien für das Schloss' }],
    },
    {
      id: 'device_offline_on_call',
      when: is(DEVICE_OFFLINE, true),
      team: 'local_ops',
      skill: 'on_call',
      scopeLevel: 'unit',
      title: {
        en: 'A lock or pin pad on the way in is offline or not reachable while a guest is in or about to arrive: check it remotely (gateway, power, battery), otherwise go there; keep the backup key ready and tell Guest Communication how the guest gets in.',
        de: 'Ein Schloss oder Tastenfeld des Zugangs ist offline oder nicht erreichbar, während ein Gast da ist oder gleich ankommt: aus der Ferne prüfen (Gateway, Strom, Batterie), sonst hinfahren; Ersatzschlüssel bereithalten und Guest Communication sagen, wie der Gast hineinkommt.',
      },
      guestLabel: { en: 'Our team on call makes sure you can get in', de: 'Unser Bereitschaftsteam sorgt dafür, dass du hineinkommst' },
      priority: 'emergency',
      due: { kind: 'asap' },
      needsAccess: false,
      actFirst: true,
      equipment: ['lock.type', 'lock.provider', 'lock.backup.key_storage'],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      // S05, S08, S09: the Kanalblick house door code changes on the 1st; guests in house only have the old one.
      id: 'tell_new_building_code',
      when: is(CODE_CHANGE, true),
      team: 'guest_comms',
      skill: 'guest_support',
      scopeLevel: 'reservation',
      title: {
        en: 'The house door code changes during this stay: before it changes, tell the guest from when the new code applies and send it through the system (never in chat text), so that they are not locked out at night.',
        de: 'Der Haustür-Code ändert sich während dieses Aufenthalts: vor der Änderung dem Gast sagen, ab wann der neue Code gilt, und ihn über das System schicken (nie im Chat-Text), damit er nachts nicht vor der Tür steht.',
      },
      guestLabel: { en: 'We send you the new house door code before it changes', de: 'Wir schicken dir den neuen Haustür-Code, bevor er sich ändert' },
      priority: 'normal',
      due: { kind: 'within_hours', hours: 24 },
      needsAccess: false,
      actFirst: true,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      id: 'update_building_code_records',
      when: is(CODE_CHANGE, true),
      team: 'central_ops',
      skill: 'listings',
      scopeLevel: 'building',
      title: {
        en: 'The house door code changes: update the code in the check-in steps and the knowledge entry at the moment it changes, so that arrival guides and automatic replies use the new code from then on and the old one until then.',
        de: 'Der Haustür-Code ändert sich: den Code in den Check-in-Schritten und im Wissenseintrag genau zum Wechsel aktualisieren, damit Anreise-Infos und automatische Antworten ab dann den neuen und bis dahin den alten Code nutzen.',
      },
      guestLabel: { en: 'We update your arrival information', de: 'Wir aktualisieren deine Anreise-Infos' },
      priority: 'normal',
      due: { kind: 'within_hours', hours: 24 },
      needsAccess: false,
      actFirst: true,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      // HOW_WE_WORK #6: "some flats have no backup at all, so a move is the only way out".
      id: 'no_backup_late_arrival',
      when: allOf(is(NO_BACKUP, true), is(LATE_ARRIVAL, true)),
      team: 'local_ops',
      skill: 'on_call',
      scopeLevel: 'reservation',
      title: {
        en: 'Late arrival tonight into a flat without any backup key or key box: before the evening: confirm the way in with the guest, brief the night phone, and make sure the person on call has a spare key or a plan B.',
        de: 'Späte Anreise heute Nacht in eine Wohnung ohne Ersatzschlüssel oder Schlüsselbox: vor dem Abend: den Zugang mit dem Gast bestätigen, den Nachtdienst informieren und sicherstellen, dass die Rufbereitschaft einen Ersatzschlüssel oder einen Plan B hat.',
      },
      guestLabel: { en: 'We make sure your late arrival goes smoothly', de: 'Wir sorgen dafür, dass deine späte Anreise reibungslos klappt' },
      priority: 'normal',
      due: { kind: 'within_hours', hours: 6 },
      needsAccess: false,
      actFirst: true,
      equipment: ['lock.type', 'lock.key_storage'],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    ...unavailableStayWork({
      id: 'refund_move_declined',
      when: allOf(stillOutside, is(fact('guest.accepts_move'), false)),
      reason: { en: 'No way into the flat and the guest declined the move', de: 'Kein Zugang zur Wohnung und der Gast lehnt den Umzug ab' },
    }),
  ],

  compensation: [
    {
      // HOW_WE_WORK #6: a move must be offered; unused nights may be refunded when the guest requests it.
      id: 'full_refund_move_declined',
      when: allOf(stillOutside, is(fact('guest.accepts_move'), false)),
      kind: 'refund',
      basis: { type: 'percent_of_nightly_rate', percent: 100, nightsFact: fact('stay.nights_remaining') },
      offer: 'on_request',
    },
  ],

  systemActions: [
    {
      id: 'resend_personal_code',
      // A lock the keypad cannot reach does not open with a fresh code either. A guest locked out of a flat
      // with a keypad gets in with the code as well.
      when: anyOf(allOf(codeProblem, not(lockNotReacting), not(is(DEVICE_OFFLINE, true))), allOf(lockedOut, codeOpensDoor)),
      action: 'resend_access_code',
      confirmation: {
        en: 'I have just sent you the code that is valid right now, as a separate secure message. Please type it slowly and tell me whether the door opens.',
        de: 'Ich habe dir den Code, der jetzt gültig ist, gerade als separate sichere Nachricht geschickt. Gib ihn bitte langsam ein und sag mir, ob die Tür aufgeht.',
      },
    },
    {
      // The backup location lives in the unit's check-in steps ("Backup key: ... bike room"), which the arrival
      // guide carries. Used when no lock.backup.location attribute exists for go_to_backup_key.
      id: 'send_backup_key_directions',
      when: allOf(needsBackupKey, not(is(AT_BACKUP, true))),
      action: 'send_unit_info',
      confirmation: {
        en: 'There is a backup key for your apartment. Open “Backup key” in your arrival guide to find the box. Tell me when you are standing at it so I can check the next step.',
        de: 'Für deine Wohnung gibt es einen Ersatzschlüssel. Öffne den Schritt „Ersatzschlüssel“ in deinen Anreise-Infos. Dort steht, wo die Box ist. Sag mir Bescheid, wenn du davor stehst, dann prüfe ich den nächsten Schritt.',
      },
    },
    {
      // The executor sends the backup key box code here, not the personal code (see contract request).
      id: 'send_backup_key_code',
      // Not for a guest who is inside by now: the code of the box is only for getting in.
      when: allOf(is(AT_BACKUP, true), hasBackupKey, not(is(INSIDE, true))),
      action: 'resend_access_code',
      confirmation: {
        en: 'Thank you, that is confirmed. The code of the key box is now shown here in the chat, visible only to you.',
        de: 'Danke, das ist bestätigt. Der Code der Schlüsselbox steht jetzt hier im Chat, nur für dich sichtbar.',
      },
    },
  ],

  media: { purpose: 'device_error', request: 'never', offerLiveSessionWhenUnclear: false },

  guestMessaging: {
    neverSay: [
      ...NEVER_SAY_STAY,
      'any code, also not part of one, also not when the guest asks for it in the chat',
      'that the lock battery was known to be low',
      'that someone will open the door at a time the on-call team has not confirmed',
    ],
    tone: 'very short sentences, one step at a time; the guest is standing outside, maybe at night, maybe with an almost empty phone',
  },

  // A low phone battery alone is no reason to stop guiding: the steps above are the fastest way in (S02 at
  // 23:58). A person takes over once the guest is still outside after them.
  handoverWhen: [
    is(DANGER, true),
    allOf(stillOutside, is(fact('guest.phone_battery_low'), true)),
    allOf(stillOutside, is(fact('household.small_child'), true)),
  ],

  incident: { mergeScope: 'building', minReports: 2, withinHours: 3 },
}
