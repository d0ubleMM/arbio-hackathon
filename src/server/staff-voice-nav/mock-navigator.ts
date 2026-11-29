import type {
  AgentDirective,
  ChoiceEvaluation,
  InboxTab,
  NavigatorInput,
  NavigatorOutput,
  NoulEvaluation,
  RememberScope,
  StaffVoiceNavigator,
  TargetOption,
  TeamFilter,
  VoiceNavIntent,
} from './types'

function makeChoice<K extends string>(
  winner: K,
  probability: number,
  runnerUp?: { key: K; probability: number },
): ChoiceEvaluation<K> {
  const topCandidates = runnerUp
    ? [
        { key: winner, probability },
        { key: runnerUp.key, probability: runnerUp.probability },
      ]
    : [{ key: winner, probability }]
  return {
    key: winner,
    probability,
    confidence: probability,
    runnerUp,
    margin: Math.max(0, probability - (runnerUp?.probability ?? 0)),
    topCandidates,
  }
}

function makeNoul(probability: number): NoulEvaluation {
  const clamped = Math.max(0.01, Math.min(0.99, probability))
  return { probability: clamped, confidence: Math.max(clamped, 1 - clamped) }
}

const STOP_WORDS = new Set([
  'the', 'for', 'and', 'with', 'this', 'that', 'open', 'show', 'switch', 'case', 'approve', 'reject',
  'refund', 'question', 'ticket', 'please', 'bitte', 'zeige', 'öffne', 'fall', 'frage', 'für', 'und', 'mit',
  'die', 'der', 'das', 'den', 'dem', 'ein', 'eine', 'zur', 'zum', 'auf', 'an', 'von', 'tell', 'them', 'sag',
  'euro', 'euros', 'eur', 'instead', 'statt', 'just', 'only', 'nur', 'hand', 'back', 'return', 'agent',
  'guest', 'gast', 'credit', 'gutschrift', 'proposal', 'vorschlag', 'rule', 'regel', 'building', 'unit',
  'remember', 'save', 'store', 'ask', 'photo', 'video', 'foto', 'arrives', 'comes', 'today', 'tomorrow', 'pm', 'am',
])

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9äöüß]+/i)
    .filter((token) => token.length >= 2 && !/^\d+$/.test(token) && !STOP_WORDS.has(token))
}

function detectTab(lower: string): InboxTab | 'none' {
  if (/\b(?:questions?|approvals?|fragen?|genehmigungen?)\b/.test(lower)) return 'questions'
  if (/\b(?:cases?|conversations?|fälle|faelle|konversationen?)\b/.test(lower)) return 'cases'
  if (/\b(?:issues?|proactive|proaktiv\w*|probleme?)\b/.test(lower)) return 'issues'
  if (/\b(?:tickets?|jobs?|maintenance jobs?|aufträge|auftraege)\b/.test(lower)) return 'tickets'
  if (/\b(?:notices?|alerts?|warnings?|hinweise?|meldungen?)\b/.test(lower)) return 'notices'
  if (/\b(?:rules?|proposals?|regeln?|vorschläge|vorschlaege)\b/.test(lower)) return 'rules'
  return 'none'
}

function detectTeam(lower: string): TeamFilter | 'none' {
  if (/\b(?:all teams|clear filter|reset filter|alle teams|filter zurücksetzen)\b/.test(lower)) return 'all'
  if (/\b(?:finance|finops|finanzen)\b/.test(lower)) return 'finance'
  if (/\b(?:guest experience|gästeerfahrung|gx)\b/.test(lower)) return 'guest_experience'
  if (/\b(?:property management|local ops|hausverwaltung)\b/.test(lower)) return 'local_ops'
  if (/\b(?:guest comms|guest communication|gästekommunikation)\b/.test(lower)) return 'guest_comms'
  if (/\b(?:central ops|zentral)\b/.test(lower)) return 'central_ops'
  if (/\b(?:maintenance|technician|plumber|haustechnik|handwerker)\b/.test(lower)) return 'maintenance'
  if (/\b(?:cleaning|housekeeping|reinigung)\b/.test(lower)) return 'cleaning'
  return 'none'
}

