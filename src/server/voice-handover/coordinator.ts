import { reportsWifiFault } from '../../core/wifi'
import { createHash } from 'node:crypto'
import type { Engine } from '../../core/contracts/api'
import type { Team } from '../../core/contracts/common'
import type { Actor, CallCaptureWindow, EventEnvelope, GuestMessageReceived, NewEvent, QuestionAsked, TicketCreated } from '../../core/contracts/events'
import { asId, isoTime, type CaseId, type Clock, type IdGenerator, type MessageId, type QuestionId, type ReservationId, type StaffId } from '../../core/contracts/ids'
import { lookupRecords, type DeskDirectory, type RecordGroup } from './desk-records'
import type { RedactedText, Redactor } from '../../core/contracts/security'
import type { CaseState } from '../../core/contracts/state'
import { acousticDistress, acousticDistressSignal, hasNegativeVoiceEmotion, type VoiceEmotionResult } from '../../core/contracts/voice-emotion'
import { acceptsServiceReply, serviceBookingAllows, serviceReplyContext, serviceReplyTo } from '../../core/service-recovery/state'
import type { ServiceFollowUp } from '../../core/contracts/service-recovery'
import { buildLiveCopilot } from './copilot'
import { draftCall, latestReview, reviewKey, reviewRecord, proposalStep, type ProposedStep } from './proposal'
import { classifyGuestTurn, interpretStaffSteps, type CallTaskKind } from './interpret'
import { projectCallFollowUpFromEngine, type CallConversationEvent, type CallWorkBinding } from './tasks'

type Dependencies = {
  turnNamespace?: (caseId:CaseId)=>string
  ticketActor?: Actor
  engine: Pick<Engine, 'world' | 'submit' | 'eventsOfCase'>
  directory: DeskDirectory
  ids: IdGenerator
  clock: Clock
  redactor: Redactor
  hasActiveStaffSession?: (who: StaffId) => boolean
  nativeCallbackPending?: (reservation: ReservationId) => boolean
  callPresence?: { present(id: CaseId, callId: string, who: StaffId): boolean; heartbeat(id: CaseId, callId: string, who: StaffId): void }
  submitStaffCall?: (id: CaseId, lastSeq: number, events: NewEvent[], claiming?: { callId: string; from: StaffId }, authorized?: () => boolean) => Promise<unknown>
}

export class CallConflict extends Error {}
export class CallSpeechUnavailable extends Error {}
const agent = { kind: 'agent', component: 'reconciler' } as const
const followUp = 'staff_voice_follow_up'
const operatorQueue = { team: 'guest_comms', urgency: 'now' } as const
const teams = { maintenance: 'maintenance', cleaning: 'cleaning', local_team: 'local_ops', guest_update: 'guest_comms' } as const satisfies Record<CallTaskKind, Team>
const labels = {
  de: { maintenance: 'Haustechnik beauftragen', cleaning: 'Reinigung organisieren', local_team: 'Team vor Ort beauftragen', guest_update: 'Gast informieren' },
  en: { maintenance: 'Arrange maintenance', cleaning: 'Arrange cleaning', local_team: 'Contact the local team', guest_update: 'Update the guest' },
}
const prompts = {
  de: { team: 'Welches Team soll welchen Schritt übernehmen?', scope: 'Was soll jetzt konkret passieren, und unter welcher Bedingung?', policy: 'Hier ist eine Freigabe erforderlich. Welche reguläre Folgeaufgabe darf ich übernehmen?' },
  en: { team: 'Which team should do what?', scope: 'What exactly should happen next, and under what condition?', policy: 'This needs an authorized decision. Which operational follow-up may I take on?' },
}
const digest = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 32)
const language = (c: CaseState) => c.language.toLowerCase().startsWith('de') ? 'de' : 'en'

