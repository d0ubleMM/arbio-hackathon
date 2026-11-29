import { isoTime } from '@core/contracts'
import type { CaseState, Condition, FactAssertion, FactSet, FactValue, LocalizedText, SystemActionRule, VerificationPurpose } from '@core/contracts'
import { pick } from '@shared/i18n'
import type { CaseView } from './case-view'
import { codeLimitReached } from './code-requests'
import { effectiveFacts } from './facts'

/**
 * A PROMISE THE ASSISTANT KEEPS WHILE A PERSON HAS THE CASE.
 *
 * The assistant sometimes puts the guest on a path that ends in a system action guarded by its own check:
 * "go to the backup key box, write to me when you stand at it, confirm with a short code by text message,
 * and the code of the box appears here". If the case goes to a person in between (S02: handed to the night
 * team at 23:58, the guest reaches the box at 00:15), the guest still does what they were told. The action
 * needs no judgement by anyone: the policy guards it with a one-time code to the phone number of the booking
 * and the executor with its own conditions. So it still runs, and only it: the case stays with the person.
 *
 * What counts as promised is read from the playbook, not listed by name. A system action is promised when
 *  1. the policy guards it with a one-time code and asks no person for it (PolicyRules.systemActions);
 *  2. its condition waits for one fact: it holds with the fact and does not hold without it;
 *  3. the assistant itself sent the guest towards that fact in this case: a self-help step it instructed
 *     resolves it, or a system action it ran ends with it (its text asked the guest to report exactly that);
 *  4. it has not been requested in this case, and no person said no to it;
 *  5. no colleague has written to the guest since the assistant made the promise.
 * It is due once the guest's own latest message reported the fact.
 *
 * WHERE THE PROMISE ENDS (point 5). A colleague who writes to the guest has taken the conversation, and what
 * they say stands: "do not go to the key box, the key is not there, wait at the door" must not be followed by
 * a code check because the guest's next message says "I am at the box". Nobody can expect the colleague to
 * know what the assistant promised an hour ago and to revoke it in so many words, so any message of theirs
 * ends it, whether it came before or after the guest's report. From then on the guest's messages are
 * acknowledged like any other message into a case a person has, and a one-time code that is still out
 * releases nothing (reactions/system-actions.ts).
 */

/** The system action that reveals the code of the backup key box (data/seed/playbooks/access.ts). */
export const BACKUP_KEY_CODE_RULE = 'send_backup_key_code'

export interface OpenPromise {
  rule: SystemActionRule
  /** The fact the action waits for, and the value it waits for. */
  fact: string
  value: FactValue
  /** The fact holds, confirmed: the guest has done their part. */
  reached: boolean
  /** The one-time code the policy guards the action with. */
  purpose: VerificationPurpose
}

/** A person has the case: handed over by the system or taken over by a colleague, and not closed. */
export function heldByPerson(c: CaseState): boolean {
  return c.status !== 'resolved' && (c.status === 'handed_over' || c.owner.kind === 'staff')
}

/** The "fact equals value" leaves a condition can wait for. What stands under a negation is no goal. */
function goals(condition: Condition): { fact: string; value: FactValue }[] {
  if ('all' in condition) return condition.all.flatMap(goals)
  if ('any' in condition) return condition.any.flatMap(goals)
  if ('fact' in condition && condition.op === 'eq') return [{ fact: condition.fact, value: condition.value }]
  return []
}

function without(facts: FactSet, key: string): FactSet {
  const { [key]: _dropped, ...rest } = facts
  return rest
}

function withConfirmed(view: CaseView, facts: FactSet, key: string, value: FactValue): FactSet {
  const assumed: FactAssertion = { key, value, provenance: 'guest_confirmed', at: isoTime(view.deps.clock.now()) }
  return { ...facts, [key]: assumed }
}

/** The one-time code the policy guards the action with, if it does and leaves the action to no person. */
function guardingCode(view: CaseView, rule: SystemActionRule): VerificationPurpose | undefined {
  const configured = view.deps.policyRules.systemActions
  if (!Object.hasOwn(configured, rule.action)) return undefined
  const own = configured[rule.action]
  return own.staffApproval === false ? own.verification : undefined
}

/**
 * A colleague has written to the guest at or after the given time (imported history does not count: that
 * was before the system had the case).
 */
export function colleagueWroteSince(c: CaseState, since: string): boolean {
  const from = Date.parse(since)
  return c.transcript.some(turn => turn.from === 'staff' && turn.historical !== true && !(Date.parse(turn.at) < from))
}

function rejectedByStaff(view: CaseView, ruleId: string): boolean {
  return Object.values(view.world.questions).some(
    question =>
      question.caseIds.includes(view.case.id) &&
      question.subject.kind === 'system_action' &&
      question.subject.ruleId === ruleId &&
      question.answer?.decision === 'reject',
  )
}

/**
 * When the assistant itself last sent the guest towards this fact in this case (point 3 above): that is when
 * the promise was made. undefined if it never did.
 */
