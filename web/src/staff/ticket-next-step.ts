import type { QuestionCard, TicketRow } from '@core/contracts'
import { contactCallLabel, formatMoney, staffQuestionText, type Lang } from '../app/format'
import { makeTranslate } from '../app/i18n'
import { de, en } from '../app/strings'

export function currentTicketQuestion(ticket: TicketRow, questions: QuestionCard[]): QuestionCard | undefined {
  if (ticket.owner !== 'staff') return
  const linked = questions.filter(q => q.ticketId === ticket.ticketId && (!ticket.actionTeam || q.team === ticket.actionTeam))
  if (ticket.nextQuestionId) return linked.find(q => q.questionId === ticket.nextQuestionId)
  // Older snapshots do not say which of several questions supplies the next step.
  return linked.length === 1 ? linked[0] : undefined
}

export function ticketDecision(question: QuestionCard, lang: Lang): string {
  if (!question.afterHoursCallOut || question.contactCall) return staffQuestionText(question, lang)
  const t = makeTranslate(lang)
  return question.amount
    ? t('board.callOutWithFee', { fee: formatMoney(question.amount, lang) })
    : t('board.callOut')
}

export function contractorDisplayName(ticket: Pick<TicketRow, 'contractorName' | 'contractorId'>): string | undefined {
  const name = ticket.contractorName?.trim()
  return name && name !== ticket.contractorId ? name : undefined
}

/** Legacy staff views supply a formatted English sentence. Only translate the templates emitted for
 * the matching owner and status. A team's question, job instructions and quoted parts stay verbatim. */
export function ticketNextStep(ticket: TicketRow, lang: Lang): string {
  const { nextStep, owner, team, status } = ticket
  if (owner === 'staff' && ticket.nextCall) return contactCallLabel(ticket.nextCall.kind, lang, ticket.nextCall.contactName)
  const who = ticket.contractorName ?? 'The contractor'
  const contractor = contractorDisplayName(ticket)
  if (lang === 'en') {
    if (contractor || who !== ticket.contractorId) return nextStep
    if (owner !== 'contractor') {
      return owner === 'agent' && status === 'dispatching' && nextStep === 'Sending the job to ' + who
        ? 'Sending the job to the contractor' : nextStep
    }
  }

  if (owner === 'staff' && status === 'open') {
    const englishTeam = en[`team.${team}`]
    const displayTeam = de[`team.${team}`]
    if (nextStep === englishTeam + ' has the next action') return displayTeam + ' übernimmt den nächsten Schritt.'
    if (nextStep === englishTeam + ' is working on this ticket') return displayTeam + ' bearbeitet das Ticket.'
    if (nextStep === englishTeam + ' is waiting for a follow-up') return displayTeam + ' wartet auf eine Rückmeldung.'
  }
  if (owner === 'guest' && status === 'done_unconfirmed' && nextStep === 'The guest has to confirm that it works') {
    return 'Der Gast bestätigt, ob wieder alles funktioniert.'
  }
  const displayName = contractor ?? 'Der Dienstleister'
  if (owner === 'agent') {
    if (status === 'open' && nextStep === 'Find a contractor and send the job')
      return 'Dienstleister auswählen und Auftrag senden.'
    if (status === 'declined' && nextStep === 'Find another contractor (the last one declined)')
      return 'Nach der Absage einen anderen Dienstleister anfragen.'
    if (status === 'dispatching' && nextStep === 'Sending the job to ' + who)
      return contractor ? 'Der Auftrag geht an ' + contractor + '.' : 'Der Auftrag geht an den Dienstleister.'
    if (status === 'closed' && nextStep === 'Nothing, closed') return 'Das Ticket ist geschlossen.'
  }
  if (owner !== 'contractor' || !nextStep.startsWith(who + ' ')) return nextStep
  const instruction = nextStep.slice(who.length + 1)
  const translated = (german: string) => lang === 'de' ? german : 'The contractor ' + instruction
  if (status === 'accepted' && instruction === 'has to give a time') return translated(displayName + ' gibt einen Termin an.')
  if (status === 'awaiting_follow_up') {
    if (instruction === 'has to come back') return translated(displayName + ' muss noch einmal vor Ort kommen.')
    const part = /^has to come back \(part: (.+)\)$/.exec(instruction)
    if (part) return translated(displayName + ' muss noch einmal vor Ort kommen. Benötigtes Teil: ' + part[1])
  }
  if (status === 'dispatched') {
    const response = /^has to accept the job \(reminders sent: (\d+)(?:, escalation at (\d{2}:\d{2}))?\)$/.exec(instruction)
    if (response)
      return translated(
        `${displayName} muss den Auftrag annehmen. Erinnerungen: ${response[1]}.` +
        (response[2] ? ` Eskalation um ${response[2]} Uhr.` : '')
      )
  }
  if (status === 'scheduled') {
    const visit = /^comes(?: (\d{2}:\d{2}–\d{2}:\d{2}))?( \(window passed, no report yet\))?$/.exec(instruction)
    if (visit)
      return translated(
        displayName +
        ' kommt' +
        (visit[1] ? ' ' + visit[1] + ' Uhr' : '') +
        '.' +
        (visit[2] ? ' Das Zeitfenster ist vorbei, der Bericht steht aus.' : '')
      )
  }
  return nextStep
}
