import { compensationRequest } from '../../core/compensation-request'
import { detectGuestEmergency, guestEmergencyGuidance } from '../../core/guest-emergency'
import { reportsFailedWifiStep, reportsWifiFault, stillBroken, wifiRestoredText } from '../../core/wifi'
import type { HandoverReason } from '../../core/contracts/actions'
import type { GeminiConfig } from '../../core/contracts/config'
import type { GuestTone } from '../../core/contracts/events'
import type { Directory } from '../../core/contracts/reference'
import type { Logger, RedactedText, Redactor } from '../../core/contracts/security'
import type { CaseState } from '../../core/contracts/state'
import { continuesHeating, heatingReply, legacyClarification, reportsHeatingFault } from './heating'
import { classifyGuestTurn } from '../voice-handover/interpret'
import { createPilotPerception, type Feature, type PilotCue, type PilotTransport } from './perception-bridge'

export type PilotKind = 'wifi' | 'tap' | 'hot_water' | 'heating' | 'cleanliness' | 'access' | 'unsupported'
export interface PilotAssessment {
  kind: PilotKind
  tone: GuestTone
  escalation: HandoverReason | null
  source: 'local' | 'gemini'
  action: 'request_media' | 'diagnose_wifi' | 'ask_guest' | 'instruct_guest' | 'propose_plan' | 'handover' | 'check_resolution'
  reply: string
  staffTip: string
  stepId?: string
  plan?: { team: 'maintenance' | 'cleaning'; title: string }
}