function sentTowardsAt(view: CaseView, facts: FactSet, fact: string, value: FactValue, promised: SystemActionRule): string | undefined {
  const playbook = view.playbook
  if (playbook === null) return undefined
  const api = view.deps.playbook
  const byStep = view.case.selfHelp.filter(attempt => {
    const resolves = playbook.selfHelp.find(item => item.id === attempt.stepId)?.resolves
    return resolves !== undefined && resolves.fact === fact && resolves.value === value
  })
  const before = without(facts, fact)
  const after = withConfirmed(view, facts, fact, value)
  const byAction = view.case.systemActions.filter(ran => {
    if (ran.status !== 'done' || ran.ruleId === promised.id) return false
    const rule = playbook.systemActions.find(item => item.id === ran.ruleId)
    return rule !== undefined && api.evaluate(rule.when, before, { confirmedOnly: true }) && !api.evaluate(rule.when, after, { confirmedOnly: true })
  })
  return [...byStep, ...byAction].map(item => item.at).sort().at(-1)
}

/** Every promise of this case that is still open, whether the guest has reached its fact or not. */
export function openPromises(view: CaseView): OpenPromise[] {
  const playbook = view.playbook
  if (playbook === null || view.case.status === 'resolved') return []
  const api = view.deps.playbook
  const facts = effectiveFacts(view)
  const requested = new Set(view.case.systemActions.map(item => item.ruleId))
  const found: OpenPromise[] = []
  for (const rule of playbook.systemActions) {
    const purpose = guardingCode(view, rule)
    if (requested.has(rule.id) || purpose === undefined || rejectedByStaff(view, rule.id)) continue
    for (const candidate of goals(rule.when)) {
      if (api.evaluate(rule.when, without(facts, candidate.fact), { confirmedOnly: true })) continue
      if (!api.evaluate(rule.when, withConfirmed(view, facts, candidate.fact, candidate.value), { confirmedOnly: true })) continue
      const madeAt = sentTowardsAt(view, facts, candidate.fact, candidate.value, rule)
      if (madeAt === undefined) continue
      // A colleague has written to the guest since: the promise is over (see the head of this file).
      if (!colleagueWroteSince(view.case, madeAt)) {
        found.push({ rule, fact: candidate.fact, value: candidate.value, reached: api.evaluate(rule.when, facts, { confirmedOnly: true }), purpose })
      }
      break
    }
  }
  return found
}

/**
 * The guest's latest message is the one that reported the fact, and it has not been dealt with since:
 * anything the assistant said other than "your message has arrived" means it was. (A colleague's reply ends
 * the promise altogether, see openPromises.)
 */
function justReported(c: CaseState, fact: string): boolean {
  const index = c.transcript.findLastIndex(turn => turn.from === 'guest')
  const message = index === -1 ? undefined : c.transcript[index]
  const assertion = Object.hasOwn(c.facts, fact) ? c.facts[fact] : undefined
  if (message === undefined || assertion === undefined || assertion.provenance === 'inferred') return false
  if (!(Date.parse(assertion.at) >= Date.parse(message.at))) return false
  return c.transcript.slice(index + 1).every(turn => turn.from === 'agent' && turn.kind === 'holding')
}

/**
 * What the executor needs before it can carry the action out at all (src/server/engine/io/system-actions.ts):
 * the box code only exists for a flat whose key box has one that may go out. Without it the on-call team is
 * asked instead (execute-office.ts keyBoxUnavailable), and no code check is started for nothing.
 */
function canBeCarriedOut(view: CaseView, rule: SystemActionRule): boolean {
  if (rule.id !== BACKUP_KEY_CODE_RULE) return true
  return view.deps.directory.getUnit(view.case.unitId)?.secrets.includes('lockbox_code') === true
}

/** The policy lets the agent make this move here, and answers the action itself with the code check or a pass. */
function openUnderPolicy(view: CaseView, rule: SystemActionRule): boolean {
  const reservation = view.reservation
  if (reservation === undefined) return false
  const { policy, policyRules: rules } = view.deps
  const input = { case: view.case, reservation, world: view.world, rules, now: view.now }
  if (policy.evaluate({ ...input, subject: { kind: 'agent_action', action: { type: 'run_system_action', ruleId: rule.id } } }).outcome === 'deny') return false
  const outcome = policy.evaluate({ ...input, subject: { kind: 'system_action', action: rule.action } }).outcome
  return outcome === 'needs_guest_verification' || outcome === 'allow' || outcome === 'allow_clipped'
}

/**
 * The promised actions that are due now in a case a person has: the guest has just reported what the action
 * waits for. Empty for every other message, and for a case that is the agent's own (its menu decides there).
 */
export function promisesDue(view: CaseView): OpenPromise[] {
  if (!heldByPerson(view.case)) return []
  return openPromises(view).filter(
    promise => promise.reached && justReported(view.case, promise.fact) && canBeCarriedOut(view, promise.rule) && openUnderPolicy(view, promise.rule),
  )
}

/**
 * A person has the case and a promise of the assistant is still open in it, reported or not. The guest's
 * messages into such a case are answered by the agent's turn (step.ts): with the promised action when the
 * message turns out to be the report, whichever words it was made in, and with the acknowledgement otherwise.
 * One reply, never the acknowledgement first and the code check after it.
 */
