import type { CaseState } from './contracts/state'

export const WIFI_CHECK = 'remote_wifi_diagnosis'
export const WIFI_REPORT = 'wifi.remote_report'
export const WIFI_FIRST_STEP = 'reconnect_device'

const outage = /kein(?:e[nr]?)? (?:wlan|internet|verbindung)|no (?:internet|wi[ -]?fi|connection)|(?:wlan|wi[ -]?fi|internet|router|connection|verbindung).{0,40}(?:(?:geht|funktioniert) (?:(?:schon wieder|wieder|erneut|gar|immer noch) )?nicht|ausgefallen|unterbr|bricht|langsam|offline|down|outage|slow|drops|not working|doesn.t work|won.t connect)|(?:cannot|can.t|unable to) connect.{0,25}(?:wi[ -]?fi|network)/i
export const wifiInfoOnly = (s: string) => /(?:kein|no|missing).{0,12}(?:wlan|wi[ -]?fi)[- ]?(?:passwort|password)|(?:no|keine?) (?:problems?|probleme) (?:with|mit)/i.test(s) || /no (?:internet|wi[ -]?fi|connection) (?:problems?|issues?)|keine? (?:wlan|internet|verbindungs)[ -]?(?:probleme|störungen)|(?:internet|wi[ -]?fi|wlan) (?:works (?:again|fine)|funktioniert wieder(?! (?:nicht|nur|kaum)))/i.test(s)
const cannotJoin = /\bnicht (?:mehr )?(?:ins|in (?:das|dieses)) (?:wlan|wi[ -]?fi)\b|\b(?:wlan|wi[ -]?fi|internet) (?:ist (?:kaputt|gestört)|(?:isn['’]t|won['’]t) (?:working|connect))\b/i
export const reportsWifiFault = (s: string) => (outage.test(s) || cannotJoin.test(s)) && !wifiInfoOnly(s)
export function shortWifiAnswer(text: string): boolean | undefined {
  const answer = /^(ja|yes|nein|no)[.!]*$/i.exec(text.trim())
  return answer ? /^(ja|yes)$/i.test(answer[1]) : undefined
}
export const wifiRestoredText = (text: string) => /^(?:(?:danke|ja|yes|thanks|thank you|great|jetzt|now)[,.! ]+)*(?:(?:es|das|das wlan|das internet|die verbindung|wlan|internet) (?:geht|funktioniert|läuft)(?: jetzt)? wieder|(?:geht|funktioniert|läuft) (?:es |das wlan |das internet )?(?:jetzt )?wieder|(?:it|the (?:internet|wi[ -]?fi)|wifi) (?:works|is working|is back(?: online)?)(?: now| again)?|it.s (?:working|back)(?: now| again)?)[,.! ]*(?:(?:danke|thanks|thank you)[.! ]*)?$/i.test(text.trim())
export const stillBroken = /(?:immer noch|weiterhin|nach wie vor).{0,22}(?:nicht|kein|aus|offline|rot)|(?:geht|funktioniert) nicht|hat (?:nichts|nicht) (?:gebracht|geholfen)|still (?:not|no |down|offline|does not|doesn.t|can.t|cannot|off)|did(?:n.t| not) (?:work|help)/i
const attempted = /(?:router|modem|wlan|wi[ -]?fi).{0,30}(?:neu gestartet|aus.{1,8}eingeschaltet|restarted|reconnected)|(?:restarted|reconnected).{0,28}(?:router|modem|wi[ -]?fi)|neustart.{0,22}(?:half nicht|ohne erfolg)/i
const negatedAttempt = /noch nicht|nicht neu gestartet|(?:haven.t|have not|didn.t|did not|never) (?:yet )?(?:restart|reconnect)/i
export const reportsFailedWifiStep = (s: string) => !negatedAttempt.test(s) && attempted.test(s) && (stillBroken.test(s) || reportsWifiFault(s))

export function freshWifiEpisode(c: CaseState) {
  return {
    selfHelp: [],
    facts: Object.fromEntries(Object.entries(c.facts).filter(([key]) => !key.startsWith('wifi.') && !key.startsWith('pilot.wifi_check.'))),
    wifiEpisodeMessageIndex: c.transcript.at(-1)?.from === 'guest' ? c.transcript.length - 1 : c.transcript.length,
  }
}

export function failedWifiCheck(c: CaseState): boolean {
  if (c.playbookId !== 'wifi' || c.status === 'resolved' || c.resolution.reportedWorked === true || c.facts['wifi.restored']?.value === true) return false
  const step = c.selfHelp.at(-1)
  if (step?.worked === true) return false
  if (step?.worked === false || (step && c.resolution.reportedWorked === false)) return true
  const last = c.transcript.slice(c.wifiEpisodeMessageIndex ?? 0).findLast(t => t.from === 'guest')
  // Only a direct answer to the reconnect prompt may set its result, even if perception infers other Wi-Fi facts.
  if (last && shortWifiAnswer(last.text) !== undefined) return false
  if (last && reportsFailedWifiStep(last.text)) return true
  const instruction = step ? c.transcript.findLastIndex(t => t.relatesTo?.stepId === step.stepId) : -1
  if (last && instruction >= 0 && c.transcript.indexOf(last) > instruction && stillBroken.test(last.text)) return true
  return c.facts['wifi.restored']?.value === false && c.facts['wifi.router_restarted']?.value === true
}

export function wifiReportLines(c: CaseState): string[] {
  const fact = c.facts[WIFI_REPORT]
  return fact?.provenance === 'system' && Array.isArray(fact.value) ? fact.value : []
}

const lights: Record<string, [string, string]> = {
  no_lights: ['Auf dem Bild ist keine leuchtende Anzeige erkennbar. Das kann an der Stromversorgung oder am Bild liegen.', 'I can’t see any illuminated indicators. That could be the power supply or the image.'],
  internet_light_off: ['Die Internetanzeige scheint aus zu sein. Der Router zeigt keine Internetverbindung an.', 'The internet indicator appears unlit. The router is not showing an internet connection.'],
  internet_light_red: ['Die Internetanzeige scheint rot oder blinkend. Das kann auf ein Verbindungsproblem hindeuten.', 'The internet indicator appears red or flashing. That can indicate a connection problem.'],
  all_normal: ['Die sichtbaren Anzeigen wirken normal. Allein daran lässt sich der Internetzugang nicht überprüfen.', 'The visible indicators look normal. The lights alone cannot confirm internet access.'],
}
export function explainRouterLight(value: unknown, language: string) {
  return typeof value === 'string' && Object.hasOwn(lights, value) ? lights[value][language.startsWith('de') ? 0 : 1] : undefined
}
