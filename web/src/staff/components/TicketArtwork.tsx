import { CASE_CATEGORIES, type QuestionCard, type TicketRow } from '@core/contracts'
import { useEffect, useState } from 'react'
import { isTicketArtworkMotif, TICKET_ARTWORK_SHEET, type TicketArtworkMotif as Motif } from '../../../../src/shared/ticket-artwork'
import { TicketSymbol } from './TicketSymbol'

const cells = new Map<string, { row: number; column: number }>()
TICKET_ARTWORK_SHEET.forEach((line, row) => line.forEach((name, column) => cells.set(name, { row, column })))
const categories: ReadonlySet<string> = new Set(CASE_CATEGORIES)

function actionMotif(ticket: TicketRow, question?: QuestionCard): Motif | undefined {
  if (question?.contactCall) return 'conversation'
  if (question?.afterHoursCallOut || question?.kind === 'approval') return 'approval'
  if (question) return 'conversation'
  if (ticket.status === 'scheduled') return 'appointment'
  if (ticket.status === 'dispatched') return 'reply'
  if (ticket.owner === 'guest') return 'conversation'
}

function illustration(name: string, className: string) {
  const cell = cells.get(name)
  return cell && <span className={className} data-motif={name} data-row={cell.row} data-column={cell.column} />
}

type RemoteArt = { kind: 'motif'; motif: Motif } | { kind: 'image'; version: string }

export function TicketArtwork({ ticket, category, question, live }: { ticket: TicketRow; category?: string; question?: QuestionCard; live: boolean }) {
  const base = '/api/staff/ticket-artwork/' + encodeURIComponent(ticket.ticketId)
  const signature = JSON.stringify([base, category, ticket.revision, ticket.lastChange?.at, ticket.title, ticket.status, ticket.owner, ticket.nextStep,
    question?.questionId, question?.text, question?.kind, question?.amount, question?.afterHoursCallOut, question?.contactCall])
  const [resolved, setResolved] = useState<{ signature: string; art: RemoteArt; recovery: boolean }>()
  const [failedImage, setFailedImage] = useState<{ signature: string; url: string }>()
  const recovery = failedImage?.signature === signature
  useEffect(() => {
    if (!live) return
    const controller = new AbortController()
    let timer: number
    let retried = false
    async function resolveArt() {
      try {
        const response = await fetch(base, {
          method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
          headers: { 'x-requested-with': 'backoffice', accept: 'application/json' }, signal: controller.signal,
        })
        const retryAfter = Number(response.headers.get('retry-after'))
        if (!retried && !controller.signal.aborted && retryAfter > 0 && retryAfter <= 120) {
          retried = true
          timer = window.setTimeout(resolveArt, retryAfter * 1000)
          return
        }
        if (!response.ok) return
        const art = await response.json()
        if ((art?.kind === 'motif' && isTicketArtworkMotif(art.motif)) || (art?.kind === 'image' && typeof art.version === 'string' && art.version)) {
          if (!controller.signal.aborted) setResolved({ signature, art, recovery })
        }
      } catch {
        // The card's local artwork remains available while offline or when switching tickets.
      }
    }
    timer = window.setTimeout(resolveArt, 200)
    return () => { window.clearTimeout(timer); controller.abort() }
  }, [base, live, signature, recovery])

  const remote = live && resolved?.signature === signature ? resolved.art : undefined
  const image = remote?.kind === 'image'
    ? base + '/image?version=' + encodeURIComponent(remote.version) + (resolved?.recovery ? '&retry=1' : '')
    : undefined
  const action = actionMotif(ticket, question)
  let subject = category === 'compensation_claim' ? 'payment' : category === 'key_handover' ? 'access' :
    category && categories.has(category) && cells.has(category) ? category : undefined
  if (subject === 'heating' && question?.afterHoursCallOut) {
    subject = 'heating_quote'
  }
  const primary = remote?.kind === 'motif' ? remote.motif : subject ?? action
  if (image && (!recovery || image !== failedImage?.url)) return (
    <div className="tw-context-art" aria-hidden="true">
      <img className="tw-art-generated" key={image} src={image} alt="" onError={() => setFailedImage({ signature, url: image })} />
    </div>
  )
  return (
    <div className="tw-context-art" aria-hidden="true">
      {primary ? illustration(primary, 'tw-art-object') : <TicketSymbol ticket={ticket} demo size="lg" />}
      {action && primary !== action && primary !== 'heating_quote' && illustration(action, 'tw-art-action')}
    </div>
  )
}
