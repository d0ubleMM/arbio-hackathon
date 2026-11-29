/** Explicit reports of immediate danger. Ambiguous maintenance problems continue through the normal intake. */
export type GuestEmergency = 'fire' | 'gas' | 'medical' | 'police'
export type EmergencyGuidance = GuestEmergency | 'fire_or_gas'
type Language = 'de' | 'en'
type Report = { kind: GuestEmergency; language: Language }

const patterns: ReadonlyArray<[GuestEmergency, Language, RegExp[]]> = [
  ['fire', 'de', [
    // In "im Zimmer brennt die Lampe", the light is the subject of "brennt".
    /\b(?:wohnung|apartment|zimmer|schlafzimmer|wohnzimmer|kinderzimmer|badezimmer|bad|flur|küche|haus|ofen|herd|steckdose|mülleimer|treppenhaus|vorhang|sofa|bett) (?:steht in flammen|brennt\b(?! (?:(?:noch|immer|nachts|tagsüber|auch|wieder|nur) )*(?:(?:das|die|ein\w*|kein\w*|mein\w*|unser\w*) )?(?:licht|nachtlicht|lampe|leselampe|leuchte|beleuchtung|glühbirne|kerze)\b))/u,
    /\b(?:es|hier) brennt (?:gerade |jetzt )?(?:in (?:der|meiner|unserer) (?:wohnung|küche)|im (?:apartment|haus|zimmer|schlafzimmer|wohnzimmer|kinderzimmer|badezimmer|bad|flur|treppenhaus)|bei (?:mir|uns))\b/u,
    /^(?:(?:hilfe|achtung|hallo)[ ,:]+)?(?:es brennt|bei (?:mir|uns) brennt es|hier brennt alles|feuer|wohnungsbrand)(?: hier| bei uns)?$/u,
    /\b(?:rauch|flammen) (?:kommt |kommen )?aus (?:der|einer) steckdose\b/u,
    /\baus (?:der|meiner|unserer) (?:küche|wohnung|steckdose) (?:kommt|quillt|zieht) (?:dichter )?rauch\b/u,
    /\b(?:feuer|flammen|dichter rauch) (?:in (?:der|meiner|unserer) (?:wohnung|küche)|im (?:apartment|zimmer|schlafzimmer|wohnzimmer|kinderzimmer|badezimmer|bad|haus|flur|treppenhaus))\b/u,
    /(?:^|\s)überall (?:dichter )?rauch\b|\b(?:starker brandgeruch|es riecht stark verbrannt)\b/u,
  ]],
  ['fire', 'en', [
    /\b(?:apartment|flat|bedroom|bathroom|room|kitchen|building|house|oven|stove|outlet|bed|sofa|curtains?) (?:(?:is|are) (?:on fire|burning)|(?:has|have) caught fire)\b/u,
    /\b(?:fire|flames|thick smoke) in (?:my |our |the |this )?(?:flat|apartment|kitchen|room|bedroom|bathroom|living room|dining room|building|house|hallway|oven)\b/u,
    /\b(?:smoke|flames) (?:are |is )?(?:coming|pouring) (?:out of|from) (?:my |the |an? )?(?:outlet|socket|breaker panel)\b/u,
    /\b(?:can't|cannot) put (?:(?:the|this) fire out|out (?:the|this) fire)\b/u,
    /\bsmoke everywhere\b|^(?:help[, :]+)?(?:fire|there(?:'s| is) a fire)(?: here)?$/u,
  ]],
  ['gas', 'de', [
    /\b(?:riecht(?:'s| es)? (?:(?:hier|stark|im (?:apartment|haus|zimmer|bad|flur|schlafzimmer)|in (?:der|meiner|unserer) (?:wohnung|küche)) )*nach gas|(?:rieche|riechen) (?:hier |stark )?gas|gas (?:tritt aus|strömt aus|entweicht)|gasgeruch|gasl(?:e|ä|a)ck)\b/u,
    /\b(?:kohlenmonoxid|co)[ -]?(?:melder|alarm) (?:schlägt an|heult|ist losgegangen|ertönt)|\b(?:kohlenmonoxid|co)[ -]?alarm(?: hier| in der wohnung)?$/u,
  ]],
  ['gas', 'en', [
    /\b(?:(?:i|we) (?:can )?smell gas|(?:it |apartment |flat |room )?smells (?:strongly )?(?:of|like) gas|gas is leaking|(?:strong )?smell of gas)\b/u,
    /\bgas leak\b(?![ -](?:detector|sensor|monitor|alarm|test|drill)s?\b)/u,
    /\b(?:co|carbon monoxide|gas(?: leak)?) (?:alarm|detector) (?:is sounding|is going off)\b/u,
  ]],
  ['medical', 'de', [
    /\b(?:ist|liegt) (?:hier |jetzt |plötzlich )?(?:bewusstlos|reglos|leblos|nicht (?:mehr )?ansprechbar)\b/u,
    /\bzusammengebrochen und (?:ist |reagiert )?nicht (?:mehr )?(?:ansprechbar|auf ansprache)\b/u,
    /\b(?:atmet (?:jetzt |gar )*nicht(?: mehr)?|(?:bekomm(?:e|en|st|t)|krieg(?:e|t)) (?:gar )?keine luft(?: mehr)?|kann (?:gar )?nicht(?: mehr)? atmen|erstickt (?:gerade|hier))\b/u,
    /\b(?:(?:ich habe|hat) einen herzinfarkt\b(?! (?:gehabt|überstanden)\b)|(?:(?:ich habe|hat) (?:gerade|soeben)|erleidet(?: gerade)?) einen herzinfarkt\b)/u,
    /\b(?:ich brauche|wir brauchen) (?:sofort |dringend )?(?:einen |den )?(?:notarzt|rettungswagen)\b/u,
  ]],
  ['medical', 'en', [
    /\b(?:is|looks|(?:he|she|someone|somebody|son)'s) (?:unconscious|unresponsive|not breathing|choking)\b/u,
    /\b(?:isn't breathing|stopped breathing|can(?:not|'t) breathe|(?:is |am )?having a heart attack|(?:we|i) need an ambulance)\b/u,
  ]],
  ['police', 'de', [
    /\b(?:bedroht (?:mich|uns)|(?:ich werde|wir werden) (?:gerade )?(?:angegriffen|bedroht|geschlagen)|greift (?:mich|uns) an|schlägt (?:mich|uns)|(?:will|versucht) (?:mich|uns) (?:zu )?(?:töten|erstechen))\b/u,
    /\b(?:jemand|ein mann|eine frau|ein einbrecher|er|sie) (?:bricht (?:gerade )?(?:hier |bei (?:mir|uns) |in (?:meine|unsere|die) (?:wohnung|unterkunft) )?ein|versucht (?:gerade )?einzubrechen)\b/u,
    /\b(?:ich brauche|wir brauchen|ruft?|rufen sie) (?:sofort |dringend )?die polizei\b/u,
  ]],
  ['police', 'en', [
    /\b(?:attacking|threatening|hitting) (?:me|us)\b|\b(?:i am|i'm|we are|we're) (?:being attacked|in immediate danger)\b/u,
    /\b(?:someone|somebody|an? (?:man|woman|intruder)|people|he|she|they)(?:'(?:s|re) | (?:is |are )?)(?:breaking|trying to break) (?:in|into)\b/u,
    /\b(?:i|we) need (?:the )?police\b(?![ -](?:for (?:the )?)?(?:registration|reports?|clearance|certificates?|records?|forms?|stations?)\b)|\bcall (?:the )?police (?:now|immediately)\b/u,
  ]],
]

const nonCurrent = /\b(?:gestern|damals|früher|letzte woche|letztes jahr|beispielsatz|im film|im buch|in den nachrichten|wie (?:erkenne|entsteht)|bei einem gasleck|was ist ein|(?:es gab|wir hatten|ich hatte|there was|we had) (?:hier |früher |ein |einen |a )*(?:gasgeruch|gasleck|brand|gas leak)|falls|wenn|yesterday|last (?:week|year|night)|used to|for example|in (?:a|the) (?:film|movie|book)|in case of|in the event of|if|hypothetically)\b|(?:^|\s)(?:übung|probealarm|fire drill)\b/u
const negation: Record<GuestEmergency, RegExp> = {
  fire: /\b(?:kein\w* (?:feuer|brand|flammen|rauch)|brennt (?:es )?(?:gar |doch |jetzt |immer noch )?(?:nicht|nichts)|(?:no|not a) fire|(?:isn't|not) (?:on fire|burning)|fire (?:is|was|went) out|feuer (?:ist )?(?:aus|gelöscht))\b/u,
  gas: /\b(?:kein\w* (?:gas(?:geruch|leck)?|geruch)|nicht (?:mehr )?nach gas|gas(?:leck|geruch) (?:(?:ist|war|wurde|bereits|schon) )*(?:weg|behoben|beseitigt|repariert)|(?:no|not a) (?:gas leak|smell of gas)|(?:can't|cannot|don't|do not) smell gas|gas leak (?:was |is |has been )?(?:fixed|repaired))\b/u,
  medical: /\b(?:nicht(?: mehr)? (?:bewusstlos|leblos)|(?:not|no longer) (?:unconscious|choking)|(?:atmet nicht|isn't breathing|not breathing) (?:laut|loudly|ruhig|tief))\b/u,
  police: /\b(?:bedroht (?:mich|uns) nicht|greift (?:mich|uns) nicht an|(?:don't|do not) (?:need|call) (?:the )?police|not (?:attacking|threatening) (?:me|us))\b/u,
}

export function detectGuestEmergency(text: string): Report | undefined {
  const normalized = text.normalize('NFKC').toLowerCase().replace(/[’‘]/g, "'").replace(/[ \t]+/g, ' ')
  // A new, present-tense report can follow a resolved or hypothetical one in the same message.
  const current = normalized.replace(/\b(?:seit (?:gestern|letzter woche|letztem jahr)|since (?:yesterday|last (?:week|night|year)))\b */gu, '')
    // "The light in the bedroom is burning" describes the light; an explicit "on fire" still qualifies.
    .replace(/\b(?:light|lamp) in (?:the |our |this |my )?\w+(?: room)? is burning(?![, ]+help\b)(?=\s*(?:[.!?;,\n]|$))/gu, '')
    // A standalone menu question lists services. An urgent report can start with the same word.
    .replace(/\b(?:fire,\s*police or ambulance|feuer,\s*polizei oder (?:rettungsdienst|rettungswagen))\s*\?/gu, '')
  const statements = current.split(/[.!?;\n]+|\b(?:aber|doch jetzt|jedoch|but|however)\b/u)
  for (const statement of statements) {
    // A lead condition or historical attribution also qualifies the following clause.
    // A trailing aside cannot invalidate an earlier report; an explicit "now" starts a new one.
    const clauses = statement.split(/,\s*|\s+(?:und|and)\s+(?=(?:ich|wir|er|sie|es|wenn|falls|jetzt|nun|i|we|he|she|it|you|they|someone|if|now)\b)/u)
    let qualified = false
    for (const clause of clauses) {
      const value = clause.trim()
      if (nonCurrent.test(value)) {
        qualified = true
        continue
      }
      if (!value || (qualified && !/^(?:jetzt|nun|now|currently)\b/u.test(value))) continue
      qualified = false
      for (const [kind, language, expressions] of patterns) {
        if (expressions.some(pattern => pattern.test(value)) && !negation[kind].test(value)) return { kind, language }
      }
    }
  }
  return undefined
}

// European Commission, "112 – the EU's emergency phone number"; the national police numbers
// below are published by the German police and the Austrian government.
const euCountries = new Set('AT BE BG HR CY CZ DE DK EE ES FI FR GR HU IE IT LT LU LV MT NL PL PT RO SE SI SK'.split(' '))

const firstAction: Record<GuestEmergency, Record<Language, string>> = {
  fire: {
    de: 'Bring dich und andere über einen rauchfreien Weg ins Freie. Ist der Weg verraucht, bleib hinter einer geschlossenen Tür und mach dich am Fenster bemerkbar.',
    en: 'Get yourself and others outside by a smoke-free route. If smoke blocks your exit, stay behind a closed door and signal from a window.',
  },
  gas: {
    de: 'Geh mit allen sofort ins Freie. Benutze drinnen weder Schalter noch Telefon oder offene Flammen.',
    en: 'Get everyone outside now. Avoid switches, phones and open flames inside.',
  },
  medical: {
    de: 'Sag der Leitstelle, wo du bist und was passiert ist. Folge ihren Anweisungen.',
    en: 'Tell the dispatcher where you are and what happened. Follow their instructions.',
  },
  police: {
    de: 'Bring dich in Sicherheit, wenn das ohne zusätzliche Gefahr möglich ist. Nenne der Polizei deinen Standort.',
    en: 'Move to safety if you can do so safely. Give the police your location.',
  },
}

export function guestEmergencyGuidance(kind: EmergencyGuidance, language: string, country?: string): string {
  const lang = language.toLowerCase().startsWith('de') ? 'de' : 'en'
  const region = country?.trim().toUpperCase() ?? ''
  const number = kind === 'police' && region === 'DE' ? '110' : kind === 'police' && region === 'AT' ? '133' : euCountries.has(region) ? '112' : undefined
  const call = number
    ? lang === 'de' ? `Ruf ${kind === 'gas' ? 'von draußen ' : ''}jetzt ${number} an.` : `Call ${number} now${kind === 'gas' ? ' from outside' : ''}.`
    : lang === 'de' ? `Ruf ${kind === 'gas' ? 'von draußen ' : ''}jetzt den örtlichen Notruf an. In der EU erreichst du ihn unter 112.`
      : `Call the local emergency number now${kind === 'gas' ? ' from outside' : ''}. In the EU, dial 112.`
  if (kind === 'fire_or_gas') {
    const service = number ?? (lang === 'de' ? 'den örtlichen Notruf (in der EU 112)' : 'the local emergency number (112 in the EU)')
    return lang === 'de'
      ? `Wenn du Feuer, Rauch oder Gasgeruch bemerkst, ruf von einem sicheren Ort aus ${service} an. Bei Gasgeruch geh zuerst ins Freie und benutze drinnen weder Schalter noch Telefon oder Flammen. Bei Feuer nimm einen rauchfreien Ausgang. Ist der Weg verraucht, bleib hinter einer geschlossenen Tür und mach dich am Fenster bemerkbar.`
      : `If you notice fire, smoke or a gas smell, call ${service} from a safe place. If you smell gas, go outside first and avoid switches, phones and flames inside. For fire, use a smoke-free exit. If smoke blocks it, stay behind a closed door and signal from a window.`
  }
  const action = firstAction[kind][lang]
  return kind === 'gas' ? `${action} ${call}` : `${call} ${action}`
}
