import { asId } from '@core/contracts'
import type {
  CaseHistoryImported,
  CaseNote,
  CaseState,
  DeviceEventReceived,
  DeviceState,
  ExternalMessageInterpreted,
  ExternalMessageReceived,
  IsoTime,
  IssueDetected,
  IssueState,
  JobUpdated,
  MessageId,
  ReservationUpserted,
  StayChanged,
  TranscriptEntry,
  WorldState,
} from '@core/contracts'
import {
  addNotes,
  deviceEventTargets,
  externalMessageTargets,
  interpretedMessageTargets,
  issueNote,
  issueTargets,
  jobTargets,
  oneLine,
  reservationTargets,
  stayTargets,
  withNote,
} from './notes'
import { lookup, optional, put } from './util'
import { changeCase } from './world'
import type { Handlers } from './world'

/**
 * The world around the cases: imported history, proactive issues, outside parties, devices, bookings, stays
 * and the job plan. Apart from issues and devices these events change no case status; they leave notes.
 */

// ---------------------------------------------------------------------------------------------------
// Imported history
// ---------------------------------------------------------------------------------------------------

export function historyMessageId(caseId: string, index: number): MessageId {
  return asId<MessageId>(`${caseId}:h${index}`)
}

/** Compared as instants: the channel manager writes local offsets (+01:00, +02:00), other sources may write Z. */
function instant(at: IsoTime): number {
  const ms = Date.parse(at)
  return Number.isFinite(ms) ? ms : Number.POSITIVE_INFINITY
}

/** Oldest first; entries at the same instant keep their order (Array.prototype.sort is stable). */
function oldestFirst<E extends { at: IsoTime }>(entries: readonly E[]): E[] {
  return [...entries].sort((a, b) => instant(a.at) - instant(b.at) || 0)
}

type HistoryEntry = Omit<TranscriptEntry, 'id'>

function historyEntry(message: CaseHistoryImported['messages'][number]): HistoryEntry {
  return {
    from: message.from,
    text: message.text,
    at: message.at,
    ...optional('sentBy', message.sentBy),
    historical: true,
    mediaIds: [],
  }
}

/** Identity of a historical message, numbered per occurrence so that two equal messages stay two. */
function occurrenceKeys(entries: readonly HistoryEntry[]): string[] {
  const seen = new Map<string, number>()
  return entries.map((entry) => {
    const base = JSON.stringify([entry.at, entry.from, entry.sentBy ?? null, entry.text])
    const count = seen.get(base) ?? 0
    seen.set(base, count + 1)
    return `${base}#${count}`
  })
}

/**
 * The history happened before everything the system recorded, so it goes in front of the live transcript.
 * A later import adds only the messages the earlier ones did not hold; the whole history is then ordered again
 * and numbered by position, so ids stay "<caseId>:h<index>" oldest first. The same import twice adds nothing.
 */
function withHistory(c: CaseState, p: CaseHistoryImported): CaseState {
  const earlier = c.transcript.filter((entry) => entry.historical === true)
  const live = c.transcript.filter((entry) => entry.historical !== true)
  const known = new Set(occurrenceKeys(earlier))
  const incoming = oldestFirst(p.messages.map(historyEntry))
  const keys = occurrenceKeys(incoming)
  const added = incoming.filter((_entry, index) => !known.has(keys[index] ?? ''))
  if (added.length === 0) return c
  const ordered: HistoryEntry[] = oldestFirst([...earlier, ...added])
  const numbered = ordered.map((entry, index): TranscriptEntry => ({ ...entry, id: historyMessageId(c.id, index) }))
  return { ...c, transcript: [...numbered, ...live] }
}

// ---------------------------------------------------------------------------------------------------
// Proactive issues
// ---------------------------------------------------------------------------------------------------

function newIssue(world: WorldState, p: IssueDetected, at: IsoTime): IssueState {
  return {
    issueKey: p.issueKey,
    kind: p.kind,
    category: p.category,
    ...optional('unitId', p.unitId),
    ...optional('buildingId', p.buildingId),
    reservationIds: [...p.reservationIds],
    priority: p.priority,
    summary: p.summary,
    evidence: [...p.evidence],
    ...optional('actBy', p.actBy),
    status: 'open',
    caseIds: issueTargets(world, p.issueKey),
    detectedAt: at,
  }
}

// ---------------------------------------------------------------------------------------------------
// Outside messages
// ---------------------------------------------------------------------------------------------------

function externalNote(p: ExternalMessageReceived, at: IsoTime): CaseNote {
  const content = p.subject === undefined ? p.text : `${p.subject}: ${p.text}`
  return {
    at,
    kind: 'external',
    text: oneLine(`${p.channel}: ${content}`),
    partyName: p.party.name,
    partyRole: p.party.role,
    refId: p.messageId,
  }
}

