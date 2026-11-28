import { WIFI_CHECK } from '../../core/wifi'
import { createHash } from 'node:crypto'
import { isResourceId } from '../../../data/arbio/schema'
import type { EventEnvelope, TicketCreated } from '../../core/contracts/events'
import type { ExternalTicket } from '../../core/contracts/ports'
import type { TicketState } from '../../core/contracts/state'

/** The official pack uses these opaque resource IDs. Nonstandard IDs can include addresses or names. */
function locationRef(value: string, kind: 'unit' | 'building') {
  return isResourceId(kind === 'unit' ? 'unt' : 'bld', value) ? value : kind + '-' + createHash('sha256').update(JSON.stringify([kind, value])).digest('hex').slice(0, 32)
}
export function routing(scope: TicketState['scope']) {
  return { scopeLabel: scope.level, buildingId: locationRef(scope.buildingId, 'building'),
    ...('unitId' in scope ? { unitId: locationRef(scope.unitId, 'unit') } : {}) }
}

const issue = [
  ['heating', /\bheiz(?:ung(?:en)?|körper\w*)\b|\b(?:heating|radiators?)\b/i],
  ['hot_water', /hot.?water|warmwasser|cold shower|kalte dusche|wasser.{0,16}(?:kalt|nicht warm)/i],
  ['tap', /\b(?:faucet|tap|dripping)\b|wasserhahn|armatur|tropft/i],
  ['wifi', /\bwi[ -]?fi\b|\bwlan\b|router|internet/i],
  ['cleanliness', /\bdirty\b|stain|filthy|schmutz|dreck|fleck|reinig/i],
] as const
type Issue = (typeof issue)[number][0]
const issueTopics = (s: string) => issue.filter(([, p]) => p.test(s)).map(([k]) => k)
const tapParts = /\b(?:tap|faucet|spout)\b|wasserhahn|auslauf|armatur|\bhahn\b/i
const drips = /\bdrip(?:s|ping)?\b|tropf(?:t|en)/i
const noDrips = /(?:not|stopped|kein\w*|nicht|aufgehört).{0,12}(?:drip|tropf)|(?:drip\w*|tropf\w*).{0,12}(?:stopped|nicht mehr|aufgehört)/i
const rooms = [['bathroom', /bathroom|washroom|badezimmer|\b(?:im|das|mein) bad\b/i], ['kitchen', /kitchen|küche/i]] as const
const workLocations = [...rooms,
  ['bedroom', /bedroom|schlafzimmer/i], ['living_room', /living room|wohnzimmer/i],
  ['hallway', /hallway|corridor|hausflur|\bflur\b/i], ['balcony', /balcon(?:y|ies)|balkon/i],
] as const
const linens = /sheets?|bed linen|bedding|linen|bettwäsche|bettlaken/i
const noLinenIssue = /(?:clean|sauber|unstained).{0,15}(?:linen|sheets?|bettwäsche)|(?:linen|sheets?|bettwäsche).{0,15}(?:clean|sauber|unstained)/i

type JobContext = Pick<TicketCreated, 'caseIds' | 'team' | 'category' | 'brief'>

export function pilotIssueContext(ticket: JobContext, prior: EventEnvelope[]) {
  const guestTurns = prior.flatMap(({ actor, payload: p }) => p.type === 'guest.message_received' && actor.kind === 'guest' &&
    ticket.caseIds.includes(p.caseId) ? [p.text] : [])
  const approvedBrief = ticket.brief.problem[0] ?? ''
  const source = [...guestTurns, ...ticket.brief.problem]
  const authorized = ticket.team === 'cleaning' ? (['cleanliness'] as Issue[]) :
    (['hot_water','heating','tap','wifi'] as Issue[])
  const explicit = issueTopics(approvedBrief).filter(k => authorized.includes(k))
  const observed = [...new Set(source.flatMap(issueTopics).filter(k => authorized.includes(k)))]
  const kind = authorized.find(k => k === ticket.category) ??
    (explicit.length === 1 ? explicit[0] : observed.length === 1 ? observed[0] : undefined)
  const namedRooms = kind === 'tap' ? rooms.filter(([, p]) => source.some(s => tapParts.test(s) && p.test(s))) : []
  const room = namedRooms.length === 1 ? namedRooms[0][0] : undefined
  const locations = workLocations.filter(([, pattern]) => source.some(text => pattern.test(text))).map(([name]) => name)
  const item = kind === 'cleanliness' && source.some(text => linens.test(text)) ? ['bed_linen'] : []
  const subject = [...item, ...locations].join('+') || undefined
  return { kind, room, subject, guestTurns, source }
}

