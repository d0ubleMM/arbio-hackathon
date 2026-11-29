// UI strings in German and English. The assistant's own words come from the server in the session language.
const STRINGS = {
  de: {
    teamButton: 'Mit Team sprechen',
    teamRequest: 'Ich möchte jetzt mit einem Mitarbeiter sprechen.',
    teamTitle: 'Audiogespräch mit dem Team',
    teamConnecting: 'Die Kamera ist aus. Dein Audiogespräch wird vorbereitet.',
    teamUnavailable: 'Dieses Audiogespräch ist nicht mehr verfügbar.',
    teamRetry: 'Die Verbindung zum Team konnte noch nicht hergestellt werden.',
    retryTeam: 'Verbindung erneut versuchen',
    inviteNeeded: 'Öffne deinen Chat mit Arbio und starte den Videoanruf dort erneut.',
    inviteUsed: 'Dieser Video-Link wird bereits verwendet. Starte in deinem Chat mit Arbio einen neuen Videoanruf.',
    startRetry: 'Der Live-Check konnte gerade nicht starten. Tippe noch einmal auf „Gespräch starten“.',
    consentTitle: 'Live-Begehung',
    consentIntro: 'Du sprichst gleich mit unserem digitalen Assistenten. Er hilft dir, das Problem zu zeigen, damit der Handwerker genau weiß, was zu tun ist.',
    consentMic: 'Das Mikrofon ist für das Gespräch an.',
    consentCamera: 'Du entscheidest, wann du die Kamera einschaltest. Der Assistent sieht dann, was du zeigst. Du kannst sie jederzeit ausschalten.',
    consentGemini: 'Wenn du startest, wertet Arbio dein Mikrofon auf dem eigenen Server aus. Google Gemini Live erhält den bereinigten Gesprächstext und bei eingeschalteter Kamera einzelne Bilder.',
    consentAi: 'Der Assistent ist eine KI, kein Mensch.',
    consentRecording: 'Ich erlaube Fotos und kurze Videos ohne Ton, die der Assistent im Gespräch mit meiner Kamera macht.',
    consentRecordingNote: 'Gespeichert werden nur diese Fotos und Videos, kein durchgehendes Video. Dazu wird das Gespräch als Text mitgeschrieben. Alles kommt nur in deinen Fall für den Handwerker.{retention} Solange aufgenommen wird, siehst du oben eine rote Anzeige. Schaltest du die Kamera aus, wird sofort nichts mehr aufgenommen. Ohne Häkchen klappt das Gespräch auch, dann werden keine Fotos und Videos gespeichert.',
    consentRetention: ' Fotos und Videos werden {days} Tage nach Abschluss des Falls gelöscht.',
    consentRecordingRoom: 'Ich erlaube, dass das Videogespräch mit Bild und Ton aufgezeichnet wird, solange meine Kamera an ist, dazu einzelne Fotos und kurze Videos.',
    consentRecordingRoomNote: 'Die Aufzeichnung läuft nur, solange deine Kamera an ist, und endet, sobald du sie ausschaltest. Dazu wird das Gespräch als Text mitgeschrieben. Alles kommt nur in deinen Fall für den Handwerker.{retention} Die Aufzeichnung des Gesprächs bleibt beim Videodienst gespeichert, bis unser Team sie löscht. Solange aufgenommen wird, siehst du oben eine rote Anzeige. Ohne Häkchen klappt das Gespräch auch, dann wird nichts aufgezeichnet.',
    optOpenMic: 'Freisprechen statt Taste tippen',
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
    holdToTalk: 'Tippen zum Sprechen',
    talking: 'Ich höre zu … Tippen zum Senden',
    micOn: 'Mikro an',
    micOff: 'Mikro aus',
    recording: 'Aufnahme für das Ticket',
    stillSaved: 'Foto gespeichert',
    colleague: 'Ein Kollege aus dem Team ist dabei',
    reconnecting: 'Verbindung wird wiederhergestellt …',
    callHeader: 'Arbio Care',
    youPip: 'Du',
    lockedBadge: '📌 Bild gehalten · Hände frei',
    torchToggle: 'Taschenlampe an oder aus',
    speechUnavailable: 'Spracherkennung ist gerade nicht verfügbar. Bitte schreibe deine Nachricht.',
    voicePromptDefault: 'Beschreib kurz, was nicht stimmt – ich höre zu.',
    endedTitle: 'Danke!',
    ended: {
      complete: 'Der Assistent hat alles, was der Handwerker braucht. Gleich siehst du, wie es weitergeht.',
      guest_ended: 'Du hast das Gespräch beendet. Du kannst jederzeit eine neue Begehung starten.',
      cannot_see: 'Das hat über die Kamera nicht geklappt. Unser Team meldet sich bei dir.',
      needs_human: 'Für diesen Schritt brauchst du die Rezeption. Du erreichst sie im Gästechat.',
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
    teamButton: 'Speak to the team',
    teamRequest: 'I want to speak to a person.',
    teamTitle: 'Audio call with the team',
    teamConnecting: 'Your camera is off. We’re preparing your audio call.',
    teamUnavailable: 'This audio call is no longer available.',
    teamRetry: 'We couldn’t connect you to the team yet.',
    retryTeam: 'Try the connection again',
    inviteNeeded: 'Open your chat with Arbio and start the video call again.',
    inviteUsed: 'This video link is already in use. Start a new video call from your chat with Arbio.',
    startRetry: 'The live check could not start. Tap “Start conversation” to try again.',
    consentTitle: 'Live check',
    consentIntro: 'You are about to talk to our digital assistant. It helps you show the problem so the craftsman knows exactly what to do.',
    consentMic: 'The microphone is on for the conversation.',
    consentCamera: 'You choose when to turn on the camera. The assistant can then see what you show. You can turn it off at any time.',
    consentGemini: 'When you start, Arbio processes your microphone audio on its server. Google Gemini Live receives the redacted transcript and individual images while your camera is on.',
    consentAi: 'The assistant is an AI, not a person.',
    consentRecording: 'I allow photos and short videos without sound that the assistant takes with my camera during the call.',
    consentRecordingNote: 'Only these photos and videos are stored, no continuous video. The conversation is also written down as text. Everything goes into your case for the craftsman only.{retention} While anything is being recorded you see a red indicator at the top. When you turn the camera off, nothing more is recorded. Without the tick the call works too, then no photos or videos are stored.',
    consentRetention: ' Photos and videos are deleted {days} days after the case is closed.',
    consentRecordingRoom: 'I allow the video call to be recorded with picture and sound while my camera is on, plus single photos and short videos.',
    consentRecordingRoomNote: 'The recording runs only while your camera is on and stops as soon as you turn it off. The conversation is also written down as text. Everything goes into your case for the craftsman only.{retention} The call recording stays with the video service until our team deletes it. While anything is being recorded you see a red indicator at the top. Without the tick the call works too, then nothing is recorded.',
    optOpenMic: 'Hands-free instead of tapping a button',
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
    holdToTalk: 'Tap to talk',
    talking: 'Listening … tap to send',
    micOn: 'Mic on',
    micOff: 'Mic off',
    recording: 'Recording for the ticket',
    stillSaved: 'Photo saved',
    colleague: 'A colleague from the team joined',
    reconnecting: 'Reconnecting …',
    callHeader: 'Arbio Care',
    youPip: 'You',
    lockedBadge: '📌 Frame locked · hands-free OK',
    torchToggle: 'Flashlight on or off',
    speechUnavailable: 'Voice transcription is unavailable. Please type your message.',
    voicePromptDefault: 'Tell me briefly what is wrong — I am listening.',
    endedTitle: 'Thank you!',
    ended: {
      complete: 'The assistant has everything the craftsman needs. You will see the next steps in a moment.',
      guest_ended: 'You ended the conversation. You can start a new check any time.',
      cannot_see: 'That did not work over the camera. Our team will get in touch.',
      needs_human: 'Reception can help with the next step. You can reach them in your guest chat.',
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
  // The server writes what it records and how long it keeps it into <html data-record-room data-retention-days>.
  const html = document.documentElement
  const room = html.dataset.recordRoom === '1'
  // A period is named only when the server deletes media after it (data-retention-days > 0).
  const days = /^[1-9]\d{0,3}$/.test(html.dataset.retentionDays ?? '') ? html.dataset.retentionDays : ''
  const retention = days ? s.consentRetention.replaceAll('{days}', days) : ''
  const roomKey = { consentRecording: 'consentRecordingRoom', consentRecordingNote: 'consentRecordingRoomNote' }
  const text = (key) => key === 'consentAi' && html.dataset.geminiLive === '1' ? s.consentGemini : s[room && roomKey[key] ? roomKey[key] : key] ?? key
  for (const el of root.querySelectorAll('[data-t]')) el.textContent = text(el.dataset.t).replaceAll('{retention}', retention)
  for (const el of root.querySelectorAll('[data-t-title]')) el.title = s[el.dataset.tTitle] ?? ''
}
