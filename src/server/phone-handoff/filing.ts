import { z } from 'zod'
import {
  asId,
  isoTime,
  type MessageId,
  type CaseState,
  type TicketCreated,
  type CaseId,
  type HttpDeps,
  type NewEvent,
  type StaffId,
} from '@core/contracts'
import { CALL_INTAKE_RULE, DESK_PLAYBOOK } from '@core/ticket-desk'
import { compensationRequest } from '@core/compensation-request'
import { interpretStaffSteps } from '../voice-handover/interpret'
import { proposalStep, type ProposedStep } from '../voice-handover/proposal'
import { createVoiceHandover } from '../voice-handover/coordinator'

const sentence = z.object({
  sentence: z.string().trim().min(1).max(2000),
  timestamp: z.number().nonnegative(),
  words: z
    .array(z.object({ confidence: z.number().min(0).max(1) }))
    .max(400)
    .optional(),
})
const transcript = z.object({
  channels: z.tuple([
    z.object({ transcript: z.array(sentence).max(1500) }),
    z.object({ transcript: z.array(sentence).max(1500) }),
  ]),
})
const yes =
  /^(?:yes(?:[, ]+(?:please|that works(?: for (?:me|us))?|go ahead))?|that works(?: for (?:me|us))?|please do(?: that)?|agreed|sounds good(?: to me)?|ja(?:[, ]+(?:bitte|gerne?|das passt))?|einverstanden|das passt(?: für (?:mich|uns))?|sehr gerne?)[.! ]*$/iu
// A standalone prompt can refer back to the open offer. Any other turn needs its own answer.
const confirmationPrompt =
  /(?:^|[.!;,\n]\s*)(?:does that work for you|is that (?:ok(?:ay)?|all right)(?: with you)?|passt das(?: für (?:dich|euch|sie))?|ist das(?: für (?:dich|euch|sie))? (?:in ordnung|ok(?:ay)?))[?!.]?\s*$/iu
// In speech transcripts a second question can lose both its separator and its question mark.
const spokenQuestion =
  /\b(?:(?:can|could|would|will|do|does|did|are|is|have|has)\s+(?:you|it|the|your|that|this)|(?:kannst|können|bist|ist|sind|wird|hast|haben|hörst|hören)\s+(?:du|sie|ihr|das|der|die|es)|(?:stimmt|passt)\s+das)\b/iu
const normalized = (text: string) =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
// An affirmative request may repeat the offered team. Match the full response so a caveat,
// condition, question or a different trade cannot turn it into approval.
function repeatsOffer(text: string, pending: ProposedStep[]): boolean {
  if (text.includes('?') || !pending.length) return false
  const request = /^(?:ja (?:bitte )?(?:schicken|senden) sie (?:bitte )?(?:den|die|das|einen|eine) |yes (?:please )?send (?:the |a )?)(techniker(?:in)?|haustechnik|technician|maintenance team|reinigung(?:skraft|steam)?|cleaner|cleaning team|team vor ort|local team|klempner|plumber|elektriker|electrician)(?: bitte| please)?$/u.exec(normalized(text))
  if (!request) return false
  const recipient = request[1]!
  const task = /reinigung|clean/u.test(recipient) ? 'cleaning' : /team vor ort|local team/u.test(recipient) ? 'local_team' : 'maintenance'
  if (!pending.every(step => step.action.kind === 'task' && step.action.task === task)) return false
  const trade = /klempner|plumber/u.test(recipient) ? /klempner|sanitär|plumb/iu :
    /elektriker|electrician/u.test(recipient) ? /elektrik|electric/iu : undefined
  return !trade || pending.every(step => trade.test(step.evidence))
}