/** Fix the external content to evidence available when this approved job was created, so even a lost
 * first receipt retries an identical command. All text below comes from fixed local vocabulary. */
export function buildPilotJobCard(ticket: TicketCreated, prior: EventEnvelope[], repairInstructions: readonly string[] = []): ExternalTicket {
  const location = routing(ticket.scope)
  if (ticket.derivedFrom.workRuleId === WIFI_CHECK && ticket.team === 'central_ops' && !ticket.needsAccess)
    return { ...location, title:'Remote Wi-Fi diagnosis', description:ticket.brief.problem.join('\n'), team:ticket.team, priority:ticket.priority,status:'open' }
  const titles: Record<Issue,string> = { heating: 'Inspect apartment heating', tap: 'Inspect reported water fixture', hot_water: 'Inspect hot water supply',
    wifi: 'Inspect wireless connection', cleanliness: 'Arrange cleaning' }
  const { kind, room: namedRoom, guestTurns, source } = pilotIssueContext(ticket, prior)
  let title = kind ? titles[kind] : ticket.team === 'maintenance' ? 'Coordinate maintenance' :
    ticket.team === 'cleaning' ? 'Coordinate cleaning' : 'Coordinate on-site support'
  const notes: string[] = []
  if (kind === 'tap') {
    const room = namedRoom ? namedRoom + ' ' : ''
    const reports = source.filter(s => drips.test(s))
    if (reports.length && !reports.some(s => noDrips.test(s))) {
      title = 'Inspect dripping ' + room + 'tap'
      notes.push('Reported symptom: dripping ' + room + 'tap.')
    } else if (room) {
      title = 'Inspect ' + room + 'fixture'
      notes.push('Exact fault unconfirmed.')
    }
    const closedButStillDrips = guestTurns.some(s =>
      /(?:I|we)(?: already| fully)? (?:closed|shut|turned off)|ich habe.{0,30}(?:zugedreht|geschlossen)|hahn.{0,15}(?:ist |war )?(?:ganz |vollständig )?(?:zugedreht|geschlossen)/i.test(s) &&
      /still (?:drip|leak)|weiter.{0,8}tropf|tropf\w* (?:immer noch|weiter)/i.test(s) && !noDrips.test(s))
    const attempted = ticket.brief.tried.some(s => s.outcome === 'did_not_work' &&
      /close_fully|tap_close_once|close the tap|wasserhahn.{0,20}schließen/i.test(s.step))
    if (closedButStillDrips || attempted) notes.push('Closing the tap has already been tried without resolving the problem.')
  }
  if (kind === 'cleanliness' && source.some(s => linens.test(s) && /dirty|stain|filthy|dreck|schmutz|fleck/i.test(s) && !noLinenIssue.test(s))) {
    title = 'Arrange cleaning for reported soiled bed linen'
    notes.push('Reported item: bed linen. Verify condition on site.')
  }
  if (kind === 'wifi') {
    if (guestTurns.some(s => /all (?:my |the )?devices|both devices|auf (?:allen|beiden) geräten/i.test(s))) notes.push('Guest reports multiple affected devices.')
    if (ticket.brief.tried.some(s => s.outcome === 'did_not_work' && s.step === 'wifi_reconnect')) notes.push('Reconnecting the guest device was tried without success.')
  }
  if (kind === 'hot_water' && guestTurns.some(s => /all (?:the )?(?:taps|faucets)|an allen (?:hähnen|wasserhähnen)|überall.{0,10}kalt/i.test(s))) {
    notes.push('Guest reports cold water at multiple fixtures.')
  }
  notes.push(...repairInstructions)
  notes.push('Confirm arrangements separately. No entry, charges or purchases have been authorized by this ticket.')
  return { title, description: notes.join(' '), team: ticket.team, priority: ticket.priority, status: 'open', ...location,
    ...(ticket.dueBy && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(ticket.dueBy) ? { dueBy: ticket.dueBy } : {}) }
}
