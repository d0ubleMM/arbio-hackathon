// UI strings in German and English. The assistant's own words come from the server in the session language.
const STRINGS = {
  de: {
    consentTitle: 'Live-Begehung',
    consentIntro: 'Du sprichst gleich mit unserem digitalen Assistenten. Er hilft dir, das Problem zu zeigen, damit der Handwerker genau weiß, was zu tun ist.',
    consentMic: 'Das Mikrofon ist für das Gespräch an.',
    consentCamera: 'Die Kamera schaltest du nur ein, wenn der Assistent darum bittet.',
    consentAi: 'Der Assistent ist eine KI, kein Mensch.',
    consentRecording: 'Ich erlaube Fotos und kurze Videos für den Handwerker.',
    consentRecordingNote: 'Aufnahmen werden nur für deinen Fall verwendet. Solange aufgenommen wird, siehst du eine rote Anzeige.',
    optOpenMic: 'Freisprechen statt Taste halten',
    start: 'Gespräch starten',
    micDenied: 'Ohne Mikrofon geht es nicht. Bitte erlaube den Zugriff oder tippe deine Antworten.',
    cameraAsk: 'Der Assistent möchte sich das kurz ansehen.',
    cameraOn: 'Kamera einschalten',
    cameraToggle: 'Kamera an oder aus',
    camOnShort: 'Kamera',
    camOffShort: 'Kamera aus',
    tryThis: 'Probier das',
    progress: 'Ablauf',
    stillNeeded: 'Was der Assistent noch braucht',
    send: 'Senden',
    typeInstead: 'Lieber tippen',
    typeShort: 'Aa',
    end: 'Ende',
    holdToTalk: 'Halten zum Sprechen',
    talking: 'Ich höre zu …',
    micOn: 'Mikro an',
    micOff: 'Mikro aus',
    recording: 'Aufnahme für das Ticket',
    stillSaved: 'Foto gespeichert',
    colleague: 'Ein Kollege aus dem Team ist dabei',
    reconnecting: 'Verbindung wird wiederhergestellt …',
    endedTitle: 'Danke!',
    ended: {
      complete: 'Der Assistent hat alles, was der Handwerker braucht. Gleich siehst du, wie es weitergeht.',
      guest_ended: 'Du hast das Gespräch beendet. Du kannst jederzeit eine neue Begehung starten.',
      cannot_see: 'Das hat über die Kamera nicht geklappt. Unser Team meldet sich bei dir.',
      needs_human: 'Ab hier übernimmt ein Mensch aus unserem Team.',
      timeout: 'Die Zeit ist um. Was bisher aufgenommen wurde, ist gespeichert.',
      error: 'Es gab ein technisches Problem. Unser Team kümmert sich darum.',
    },
    phase: { connecting: 'Verbinde …', listening: 'Hört zu', thinking: 'Denkt nach', speaking: 'Spricht', inspecting: 'Schaut hin', ended: 'Beendet' },
    guidance: {
      closer: 'Näher ran',
      further: 'Etwas weiter weg',
      other_side: 'Von der anderen Seite',
      hold_still: 'Bitte stillhalten',
      more_light: 'Mehr Licht, bitte',
      show_label: 'Zeig das Typenschild',
      show_whole_room: 'Zeig den ganzen Raum',
      pan_left: 'Nach links schwenken',
      pan_right: 'Nach rechts schwenken',
    },
  },
  en: {
    consentTitle: 'Live check',
    consentIntro: 'You are about to talk to our digital assistant. It helps you show the problem so the craftsman knows exactly what to do.',
    consentMic: 'The microphone is on for the conversation.',
    consentCamera: 'You turn on the camera only when the assistant asks.',
    consentAi: 'The assistant is an AI, not a person.',
    consentRecording: 'I allow photos and short videos for the craftsman.',
    consentRecordingNote: 'Recordings are used for your case only. While recording you see a red indicator.',
    optOpenMic: 'Hands-free instead of holding a button',
    start: 'Start conversation',
    micDenied: 'This needs the microphone. Please allow access or type your answers.',
    cameraAsk: 'The assistant would like to take a look.',
    cameraOn: 'Turn on camera',
    cameraToggle: 'Camera on or off',
    camOnShort: 'Camera',
    camOffShort: 'Camera off',
    tryThis: 'Try this',
    progress: 'Progress',
    stillNeeded: 'What the assistant still needs',
    send: 'Send',
    typeInstead: 'Type instead',
    typeShort: 'Aa',
    end: 'End',
    holdToTalk: 'Hold to talk',
    talking: 'Listening …',
    micOn: 'Mic on',
    micOff: 'Mic off',
    recording: 'Recording for the ticket',
    stillSaved: 'Photo saved',
    colleague: 'A colleague from the team joined',
    reconnecting: 'Reconnecting …',
    endedTitle: 'Thank you!',
    ended: {
      complete: 'The assistant has everything the craftsman needs. You will see the next steps in a moment.',
      guest_ended: 'You ended the conversation. You can start a new check any time.',
      cannot_see: 'That did not work over the camera. Our team will get in touch.',
      needs_human: 'A person from our team takes over from here.',
      timeout: 'Time is up. Everything captured so far is saved.',
      error: 'There was a technical problem. Our team is on it.',
    },
    phase: { connecting: 'Connecting …', listening: 'Listening', thinking: 'Thinking', speaking: 'Speaking', inspecting: 'Looking', ended: 'Ended' },
    guidance: {
      closer: 'Move closer',
      further: 'Move back a little',
      other_side: 'From the other side',
      hold_still: 'Please hold still',
      more_light: 'More light, please',
      show_label: 'Show the type plate',
      show_whole_room: 'Show the whole room',
      pan_left: 'Pan to the left',
      pan_right: 'Pan to the right',
    },
  },
}

export function pickLang(param) {
  if (param === 'de' || param === 'en') return param
  return (navigator.language || 'de').toLowerCase().startsWith('de') ? 'de' : 'en'
}

export function strings(lang) {
  return STRINGS[lang] || STRINGS.de
}

/** Fills elements with data-t / data-t-title from the string table. */
export function applyStatic(lang, root = document) {
  const s = strings(lang)
  document.documentElement.lang = lang
  for (const el of root.querySelectorAll('[data-t]')) el.textContent = s[el.dataset.t] ?? el.dataset.t
  for (const el of root.querySelectorAll('[data-t-title]')) el.title = s[el.dataset.tTitle] ?? ''
}
