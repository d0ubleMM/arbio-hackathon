/**
 * Loads data/arbio-pack/data/situations.json into a timeline.
 * The pack is untrusted data: it is validated, only used as text, and never used in paths or commands.
 */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import type { SimEventKind, Situation, Timeline, TimelineEvent } from './types.ts'

export const SNAPSHOT = '2026-11-28T10:00:00+01:00'

export const DEFAULT_PACK = fileURLToPath(new URL('../../data/arbio-pack/data/situations.json', import.meta.url))

const KINDS = [
  'guest_message',
  'phone_call',
  'email',
  'technician_note',
  'device_event',
  'arrival',
  'cleaning',
  'checkout',
  'partner_update',
  'new_booking',
  'automation',
  'outside_world',
  'review',
] as const satisfies readonly SimEventKind[]

const iso = z.string().refine((s) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?([+-]\d{2}:\d{2}|Z)$/.test(s) && !Number.isNaN(Date.parse(s)), 'not an ISO instant with offset')

const packSchema = z
  .array(
    z.object({
      id: z.string().regex(/^S\d{2}$/),
      title: z.string().max(200),
      whatIsGoingOn: z.string().max(4000),
      refs: z.object({ unitResourceIds: z.array(z.string().max(64)).default([]), reservationResourceIds: z.array(z.string().max(64)).default([]) }).loose(),
      whatCanStillHappen: z.array(
        z.object({
          at: iso,
          kind: z.enum(KINDS),
          by: z.string().max(120),
          text: z.string().min(1).max(2000),
          refs: z
            .object({
              reservationResourceId: z.string().max(64).optional(),
              unitResourceId: z.string().max(64).optional(),
              smartLockResourceId: z.string().max(64).optional(),
              attachments: z.array(z.string().max(300)).optional(),
            })
            .default({}),
        }),
      ),
    }),
  )
  .max(100)

/**
 * "If someone calls Haustechnik Kowalczyk: they can come ..." -> condition "someone calls Haustechnik Kowalczyk",
 * text "they can come ...". The first colon after "If" ends the clause.
 */
export function splitCondition(text: string): { condition: string | null; text: string } {
  const m = /^\s*If\s+([^:]+?)\s*:\s*([\s\S]+)$/.exec(text)
  if (!m) return { condition: null, text: text.trim() }
  return { condition: m[1]!.trim(), text: m[2]!.trim() }
}

export function buildTimeline(raw: unknown): Timeline {
  const pack = packSchema.parse(raw)
  const situations: Situation[] = pack.map((s) => {
    const events: TimelineEvent[] = s.whatCanStillHappen.map((e, index) => {
      const { condition, text } = splitCondition(e.text)
      const refs: TimelineEvent['refs'] = {}
      if (e.refs.reservationResourceId) refs.reservationResourceId = e.refs.reservationResourceId
      if (e.refs.unitResourceId) refs.unitResourceId = e.refs.unitResourceId
      if (e.refs.smartLockResourceId) refs.smartLockResourceId = e.refs.smartLockResourceId
      if (e.refs.attachments?.length) refs.attachments = [...e.refs.attachments]
      return {
        id: `${s.id}#${index}`,
        situationId: s.id,
        at: e.at,
        kind: e.kind,
        by: e.by,
        text,
        refs,
        index,
        situationTitle: s.title,
        condition,
        original: e.text,
      }
    })
    return {
      id: s.id,
      title: s.title,
      whatIsGoingOn: s.whatIsGoingOn,
      unitResourceIds: s.refs.unitResourceIds,
      reservationResourceIds: s.refs.reservationResourceIds,
      events,
    }
  })
  const events = situations
    .flatMap((s) => s.events)
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.situationId.localeCompare(b.situationId) || a.index - b.index)
  return { snapshot: SNAPSHOT, situations, events, clusters: clusters(situations) }
}

/** Situations that belong together: the heating cluster from the team, plus situations sharing a unit. */
function clusters(situations: Situation[]): Timeline['clusters'] {
  const out: Timeline['clusters'] = [{ id: 'heating', label: 'Lindenhof heating (S01, S02, S04, S12)', situationIds: ['S01', 'S02', 'S04', 'S12'].filter((id) => situations.some((s) => s.id === id)) }]
  const byUnit = new Map<string, string[]>()
  for (const s of situations) for (const u of s.unitResourceIds) byUnit.set(u, [...(byUnit.get(u) ?? []), s.id])
  for (const [unit, ids] of byUnit) {
    if (ids.length < 2) continue
    const key = ids.join('+')
    if (out.some((c) => c.situationIds.join('+') === key)) continue
    out.push({ id: `unit-${unit}`, label: `Same apartment (${ids.join(', ')})`, situationIds: ids })
  }
  return out
}

export async function loadTimeline(file = DEFAULT_PACK): Promise<Timeline> {
  return buildTimeline(JSON.parse(await readFile(file, 'utf8')))
}