const retract =
  /\b(?:no|never mind|don't|not|cancel|instead|nein|nicht|doch nicht|stattdessen|abbrechen|stornieren)\b/i
const commitment =
  /^(?:(?:ok(?:ay)?|yes|ja|dann|then)[,.]?\s+)*(?:i(?:'ll| will)|we(?:'ll| will)|ich|wir)\s+/i
const score = (s: z.infer<typeof sentence>) => !!s.words?.length && s.words.every((w) => w.confidence >= 0.8)
export interface CallTurn {
  speaker: 'staff' | 'guest'
  text: string
  at: number
  reliable: boolean
}
export function filePhoneAgreements(
  deps: HttpDeps,
  caseId: CaseId,
  staffId: StaffId,
  call: string,
  raw: unknown,
) {
  const parsed = transcript.safeParse(raw)
  const turns = parsed.success
    ? parsed.data.channels
        .flatMap((channel, idx) =>
          channel.transcript.map((s) => ({
            speaker: idx === 0 ? ('guest' as const) : ('staff' as const),
            text: s.sentence,
            at: s.timestamp,
            reliable: score(s),
          })),
        )
        .sort((a, b) => a.at - b.at)
    : []
  return fileAgreedTurns(deps, caseId, staffId, call, turns, true)
}
/** The team recorded here is a recommendation. Commissioning starts with a staff transfer in the desk. */
function deskIntakeTicket(deps: HttpDeps, c: CaseState, call: string, steps: ProposedStep[], guestIssue?: string): TicketCreated {
  const de = c.language.startsWith('de')
  const labels = de
    ? {maintenance:'Haustechnik', cleaning:'Reinigung', local_team:'Team vor Ort'}
    : {maintenance:'Maintenance', cleaning:'Cleaning', local_team:'Local team'}
  const problem: string[] = []
  const teams: string[] = []
  for (const {action, evidence} of steps) {
    if (action.kind !== 'task' || action.task === 'guest_update') continue
    const label = labels[action.task]
    teams.push(label)
    problem.push(label + ' · ' + evidence)
  }
  if (guestIssue) problem.push((de ? 'Gast: ' : 'Guest: ') + guestIssue)
  const detail = (guestIssue || steps[0]!.evidence).replace(/\s+/g, ' ').trim()
  const title = (teams.join(', ') + ' · ' + detail).slice(0, 160)
  return { type:'ticket.created', ticketId:deps.ids.next('ticket'), caseIds:[c.id],
    scope:{level:'unit',unitId:c.unitId,buildingId:c.buildingId}, team:'guest_comms',
    category:c.category ?? 'other', title, guestLabel:title, priority:'normal', needsAccess:true,
    brief:{problem,tried:[],equipment:[],missingEquipment:[],evidence:[],access:{mode:'unknown'},likelyParts:[]},
    derivedFrom:{playbookId:DESK_PLAYBOOK,playbookVersion:1,workRuleId:CALL_INTAKE_RULE},
    dedupeKey:'call-intake/' + call }
}

export async function fileAgreedTurns(
  deps: HttpDeps,
  caseId: CaseId,
  staffId: StaffId,
  call: string,
  turns: CallTurn[],
  providerTranscript = false,
  guards: { sameCall?: () => boolean; mayFile?: () => boolean; deskIntake?: boolean } = {},
  remainingRetries = 2,
): Promise<{ state: 'filed' | 'review'; tickets: string[] }> {
  const w = deps.engine.world(),
    c = w.cases[caseId],
    ledger = deps.engine.eventsOfCase(caseId)
  if (!c || !deps.redactor) return { state: 'review' as const, tickets: [] as string[] }
  const redact = deps.redactor.forReservation(c.reservationId),
    seenKey = 'phone.followup.' + call
  const previous = c.facts[seenKey]?.value
  if (Array.isArray(previous))
    return {
      state: previous[0] === 'filed' ? ('filed' as const) : ('review' as const),
      tickets: previous.slice(1),
    }
  if (c.status === 'resolved') return { state: 'review' as const, tickets: [] as string[] }
  const promises: ProposedStep[] = [],
    byTeam = new Set<string>()
  let ambiguous = !turns.length
  let guestIssue: string | undefined
  if (turns.length) {
    const sentences = new Intl.Segmenter(c.language.startsWith('de') ? 'de' : 'en', { granularity: 'sentence' })
    let pending: ProposedStep[] = []
    let priorGuestIssue: string | undefined
    for (const turn of turns) {
      const text = redact(turn.text)
      if (retract.test(text) && (pending.length || promises.length)) {
        ambiguous = true
        pending = []
        continue
      }
      if (turn.speaker === 'guest') {
        if (pending.length) {
          if (turn.reliable && (yes.test(text) || (!!guards.deskIntake && repeatsOffer(text, pending)))) {
            promises.push(...pending)
            guestIssue ??= priorGuestIssue
          } else ambiguous = true
          pending = []
        } else if (guards.deskIntake && !promises.length && turn.reliable && text.trim() && !yes.test(text)) {
          priorGuestIssue = text.slice(0, 500)
        }
        continue
      }
      const staffText = text.trim()
      const prompt = confirmationPrompt.exec(staffText)
      if (pending.length) {
        if (turn.reliable && prompt?.index === 0) continue
        ambiguous = true
        pending = []
      }
      const offer = prompt ? redact(staffText.slice(0, prompt.index)) : text
      const interpreted = interpretStaffSteps(offer, redact)
      if (!interpreted.length) continue
      if (!turn.reliable || !commitment.test(offer) || offer.includes('?') || spokenQuestion.test(offer)) {
        ambiguous = true
        continue
      }
      for (const part of interpreted) {
        const step = proposalStep('phone-' + call + '-' + turn.at, part.excerpt, part.interpretation)
        // Each interpreted step must contain just its own commitment, even when the
        // provider bundled several sentences into a single speaker turn.
        if (
          step.action.kind !== 'task' ||
          step.action.task === 'guest_update' ||
          [...sentences.segment(part.clause)].length > 1
        ) {
          ambiguous = true
          continue
        }
        pending.push(step)
      }
    }
    if (pending.length || !promises.length) ambiguous = true
  }
  const unique: ProposedStep[] = []
  const evidence = new Set<string>()
  for (const step of promises) {
    if (step.action.kind !== 'task') continue
    const detail = normalized(step.evidence)
    if (evidence.has(detail)) continue
    // Two different instructions for one department may need different jobs or access.
    if (byTeam.has(step.action.task)) ambiguous = true
    evidence.add(detail)
    byTeam.add(step.action.task)
    unique.push(step)
  }
  const result: string[] = []
  const events: NewEvent[] = []
  if (!ambiguous && guards.deskIntake) {
    const ticket = deskIntakeTicket(deps, c, call, unique, guestIssue)
    events.push({actor:{kind:'system',component:'case-phone'},payload:ticket})
    result.push(ticket.ticketId)
  } else if (!ambiguous) {
    const actions = createVoiceHandover({ ...deps, redactor: deps.redactor }).followUpEvents
    for (const step of unique) {
      if (step.action.kind !== 'task') continue
      const team = step.action.task === 'local_team' ? 'local_ops' : step.action.task
      const open = c.ticketIds
        .map((id) => w.tickets[id])
        .filter(
          (t) =>
            !t.mergedInto &&
            !['closed', 'declined', 'done_unconfirmed'].includes(t.status) &&
            t.team === team,
        )
      const match = open.filter((t) =>
        t.brief.problem.some((p) => normalized(p) === normalized(step.evidence)),
      )
      if (open.length && match.length !== 1) {
        ambiguous = true
        break
      }
      if (match.length === 1) {
        const t = match[0]
        result.push(t.id)
        events.push({
          actor: { kind: 'staff', staffId },
          payload: {
            type: 'ticket.updated',
            ticketId: t.id,
            changes: { brief: { ...t.brief, problem: [...new Set([...t.brief.problem, step.evidence])] } },
            reason: 'Guest and staff confirmed follow-up by phone',
          },
        })
      } else {
        const created = actions(c, [step], call, ledger)
        for (const e of created) if (e.payload.type === 'ticket.created') result.push(e.payload.ticketId)
        events.push(...created)
      }
    }
  }
  if (ambiguous) {
    result.length = 0
    events.length = 0
    events.push({
      actor: { kind: 'agent', component: 'reconciler' },
      payload: {
        type: 'question.asked',
        questionId: deps.ids.next('question'),
        caseIds: [caseId],
        kind: 'exception',
        team: 'guest_comms',
        urgency: 'now',
        subject: { kind: 'free' },
        text: c.language.startsWith('de')
          ? 'Welche Folgeaufgabe wurde im Telefonat vereinbart?'
          : 'What follow-up did the call participants agree to?',
        why: 'The call did not establish an unambiguous, speaker-confirmed operational commitment.',
        bundleKey: 'phone-review/' + call,
        scopeHint: { level: 'unit', buildingId: c.buildingId, unitId: c.unitId },
      },
    })
  }
  // Browser audio turns already live in the case ledger. From a carrier transcript keep the
  // verified guest's own explicit financial request or withdrawal so the same policy applies.
  if (providerTranscript) {
    for (const [index, turn] of turns.entries()) {
      if (turn.speaker !== 'guest' || !turn.reliable || compensationRequest(turn.text) === undefined) continue
      events.push({
        actor: { kind: 'guest', reservationId: c.reservationId },
        payload: {
          type: 'guest.message_received',
          caseId,
          messageId: asId<MessageId>('call-phone-' + call + '-' + index),
          via: 'voice',
          text: redact(turn.text),
          mediaIds: [],
        },
      })
    }
  }
  const state = ambiguous ? ('review' as const) : ('filed' as const)
  if (!ambiguous && result.length) {
    const de = c.language.startsWith('de')
    const names = [...byTeam].map((team) =>
      team === 'maintenance'
        ? de
          ? 'die Haustechnik'
          : 'maintenance'
        : team === 'cleaning'
          ? de
            ? 'die Reinigung'
            : 'cleaning'
          : de
            ? 'das Team vor Ort'
            : 'the local team',
    )
    events.push({
      actor: { kind: 'system', component: 'case-phone' },
      payload: {
        type: 'agent.message_sent',
        caseId,
        messageId: asId<MessageId>('phone-followup-' + call),
        kind: 'status',
        text: guards.deskIntake
          ? de ? 'Wir haben Ihr Anliegen im Service Desk aufgenommen. Unser Team prüft die Beauftragung und hält Sie auf dem Laufenden.'
            : 'We have logged your request with the service desk. Our team will review the work and keep you updated.'
          : de ? 'Die vereinbarte Aufgabe für ' +
            names.join(' und ') +
            ' ist im Auftrag erfasst. Wir halten dich hier auf dem Laufenden.'
          : 'We have recorded the work agreed with ' +
            names.join(' and ') +
            ' on your case. We will keep you updated here.',
      },
    })
  }
  events.push({
    actor: { kind: 'system', component: 'case-phone' },
    payload: {
      type: 'facts.asserted',
      caseId,
      source: 'lookup',
      assertions: [
        { key: seenKey, value: [state, ...result], provenance: 'system', at: isoTime(deps.clock.now()) },
      ],
    },
  })
  const after = ledger.at(-1)?.seq
  let evidenceExpired = false
  const saved = await deps.engine.submit(
    events,
    (latest) => {
      const current = latest.cases[caseId]
      if (!current || current.status === 'resolved' || current.facts[seenKey] || guards.sameCall?.() === false)
        return false
      evidenceExpired = state === 'filed' && guards.mayFile?.() === false
      return !evidenceExpired && deps.engine.eventsOfCase(caseId).at(-1)?.seq === after
    },
    { atomic: true },
  )
  if (!saved.length) {
    const committed = deps.engine.world().cases[caseId]?.facts[seenKey]?.value
    if (Array.isArray(committed)) return {
      state: committed[0] === 'filed' ? ('filed' as const) : ('review' as const),
      tickets: committed.slice(1),
    }
    // A call with withdrawn consent can still ask staff to review, without using its transcript.
    if (evidenceExpired) return fileAgreedTurns(deps, caseId, staffId, call, [], false, { sameCall: guards.sameCall })
    // A separate desk write may have won the append. Re-read the jobs and re-check this call and its consents.
    if (remainingRetries > 0 && guards.sameCall?.() && deps.engine.eventsOfCase(caseId).at(-1)?.seq !== after)
      return fileAgreedTurns(deps, caseId, staffId, call, turns, providerTranscript, guards, remainingRetries - 1)
    throw Error('Call follow-up changed concurrently')
  }
  return { state, tickets: result }
}