function detectScope(lower: string): RememberScope {
  if (/\b(?:whole building|this building|entire building|building|gebäude|gebaeude|haus)\b/.test(lower)) return 'building'
  if (
    /\b(?:this unit|this apartment|unit|wohnung|apartment)\b/.test(lower) &&
    /\b(?:remember|save|store|merk\w*|speicher\w*|immer|for this|für diese|fuer diese)\b/.test(lower)
  ) {
    return 'unit'
  }
  if (/\b(?:globally|all properties|everywhere|always|global|alle wohnungen)\b/.test(lower) || /(?:^|[^a-z0-9äöüß])überall\b/.test(lower)) {
    return 'global'
  }
  if (/\b(?:only this case|just this case|this case only|don't save|do not save|nur dieser fall|nicht speichern)\b/.test(lower)) return 'case'
  return 'unspecified'
}

function detectDirective(lower: string): AgentDirective {
  if (/\b(?:photo|picture|video|foto|bild)\b/.test(lower)) return 'request_media'
  if (/\b(?:live session|live inspection|camera call|video call|kamera)\b/.test(lower)) return 'offer_live_session'
  if (/\b(?:dispatch|send technician|send plumber|escalate ticket|techniker schicken|handwerker)\b/.test(lower)) {
    return 'dispatch_or_escalate_ticket'
  }
  if (/\b(?:offer compensation|compensat\w*|gutschrift anbieten|entschädigung\w*|entschaedigung\w*)\b/.test(lower)) return 'offer_compensation'
  if (/\b(?:check resolution|ask if resolved|fragen ob gelöst|gelöst)\b/.test(lower)) return 'check_resolution'
  if (/\b(?:clarify|ask guest|follow[- ]?up question|nachfragen)\b/.test(lower)) return 'ask_guest_clarification'
  if (/\b(?:hand over|escalate to human|mensch übernehmen)\b/.test(lower)) return 'handover_to_human'
  if (/\b(?:hand back|return to agent|keep handling|agent weitermachen|zurück an agent)\b/.test(lower)) return 'return_to_agent'
  return 'none'
}

function matchTarget(utterance: string, options: readonly TargetOption[]): ChoiceEvaluation<string> {
  const lower = utterance.toLowerCase()
  const nonCurrent = options.filter((opt) => opt.key !== 'current' && opt.key !== 'none')
  if (nonCurrent.length === 0) return makeChoice('current', 0.94)

  const queryTokens = tokenize(utterance)
  const scored: { key: string; score: number }[] = []

  for (const opt of nonCurrent) {
    const labelLower = opt.label.toLowerCase()
    const rawId = opt.key.slice(opt.key.indexOf(':') + 1).toLowerCase()
    let score = 0

    // Exact raw ID match (e.g. "C4", "Q2")
    if (rawId.length >= 2 && new RegExp(`\\b${rawId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(lower)) {
      score += 10
    }

    // Unit code match (e.g. "Unit 4B", "4B", "Apt 12")
    const unitMatch = labelLower.match(/\b(?:unit|apt|wohnung|room)\s+([a-z0-9-]+)\b/i)
    if (unitMatch) {
      const code = unitMatch[1]
      const escaped = code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const hasAlphaAndDigit = /[a-z]/i.test(code) && /\d/.test(code)
      const explicitUnit = new RegExp(`\\b(?:unit|apt|wohnung|room)\\s+${escaped}\\b`, 'i').test(lower)
      const bareAlphaNum = hasAlphaAndDigit && new RegExp(`\\b${escaped}\\b`, 'i').test(lower)
      if (explicitUnit || bareAlphaNum) {
        score += 8
      }
    }

    let tokenHits = 0
    for (const token of queryTokens) {
      if (new RegExp(`\\b${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(labelLower)) {
        tokenHits++
      }
    }
    // Require either an explicit ID/unit match or >=2 domain token hits (unless utterance is a short nav command)
    if (tokenHits >= 2 || (tokenHits === 1 && /\b(?:open|focus|switch|jump|select|öffne|oeffne)\b/.test(lower))) {
      score += tokenHits * 2
    }

    if (score > 0) scored.push({ key: opt.key, score })
  }

  // Also check explicit kind mention when multiple items of that kind exist (triggers realistic disambiguation!)
  const hasCurrentFocus = options.some((o) => o.key === 'current' && o.label.startsWith('Currently focused'))
  if (scored.length === 0 && !hasCurrentFocus && /\b(?:refund|erstattung|gutschrift)\b/.test(lower)) {
    const refundItems = nonCurrent.filter((o) => /refund|credit|erstattung|gutschrift|€|approval/i.test(o.label))
    if (refundItems.length === 1) {
      return makeChoice(refundItems[0].key, 0.89, { key: 'current', probability: 0.06 })
    }
    if (refundItems.length >= 2) {
      return makeChoice(refundItems[0].key, 0.49, { key: refundItems[1].key, probability: 0.45 })
    }
  }

  if (scored.length === 0) {
    return makeChoice('current', 0.92, nonCurrent[0] ? { key: nonCurrent[0].key, probability: 0.05 } : undefined)
  }

  scored.sort((a, b) => b.score - a.score)
  const first = scored[0]
  const second = scored[1]
  if (second && first.score - second.score <= 1) {
    // Ambiguous close tie -> narrow margin so controller disambiguates safely
    return makeChoice(first.key, 0.49, { key: second.key, probability: 0.45 })
  }
  return makeChoice(first.key, 0.93, second ? { key: second.key, probability: 0.04 } : { key: 'current', probability: 0.04 })
}

const OPTION_NUMBERS = [ ['one', 'eins', 'erste'], ['two', 'zwei', 'zweite'], ['three', 'drei', 'dritte'],
  ['four', 'vier', 'vierte'], ['five', 'fünf', 'fuenf'], ['six', 'sechs'], ['seven', 'sieben'], ['eight', 'acht'], ['nine', 'neun'], ['ten', 'zehn'] ]

function matchQuestionOption(utterance: string, options: readonly TargetOption[]): ChoiceEvaluation<string> {
  const lower = utterance.toLowerCase()
  const ordinal = /(?:\b(?:option|wahl|punkt|nummer)\s+|#)([\p{L}\d]+)/u.exec(lower)?.[1]
  if (ordinal !== undefined) {
    const index = /^\d+$/.test(ordinal) ? Number(ordinal) - 1 : OPTION_NUMBERS.findIndex((words) => words.includes(ordinal))
    if (options[index]) return makeChoice(options[index].key, 0.94, { key: 'none', probability: 0.03 })
  }
  const words = new Set(tokenize(lower))
  const choices = options.map((option) => ({
    key: option.key,
    score: tokenize(option.label.replace(/^Option \d+:\s*/i, '')).filter((word) => words.has(word)).length,
  })).sort((left, right) => right.score - left.score)
  const [first, second] = choices
  if (!first?.score || second?.score === first.score) return makeChoice('none', 0.91)
  return makeChoice(first.key, 0.90, { key: 'none', probability: 0.05 })
}

/**
 * Deterministic offline StaffVoiceNavigator for DEMO_MODE=1 and automated CI tests without API keys.
 * Mirrors the exact NavigatorOutput contract (probabilities, margins, noul signals) of gemini-decision-1.
 */
export function createMockStaffVoiceNavigator(): StaffVoiceNavigator {
  return {
    model: 'mock-decision-navigator',
    async evaluate(input: NavigatorInput): Promise<NavigatorOutput> {
      const raw = input.utterance.trim()
      const lower = raw.toLowerCase()
      const hasPending = Boolean(input.pendingConfirmationSummary)
      const tabMatch = detectTab(lower)
      const teamMatch = detectTeam(lower)
      const scopeMatch = detectScope(lower)
      const directiveMatch = detectDirective(lower)
      const ordinalOnly = /^(?:(?:please|bitte)\s+)?(?:(?:pick|choose|select|wähle|waehle|nimm)\s+)?(?:option|wahl|punkt|nummer)\s+[\p{L}\d]+[.!?]*$/u.test(lower)
      const target = ordinalOnly ? makeChoice('current', 0.95) : matchTarget(raw, input.targetOptions)
      const hasAmountModification =
        /(?:€\s*\d+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?\s*(?:€|(?:eur|euro|euros)\b))/i.test(lower) &&
        /\b(?:instead|statt\w*|nur|only|make it|mach\w*|change|änder\w*|aender\w*|approve|genehmig\w*|freigeb\w*|give|geb\w*|comp\w*|refund|erstatt\w*|gutschrift\w*)\b/i.test(lower)

      let intent: ChoiceEvaluation<VoiceNavIntent> = makeChoice('unclear', 0.42)
      let hasFreeform = 0.08
      let refersToPending = 0.05
      const questionOption = input.focusedQuestionOptions?.length
        ? matchQuestionOption(raw, input.focusedQuestionOptions)
        : undefined

      if (hasPending && /^(?:yes|yep|yeah|confirm|confirmed|do it|send|send it|ok|okay|ja|jawohl|bestätigen|bestaetigen|passt|mach es|abschicken)[.!?]*$/i.test(lower)) {
        intent = makeChoice('confirm_pending', 0.98, { key: 'unclear', probability: 0.01 })
        refersToPending = 0.98
      } else if (/^(?:no|nope|cancel|abort|stop|nevermind|nein|abbrechen|stopp)[.!?]*$/i.test(lower)) {
        intent = makeChoice('cancel_pending', 0.97, { key: 'unclear', probability: 0.01 })
        refersToPending = hasPending ? 0.97 : 0.05
      } else if (
        /\b(?:tell them|tell the guest|message the guest|write to|sag dem gast|sag ihnen|schreib dem gast|schreib ihnen|antworte)\b/.test(lower) ||
        (/\breply\b/.test(lower) && !/\breply to question\b/.test(lower))
      ) {
        intent = makeChoice('send_staff_message', 0.92, { key: 'guide_agent_action', probability: 0.05 })
        hasFreeform = 0.95
      } else if (
        /\b(?:next urgent|what'?s urgent|what is urgent|next case|next question|next item|was ist dringend|nächster fall|naechster fall|nächste frage|naechste frage)\b/.test(lower) ||
        /^(?:please\s+|bitte\s+)?(?:next|nächster|naechster|nächste|naechste|weiter)(?:\s+(?:one|please|bitte))?[.!?]*$/.test(lower)
      ) {
        intent = makeChoice('next_urgent', 0.96, { key: 'focus_item', probability: 0.02 })
      } else if (
        /\b(?:previous item|previous case|go back|last item|vorheriger fall|vorherige frage)\b/.test(lower) ||
        /^(?:please\s+|bitte\s+)?(?:previous|back|zurück|zurueck|vorheriger|vorherige)(?:\s+(?:one|please|bitte))?[.!?]*$/.test(lower)
      ) {
        intent = makeChoice('prev_item', 0.94, { key: 'close_detail', probability: 0.03 })
      } else if (
        /\b(?:close (?:detail|panel|drawer|view|case|this|it)|back to inbox|exit detail|detail schließen|detail schliessen|zurück zum posteingang|zurueck zum posteingang)\b/.test(lower) ||
        /^(?:please\s+|bitte\s+)?(?:close|schließen|schliessen)(?:\s+(?:please|bitte))?[.!?]*$/.test(lower)
      ) {
        intent = makeChoice('close_detail', 0.95, { key: 'prev_item', probability: 0.02 })
      } else if (/\b(?:brief|summarize|summary|read aloud|read it|zusammenfassung|vorlesen|kurzfassung)\b/.test(lower)) {
        intent = makeChoice('read_brief', 0.95, { key: 'unclear', probability: 0.02 })
      } else if (/\b(?:filter|only team|team)\b/.test(lower) && teamMatch !== 'none') {
        intent = makeChoice('filter_team', 0.94, { key: 'switch_tab', probability: 0.03 })
      } else if (/\b(?:show|switch to|go to|open tab|tab|zeige|wechsle zu)\b/.test(lower) && tabMatch !== 'none' && target.key === 'current') {
        intent = makeChoice('switch_tab', 0.95, { key: 'focus_item', probability: 0.02 })
      } else if (/\b(?:do not|don['’]t|cannot|can['’]t|never|not|nicht|keinesfalls)(?:\s+[\p{L}-]+){0,3}\s+(?:approve\w*|accept\w*|enable\w*|authorize\w*|request\w*|genehmig\w*|freigeb\w*|aktivier\w*|anfrag\w*)\b/iu.test(lower) ||
        /\b(?:approve|accept|genehmig\w*|freigeb\w*|aktivier\w*)\b.*\b(?:nicht|keinesfalls)\b/i.test(lower)) {
        intent = makeChoice('unclear', 0.96)
      } else if (/\b(?:approve|accept|enable|genehmig\w*|aktivier\w*|freigeb\w*)\b/.test(lower) && /\b(?:rule|auto[- ]?approve|from now on|regel\w*|automatisch\w*)\b/.test(lower)) {
        intent = makeChoice('approve_rule', 0.94, { key: 'answer_question_approve', probability: 0.03 })
      } else if (/\b(?:reject|decline|dismiss|ablehn\w*|verweiger\w*)\b/.test(lower) && /\b(?:rule|regel\w*)\b/.test(lower)) {
        intent = makeChoice('reject_rule', 0.94, { key: 'answer_question_reject', probability: 0.03 })
      } else if (/\b(?:ask|request|get|find out|check|quote first|availability first|anfrag\w*|einhol\w*|frag\w*|zuerst)\b/i.test(lower) &&
        /\b(?:availability|quote|estimate|offer|angebot|verfügbarkeit|verfuegbarkeit|kostenvoranschlag)\b/i.test(lower)) {
        intent = makeChoice('request_quote', 0.96, { key: 'answer_question_approve', probability: 0.02 })
      } else if (/\b(?:accept proposal|use proposal|take proposal|go with proposal|vorschlag übernehmen|vorschlag annehmen)\b/.test(lower)) {
        intent = makeChoice('answer_question_proposal', 0.95, { key: 'answer_question_approve', probability: 0.03 })
      } else if (/\b(?:take over|i'?ll handle|overtake|uebernehm\w*)\b/.test(lower) || /(?:^|[^a-z0-9äöüß])übernehm\w*/.test(lower)) {
        intent = makeChoice('take_over_case', 0.94, { key: 'guide_agent_action', probability: 0.03 })
      } else if (/\b(?:hand back|return to agent|give back to agent|zurück an agent|zurueck an agent)\b/.test(lower)) {
        intent = makeChoice('return_to_agent', 0.94, { key: 'guide_agent_action', probability: 0.03 })
        if (/\b(?:note|tell|with|because|mit hinweis|dass)\b/.test(lower)) hasFreeform = 0.85
      } else if (questionOption && questionOption.key !== 'none' && /\b(?:option|pick|choose|select|wähle|waehle|nimm)\b/.test(lower)) {
        intent = makeChoice('answer_question_option', 0.93, { key: 'answer_question_freeform', probability: 0.03 })
      } else if (/\b(?:approve|accept|grant|yes approve|genehmig\w*|freigeb\w*)\b/.test(lower)) {
        intent = hasAmountModification
          ? makeChoice('answer_question_freeform', 0.91, { key: 'answer_question_approve', probability: 0.06 })
          : makeChoice('answer_question_approve', 0.94, { key: 'answer_question_proposal', probability: 0.03 })
        if (hasAmountModification) hasFreeform = 0.92
      } else if (/\b(?:reject|deny|decline|ablehn\w*|verweiger\w*)\b/.test(lower)) {
        intent = makeChoice('answer_question_reject', 0.94, { key: 'cancel_pending', probability: 0.03 })
      } else if (input.caseSteeringAvailable && directiveMatch !== 'none') {
        intent = makeChoice('guide_agent_action', 0.91, { key: 'return_to_agent', probability: 0.04 })
      } else if (
        (/\b(?:open|focus|switch to|jump to|select|go to|oeffne|springe zu)\b/.test(lower) || /(?:^|[^a-z0-9äöüß])öffne\b/.test(lower)) &&
        target.key !== 'current'
      ) {
        intent = makeChoice('focus_item', 0.94, { key: 'switch_tab', probability: 0.02 })
      } else if (/\b(?:answer|reply to question|the answer is|it is|located|behind|antwort|liegt|ist)\b/.test(lower) && raw.split(/\s+/).length >= 4) {
        intent = makeChoice('answer_question_freeform', 0.86, { key: 'unclear', probability: 0.08 })
        hasFreeform = 0.93
      }

      return {
        model: 'mock-decision-navigator',
        latencyMs: 3,
        intent,
        target,
        tab: makeChoice(tabMatch, tabMatch === 'none' ? 0.92 : 0.95),
        teamFilter: makeChoice(teamMatch, teamMatch === 'none' ? 0.92 : 0.95),
        rememberScope: makeChoice(scopeMatch, scopeMatch === 'unspecified' ? 0.90 : 0.94),
        hasFreeformPayload: makeNoul(hasFreeform),
        modifiesAmount: makeNoul(hasAmountModification ? 0.93 : 0.04),
        ...(hasPending ? { refersToPendingConfirm: makeNoul(refersToPending) } : {}),
        ...(questionOption ? { questionOption } : {}),
        ...(input.caseSteeringAvailable
          ? { agentDirective: makeChoice(directiveMatch, directiveMatch === 'none' ? 0.88 : 0.92) }
          : {}),
      }
    },
  }
}
