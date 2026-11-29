// The case decision engine reads all guest messages. These phrases opt in to additional transport actions.
const cancelCallback = [
  /^(?:ich (?:möchte|will)|kannst du|könnt ihr|können sie) (?:den |meinen )?rückruf (?:bitte )?(?:absagen|abbrechen|stornieren)$/,
  /^(?:sag|sagt|sagen sie) (?:den |meinen )?rückruf (?:bitte )?ab$/,
  /^ich (?:brauche|möchte|will) (?:den |meinen )?rückruf nicht(?: mehr)?$/,
  /^nicht(?: mehr)? (?:anrufen|zurückrufen)$/,
  /^(?:could you |can you |i want to )?cancel (?:my |the )?(?:call|callback)$/,
  /^i (?:do not|don't) (?:need|want) (?:the|a|my) (?:call|callback)(?: anymore| any more)?$/,

  /^(?:rückruf stopp|(?:den |meinen )?rückruf (?:absagen|abbrechen|stornieren))$/,
  /^(?:ich (?:möchte|brauche|will) )?keinen rückruf(?: mehr)?$/,
  /^ruf(?:t|en sie)? mich (?:bitte )?nicht(?: mehr)? (?:an|zurück)$/,
  /^(?:cancel (?:my |the )?callback|(?:do not|don't) call me(?: back)?)$/,
  /^i (?:no longer (?:need|want)|don't (?:need|want)) a callback$/,
]
const requestCallback = [
  /^(?:(?:mich )?(?:noch ?mal|noch einmal|erneut|wieder) (?:anrufen|zurückrufen)|(?:anrufen|zurückrufen) bitte nochmal)$/,
  /^(?:can|could|would) (?:you|someone) (?:please )?(?:call|phone) me (?:back )?again$/,

  /^(?:(?:um (?:einen )?)?rückruf|callback|call back|(?:mich )?zurückrufen)$/,
  /^(?:ich (?:möchte|hätte gern|brauche)|ich bitte um) (?:bitte )?einen rückruf$/,
  /^(?:könnt ihr mich|kannst du mich|können sie mich|kann mich jemand|könnte mich jemand|könnte jemand mich) (?:(?:bitte|kurz|mal|jetzt) )*(?:zurückrufen|anrufen)$/,
  /^ruf(?:t|en sie)? mich (?:(?:bitte|kurz|mal|jetzt) )*(?:an|zurück)$/,
  /^(?:(?:could|would|can) (?:you|someone|somebody|someone from (?:your |the )?team) (?:please )?)?(?:give me a call|(?:call|phone) me(?: back)?)$/,
]
const requestAssistant = [
  /^(?:ki[- ]?anruf|ai call)$/,
  /^(?:(?:wie )?(?:kann|darf) ich|ich (?:will|möchte|würde gern)) (?:dich|die ki|den (?:ki[- ]?)?assistenten) (?:jetzt |kurz )?anrufen$/,
  /^ich (?:will|möchte|würde gern) mit (?:der ki|dem (?:ki[- ]?)?assistenten|dir) (?:sprechen|telefonieren)$/,
  /^(?:can i|could i|how (?:do|can) i|i (?:want|would like) to|i'd like to) (?:call|phone|speak to|talk to) (?:you|the ai|the (?:ai )?assistant)$/,
]
const requestCall = [
  /^(?:anruf|anrufen|call|telefonieren|backoffice anrufen)$/,
  /^(?:kann|darf|wie kann) ich (?:(?:euch|die rezeption|das team|den gästeservice) (?:bitte )?anrufen|(?:mit euch|mit der rezeption|mit dem team) telefonieren)$/,
  /^ich (?:möchte|will) (?:(?:euch|die rezeption) anrufen|(?:mit euch |mit dem team )?telefonieren)$/,
  /^(?:can i|how (?:do|can) i|i(?:'d like| want) to) (?:call|phone) (?:you|the team|reception|the front desk)$/,
]
const requestVideoLink = [
  /^(?:(?:schick(?:e|t)?|send(?:e|et)?) (?:mir |uns )?(?:bitte )?|ich (?:brauche|möchte|hätte gern) )?(?:noch ?mal |erneut )?(?:(?:einen|den) )?(?:neuen? )?(?:video|kamera)[ -]?link(?: (?:erneut|noch ?mal))?$/,
  /^(?:kannst du|könnt ihr|können sie) (?:mir |uns )?(?:bitte )?(?:noch ?mal |erneut )?(?:einen|den) (?:neuen )?(?:video|kamera)[ -]?link (?:senden|schicken)$/,
  /^(?:(?:could|can|may) i (?:have|get)|i (?:need|would like)|(?:could you |can you )?(?:please )?(?:send|resend)(?: me| us)?) (?:a|the|another) (?:new )?(?:video|camera)[ -]?link(?: again)?$/,
  /^(?:a |the |another )?(?:new )?(?:camera|video)[ -]?link(?: again)?$/,
  /^(?:der|mein) (?:video|kamera)[ -]?link (?:ist abgelaufen|funktioniert nicht(?: mehr)?)$/,
  /^ich habe (?:den (?:video|kamera)[ -]?link nicht|keinen (?:video|kamera)[ -]?link) (?:bekommen|erhalten)$/,
  /^(?:the|my) (?:video|camera)[ -]?link (?:expired|has expired|doesn't work|no longer works)$/,
  /^i (?:haven't received|didn't (?:receive|get)) (?:a|the) (?:video|camera)[ -]?link$/,
]
const requestVideo = [
  /^(?:video|kamera|camera|live[- ]?(?:video|check)|video[- ]?(?:anruf|chat|call)(?: starten)?)$/,
  /^(?:ich (?:möchte|will|würde gerne?)|(?:können|könnten) wir|lass uns) (?:kurz |bitte )?(?:einen |den )?video[- ]?(?:chat|anruf)(?: (?:starten|machen|beginnen))?$/,
  /^(?:(?:können|könnten) wir|lass uns) (?:kurz )?(?:videochatten|per video (?:sprechen|telefonieren))$/,
  /^(?:can (?:we|i)|could (?:we|i)|i(?:'d like| want) to|let's) (?:start|have|join) a (?:quick )?video (?:call|chat)$/,
  /^(?:can we|could we|let's) video chat$/,
  /^(?:ich (?:will|möchte)|(?:kann|darf) ich) (?:euch |dir )?(?:das |es )?(?:per video|mit der kamera) zeigen$/,
  /^(?:can|could) i show (?:you|the team) (?:this|it|(?:the|my) [\p{L}-]+) (?:on (?:the )?camera|on video|by video)$/u,
]

/** A request to replace an earlier offer can use its delivery history even after the conversation moved on. */
export function repeatsCameraLink(text: string) {
  const normalized = text.normalize('NFKC').replace(/[’‘]/g, "'")
  return /\b(?:erneut|noch\s?mal|abgelaufen|funktioniert nicht|(?:nicht|keinen [\w-]*link) (?:bekommen|erhalten)|again|resend|expired|doesn't work|no longer works|haven't received|didn't (?:receive|get))\b/iu.test(normalized)
}

/** The private inbox and callback control must recognise the same complete code messages. */
export function callbackCode(text: string) {
  const input = text.trim()
  const legacy = /^(?:rückruf|callback)\s+(\d{1,12})[.! ]*$/iu.exec(input)
  if (legacy) return { digits: legacy[1]!, legacy: true }
  const current = /^(?:(?:code|fallcode|case code)\s*[:#]?\s*)?(\d{7})[.! ]*$/iu.exec(input)
  if (current) return { digits: current[1]!, legacy: false }
}

export function guestContact(text: string, assistantAvailable = false): 'callback' | 'call' | 'ai_call' | 'video' | 'video_link' | 'resend' | 'cancel_callback' | undefined {
  const input = text.normalize('NFKC').trim().toLowerCase().replace(/[’‘]/g, "'")
    .replace(/\s+/g, ' ').replace(/[.!?]+$/, '').trim()
  // A quoted, conditional or third-party call is a conversation turn, not an invitation to call the handset.
  const request = input.replace(/^(?:hallo|hi|hello|ja|yes)[, ]+/, '').replace(/^(?:bitte|please)[, ]+/, '').replace(/[, ]+(?:bitte|please)$/, '')
  const cancelText = request.replace(/^[„“"«](.+)[“”"»]$/, '$1').replace(/^(?:bitte|please)[, ]+/, '')
  if (cancelCallback.some(pattern => pattern.test(cancelText))) return 'cancel_callback'
  if (input === 'bitte anrufen' || input === 'bitte mich anrufen' || requestCallback.some(pattern => pattern.test(request))) return 'callback'
  if (assistantAvailable && requestAssistant.some(pattern => pattern.test(request))) return 'ai_call'
  if (requestCall.some(pattern => pattern.test(request))) return 'call'
  if (requestVideoLink.some(pattern => pattern.test(request))) return 'video_link'
  if (requestVideo.some(pattern => pattern.test(request))) return 'video'
  // Ambiguous on its own. The channel acts on this only when a signed reply quotes an actual camera offer.
  if (/^(?:(?:den link )?(?:noch ?mal|noch einmal|erneut)|(?:den link )?(?:bitte )?erneut senden|(?:please )?(?:send (?:it|the link) again|resend(?: it| the link)?))$/.test(request)) return 'resend'
}
