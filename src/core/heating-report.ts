const heatingDevice = /\b(?:heizung(?:en)?|heizkörper\w*|thermostat\w*|radiators?|heaters?|heating|heat)\b/iu
const coldRoom = /\b(?:wohnung|(?:wohn|schlaf)?zimmer|räume\w*|apartment|flat|rooms?|house)\s+(?:(?:ist|sind|bleibt|is|are|stays|ist es|is still|viel zu|sehr|too|so|really|still|immer noch)\s+){0,3}(?:kalt|eiskalt|cold|freezing)\b|\b(?:kalt|eiskalt|cold|freezing)\s+(?:(?:in|im|der|meiner|unserer|the|our|my|dieser|here|hier|ganzen)\s+){0,6}(?:wohnung|(?:wohn|schlaf)?zimmer|apartment|flat|rooms?)\b/iu
const heatingFault = /\b(?:kalt|kalte[nmrs]?|eiskalt|defekt|kaputt|ausgefallen|ausfall|aus|nicht|ohne|keine?|broken|cold|freezing|fails?|failed|stopped|isn't|aren't|won't|doesn't|don't|not|no|off)\b/iu

export function reportsHeatingFault(text: string) {
  const sentences = text.normalize('NFKC').replace(/[’‘]/g, "'").split(/[,;.!?\n]|\b(?:and|und|but|aber|sondern|however)\b/iu)
  return sentences.some(sentence => {
    const roomText = sentence.replace(/\b(?:water heaters?|hot[ -]water heating)\b/gi, '')
    if (/\b(?:not|isn't|aren't|nicht)\s+(?:broken|kaputt|defekt|kalt|cold|freezing)\b|\b(?:kein(?:e[nms]?)?|no)\s+(?:problem\w*|fehler|defekt|issues?|trouble|faults?)\b/iu.test(roomText)) return false
    return coldRoom.test(roomText) || (heatingDevice.test(roomText) && heatingFault.test(roomText)) ||
      /\b(?:no heat|keine heizwärme|heizt nicht|heizen nicht)\b/i.test(roomText)
  })
}
