// The case decision engine reads all guest messages. These phrases opt in to additional transport actions.
const cancelCallback = [
  /^(?:rückruf stopp|(?:den |meinen )?rückruf (?:absagen|abbrechen|stornieren))$/,
  /^(?:ich (?:möchte|brauche|will) )?keinen rückruf(?: mehr)?$/,
  /^ruf(?:t|en sie)? mich (?:bitte )?nicht(?: mehr)? (?:an|zurück)$/,
  /^(?:cancel (?:my |the )?callback|(?:do not|don't) call me(?: back)?)$/,
  /^i (?:no longer (?:need|want)|don't (?:need|want)) a callback$/,
]
const requestCallback = [
  /^(?:(?:um (?:einen )?)?rückruf|callback|call back|(?:mich )?zurückrufen)$/,
  /^(?:ich (?:möchte|hätte gern|brauche)|ich bitte um) (?:bitte )?einen rückruf$/,
  /^(?:könnt ihr mich|kannst du mich|können sie mich|kann mich jemand|könnte mich jemand|könnte jemand mich) (?:(?:bitte|kurz|mal|jetzt) )*(?:zurückrufen|anrufen)$/,
  /^ruf(?:t|en sie)? mich (?:(?:bitte|kurz|mal|jetzt) )*(?:an|zurück)$/,
  /^(?:(?:could|would|can) (?:you|someone|somebody|someone from (?:your |the )?team) (?:please )?)?(?:give me a call|(?:call|phone) me(?: back)?)$/,
]
const requestCall = [
  /^(?:anruf|anrufen|call|telefonieren|backoffice anrufen)$/,
  /^(?:kann|darf|wie kann) ich (?:(?:euch|die rezeption|das team|den gästeservice) (?:bitte )?anrufen|(?:mit euch|mit der rezeption|mit dem team) telefonieren)$/,
  /^ich (?:möchte|will) (?:(?:euch|die rezeption) anrufen|(?:mit euch |mit dem team )?telefonieren)$/,
  /^(?:can i|how (?:do|can) i|i(?:'d like| want) to) (?:call|phone) (?:you|the team|reception|the front desk)$/,
]
const requestVideo = [
  /^(?:video|kamera|camera|live[- ]?(?:video|check)|videoanruf)$/,
  /^(?:ich (?:will|möchte)|(?:kann|darf) ich) (?:euch |dir )?(?:das |es )?(?:per video|mit der kamera) zeigen$/,
  /^(?:can|could) i show (?:you|the team) (?:this|it) (?:on (?:the )?camera|on video|by video)$/,
]

export function guestContact(text: string): 'callback' | 'call' | 'video' | 'cancel_callback' | undefined {
  const input = text.normalize('NFKC').trim().toLowerCase().replace(/[’‘]/g, "'")
    .replace(/\s+/g, ' ').replace(/[.!?]+$/, '').trim()
  // A quoted, conditional or third-party call is a conversation turn, not an invitation to call the handset.
  const request = input.replace(/^(?:bitte|please)[, ]+/, '').replace(/[, ]+(?:bitte|please)$/, '')
  if (cancelCallback.some(pattern => pattern.test(request))) return 'cancel_callback'
  if (input === 'bitte anrufen' || input === 'bitte mich anrufen' || requestCallback.some(pattern => pattern.test(request))) return 'callback'
  if (requestCall.some(pattern => pattern.test(request))) return 'call'
  if (requestVideo.some(pattern => pattern.test(request))) return 'video'
}