export function promisePending(view: CaseView): boolean {
  if (!heldByPerson(view.case)) return false
  return openPromises(view).some(promise => canBeCarriedOut(view, promise.rule) && openUnderPolicy(view, promise.rule))
}

/**
 * As many one-time codes as the policy lets out within its window were asked for in this case
 * (code-requests.ts): the promised action is not started again for now.
 */
export function promiseOutOfCodes(view: CaseView, promise: OpenPromise): boolean {
  return codeLimitReached(view.case, promise.purpose, view.deps.clock.now())
}

/**
 * A promised action of a case a person has whose one-time code was just passed: what the code was for. The
 * agent's own choice is the usual record of that (reactions/system-actions.ts); here the case changed hands
 * between the request for the code and the code.
 */
export function promiseAwaitingCode(view: CaseView, purpose: VerificationPurpose): SystemActionRule | undefined {
  if (!heldByPerson(view.case)) return undefined
  return openPromises(view).find(promise => promise.reached && promise.purpose === purpose)?.rule
}

// ---------------------------------------------------------------------------------------------------
// What the guest is told about it when a person takes over
// ---------------------------------------------------------------------------------------------------

interface StandingText {
  /** The guest has not reached the fact yet. */
  ahead: LocalizedText
  /** The guest has: the one-time code is what is left. */
  reached: LocalizedText
  /** The one-time code failed: how the guest gets a new one. */
  again: LocalizedText
}

/** In the words of the instruction that made the promise (data/seed/playbooks/access.ts go_to_backup_key). */
const STANDING: Record<string, StandingText> = {
  [BACKUP_KEY_CODE_RULE]: {
    ahead: {
      en: 'The way via the backup key box stays open in the meantime: write to me here when you are standing at the box. You then confirm with the short code by text message that it is you, and the code of the box appears here in the chat.',
      de: 'Der Weg über die Schlüsselbox bleibt solange offen: Schreib mir hier, sobald du an der Box stehst. Dann bestätigst du mit dem kurzen Code per SMS, dass du es bist, und der Code der Box erscheint hier im Chat.',
    },
    reached: {
      en: 'The code of the key box still comes here in the chat: type in the short confirmation code from the text message. If none arrived, tap “Send a new code” here.',
      de: 'Den Code der Schlüsselbox bekommst du weiterhin hier im Chat: Gib dafür den kurzen Bestätigungscode aus der SMS ein. Kam keine an, tipp hier auf „Neuen Code schicken“.',
    },
    again: {
      en: 'Write to me here again when you are standing at the key box, and I will send you a new code.',
      de: 'Schreib mir hier noch einmal, wenn du an der Schlüsselbox stehst, dann schicke ich dir einen neuen Code.',
    },
  },
}

const STANDING_DEFAULT: StandingText = {
  ahead: {
    en: 'The step I described to you still works in the meantime: write to me here as soon as you have done it. After a short confirmation code by text message I complete it for you here.',
    de: 'Der Schritt, den ich dir beschrieben habe, funktioniert solange weiter: Schreib mir hier, sobald du so weit bist. Nach einem kurzen Bestätigungscode per SMS erledige ich ihn hier für dich.',
  },
  reached: {
    en: 'The step we started still works: type in the short confirmation code from the text message here. If none arrived, tap “Send a new code” here.',
    de: 'Der begonnene Schritt funktioniert weiter: Gib dafür hier den kurzen Bestätigungscode aus der SMS ein. Kam keine an, tipp hier auf „Neuen Code schicken“.',
  },
  again: {
    en: 'Write to me here again as soon as you are ready, and I will send you a new code.',
    de: 'Schreib mir hier noch einmal, sobald du so weit bist, dann schicke ich dir einen neuen Code.',
  },
}

const standingText = (rule: SystemActionRule): StandingText => (Object.hasOwn(STANDING, rule.id) ? (STANDING[rule.id] ?? STANDING_DEFAULT) : STANDING_DEFAULT)

/**
 * The sentence of a handover message that says what the assistant promised still works, so that a guest who
 * is on the way (to the key box) does not stop and wait for the colleague. undefined when nothing is promised.
 */
export function standingPromiseLine(view: CaseView): string | undefined {
  const promise = openPromises(view).find(item => canBeCarriedOut(view, item.rule) && !promiseOutOfCodes(view, item))
  if (promise === undefined) return undefined
  return pick(standingText(promise.rule)[promise.reached ? 'reached' : 'ahead'], view.case.language)
}

/**
 * The one-time code of a promised action failed in a case a person has: the sentence that tells the guest
 * how to get a new one. undefined when the promise is over or no further code goes out for now: then the
 * colleague takes it from there.
 */
export function newCodeLine(view: CaseView, purpose: VerificationPurpose): string | undefined {
  if (!heldByPerson(view.case)) return undefined
  const promise = openPromises(view).find(item => item.reached && item.purpose === purpose && canBeCarriedOut(view, item.rule) && openUnderPolicy(view, item.rule))
  if (promise === undefined || promiseOutOfCodes(view, promise)) return undefined
  return pick(standingText(promise.rule).again, view.case.language)
}