function interpretationText(p: ExternalMessageInterpreted): string {
  const decision = p.requiresDecision ? ', decision needed' : ''
  const options = p.options.length > 0 ? `, ${p.options.length} option(s)` : ''
  return oneLine(`Read as ${p.intent}${decision}${options}: ${p.summary}`)
}

/** Placed next to the note of its message on every case that carries it, with the same party. */
function onInterpreted(world: WorldState, p: ExternalMessageInterpreted, at: IsoTime): WorldState {
  return interpretedMessageTargets(world, p.messageId).reduce(
    (next, caseId) =>
      changeCase(next, caseId, (c) => {
        const original = c.notes.find((note) => note.kind === 'external' && note.refId === p.messageId)
        const note: CaseNote = {
          at,
          kind: 'external',
          text: interpretationText(p),
          ...optional('partyName', original?.partyName),
          ...optional('partyRole', original?.partyRole),
          refId: p.messageId,
        }
        return withNote(c, note)
      }),
    world,
  )
}

// ---------------------------------------------------------------------------------------------------
// Devices, bookings, stays, jobs
// ---------------------------------------------------------------------------------------------------

function withDevice(world: WorldState, p: DeviceEventReceived, at: IsoTime): WorldState {
  const known = lookup(world.devices, p.deviceId)
  const batteryLevel = p.batteryLevel ?? known?.batteryLevel
  const device: DeviceState = { deviceId: p.deviceId, lastKind: p.kind, ...optional('batteryLevel', batteryLevel), lastEventAt: at }
  return { ...world, devices: put(world.devices, p.deviceId, device) }
}

function deviceNote(p: DeviceEventReceived, at: IsoTime): CaseNote {
  const battery = p.batteryLevel === undefined ? '' : ` (battery ${p.batteryLevel}%)`
  const detail = p.text.trim() === '' ? '' : `: ${p.text}`
  return { at, kind: 'device', text: oneLine(`Lock ${p.deviceId} ${p.kind}${battery}${detail}`), refId: p.deviceId }
}

function reservationNote(p: ReservationUpserted, at: IsoTime): CaseNote {
  const r = p.reservation
  return {
    at,
    kind: 'stay',
    text: oneLine(`Booking ${r.id} (${r.channel}) ${r.status}: ${r.checkIn} to ${r.checkOut}, ${r.guestCount} guest(s)`),
    refId: r.id,
  }
}

function stayNote(p: StayChanged, at: IsoTime): CaseNote {
  const checkIn = p.checkIn === undefined ? '' : `, check-in ${p.checkIn}`
  const checkOut = p.checkOut === undefined ? '' : `, check-out ${p.checkOut}`
  return { at, kind: 'stay', text: oneLine(`Stay ${p.change}${checkIn}${checkOut}`), refId: p.reservationId }
}

function jobNote(p: JobUpdated, at: IsoTime): CaseNote {
  const job = p.job
  const scheduled = job.scheduledAt === undefined ? '' : ` (scheduled ${job.scheduledAt})`
  const reason = p.reason === undefined ? '' : `: ${p.reason}`
  return {
    at,
    kind: 'job',
    text: oneLine(`${job.department} job "${job.name}" ${p.change}${scheduled}${reason}`),
    partyName: p.by,
    refId: job.id,
  }
}

// ---------------------------------------------------------------------------------------------------

export const worldHandlers = {
  'case.history_imported': (world, p) => changeCase(world, p.caseId, (c) => withHistory(c, p)),

  // Detected once per key: the proactive layer may notice the same issue again on its next pass.
  'issue.detected': (world, p, at) => {
    if (lookup(world.issues, p.issueKey) !== undefined) return world
    const issue = newIssue(world, p, at)
    const registered = { ...world, issues: put(world.issues, issue.issueKey, issue) }
    return addNotes(registered, issue.caseIds, issueNote(issue, at))
  },

  'issue.resolved': (world, p, at) => {
    const issue = lookup(world.issues, p.issueKey)
    if (issue === undefined || issue.status === 'resolved') return world
    return { ...world, issues: put(world.issues, issue.issueKey, { ...issue, status: 'resolved', resolvedAt: at }) }
  },

  'external.message_received': (world, p, at) => addNotes(world, externalMessageTargets(world, p), externalNote(p, at)),

  'external.message_interpreted': onInterpreted,

  'device.event_received': (world, p, at) => addNotes(withDevice(world, p, at), deviceEventTargets(world, p), deviceNote(p, at)),

  // Bookings live in the directory (LiveDirectory.applyEvent); the state only tells the affected cases.
  'reservation.upserted': (world, p, at) => addNotes(world, reservationTargets(world, p), reservationNote(p, at)),

  'stay.changed': (world, p, at) => addNotes(world, stayTargets(world, p), stayNote(p, at)),

  'job.updated': (world, p, at) => addNotes(world, jobTargets(world, p), jobNote(p, at)),
} satisfies Partial<Handlers>
