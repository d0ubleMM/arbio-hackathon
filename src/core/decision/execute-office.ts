import { guestRequestedCompensation } from '../compensation-request'
import { isoTime } from '@core/contracts'
import type {
  HandoverReason,
  Money,
  NewEvent,
  PolicySubject,
  PolicyVerdict,
  QuestionAsked,
  QuestionKind,
  SystemActionType,
  VerificationPurpose,
} from '@core/contracts'
import { pick } from '@shared/i18n'
import type { CaseView } from './case-view'
import { emit, isUrgentPriority, ticketsOf, unitScope } from './case-view'
import { effectiveFacts, isKnownValue } from './facts'
import {
  BACK_OFFICE_LANGUAGE,
  COMPENSATION_KIND_OFFICE,
  GUEST_TEXT,
  OFFICE_TEXT,
  SYSTEM_ACTION_OFFICE,
  VERIFICATION_REASON,
  compensationOffer,
  formatMoney,
  knowledgeQuestion,
  say,
} from './messages'
import type { Urgency } from './office'
import { blocksGuest, casePriority, holdingMessage, questionTeam, questionUrgency } from './office'
import { withNightLine } from './night-phone'
import { guestMessage } from './say'

function verdictFor(view: CaseView, subject: PolicySubject): PolicyVerdict | undefined {
  const reservation = view.reservation
  if (reservation === undefined) return undefined
  return view.deps.policy.evaluate({
    subject,
    case: view.case,
    reservation,
    world: view.world,
    rules: view.deps.policyRules,
    now: isoTime(view.deps.clock.now()),
  })
}

function unitLabel(view: CaseView): string {
  return view.deps.directory.getUnit(view.case.unitId)?.label ?? String(view.case.unitId)
}

function ruleLabels(view: CaseView, verdict: PolicyVerdict): string {
  const labels = verdict.ruleIds.map(id => view.deps.policy.describeRule(id, BACK_OFFICE_LANGUAGE))
  return labels.length > 0 ? labels.join('; ') : '–'
}

type QuestionDraft = Omit<QuestionAsked, 'type' | 'questionId' | 'caseIds' | 'bundleKey' | 'scopeHint'> & { topic: string }

function askQuestion(view: CaseView, draft: QuestionDraft): NewEvent {
  const { topic, ...rest } = draft
  const scope = unitScope(view.case)
  const payload: QuestionAsked = {
    type: 'question.asked',
    questionId: view.deps.ids.next('question'),
    caseIds: [view.case.id],
    ...rest,
    bundleKey: view.deps.knowledge.bundleKey({
      kind: draft.kind,
      ...(draft.knowledgeKey === undefined ? {} : { knowledgeKey: draft.knowledgeKey }),
      topic,
      scope,
    }),
    scopeHint: scope,
  }
  return emit(payload)
}

// ---------------------------------------------------------------------------------------------------
// Back-office questions
// ---------------------------------------------------------------------------------------------------

const MAX_FREE_TEXT = 300

