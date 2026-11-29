import type { AgentMessageKind, AgentMessageSent, NewEvent } from '@core/contracts'
import type { CaseView } from './case-view'
import { agentHasWritten, emit, guestFacesIt, guestMessageCount } from './case-view'
import { GUEST_TEXT, say } from './messages'

/**
 * The first sentence of the agent's first message: an imported conversation is acknowledged instead of
 * greeted, a proactive case opens with a short note. Later messages start right away.
 */
function opening(view: CaseView): string | undefined {
  if (agentHasWritten(view.case)) return undefined
  if (view.case.source === 'import' && guestMessageCount(view.case) > 0) return say(GUEST_TEXT.importIntro, view.case.language)
  // A guest standing at a door that does not open needs the way in, not a greeting.
  if (view.case.source === 'proactive' && guestMessageCount(view.case) === 0 && !guestFacesIt(view.case)) {
    return say(GUEST_TEXT.proactiveIntro, view.case.language)
  }
  return undefined
}

/** `answerFirst`: the text answers what the guest just asked, so no opening sentence is put before it. */
export function guestMessage(view: CaseView, kind: AgentMessageKind, text: string, relatesTo?: AgentMessageSent['relatesTo'], options: { answerFirst?: boolean } = {}): NewEvent {
  const first = options.answerFirst === true ? undefined : opening(view)
  const payload: AgentMessageSent = {
    type: 'agent.message_sent',
    caseId: view.case.id,
    messageId: view.deps.ids.next('message'),
    kind,
    text: first === undefined ? text : `${first} ${text}`,
    ...(relatesTo === undefined ? {} : { relatesTo }),
  }
  return emit(payload)
}