/** A status change caused by a new message or a ticket never silently gives the call back to AI. */
export function callLifecycle(ledger: EventEnvelope[]) {
  let phase: 'assistant' | 'waiting' | 'staff' = 'assistant'
  let phaseRevision = 0
  let callId: string | undefined
  let owner: StaffId | undefined
  let deskChat = false
  for (const { id, seq, actor, payload: p } of ledger) {
    if (p.type === 'case.handed_over' && phase === 'assistant') { phase = 'waiting'; callId = id; phaseRevision = seq; deskChat = false }
    if (p.type === 'case.taken_over') {
      // The case and its audio call have separate owners until a call is actually requested.
      deskChat = p.via === 'chat' && !callId
      if (!deskChat) { phase = 'staff'; callId ??= id; owner = p.staffId }
      phaseRevision = seq
    }
    const endedForReview = p.type === 'facts.asserted' && actor.kind === 'staff' && actor.staffId === owner &&
      p.source === 'staff_answer' && p.assertions.some(a => a.key === reviewKey && Array.isArray(a.value) && a.value[0] === callId)
    if (endedForReview || p.type === 'case.returned_to_agent' || p.type === 'case.resolved') {
      phase = 'assistant'; callId = undefined; owner = undefined; phaseRevision = seq; deskChat = false
    }
  }
  return { phase, callId, owner, phaseRevision, deskChat }
}

function guestUpdateText(steps: ProposedStep[], de: boolean) {
  const departments = de ? { maintenance: 'Haustechnik', cleaning: 'Reinigung', local_team: 'Team vor Ort' }
    : { maintenance: 'maintenance', cleaning: 'cleaning', local_team: 'the local team' }
  const names = new Set<string>()
  for (const { action } of steps) if (action.kind === 'task' && action.task !== 'guest_update') names.add(departments[action.task])
  if (!names.size) return de ? 'Danke für das Gespräch. Wir bearbeiten dein Anliegen. Du kannst uns hier erreichen.'
    : 'Thank you for the call. We are following up on your case. You can reach us here.'
  return de ? 'Danke für das Gespräch. Wir legen den Auftrag für ' + [...names].join(' und ') + ' an. Den aktuellen Stand findest du hier.'
    : 'Thank you for the call. We are opening a request for ' + [...names].join(' and ') + '. You can follow its progress here.'
}

function context(c: CaseState, redact: (s: string) => RedactedText, last?: string) {
  const guest = [...c.guestSummary, ...c.transcript.filter(m => m.from === 'guest').map(m => m.text)]
  return [...new Set([...guest.slice(-3), ...c.selfHelp.slice(-2).map(s => s.stepId + ' · ' +
    (s.worked === false ? (language(c) === 'de' ? 'ohne Erfolg' : 'did not work') : s.observation ?? s.stepId)), ...(last ? [last] : [])])]
    .map(s => redact(s).slice(0, 500))
}