const features: ReadonlyArray<readonly [Feature, RegExp]> = [
  ['network', /\bwi[ -]?fi\b|\b[wv][\s-]*l[\s-]*a[\s-]*n\b|internet|netzwerk|wireless|connection.*(?:drop|fail)/i],
  ['offline', /offline|disconnect|not connect|no signal|verbindung.{0,12}(?:weg|ab)|kein.{0,8}empfang/i],
  ['router', /router|modem|fritz.?box/i],
  ['device', /device|laptop|phone|handy|gerät|tablet|computer/i],
  ['light', /light|LED|blinkt|leucht/i],
  ['fixture', /\b(?:tap|faucet|mixer)\b|wasserhahn|armatur/i],
  ['drip', /\bdrip\w*|leak(?:s|ing)?\b|tropf|undicht/i],
  ['hot_water', /hot.?water|warmwasser|warmes wasser|wasser.{0,18}(?:kalt|nicht warm)/i],
  ['cold', /\bcold\b|\bkalt\w*|lauwarm|lukewarm/i],
  ['shower', /shower|dusch/i],
  ['basin', /sink|basin|waschbecken|spüle/i],
  ['bathroom', /bathroom|badezimmer|\bim bad\b/i],
  ['dirty', /\bdirty\b|filthy|stain|unclean|dreck|schmutz|fleck|ungeputzt/i],
  ['linen', /linen|sheets|towels?|bettwäsche|bettlaken|handtuch|handtücher/i],
  ['booking_access', /locked out|lockout|cannot (?:enter|get in)|can't (?:enter|get in)|door.?code|access.?code|check.?in code|tür.?code|zugangs?code|ausgesperrt|nicht (?:rein|in die wohnung)|\[(?:DOOR_CODE|LOCKBOX_CODE)\]/i],
  ['all_devices', /all (?:my |the )?devices|both devices|alle[n]? geräten?|beiden geräten/i],
  ['all_fixtures', /all (?:the )?(?:taps|faucets)|every (?:tap|faucet)|both.{0,14}(?:shower|basin|sink)|überall|an allen (?:hähnen|wasserhähnen)/i],
]
const affirmativeFloor = /(?:water|wasser).{0,45}(?:on (?:the )?floor|onto (?:the )?floor|across (?:the )?floor|auf (?:dem|den) boden)|(?:floor|boden).{0,16}(?:wet|nass)|(?:wet|soaked) floor|nasser boden|überschwemm|\bflood(?:ed|ing)\b/i
const dryFloor = /(?:no|kein) (?:water|wasser).{0,18}(?:floor|boden)|(?:floor|boden).{0,14}(?:dry|trocken|not wet|nicht nass)|(?:stays|bleibt).{0,12}(?:basin|sink|becken)/i
const attempted = /already (?:tried|checked|closed|restarted)|still (?:drip|cold|offline|broken)|did(?:n't| not) (?:work|help)|did that|bereits (?:versucht|geprüft|geschlossen)|schon (?:probiert|versucht|geprüft|zugedreht|neu gestartet)|tropft (?:immer noch|weiter)|hat (?:nichts|nicht) geholfen|immer noch kalt/i
const confirmedFixed = /^(?:yes[, ]+|ja[, ]+)?(?:it (?:is fixed|works(?: again| now)?)|that (?:worked|fixed it)|(?:es|das) (?:geht|funktioniert) (?:wieder|jetzt)|problem (?:gelöst|behoben))[.! ]*$/i
const credentials = /(?:wi[ -]?fi|wlan|router)[ -]?(?:passwor[dt]|kennwort)|lockbox (?:code|pin)|schlüsseltresor|\[WIFI_PASSWORD\]/i
const hazardDenied = /(?:no|kein(?:en|e)?) (?:smell (?:of )?gas|gasgeruch|smoke|rauch)|(?:do not|don't|cannot|can't) smell gas|riecht (?:es )?nicht nach gas/i
const immediateHazard = /gasgeruch|smell (?:of )?gas|riecht (?:es )?nach gas|smoke (?:in|coming from)|rauch (?:in|aus)|funken aus|outlet.{0,16}sparking/i
const kinds: readonly PilotKind[] = ['wifi', 'tap', 'hot_water', 'heating', 'cleanliness', 'access', 'unsupported']

function topics(evidence: ReadonlySet<Feature>): PilotKind[] {
  const result: PilotKind[] = []
  if (evidence.has('network') || evidence.has('router') || evidence.has('offline') && evidence.has('device')) result.push('wifi')
  if (evidence.has('hot_water') || evidence.has('cold') && (evidence.has('shower') || evidence.has('basin'))) result.push('hot_water')
  if (evidence.has('drip') || evidence.has('water_on_floor') || !result.includes('hot_water') && evidence.has('fixture')) result.push('tap')
  if (evidence.has('dirty') || evidence.has('linen')) result.push('cleanliness')
  return result
}

const cueKind: Record<PilotCue, Exclude<PilotKind, 'heating'>> = { wifi_lights: 'wifi', wifi_devices: 'wifi', tap_extent: 'tap', tap_room: 'tap', tap_close_once: 'tap', wifi_reconnect: 'wifi',
  hot_water_scope: 'hot_water', clean_area: 'cleanliness', clarify: 'unsupported' }

type PilotDirectory = Pick<Directory, 'getUnit'> & Partial<Pick<Directory, 'getBuilding'>>

export function pilotEmergencyAssessment(c: CaseState, report: string, directory: PilotDirectory): PilotAssessment | undefined {
  const danger = detectGuestEmergency(report)
  if (!danger) return undefined
  return {
    kind: 'unsupported', action: 'handover', source: 'local', escalation: 'safety', tone: 'distressed',
    reply: guestEmergencyGuidance(danger.kind, danger.language, directory.getBuilding?.(c.buildingId)?.address.country),
    staffTip: 'Guest reported a possible ' + danger.kind + ' emergency.',
  }
}

export function createPilotIntelligence(options: {
  directory: PilotDirectory; redactor: Redactor; config?: GeminiConfig; logger: Logger
}, overrides?: PilotTransport) {
  const select = options.config ? createPilotPerception(options.config, options.logger, overrides) : undefined

  async function assess(c: CaseState, sanitized: RedactedText): Promise<PilotAssessment> {
    const emergency = pilotEmergencyAssessment(c, sanitized, options.directory)
    if (emergency) return emergency
    const redact = options.redactor.forReservation(c.reservationId)
    const text = redact(sanitized).normalize('NFKC').replace(/[’‘]/g, "'").trim()
    const t = (de: string, en: string) => c.language.toLowerCase().startsWith('de') ? de : en
    const evidence = new Set(features.filter(([, regex]) => regex.test(text)).map(([feature]) => feature))
    // Parse clauses separately so "no water on the floor" never becomes a safety alarm, but the
    // later report in "the bathroom floor is dry, but water is on the kitchen floor" still counts.
    let hazard = false
    for (const clause of text.split(/[,;.!?]|\b(?:but|aber)\b/i)) {
      if (immediateHazard.test(clause) && !hazardDenied.test(clause)) hazard = true
      if (dryFloor.test(clause)) evidence.add('floor_dry')
      else if (affirmativeFloor.test(clause)) evidence.add('water_on_floor')
    }
    const prior = kinds.find(kind => kind === c.category || kind === c.playbookId)
    const candidates = topics(evidence)
    if (!candidates.length && (reportsHeatingFault(text) || continuesHeating(c, text))) candidates.push('heating')
    if (!candidates.length && prior && (attempted.test(text) || confirmedFixed.test(text) || evidence.has('floor_dry'))) candidates.push(prior)
    let kind: PilotKind = evidence.has('booking_access') ? 'access' : candidates[0] ?? 'unsupported'
    const failed = attempted.test(text) || c.selfHelp.some(step => step.worked === false && prior === kind)
    if (failed) evidence.add('failed_attempt')
    const reason = classifyGuestTurn(redact(text))
    const tone: GuestTone = reason === 'severe_upset' ? 'distressed' :
      /frustrat|annoyed|genervt|verärgert|ärgerlich|unhappy/i.test(text) ? 'frustrated' : 'calm'
    const base = { kind, tone, source: 'local' as const, escalation: null }
    const transfer = (why: HandoverReason, reply: string, staffTip: string): PilotAssessment =>
      ({ ...base, action: 'handover', escalation: why, reply, staffTip })

    if (evidence.has('water_on_floor') || hazard) return transfer('safety',
      t('Bitte halte Abstand von der betroffenen Stelle. Ich hole sofort unser Team dazu.', 'Please keep clear of the affected area. I’ll bring in our team now.'),
      t('Gefahr klären und das zuständige Team nach dem Sicherheitsablauf einschalten.', 'Confirm the hazard and involve the responsible team through the safety procedure.'))
    if (reason) return transfer(reason === 'human_requested' ? 'guest_requested' : 'guest_distress',
      t('Ich hole jemanden aus unserem Team dazu und gebe deinen bisherigen Gesprächsverlauf weiter.', 'I’ll bring someone from our team into the conversation and pass on what you’ve already told us.'),
      t('Bisherige Versuche prüfen und persönlich übernehmen.', 'Review previous attempts and take over personally.'))
    if (credentials.test(text)) return transfer('policy_block',
      t('Unser Team kann die Zugangsdaten über deine Buchung sicher bereitstellen.', 'Our team can provide the credentials securely through your reservation.'),
      t('Angefragte Zugangsdaten nur über den verifizierten Zustellweg freigeben.', 'Release the requested credentials through the verified delivery flow.'))
    if (kind === 'access' || compensationRequest(text) === true) return transfer('policy_block',
      kind === 'access' ? t('Unser Team kann den Zugang über deine Buchung verifizieren. Ich verbinde dich.', 'Our team can verify access through your reservation. I’ll connect you.') :
        t('Ich gebe deinen Erstattungswunsch zur Prüfung an unser Team.', 'I’ll pass your refund request to our team for review.'),
      kind === 'access' ? t('Buchung verifizieren und den sicheren Zustellweg verwenden.', 'Verify the booking and use the secure delivery flow.') :
        t('Richtlinie prüfen und den Betrag durch eine berechtigte Person freigeben lassen.', 'Check the policy and have an authorized person approve the amount.'))
    const wifiFollowUp = prior === 'wifi' && c.selfHelp.some(step => step.stepId.startsWith('wifi_'))
    const previous = c.selfHelp.at(-1)?.stepId
    const yes = /^(?:yes|ja)[.! ]*$/i.test(text)
    const no = /^(?:no|nein)[.! ]*$/i.test(text)
    // Older sessions may have asked if a second device ALSO fails. Their yes/no polarity is reversed.
    const secondAlsoFailed = previous === 'wifi_devices' && (yes || /auf (?:beiden|allen) geräten|on both devices/i.test(text))
    const reconnected = wifiFollowUp && previous === 'wifi_reconnect' && yes
    if (wifiFollowUp && (wifiRestoredText(text) || reconnected)) return { ...base, kind:'wifi', action:'check_resolution',
      reply:t('Schön, dass die Verbindung wieder funktioniert.', 'Glad your connection is working again.'), staffTip:'' }
    if ((kind === 'wifi' && reportsFailedWifiStep(text)) || (wifiFollowUp && (candidates.length === 0 || candidates.length === 1 && candidates[0] === 'wifi') && (stillBroken.test(text) || (previous === 'wifi_reconnect' && no) || secondAlsoFailed))) {
      return { ...base, kind:'wifi', action:'diagnose_wifi', staffTip:'',
        reply:t('Ich habe ein Ticket zur Fernprüfung angelegt. Wir prüfen die Verbindung und frühere Störungsmeldungen. Du musst nichts weiter tun.',
          'I’ve opened a remote diagnostics ticket. We’ll check the connection and previous outage reports. You don’t need to do anything else.') }
    }
    if (confirmedFixed.test(text) && prior && prior !== 'unsupported') return { ...base, action: 'check_resolution',
      reply: t('Ist das Problem für dich vollständig gelöst?', 'Is the issue fully resolved for you?'),
      staffTip: t('Bestätigung des Gastes zum Abschluss einholen.', 'Obtain the guest’s confirmation before closing.') }

    if (kind === 'heating') return { ...base, ...heatingReply(c, text), staffTip: t('Anzeige und Meldung des Gastes für die Haustechnik festhalten.', 'Record the guest’s observations for maintenance.') }

    const normalizedNetwork = text.replace(/\b[wv][ -]*l[ -]*a[ -]*n\b/gi, 'WLAN')
    if ((candidates.length === 1 && kind === 'wifi' && reportsWifiFault(normalizedNetwork)) || (wifiFollowUp && previous === 'wifi_devices' && no)) {
      return { ...base, kind:'wifi', action:'instruct_guest', stepId:'wifi_reconnect',
        reply:t('Schalte das WLAN auf deinem Gerät einmal aus und wieder ein. Öffne eine Webseite. Funktioniert die Verbindung jetzt? Wenn du möchtest, kannst du die Leuchten vorne am Router mit der Kamera zeigen.',
          'Turn Wi-Fi off and back on on your device, then open a web page. Does the connection work now? If you like, you can show the lights on the front of the router with the camera.'),
        staffTip:t('Nach erfolglosem Versuch eröffnet der Assistent ein Ticket zur Fernprüfung.', 'After a failed attempt the assistant opens a remote diagnostics ticket.') }
    }
    const needsPlan = candidates.length === 1 && (failed || kind === 'cleanliness' && evidence.has('dirty') && evidence.has('linen') ||
      kind === 'hot_water' && evidence.has('all_fixtures'))
    if (needsPlan && (kind === 'wifi' || kind === 'tap' || kind === 'hot_water' || kind === 'cleanliness')) {
      const cleaning = kind === 'cleanliness'
      const title = cleaning ? t('Reinigung organisieren', 'Arrange cleaning') :
        t('Technik um Prüfung bitten', 'Request a maintenance inspection')
      return { ...base, action: 'propose_plan', plan: { team: cleaning ? 'cleaning' : 'maintenance', title },
        reply: cleaning ? t('Soll ich die Reinigung für dich anfragen?', 'Would you like me to request cleaning?') :
          t('Soll ich die Haustechnik für dich um eine Prüfung bitten?', 'Would you like me to ask maintenance to inspect this?'),
        staffTip: t('Zustimmung zum Auftrag einholen und die Zutrittsregelung separat klären.', 'Get agreement to the task and confirm access arrangements separately.') }
    }

    const openQuestion = t(legacyClarification.de, legacyClarification.en)
    if (!candidates.length && c.transcript.findLast(m => m.from === 'agent')?.text === openQuestion) {
      return transfer('no_playbook', t('Ich hole unser Team dazu, damit jemand dein Anliegen persönlich klären kann.', 'I’ll bring in the team so someone can look into your request personally.'),
        t('Unbekanntes Anliegen persönlich klären.', 'Clarify this unfamiliar request with the guest.'))
    }
    const menu: PilotCue[] = []
    if (kind === 'wifi' || candidates.includes('wifi')) {
      if (evidence.has('all_devices') || evidence.has('light')) menu.push('wifi_reconnect')
      if (!evidence.has('all_devices')) menu.push('wifi_devices')
      if (!evidence.has('light')) menu.push('wifi_lights')
      if (options.directory.getUnit(c.unitId)?.attributes['router.model']) evidence.add('unit_router_listed')
    }
    if (candidates.includes('tap')) {
      if (evidence.has('floor_dry')) menu.push('tap_close_once')
      else menu.push('tap_extent')
      if (!evidence.has('bathroom') && !evidence.has('basin')) menu.push('tap_room')
    }
    if (candidates.includes('hot_water')) {
      menu.push('hot_water_scope')
      if (options.directory.getUnit(c.unitId)?.attributes['boiler.model']) evidence.add('unit_boiler_listed')
    }
    if (candidates.includes('cleanliness')) menu.push('clean_area')
    menu.push('clarify')
    const picked = select && menu.length > 1 ? await select([...evidence], menu) : undefined
    const cue = picked ?? menu[0]
    kind = cueKind[cue]
    const replies: Record<PilotCue, string> = {
      wifi_reconnect: t('Schalte das WLAN auf deinem Gerät einmal aus und wieder ein. Hast du jetzt eine Verbindung?', 'Turn Wi-Fi off and on once on your device. Can you connect now?'),
      tap_close_once: t('Schließ die Armatur einmal ohne Kraft und beobachte den Auslauf. Tropft er nach zehn Sekunden noch?', 'Close the tap once without forcing it and watch the spout. Is it still dripping after ten seconds?'),
      wifi_lights: t('Schau bitte kurz auf den Router. Welche Leuchten sind an oder blinken?', 'Please take a look at the router. Which lights are on or blinking?'),
      wifi_devices: t('Kannst du kurz prüfen, ob das WLAN auch auf einem zweiten Gerät ausfällt?', 'Could you check whether a second device also loses the Wi-Fi connection?'),
      tap_extent: t('Bleibt das Wasser im Becken oder läuft es auf den Boden?', 'Is the water staying in the basin, or is it reaching the floor?'),
      tap_room: t('An welcher Armatur tritt das Wasser aus?', 'Which fixture is leaking?'),
      hot_water_scope: t('Bleibt das Wasser auch an einem zweiten Hahn kalt?', 'Is the water cold at a second tap as well?'),
      clean_area: t('Welcher Bereich muss gereinigt werden? Wenn du möchtest, kannst du ein Foto ergänzen.', 'Which area needs cleaning? You can add a photo if you’d like.'),
      clarify: openQuestion,
    }
    const staffTips: Record<Exclude<PilotKind, 'heating'>, string> = {
      wifi: t('Betroffene Geräte und Routeranzeigen dokumentieren. Nach einem erfolglosen Gegencheck Technik vorschlagen.', 'Record affected devices and router lights. If the check fails, propose a maintenance visit.'),
      tap: t('Wasseraustritt und Ausbreitung klären. Bei Wasser auf dem Boden sofort ans Team geben.', 'Establish where water is escaping. Bring in the team immediately if it reaches the floor.'),
      hot_water: t('Einzelne Armatur vom wohnungsweiten Ausfall unterscheiden. Bei bestätigtem Ausfall Technik vorschlagen.', 'Distinguish a single fixture from an apartment-wide outage. Propose maintenance for a confirmed outage.'),
      cleanliness: t('Raum und betroffene Ausstattung aufnehmen. Reinigung zur Bestätigung anbieten.', 'Record the affected room and item. Offer a cleaning plan for confirmation.'),
      access: t('Identität über die Buchung prüfen.', 'Verify identity through the reservation.'),
      unsupported: t('Eine konkrete Beobachtung erfragen und den Fall bei Bedarf persönlich übernehmen.', 'Ask for a concrete observation and take over personally if needed.'),
    }
    if (kind === 'wifi') {
      replies[cue] += t(' Wenn du möchtest, zeig uns die Leuchten an der Vorderseite des Routers mit der Kamera.', ' If you like, you can show us the lights on the front of the router with the camera.')
    }
    const instruction = cue === 'wifi_devices' || cue === 'wifi_lights' || cue === 'wifi_reconnect' || cue === 'tap_close_once'
    return { ...base, kind, source: picked ? 'gemini' : 'local', action: instruction ? 'instruct_guest' : 'ask_guest',
      ...(instruction ? { stepId: cue } : {}), reply: replies[cue],
      staffTip: staffTips[kind] }
  }
  return { assess }
}
