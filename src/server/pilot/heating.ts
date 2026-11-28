import type { CaseState } from '../../core/contracts/state'
import type { PilotAssessment } from './intelligence'

export const heatingVideoStep = 'heating_video'
export const legacyClarification = { de: 'Was genau funktioniert in der Wohnung gerade nicht?', en: 'What exactly isn’t working in the apartment?' } as const
const heatingDevice = /\b(?:heizung(?:en)?|heizkörper\w*|thermostat\w*|radiators?|heaters?|heating|heat)\b/iu
const coldRoom = /\b(?:wohnung|(?:wohn|schlaf)?zimmer|räume\w*|apartment|flat|rooms?|house)\s+(?:(?:ist|sind|bleibt|is|are|stays|ist es|is still|viel zu|sehr|too|so|really|still|immer noch)\s+){0,3}(?:kalt|eiskalt|cold|freezing)\b|\b(?:kalt|eiskalt|cold|freezing)\s+(?:(?:in|im|der|meiner|unserer|the|our|my|dieser|here|hier|ganzen)\s+){0,6}(?:wohnung|(?:wohn|schlaf)?zimmer|apartment|flat|rooms?)\b/iu
const heatingFault = /\b(?:kalt|kalte[nmrs]?|eiskalt|defekt|kaputt|ausgefallen|ausfall|aus|nicht|ohne|keine?|broken|cold|freezing|fails?|failed|stopped|isn't|aren't|won't|doesn't|don't|not|no|off)\b/iu
const heatingDetail = /\b(?:thermostat\w*|display|anzeige|grad|degrees?|temperature|temperatur|blank|leer|dunkel|fehler\w*|error|radiators?|heizkörper\w*|video|film\w*|camera|kamera|heizung\w*|heating|still|weiterhin|immer noch)\b|^\s*(?:ja|nein|yes|no|okay|ok|genau|exactly|alle|beide|both)[.! ]*$/iu

export function reportsHeatingFault(text: string) {
  const sentences = text.normalize('NFKC').replace(/[’‘]/g, "'").split(/[,;.!?\n]|\b(?:and|und|but|aber|sondern|however)\b/iu)
  return sentences.some(sentence => {
    const roomText = sentence.replace(/\b(?:water heaters?|hot[ -]water heating)\b/gi, '')
    if (/\b(?:not|isn't|aren't|nicht)\s+(?:broken|kaputt|defekt|kalt|cold|freezing)\b|\b(?:kein(?:e[nms]?)?|no)\s+(?:problem\w*|fehler|defekt|issues?|trouble|faults?)\b/iu.test(roomText)) return false
    return coldRoom.test(roomText) || (heatingDevice.test(roomText) && heatingFault.test(roomText)) ||
      /\b(?:no heat|keine heizwärme|heizt nicht|heizen nicht)\b/i.test(roomText)
  })
}

export function legacyHeatingComplaint(c: CaseState) {
  if (c.category !== 'unsupported' || c.owner.kind !== 'agent' || c.status === 'resolved' || c.status === 'handed_over' ||
      c.plan || c.ticketIds.length || c.media.length || c.resolution.checkSentAt) return
  const prompt = c.transcript.at(-1), report = c.transcript.at(-2)
  if (prompt?.from === 'agent' && !prompt.historical && Object.values(legacyClarification).some(text => text === prompt.text) &&
      report?.from === 'guest' && !report.historical && reportsHeatingFault(report.text)) return report
}

export function continuesHeating(c: CaseState, text: string) {
  if (pendingHeatingVideo(c)) return true
  if (!heatingDetail.test(text)) return false
  if (c.category === 'heating') return true
  // A case from before heating triage can already have the complaint followed by the old generic reply.
  return Boolean(legacyHeatingComplaint(c))
}

export function pendingHeatingVideo(c: CaseState) {
  if (c.category !== 'heating' || c.status === 'resolved' || c.status === 'handed_over' ||
      c.owner.kind !== 'agent' || c.plan || c.ticketIds.length || c.resolution.checkSentAt) return
  return c.transcript.findLast(m => m.from === 'agent' && m.relatesTo?.stepId === heatingVideoStep)
}

export function heatingPlan(c: CaseState, receivedVideo = false) {
  const de = c.language.toLowerCase().startsWith('de')
  const receipt = receivedVideo ? de ? 'Danke, dein Video ist angekommen. ' : 'Thanks, I received your video. ' : ''
  return {
    reply: receipt + (de ? 'Soll ich die Haustechnik bitten, sich die Heizung anzusehen?' : 'Shall I ask maintenance to check the heating?'),
    plan: { team: 'maintenance' as const, title: de ? 'Heizung prüfen lassen' : 'Request a heating inspection' },
  }
}

export function heatingReply(c: CaseState, text: string): Pick<PilotAssessment, 'action' | 'reply' | 'plan' | 'stepId'> {
  const de = c.language.toLowerCase().startsWith('de')
  if (c.ticketIds.length) return { action: 'ask_guest', reply: de
    ? 'Dein Auftrag ist im Fall hinterlegt. Möchtest du dem Team noch etwas zur Heizung mitteilen?'
    : 'Your request is on this case. Is there anything else you’d like the team to know about the heating?' }
  if (c.plan?.status === 'proposed') return { action: 'ask_guest', reply: de
    ? 'Der Vorschlag ist hier im Chat. Wenn er für dich passt, kannst du ihn bestätigen.'
    : 'The proposed next step is here in the chat. You can confirm it when you’re ready.' }
  // A guest can use the attachment button before typing their very first report.
  if (!c.category && !c.transcript.some(m => m.from === 'guest' && !m.historical) &&
      c.media.some(m => m.kind === 'video' && m.origin === 'guest')) return {action: 'propose_plan', ...heatingPlan(c, true)}
  const asked = pendingHeatingVideo(c)
  if (asked && /^(?:ja|yes|klar|sure|ok(?:ay)?|mache ich|mach ich|will do)[!. ]*$/i.test(text))
    return { action: 'ask_guest', reply: de ? 'Danke, du kannst den Clip hier im Chat anhängen.' : 'Thanks, you can attach the clip here in the chat.' }
  if (asked || /(?:kein|ohne|without|no) video|(?:cannot|can't) (?:film|record)|nicht filmen/i.test(text))
    return { action: 'propose_plan', ...heatingPlan(c) }
  return { action: 'request_media', stepId: heatingVideoStep, reply: de
    ? 'Ich helfe dir mit der Heizung. Kannst du ein kurzes Video vom Thermostat machen und dabei erzählen, was du siehst? Du kannst es mir auch hier schreiben.'
    : 'I can help with the heating. Can you take a short video of the thermostat and talk me through what you see? You can also tell me here in writing.' }
}