export function createVoiceHandover(deps: Dependencies) {
  const { engine, clock, ids } = deps
  const busy = new Map<CaseId, Promise<unknown>>()
  function serial<T>(id: CaseId, f: () => Promise<T>): Promise<T> {
    const next = (busy.get(id) ?? Promise.resolve()).catch(() => {}).then(f)
    busy.set(id, next)
    return next.finally(() => { if (busy.get(id) === next) busy.delete(id) })
  }
  function current(id: CaseId) {
    const world = engine.world()
    const c = world.cases[id]
    if (!c) throw new CallConflict()
    const ledger = engine.eventsOfCase(id)
    return { c, world, ledger, ...callLifecycle(ledger), redact: deps.redactor.forReservation(c.reservationId) }
  }

  async function staffWrite(id: CaseId, ledger: EventEnvelope[], events: NewEvent[], claiming?: { callId: string; from: StaffId }, authorized?: () => boolean) {
    const last = ledger.at(-1)?.seq ?? 0
    if (deps.submitStaffCall) return deps.submitStaffCall(id, last, events, claiming, authorized)
    const saved = await engine.submit(events, () => (!authorized || authorized()) && (engine.eventsOfCase(id).at(-1)?.seq ?? 0) === last &&
      events.every(e => e.actor.kind !== 'staff' || deps.hasActiveStaffSession?.(e.actor.staffId) !== false), {atomic:true})
    if (!saved.length) throw new CallConflict()
    return saved
  }

  function actions(c: CaseState, steps: ProposedStep[], callId: string, ledger: EventEnvelope[]) {
    const lang = language(c)
    const redact = deps.redactor.forReservation(c.reservationId)
    const events: NewEvent[] = []
    const seen = new Set(ledger.flatMap(e => e.payload.type === 'ticket.created' ? [e.payload.dedupeKey] :
      e.payload.type === 'question.asked' ? [e.payload.bundleKey] : []))
    for (const { evidence: excerpt, action: interpretation, utterance } of steps) {
      const key = 'voice/' + digest([c.id, callId, excerpt.toLowerCase().trim()].join('/'))
      if (seen.has(key)) continue
      seen.add(key)
      if (interpretation.kind === 'clarify') {
        const q: QuestionAsked = { type: 'question.asked', questionId: ids.next('question'), caseIds: [c.id], kind: 'exception',
          ...operatorQueue, subject: { kind: 'free' }, text: prompts[lang][interpretation.reason], why: excerpt, bundleKey: key,
          scopeHint: { level: 'unit', unitId: c.unitId, buildingId: c.buildingId } }
        events.push({ actor: agent, payload: q })
        continue
      }
      const kind = interpretation.task
      if (kind === 'guest_update') {
        // Send the approved, bounded status message in the case thread. A job is only scheduled when
        // the contractor has agreed; the update must not invent a visit time or promise reimbursement.
        const de = lang === 'de'
        const text = guestUpdateText(steps, de)
        events.push({ actor: { kind: 'agent', component: 'effects' }, payload: { type: 'agent.message_sent',
          caseId: c.id, messageId: asId<MessageId>('follow-up-' + key.slice(6)), kind: 'status', text } })
        continue
      }
      const at = isoTime(clock.now())
      events.push({ actor: agent, payload: { type: 'facts.asserted', caseId: c.id, source: 'staff_answer',
        assertions: [{ key: 'call.work.' + key.slice(6), value: kind, provenance: 'staff_stated', at }] } })
      const ticket: TicketCreated = {
        type: 'ticket.created', ticketId: ids.next('ticket'), caseIds: [c.id],
        scope: { level: 'unit', unitId: c.unitId, buildingId: c.buildingId }, team: teams[kind], category: followUp,
        title: labels[lang][kind], guestLabel: labels[lang][kind], priority: 'normal',
        dueBy: deps.directory.nextCheckIn(c.unitId, at)?.checkIn, needsAccess: true,
        brief: { problem: [excerpt, ...context(c, redact)], tried: c.selfHelp.map(s => ({ step: s.stepId,
          outcome: s.worked === true ? 'worked' : s.worked === false ? 'did_not_work' : 'unclear' })),
          equipment: [], missingEquipment: [], evidence: [], access: { mode: 'unknown' }, likelyParts: [] },
        derivedFrom: { playbookId: followUp, playbookVersion: 1, workRuleId: kind + '/' + utterance },
        dedupeKey: key,
      }
      events.push({ actor: deps.ticketActor ?? agent, payload: ticket })
    }
    return events
  }

  const unavailable = (id: CaseId, callId: string, who: StaffId) =>
    deps.hasActiveStaffSession?.(who) === false || deps.callPresence?.present(id, callId, who) === false
  function view(id: CaseId, audience: 'guest' | 'staff', staffId?: StaffId) {
    const { c, world, ledger, phase, callId, owner, redact } = current(id)
    if (audience === 'guest') {
      const teamCallOnHold = phase === 'assistant' && latestReview(ledger)?.status === 'review'
      return { phase, callId, ...(teamCallOnHold && {teamCallOnHold:true as const}) }
    }
    const callEvents: CallConversationEvent[] = []
    const bindings: CallWorkBinding[] = []
    for (const e of ledger) {
      const p = e.payload
      if ((p.type === 'guest.message_received' || p.type === 'staff.message_sent') && p.text) {
        callEvents.push({ type: 'utterance', id: p.messageId, speaker: p.type === 'staff.message_sent' ? 'staff' : 'guest', text: redact(p.text) })
      }
      if (p.type === 'question.answered' && e.actor.kind === 'staff')
        callEvents.push({ type: 'utterance', id: 'answer/' + p.questionId, speaker: 'staff', text: redact(p.answerText) })
      if (p.type === 'ticket.created' && p.derivedFrom.playbookId === followUp) {
        const at = p.derivedFrom.workRuleId.indexOf('/')
        const evidenceId = p.derivedFrom.workRuleId.slice(at + 1)
        callEvents.push({ type: 'step_confirmed', id: 'step/' + p.ticketId, taskId: p.ticketId,
          title: redact(p.brief.problem[0] ?? p.title), owner: p.team, evidenceIds: [evidenceId] })
        bindings.push({ taskId: p.ticketId, category: followUp, dedupeKey: p.dedupeKey, playbookId: followUp,
          workRuleId: p.derivedFrom.workRuleId, afterSeq: e.seq - 1 })
      }
    }
    const report = projectCallFollowUpFromEngine({ caseId: id, ledger, callEvents, bindings })
    const questions = Object.values(world.questions).filter(q => q.caseIds.includes(id) &&
      q.status === 'open' && q.bundleKey.startsWith('voice/')).map(q => ({ id: q.id, question: q.text, instruction: q.why }))
    const last = latestReview(ledger)
    const lang = language(c)
    if (staffId) {
      if (callId && owner === staffId) deps.callPresence?.heartbeat(id, callId, staffId)
      else if (!callId && last?.status === 'review' && last.staffId === staffId)
        deps.callPresence?.heartbeat(id, last.callId, staffId)
    }
    const proposal = last && (!callId || last.callId === callId) ? {
      callId: last.callId, revision: last.revision, status: last.status,
      reviewerId: last.staffId, mayDecide: last.staffId === staffId,
      mayClaim: last.staffId !== staffId && last.status === 'review' && unavailable(id, last.callId, last.staffId),
      steps: last.steps.map(({ evidence, action }) => action.kind === 'task'
        ? { kind: 'task', team: teams[action.task],
          title: action.task === 'guest_update' ? labels[lang][action.task] + ' · ' + guestUpdateText(last.steps, lang === 'de') : labels[lang][action.task], evidence }
        : { kind: 'clarify', title: prompts[lang][action.reason], evidence }),
    } : undefined
    return { phase, callId, ownerId: owner, mayJoin: phase === 'waiting' || (phase === 'staff' && !!owner && (owner === staffId || !!callId && unavailable(id, callId, owner))),
      ownsCall: phase === 'staff' && !!owner && owner === staffId, context: context(c, redact), tasks: report.tasks, questions, proposal,
      copilot: phase === 'staff' && !!owner && owner === staffId
        ? buildLiveCopilot(c, ledger, deps.directory, redact, phase, { world, eventsOfCase: id => engine.eventsOfCase(id) }, isoTime(clock.now())) : { situation: [], sources: [], listening: false } }
  }

  return { view, followUpEvents:actions,
    lookup(id: CaseId, staffId: StaffId, expected: string, group: RecordGroup) {
      const {c, owner, phase, callId, redact} = current(id)
      if (phase !== 'staff' || !owner || owner !== staffId || callId !== expected) throw new CallConflict()
      return {records: lookupRecords(c, deps.directory, group, redact, isoTime(clock.now()))}
    },
    join: (id: CaseId, staffId: StaffId, expected: string, authorized?: () => boolean) => serial(id, async () => {
      const s = current(id)
      if (!s.callId) {
        const review = latestReview(s.ledger)
        if (!review || review.callId !== expected || review.status !== 'review') throw new CallConflict()
        if (review.staffId === staffId) return
        if (!unavailable(id, expected, review.staffId)) throw new CallConflict()
        const revision = createHash('sha256').update(JSON.stringify([review.revision, staffId])).digest('hex')
        await staffWrite(id, s.ledger, [reviewRecord(id, { ...review, staffId, revision }, 'review', isoTime(clock.now()))],
          { callId: expected, from: review.staffId }, authorized)
        return
      }
      if (s.callId !== expected || (s.owner && s.owner !== staffId && !unavailable(id, expected, s.owner))) throw new CallConflict()
      if (s.owner !== staffId) await staffWrite(id, s.ledger, [{ actor: { kind: 'staff', staffId }, payload: { type: 'case.taken_over', caseId: id, staffId } }],
        s.owner ? {callId:expected, from:s.owner} : undefined, authorized)
    }),
    handback: (id: CaseId, staffId: StaffId, expected: string, staffAccount = staffId, authorized?: () => boolean) => serial(id, async () => {
      const s = current(id)
      const prior = latestReview(s.ledger)
      if (prior?.callId === expected && prior.staffId === staffId && !s.callId) return
      if (s.owner !== staffId || s.callId !== expected) throw new CallConflict()
      const review = draftCall(s.ledger, expected, staffId, s.redact, staffAccount)
      await staffWrite(id, s.ledger, [reviewRecord(id, review, 'review', isoTime(clock.now()))], undefined, authorized)
    }),
    decide: (id: CaseId, staffId: StaffId, expected: string, revision: string, choice: 'approved' | 'declined') => serial(id, async () => {
      const s = current(id)
      const review = latestReview(s.ledger)
      if (!review || s.callId || review.staffId !== staffId || review.callId !== expected || review.revision !== revision) throw new CallConflict()
      if (review.status === choice) return
      if (review.status !== 'review' || (choice === 'approved' && !review.steps.length)) throw new CallConflict()
      await staffWrite(id, s.ledger, [reviewRecord(id, review, choice, isoTime(clock.now())),
        ...(choice === 'approved' ? actions(s.c, review.steps, expected, s.ledger) : []),
        { actor: { kind: 'staff', staffId }, payload: { type: 'case.returned_to_agent', caseId: id, staffId } }])
    }),
    turn: (id: CaseId, staffId: StaffId | undefined, input: {
      key: string; text: string; callId?: string; questionId?: QuestionId; phaseRevision?: number; via?: 'chat' | 'voice'; captureWindow?: CallCaptureWindow
      voiceEmotion?: VoiceEmotionResult; servicePrompt?: Pick<ServiceFollowUp, 'phase' | 'at'> | null
    },
      authorized?: () => boolean) => serial(id, async () => {
      if (authorized && !authorized()) throw new CallConflict()
      const { c, ledger, phase, callId, phaseRevision, owner, redact } = current(id)
      const messageId = asId<MessageId>((deps.turnNamespace?.(id) ?? 'call-') + digest([id, staffId ?? 'guest', input.key].join('/')))
      if (ledger.some(e => 'messageId' in e.payload && e.payload.messageId === messageId)) return
      if (input.phaseRevision !== undefined && input.phaseRevision !== phaseRevision) throw new CallConflict()
      const text = redact(input.text.trim())
      const voiceEmotion = !staffId && input.via === 'voice' ? input.voiceEmotion : undefined
      const nativeCallbackPending = () => deps.nativeCallbackPending?.(c.reservationId) === true
      const serviceReply = !staffId && input.servicePrompt ? serviceReplyContext(c, nativeCallbackPending()) : undefined
      const matchesPrompt = (current: CaseState | undefined) => {
        if (input.servicePrompt === undefined) return true
        if (!current) return false
        if (!input.servicePrompt) return true
        return serviceBookingAllows(current, deps.directory.getReservation(current.reservationId)) &&
          acceptsServiceReply(current) && current.serviceFollowUp?.phase === input.servicePrompt.phase &&
          current.serviceFollowUp.at === input.servicePrompt.at
      }
      if (!matchesPrompt(c)) throw new CallConflict()
      const wifiRecurrence = !staffId && !input.callId && !input.questionId && c.owner.kind === 'agent' &&
        c.playbookId === 'wifi' && reportsWifiFault(text)
      if (c.status === 'resolved' && !wifiRecurrence && !serviceReply) throw new CallConflict()
      if (!text.trim() && (!hasNegativeVoiceEmotion(voiceEmotion) || serviceReply ||
          phase !== 'assistant' || latestReview(ledger)?.status === 'review')) throw new CallSpeechUnavailable()
      if (input.questionId) {
        if (!staffId || (callId && (owner !== staffId || input.callId !== callId))) throw new CallConflict()
        const question = engine.world().questions[input.questionId]
        if (!question || !question.caseIds.includes(id) || !question.bundleKey.startsWith('voice/')) throw new CallConflict()
        if (question.status === 'answered' && question.answer?.answerText === text) return
        if (question.status !== 'open') throw new CallConflict()
        const steps = interpretStaffSteps(text, redact).map(step =>
          proposalStep('answer/' + question.id, step.excerpt, step.interpretation))
        // A second vague reply cannot consume the open question or authorize the restricted action.
        if (!steps.length || steps.some(x => x.action.kind !== 'task')) throw new CallConflict()
        await staffWrite(id, ledger, [{ actor: { kind: 'staff', staffId }, payload: { type: 'question.answered', questionId: question.id,
          staffId, via: 'voice', answerText: text, understoodAs: text, store: { as: 'none', scope: { level: 'case' } } } },
          ...actions(c, steps, question.bundleKey, ledger)], undefined, authorized)
        return
      }
      if (input.callId !== callId || (staffId && (phase !== 'staff' || owner !== staffId))) throw new CallConflict()
      const timing = input.callId && input.captureWindow ? { captureWindow: input.captureWindow } : {}
      if (staffId) {
        await staffWrite(id, ledger, [{ actor: { kind: 'staff', staffId }, payload: { type: 'staff.message_sent', caseId: id, staffId, messageId, text, ...timing } }], undefined, authorized)
      } else {
        const actor = { kind: 'guest', reservationId: c.reservationId } as const
        const payload: GuestMessageReceived = { type: 'guest.message_received', caseId: id, messageId, text, via: input.via ?? 'voice',
          mediaIds: [], ...(voiceEmotion === undefined ? {} : { voiceEmotion, voiceSource: 'call' }),
          serviceReply: serviceReply ?? false }
        const acoustic = !serviceReply && hasNegativeVoiceEmotion(voiceEmotion)
        const events: NewEvent[] = []
        const intent = classifyGuestTurn(text, acoustic)
        const reason = serviceReplyTo(c, payload) === undefined &&
          (!serviceReply || (c.status !== 'resolved' && intent === 'human_requested')) ? intent : null
        if (phase === 'assistant' && reason && latestReview(ledger)?.status !== 'review') {
          // Main reacts to each event; Pilot persists the batch. Hand over before recording the turn.
          events.push({ actor: { kind: 'agent', component: 'signals' }, payload: { type: 'case.handed_over', caseId: id,
            reason: reason === 'severe_upset' ? 'guest_distress' : 'guest_requested',
            summary: [...context(c, redact, text), ...(acoustic ? [acousticDistress] : [])] } })
          if (reason === 'human_requested') events.push({ actor, payload: { type: 'human.requested', caseId: id } })
        }
        if (acoustic) events.push(...acousticDistressSignal(c))
        events.push({ actor, payload: { ...payload, ...timing } })
        const saved = await engine.submit(events, world => (!authorized || authorized()) && matchesPrompt(world.cases[id]) &&
          (!serviceReply || nativeCallbackPending() === !!serviceReply.nativeCallbackPending) &&
          callLifecycle(engine.eventsOfCase(id)).phaseRevision === phaseRevision, {atomic:true})
        if (!saved.length) throw new CallConflict()
      }
    }),
  }
}