/** Model output is untrusted: one line, no control characters, bounded length. */
function cleanFreeText(text: string | undefined): string | undefined {
  if (text === undefined) return undefined
  const cleaned = text
    .replace(/(?:https?:\/\/|www\.|mailto:|tel:)[^\s<>"']+/gi, '[…]')
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, '[…]')
    .replace(/(?:\+\d|\b0\d|\(\d{3}\))(?:[ ().-]*\d){6,15}\b|\b\d{3}[- ]\d{3}[- ]\d{4}\b|\b\d{9,}\b/g, '[…]')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (cleaned === '') return undefined
  return cleaned.length > MAX_FREE_TEXT ? `${cleaned.slice(0, MAX_FREE_TEXT - 1)}…` : cleaned
}

function askForKnowledge(view: CaseView, attributeKey: string): NewEvent[] {
  const { knowledge } = view.deps
  const scope = unitScope(view.case)
  const bundleKey = knowledge.bundleKey({ kind: 'knowledge', knowledgeKey: attributeKey, topic: attributeKey, scope })
  const open = knowledge.findOpenQuestion(view.world, bundleKey)
  if (open !== undefined) {
    const join = open.caseIds.includes(view.case.id) ? [] : [emit({ type: 'question.case_added', questionId: open.id, caseId: view.case.id })]
    return [...join, ...holdingMessage(view, open.urgency, 'office')]
  }
  const urgency = questionUrgency(view, blocksGuest(attributeKey))
  const precedent = knowledge.precedents(view.world, attributeKey).find(entry => isKnownValue(entry.value))
  const question = askQuestion(view, {
    kind: 'knowledge',
    subject: { kind: 'unit_attribute', attributeKey, unitId: view.case.unitId },
    team: questionTeam({ attributeKey }),
    urgency,
    text: knowledgeQuestion(attributeKey, unitLabel(view), BACK_OFFICE_LANGUAGE),
    why: say(OFFICE_TEXT.knowledgeWhy, BACK_OFFICE_LANGUAGE),
    ...(precedent === undefined
      ? {}
      : { proposal: { answer: String(precedent.value), basis: say(OFFICE_TEXT.precedentBasis, BACK_OFFICE_LANGUAGE) } }),
    knowledgeKey: attributeKey,
    topic: attributeKey,
  })
  return [question, ...holdingMessage(view, urgency, 'office')]
}

function askFreely(view: CaseView, kind: QuestionKind, freeText: string | undefined): NewEvent[] {
  const topic = cleanFreeText(freeText) ?? say(OFFICE_TEXT.otherDefaultTopic, BACK_OFFICE_LANGUAGE)
  const category = view.playbook ? pick(view.playbook.title, BACK_OFFICE_LANGUAGE) : say(OFFICE_TEXT.caseSubject, BACK_OFFICE_LANGUAGE)
  const urgency = questionUrgency(view, false)
  const question = askQuestion(view, {
    // An approval needs a subject the answer can be routed by; a free question never has one.
    kind: kind === 'approval' ? 'other' : kind,
    subject: { kind: 'free' },
    team: 'guest_comms',
    urgency,
    text: say(OFFICE_TEXT.otherQuestion, BACK_OFFICE_LANGUAGE, {
      subject: `${say(OFFICE_TEXT.caseSubject, BACK_OFFICE_LANGUAGE)} ${category}`,
      unit: unitLabel(view),
      topic,
    }),
    why: say(OFFICE_TEXT.otherWhy, BACK_OFFICE_LANGUAGE),
    topic: `${view.case.id}|${topic}`,
  })
  return [question, ...holdingMessage(view, urgency, 'office')]
}

export function askBackoffice(view: CaseView, kind: QuestionKind, knowledgeKey: string | undefined, freeText: string | undefined): NewEvent[] {
  if (kind === 'knowledge' && knowledgeKey !== undefined) return askForKnowledge(view, knowledgeKey)
  return askFreely(view, kind, freeText)
}

/** Why the code of the backup key box does not go to the guest: no code that may go out, or the stay is not running. */
export type KeyBoxRefusal = 'no_code' | 'outside_stay'

/** What the team reads about a stay that is not running, so that nobody hands a key to a guest who is early. */
function stayNotRunning(view: CaseView): string {
  const stay = view.reservation
  const now = Date.parse(view.now)
  if (stay?.status === 'cancelled') return 'Die Buchung dieses Gastes ist storniert.'
  if (stay !== undefined && now < Date.parse(stay.checkIn)) return 'Der Aufenthalt dieses Gastes hat noch nicht begonnen.'
  if (stay !== undefined && now >= Date.parse(stay.checkOut)) return 'Der Aufenthalt dieses Gastes ist beendet.'
  return 'Der Aufenthalt dieses Gastes läuft gerade nicht.'
}

/**
 * The guest stands at the backup key box and its code does not go out: the on-call team is asked to call
 * back, once per case, and the guest is told so.
 */
export function keyBoxUnavailable(view: CaseView, refusal: KeyBoxRefusal = 'no_code', options: { tellGuest?: boolean } = {}): NewEvent[] {
  const topic = 'confirmed-keybox/' + view.case.id
  const bundle = view.deps.knowledge.bundleKey({kind:'exception', topic, scope:unitScope(view.case)})
  if (Object.values(view.world.questions).some(q => q.caseIds.includes(view.case.id) && q.bundleKey === bundle)) return []
  const outside = refusal === 'outside_stay'
  const question = askQuestion(view, {kind:'exception', subject:{kind:'free'}, team:'local_ops', urgency:'now', topic,
    text: outside
      ? 'Gast an der Schlüsselbox in '+unitLabel(view)+', sein Aufenthalt läuft aber gerade nicht. Bitte jetzt zurückrufen und die Buchung prüfen, bevor jemand einen Schlüssel herausgibt.'
      : 'Gast an der Schlüsselbox in '+unitLabel(view)+'. Bitte jetzt zurückrufen, die richtige Box prüfen und bei Bedarf den Ersatzschlüssel bringen.',
    why: outside
      ? stayNotRunning(view)+' Den Code der Schlüsselbox gibt das System nur während des eigenen Aufenthalts heraus, in der Wohnung kann ein anderer Gast wohnen.'
      : 'Für diese Schlüsselbox liegt kein zur Weitergabe bestätigter Code vor.'})
  // In a case a person has, the guest's message is acknowledged elsewhere (reactions/react.ts); only a guest
  // who has just typed the one-time code and waits for the box code is told here (tellGuest).
  if ((view.case.status === 'handed_over' || view.case.owner.kind === 'staff') && options.tellGuest !== true) return [question]
  const de = view.case.language.startsWith('de')
  const text = outside
    ? (de
      ? 'Den Code der Schlüsselbox kann ich dir nur während deines Aufenthalts zeigen. Ich habe den Bereitschaftsdienst gebeten, dich zu kontaktieren.'
      : 'I can only show you the key box code during your stay. I’ve asked the on-call team to contact you.')
    : (de
      ? 'Für diese Box habe ich keinen bestätigten Gästecode. Ich habe den Bereitschaftsdienst gebeten, dich zu kontaktieren und den Ersatzschlüssel zu organisieren.'
      : 'I don’t have a confirmed guest code for this box. I’ve asked the on-call team to contact you and arrange the spare key.')
  return [question, guestMessage(view,'status',withNightLine(view, text, { repeat: true }))]
}

function approvalOptions(): string[] {
  return [say(OFFICE_TEXT.approve, BACK_OFFICE_LANGUAGE), say(OFFICE_TEXT.reject, BACK_OFFICE_LANGUAGE)]
}

// ---------------------------------------------------------------------------------------------------
// System actions
// ---------------------------------------------------------------------------------------------------

const INHERENT_PURPOSE: Record<SystemActionType, VerificationPurpose> = {
  resend_access_code: 'reveal_access_secret',
  share_wifi_credentials: 'reveal_access_secret',
  grant_late_checkout: 'change_reservation',
  grant_early_checkin: 'change_reservation',
  send_unit_info: 'reveal_access_secret',
}

function staffApproved(view: CaseView, ruleId: string): boolean {
  return Object.values(view.world.questions).some(
    question =>
      question.caseIds.includes(view.case.id) &&
      question.subject.kind === 'system_action' &&
      question.subject.ruleId === ruleId &&
      question.answer?.decision === 'approve',
  )
}

/** The policy keeps no memory of approvals: an approval already given in this case counts here. */
function withStaffApproval(view: CaseView, ruleId: string, verdict: PolicyVerdict): PolicyVerdict {
  if (verdict.outcome !== 'needs_staff_approval' || !staffApproved(view, ruleId)) return verdict
  const { approverTeam: _team, secondFactor: _second, ...rest } = verdict
  return verdict.verification === undefined ? { ...rest, outcome: 'allow' } : { ...rest, outcome: 'needs_guest_verification' }
}

export function runSystemAction(view: CaseView, ruleId: string): NewEvent[] {
  const rule = view.playbook?.systemActions.find(item => item.id === ruleId)
  if (rule === undefined) return []
  const raw = verdictFor(view, { kind: 'system_action', action: rule.action })
  const verdict = raw === undefined ? undefined : withStaffApproval(view, ruleId, raw)
  const language = view.case.language
  const caseId = view.case.id
  switch (verdict?.outcome) {
    case 'allow':
    case 'allow_clipped':
      return [emit({ type: 'system_action.requested', caseId, action: rule.action, ruleId, effectId: view.deps.ids.next('effect'), policy: verdict })]
    case 'needs_guest_verification': {
      const purpose = verdict.verification ?? INHERENT_PURPOSE[rule.action]
      return [
        emit({ type: 'verification.requested', caseId, purpose, channel: 'sms', effectId: view.deps.ids.next('effect') }),
        guestMessage(view, 'question', say(VERIFICATION_REASON[purpose], language)),
      ]
    }
    case 'needs_staff_approval': {
      const urgency = questionUrgency(view, blocksGuest(rule.action))
      const question = askQuestion(view, {
        kind: 'approval',
        subject: { kind: 'system_action', ruleId },
        team: questionTeam(verdict.approverTeam === undefined ? {} : { approverTeam: verdict.approverTeam }),
        urgency,
        text: say(OFFICE_TEXT.approvalSystem, BACK_OFFICE_LANGUAGE, {
          action: pick(SYSTEM_ACTION_OFFICE[rule.action], BACK_OFFICE_LANGUAGE),
          unit: unitLabel(view),
        }),
        why: say(OFFICE_TEXT.approvalSystemWhy, BACK_OFFICE_LANGUAGE, { rules: ruleLabels(view, verdict) }),
        options: approvalOptions(),
        topic: `system_action|${caseId}|${ruleId}`,
      })
      return [question, ...holdingMessage(view, urgency, 'office')]
    }
    default:
      // Denied, or no reservation to judge it by: explain without reasons and offer a person.
      return [
        guestMessage(view, 'offer', say(GUEST_TEXT.systemDenied, language)),
        emit({ type: 'human.offered', caseId, reason: 'agent_choice' }),
      ]
  }
}

// ---------------------------------------------------------------------------------------------------
// Compensation
// ---------------------------------------------------------------------------------------------------

/** The amount comes from the rule and the booking only: what a guest threatens or demands changes nothing. */
export function proposeCompensation(view: CaseView, ruleId: string): NewEvent[] {
  if (!guestRequestedCompensation(view.case)) return []
  const playbook = view.playbook
  const rule = playbook?.compensation.find(item => item.id === ruleId)
  const reservation = view.reservation
  if (playbook === null || rule === undefined || reservation === undefined) return []
  const amount = view.deps.policy.computeCompensation(rule, reservation, effectiveFacts(view), { confirmedOnly: true })
  if (amount.amountMinor <= 0) return []
  const category = view.case.category ?? playbook.category
  const verdict = verdictFor(view, { kind: 'compensation', ruleId, amount, category })
  if (verdict === undefined) return []
  const caseId = view.case.id
  const proposed = emit({ type: 'compensation.proposed', caseId, ruleId, kind: rule.kind, requested: amount, policy: verdict })
  switch (verdict.outcome) {
    case 'allow':
    case 'allow_clipped': {
      const granted: Money = verdict.outcome === 'allow_clipped' && verdict.clippedTo !== undefined ? verdict.clippedTo : amount
      return [
        proposed,
        emit({ type: 'compensation.decided', caseId, ruleId, approved: true, amount: granted, by: 'policy' }),
        emit({ type: 'compensation.offered', caseId, ruleId, amount: granted }),
        guestMessage(view, 'offer', compensationOffer(rule.kind, granted, view.case.language),{compensationRuleId:ruleId}),
      ]
    }
    case 'needs_staff_approval': {
      const urgency = questionUrgency(view, false)
      const question = askQuestion(view, {
        kind: 'approval',
        subject: { kind: 'compensation', ruleId },
        team: verdict.approverTeam ?? view.deps.policyRules.money.approvalTeam,
        urgency,
        text: say(OFFICE_TEXT.approvalCompensation, BACK_OFFICE_LANGUAGE, {
          unit: unitLabel(view),
          kind: pick(COMPENSATION_KIND_OFFICE[rule.kind], BACK_OFFICE_LANGUAGE),
          amount: formatMoney(amount, BACK_OFFICE_LANGUAGE),
        }),
        why: say(OFFICE_TEXT.approvalCompensationWhy, BACK_OFFICE_LANGUAGE, { rules: ruleLabels(view, verdict) }),
        options: approvalOptions(),
        amount,
        topic: `compensation|${caseId}|${ruleId}`,
      })
      // Only a guest who asked for money is waiting for an answer about it.
      const holding = rule.offer === 'on_request' ? holdingMessage(view, urgency, 'office') : []
      return [proposed, question, ...holding]
    }
    default:
      return [proposed]
  }
}

// ---------------------------------------------------------------------------------------------------
// Handover
// ---------------------------------------------------------------------------------------------------

const HANDOVER_WHY: Record<HandoverReason, string> = {
  safety: 'safety: a person handles this kind of case',
  always_human: 'a person always handles this kind of case',
  low_confidence: 'the agent is not sure enough what to do next',
  self_help_exhausted: 'self-help was tried and did not solve it',
  guest_requested: 'the guest asked for a person',
  guest_distress: 'the guest is distressed',
  no_playbook: 'no playbook covers this case',
  policy_block: 'the policy did not allow the agent’s next move',
  media_suspicious: 'the guest’s media does not look like a fresh recording of this apartment',
  repeat_contact: 'the guest has written about this several times',
  playbook_rule: 'the playbook says a person takes over now',
  model_failure: 'the decision model failed',
}

function shortValue(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  return text.length > 120 ? `${text.slice(0, 119)}…` : text
}

/** Internal, English: what the person taking over needs so that they do not have to read the conversation. */
export function handoverSummary(view: CaseView, reason: HandoverReason): string[] {
  const c = view.case
  const facts = Object.values(effectiveFacts(view)).filter(assertion => isKnownValue(assertion.value))
  const confirmed = facts.filter(assertion => assertion.provenance !== 'inferred')
  const inferred = facts.filter(assertion => assertion.provenance === 'inferred')
  const list = (items: typeof facts): string => items.map(item => `${item.key}=${shortValue(item.value)}`).join('; ')
  const tried = c.selfHelp.map(attempt => {
    const outcome = attempt.worked === true ? 'worked' : attempt.worked === false ? 'did not work' : 'no result yet'
    return `${attempt.stepId} (${outcome})`
  })
  const tickets = ticketsOf(view)
    .filter(ticket => ticket.status !== 'closed')
    .map(ticket => `${ticket.title} [${ticket.status}, ${ticket.priority}]`)
  return [
    `Category: ${c.category ?? 'unknown'}${view.playbook === null ? '' : ` (playbook ${view.playbook.id})`}`,
    `Confirmed facts: ${confirmed.length > 0 ? list(confirmed) : 'none'}`,
    ...(inferred.length > 0 ? [`Reported, not yet confirmed: ${list(inferred)}`] : []),
    `Tried: ${tried.length > 0 ? tried.join('; ') : 'nothing yet'}`,
    `Open tickets: ${tickets.length > 0 ? tickets.join('; ') : 'none'}`,
    `Why: ${HANDOVER_WHY[reason]}`,
  ]
}

function handoverUrgency(view: CaseView, reason: HandoverReason): Urgency {
  if (reason === 'safety' || reason === 'guest_distress' || isUrgentPriority(casePriority(view))) return 'now'
  return questionUrgency(view, false)
}

export function handover(view: CaseView, reason: HandoverReason): NewEvent[] {
  const note = view.playbook?.safety.guestSafetyNote
  const safety = note !== undefined && (reason === 'safety' || reason === 'always_human') ? pick(note, view.case.language) : undefined
  return [
    ...holdingMessage(view, handoverUrgency(view, reason), 'handover', safety),
    emit({ type: 'case.handed_over', caseId: view.case.id, reason, summary: handoverSummary(view, reason) }),
  ]
}
