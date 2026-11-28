// A separate, loopback-only demo. All cases and recorded timings below are fictional.
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { asId, isoTime, type StaffId } from '../src/core/contracts/ids'
import type { NewEvent } from '../src/core/contracts/events'
import type { TicketPriority } from '../src/core/contracts/common'
import { createDirectory } from '../src/server/directory'
import { loadPilotReference } from '../src/server/pilot/reference'
import { openPilotStore } from '../src/server/pilot/store'
import { createWorkloadOperations } from '../src/server/pilot/workload-operations'

const root = fileURLToPath(new URL('../', import.meta.url)),
  data = join(root, 'var/workload-demo')
const marker = join(data, 'demo-fixture-v1')
const port = Number(process.env.WORKLOAD_DEMO_PORT || 8802)
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw Error('Invalid demo port')
mkdirSync(data, { recursive: true, mode: 0o700 })
if (!existsSync(marker)) {
  const db = join(data, 'cases.sqlite')
  if (existsSync(db)) throw Error('Reserved demo location already contains an unmarked database')
  const tmp = join(data, 'seed-' + crypto.randomUUID() + '.sqlite')
  const start = Date.now(),
    minute = 60_000
  let at = start
  const store = openPilotStore(tmp, { clock: { now: () => new Date(at) } })
  const { reference: r } = loadPilotReference(),
    directory = createDirectory(r)
  const staffId = asId<StaffId>('demo-operations'),
    staff = { kind: 'staff', staffId } as const
  const tech = r.contractors.find((c) => c.team === 'maintenance')!
  const options = { directory, members: r.contractors.map((c) => ({ id: c.id, team: c.team })) }
  const ops = createWorkloadOperations(store, options)
  const stays = r.buildings
    .map((b) =>
      r.units
        .filter((u) => u.buildingId === b.id && u.attributes['hot_water.scope'] !== 'unit')
        .flatMap((u) => r.reservations.find((s) => s.unitId === u.id && s.status !== 'cancelled') ?? []),
    )
    .sort((a, b) => b.length - a.length)[0]
  if (stays.length < 3) throw Error('The demo requires the bundled three-unit building')
  async function job(index: number, category: 'hot_water' | 'tap', priority: TicketPriority) {
    const r = stays[index],
      unit = directory.getUnit(r.unitId)!,
      scope = { level: 'unit', unitId: unit.id, buildingId: unit.buildingId } as const
    const caseId = await store.openCase({
      unitId: unit.id,
      reservationId: r.id,
      buildingId: unit.buildingId,
      language: 'de',
    })
    const guest = { kind: 'guest', reservationId: r.id } as const,
      ticketId = store.ids.next('ticket'),
      planId = store.ids.next('plan')
    const text =
      category === 'hot_water'
        ? 'Seit heute Morgen kein Warmwasser an allen Wasserhähnen.'
        : 'Der Wasserhahn im Bad tropft immer noch.'
    const label = category === 'hot_water' ? 'Warmwasserversorgung prüfen' : 'Armatur im Bad prüfen'
    const batch: NewEvent[] = [
      {
        actor: guest,
        payload: {
          type: 'guest.message_received',
          caseId,
          messageId: store.ids.next('message'),
          text,
          via: 'chat',
          mediaIds: [],
        },
      },
      {
        actor: staff,
        payload: {
          type: 'case.classified',
          caseId,
          playbookId: category,
          category,
          confidence: 1,
          model: { provider: 'baseline', model: 'demo-fixture' },
        },
      },
      {
        actor: staff,
        payload: {
          type: 'plan.proposed',
          caseId,
          planId,
          version: 1,
          understanding: [],
          steps: [{ id: 'inspect', label, kind: 'dispatch', workRuleId: 'maintenance' }],
          basedOnFacts: [],
          asks: [],
          findingMediaIds: [],
        },
      },
      { actor: guest, payload: { type: 'plan.confirmed', caseId, planId, version: 1, answers: {} } },
      {
        actor: staff,
        payload: {
          type: 'ticket.created',
          ticketId,
          caseIds: [caseId],
          scope,
          team: 'maintenance',
          category,
          priority,
          title: label,
          guestLabel: label,
          needsAccess: category === 'tap',
          dedupeKey: ticketId,
          derivedFrom: { playbookId: 'pilot_guest_plan', playbookVersion: 1, workRuleId: planId },
          brief: {
            problem: [label],
            tried: [],
            equipment: [],
            missingEquipment: [],
            evidence: [],
            access: { mode: 'unknown' },
            likelyParts: [],
          },
        },
      },
    ]
    if (category === 'hot_water')
      batch.push({
        actor: guest,
        payload: {
          type: 'facts.asserted',
          caseId,
          source: 'guest_answer',
          assertions: [
            {
              key: 'hot_water.status',
              value: 'none',
              provenance: 'guest_confirmed',
              at: isoTime(new Date(at)),
            },
            {
              key: 'hot_water.where',
              value: 'everywhere',
              provenance: 'guest_confirmed',
              at: isoTime(new Date(at)),
            },
          ],
        },
      })
    await store.engine.submit(batch)
    return { caseId, ticketId, guest }
  }
  try {
    for (const [i, duration] of [36, 49, 40, 52, 42, 39].entries()) {
      at = start - (7 - i) * 86400_000
      const j = await job(i % 3, i < 4 ? 'tap' : 'hot_water', 'normal')
      at += 12 * minute
      const actor = { kind: 'contractor', contractorId: tech.id } as const
      await store.engine.submit([
        { actor, payload: { type: 'ticket.accepted', ticketId: j.ticketId, contractorId: tech.id } },
      ])
      await ops.apply(staffId, {
        kind: 'assign',
        expectedRevision: 0,
        itemId: j.ticketId,
        team: 'maintenance',
        memberId: tech.id,
        requestId: crypto.randomUUID(),
      })
      at += duration * minute
      await store.engine.submit([
        {
          actor,
          payload: {
            type: 'ticket.work_reported',
            ticketId: j.ticketId,
            contractorId: tech.id,
            outcome: 'done',
            details: { workDone: 'Funktion getestet' },
            sourceMessageId: store.ids.next('message'),
            confidence: 1,
          },
        },
        {
          actor: j.guest,
          payload: { type: 'ticket.closed', ticketId: j.ticketId, reason: 'guest_confirmed' },
        },
        { actor: j.guest, payload: { type: 'case.resolved', caseId: j.caseId, confirmedBy: 'guest' } },
      ])
    }
    at = start - 8 * minute
    const open = await job(0, 'tap', 'normal')
    for (let i = 0; i < 3; i++) {
      at += minute
      await job(i, 'hot_water', 'high')
    }
    at = start
    await ops.syncIncidents()
    await store.engine.submit([{actor:{kind:'contractor',contractorId:tech.id},payload:{type:'ticket.accepted',ticketId:open.ticketId,contractorId:tech.id}}])
    await ops.apply(staffId, {
      kind: 'assign',
      expectedRevision: 0,
      requestId: crypto.randomUUID(),
      itemId: open.ticketId,
      team: 'maintenance',
      memberId: tech.id,
    })
    await ops.apply(staffId, {
      kind: 'meeting',
      requestId: crypto.randomUUID(),
      meetingId: 'demo-shift-handover',
      startedAt: new Date(at - 12 * minute).toISOString(),
      participants: [{ team: 'maintenance', memberId: tech.id }, { team: 'local_ops' }],
      actions: [{ team: 'local_ops', taskKind: 'contact_building_management', caseId: open.caseId }],
      minutes: ['capacity_reviewed'],
    })
  } finally {
    store.close()
  }
  renameSync(tmp, db)
  writeFileSync(marker, 'Fictional local scenario; do not connect external providers.\n', {
    mode: 0o600,
    flag: 'wx',
  })
}
const env = process.env
for (const name of [
  'GEMINI_API_KEY',
  'GRADIUM_API_KEY',
  'PILOT_SHARE_BASE_URL',
  'PILOT_MAIN_EVENT_DB',
  'PILOT_TICKET_URL',
  'PILOT_TICKET_TOKEN',
  'PILOT_TICKET_WEBHOOK_TOKEN',
  'PILOT_MEETING_IMPORT_TOKEN',
  'PILOT_VERIFY_TEST_PHONE',
  'VONAGE_API_KEY',
  'VONAGE_API_SECRET',
  'VONAGE_APPLICATION_ID',
  'VONAGE_PRIVATE_KEY_PATH',
  'ARBIO_PACK_DIR',
])
  delete env[name]
Object.assign(env, {
  PILOT_DATA_DIR: resolve(data),
  PILOT_BIND: '127.0.0.1',
  PILOT_PORT: String(port),
  PILOT_PUBLIC_URL: 'http://127.0.0.1:' + port,
  PILOT_STAFF_PASSCODE: 'arbio-workload-demo',
  PILOT_TEAM_CAPACITY: '{"maintenance":1}',
  PILOT_SIMULATED_JOBS: '1',
  PILOT_SIMULATED_DELAY_SECONDS: '3600',
})
console.log('Fictional local demo · http://127.0.0.1:' + port + '/workload · Login: arbio-workload-demo')
await import('./arbio-pilot')
