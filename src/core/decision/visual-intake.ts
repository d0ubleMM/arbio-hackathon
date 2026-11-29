import type { CaseState, LocalizedText } from '@core/contracts'
import { reportsHeatingFault } from '../heating-report'
import { liveCaseAccessible } from '../live-access'
import type { CaseView } from './case-view'

export const visualCallStep = 'whatsapp_visual_inspection'

const prompts = {
  heating: {
    de: 'Kannst du mir das Thermostat oder die Anzeige der Heizung zeigen? Du kannst hier ein Foto schicken, die Anzeige beschreiben oder den Videochat öffnen.',
    en: 'Could you show me the thermostat or the heating display? You can send a photo here, describe the display, or open the video chat.',
  },
  cleanliness: {
    de: 'Kannst du mir die betroffene Stelle zeigen? Du kannst hier im Chat ein Foto schicken oder sie mir im Videochat zeigen. Du kannst sie auch beschreiben.',
    en: 'Could you show me the affected spot? You can send a photo here in the chat, show me in the video chat, or describe it.',
  },
} satisfies Record<string, LocalizedText>

const cameraRefusals = [
  /\b(?:kein(?:e[nmrs]?)?\s+(?:video\w*|kamera)|ohne\s+(?:video\w*|kamera)|(?:will|möchte)\s+nicht\s+(?:film\w*|telefonieren)|(?:lieber|nur)\s+(?:im\s+)?(?:chat|schreiben))\b/iu,
  /\b(?:kamera|videoanruf|videochat)\s+(?:(?:jetzt|gerade|heute|lieber)\s+)?nicht\s+(?:einschalten|anmachen|anschalten|freigeben|nutzen|benutzen|aktivieren|verwenden|starten)\b/iu,
  /\b(?:no\s+(?:video|camera)|without\s+(?:a\s+)?(?:camera|video)|prefer\s+(?:to\s+)?(?:text|chat))\b/iu,
  /\b(?:do not|don't)\s+(?:want|need)\s+(?:(?:a|the|any|another)\s+)?(?:video|camera)\b/iu,
  /\b(?:cannot|can't|do not want to|don't want to)\s+(?:film|(?:use|enable|turn on|start|have|make)\s+(?:(?:a|the|my)\s+)?(?:camera|video))\b/iu,
]

export function guestDeclinedCamera(c: CaseState) {
  return c.channel === 'whatsapp' && c.transcript.some(turn => {
    if (turn.from !== 'guest' || turn.historical) return false
    const text = turn.text.normalize('NFKC').replace(/[’‘]/g, "'")
    return cameraRefusals.some(pattern => pattern.test(text))
  })
}

const dirt = /(?:schmutz|dreck|fleck|eklig|ekelig|versifft|staubig|verschmier|verschimmelt|nicht (?:richtig )?sauber|haare (?:im|in|auf)|\b(?:dirty|filthy|grimy|stains?|stained|mould|mold|dusty|not clean|hairs? (?:in|on))\b)/iu

/** Only an actual guest report may introduce the camera. The guest can always continue in text. */
export function firstVisualReport(c: CaseState) {
  const last = c.transcript.at(-1)
  if (c.channel !== 'whatsapp' || c.owner.kind !== 'agent' || c.status === 'handed_over' ||
      c.status === 'resolved' || c.liveSession || c.plan || c.resolution.checkSentAt || c.selfHelp.length ||
      c.media.length || c.wantsHuman || c.humanOffer?.accepted || c.signals.some(s => s.level === 2) ||
      last?.from !== 'guest' || last.historical || guestDeclinedCamera(c) ||
      c.transcript.some(turn => !turn.historical && turn.relatesTo?.stepId === visualCallStep)) return
  if (c.category === 'heating' && !c.facts['building.heating_notice'] &&
      c.facts['heating.restored']?.value !== true && reportsHeatingFault(last.text)) return prompts.heating
  if (c.category === 'cleanliness' && dirt.test(last.text) &&
      !/\b(?:nicht\s+(?:mehr\s+)?(?:dreckig|schmutzig)|kein(?:e[nmrs]?)?\s+(?:Schmutz|Dreck|Flecken)|no\s+(?:dirt|stains)|not\s+(?:dirty|filthy))\b/iu.test(last.text)) return prompts.cleanliness
}

export function firstVisualOffer(view: CaseView) {
  return view.deps.guestLiveVideoAvailable && liveCaseAccessible(view.case, view.deps.directory, view.deps.clock.now())
    ? firstVisualReport(view.case) : undefined
}
