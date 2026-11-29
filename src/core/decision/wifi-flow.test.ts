import { describe, expect, it } from 'vitest'
import { asId, isoTime } from '@core/contracts'
import type { CaseId, EventPayload, MessageId, PlanId, TicketId } from '@core/contracts'
import { knowledgeApi } from '@core/knowledge'
import { reconcilerApi } from '@core/reconciler'
import { visibilityApi } from '@core/visibility'
import { createEngine } from '@server/engine'
import { ticketCreated } from '@core/state/fixtures'
import { createHarness, S06 } from '@server/engine/io/test-support'
import { failedWifiCheck, WIFI_CHECK } from '../wifi'
import { decisionApi } from './index'
import { asksForOwnStep, wifiReply } from './wifi-reply'

/**
 * The Wi-Fi flow of the main product on the real engine with the offline models (no model classifies or
 * decides anything here, so every outcome below comes from the step result and the menu): everyday wording
 * leads to the remote check or the resolution, never to a technician plan beside the running check.
 */

async function startWifiCase(language: 'de' | 'en', configure?: (h: ReturnType<typeof createHarness>) => void) {
  const h = createHarness()
  Object.assign(h.deps.core, { decision: decisionApi, reconciler: reconcilerApi, visibility: visibilityApi, knowledge: knowledgeApi })
  h.deps.extensions.wifiPublicReports = null
  configure?.(h)
  const engine = createEngine(h.deps)
  await engine.start()
  const reservationId = S06.hoffmann
  const id: CaseId = await engine.openCase({ reservationId, language, channel: 'web' })
  const guest = { kind: 'guest', reservationId } as const
  const submit = (payload: EventPayload) => engine.submit([{ actor: guest, payload }])
  const say = (text: string) => submit({ type: 'guest.message_received', messageId: h.deps.ids.next('message'), caseId: id, text, mediaIds: [], via: 'chat' })
  const c = () => {
    const found = engine.world().cases[id]
    if (found === undefined) throw new Error('no case')
    return found
  }
  const jobs = () => Object.values(engine.world().tickets).filter(ticket => ticket.caseIds.includes(id) && ticket.derivedFrom.workRuleId === WIFI_CHECK)
  const otherTickets = () => Object.values(engine.world().tickets).filter(ticket => ticket.caseIds.includes(id) && ticket.derivedFrom.workRuleId !== WIFI_CHECK)
  const lastAgent = () => c().transcript.findLast(turn => turn.from === 'agent')
  return { engine, id, say, submit, c, jobs, otherTickets, lastAgent }
}

async function wifiCase(language: 'de' | 'en' = 'de', configure?: Parameters<typeof startWifiCase>[1]) {
  const test = await startWifiCase(language, configure)
  await test.say(language === 'de' ? 'Das WLAN funktioniert nicht.' : 'The Wi-Fi is not working.')
  expect(test.c().selfHelp).toMatchObject([{ stepId: 'reconnect_device' }])
  return test
}

describe('the whole guest message determines whether the Wi-Fi case can close', () => {
  const recovered = 'Das Internet läuft inzwischen wieder prima. Danke fürs Kümmern, mehr brauchen wir nicht!'
  const ongoing = 'Danke, aber das Internet geht immer noch nicht.'
  const mixed = 'Das Internet funktioniert wieder, aber jetzt läuft Wasser aus dem Geschirrspüler.'

  it.each([
    { message: recovered, restored: true, recoveryOnly: true },
    { message: ongoing, restored: false, recoveryOnly: false },
    { message: mixed, restored: true, recoveryOnly: false },
  ])('handles a fresh or already open case for "$message"', async ({ message, restored, recoveryOnly }) => {
    for (const existing of [false, true]) {
      const { engine, say, c } = await startWifiCase('de', h => {
        const model = h.deps.models.perception
        h.deps.models.perception = {
          ...model,
          classify: async () => ({ playbookId: 'wifi', confidence: 1, suspectedInjection: false }),
          extractFacts: async input => {
            const base = await model.extractFacts(input)
            if (input.text !== message) return base
            return {
              ...base,
              facts: [
                { key: 'wifi.restored', value: restored, confidence: 1 },
                { key: 'wifi.recovery_only', value: recoveryOnly, confidence: 1 },
              ],
            }
          },
        }
      })
      try {
        if (existing) await say('Das WLAN funktioniert nicht.')
        await say(message)
        expect(c().status === 'resolved').toBe(recoveryOnly)
        if (recoveryOnly) {
          expect(c().resolution.confirmedBy).toBe('guest')
          expect(c().transcript.filter(turn => turn.from === 'agent' && turn.kind === 'closing')).toHaveLength(1)
          expect(c().ticketIds).toEqual([])
          if (!existing) expect(c().selfHelp).toEqual([])
        } else {
          expect(c().resolution.reportedWorked).not.toBe(true)
        }
      } finally { await engine.stop() }
    }
  })
})

describe('everyday wording after the first Wi-Fi step', () => {
  it.each(['Klappt leider nicht', 'Nö, tut sich nichts', 'bringt nix', 'Geht immer noch nicht', 'Hat leider nichts gebracht'])(
    '"%s": the step is recorded as failed and the remote check opens, no technician plan',
    async answer => {
      const { engine, say, c, jobs, otherTickets, lastAgent } = await wifiCase()
      try {
        await say(answer)
        expect(c().selfHelp).toMatchObject([{ stepId: 'reconnect_device', worked: false }])
        expect(jobs()).toHaveLength(1)
        expect(jobs()[0]).toMatchObject({ team: 'central_ops', needsAccess: false })
        expect(c().plan).toBeUndefined()
        expect(otherTickets()).toEqual([])
        // wlan-4 / DU: the note about the remote check uses du and does not say "Ticket".
        expect(lastAgent()?.text).toBe('Ich habe eine Fernprüfung gestartet. Wir prüfen die Verbindung und frühere Störungsmeldungen. Du musst dafür nichts weiter tun.')
      } finally {
        await engine.stop()
      }
    },
  )

  it.each([
    ['de', 'Jetzt geht es wieder, danke dir!'],
    ['de', 'Super, läuft wieder!'],
    ['de', 'Funktioniert wieder, vielen Dank'],
    ['en', 'Works again, thanks!'],
  ] as const)('%s "%s": the case is resolved, nobody is sent', async (language, answer) => {
    const { engine, say, c, jobs, otherTickets } = await wifiCase(language)
    try {
      await say(answer)
      expect(c().selfHelp).toMatchObject([{ stepId: 'reconnect_device', worked: true }])
      expect(c().facts['wifi.restored']?.value).toBe(true)
      expect(c().status).toBe('resolved')
      expect(c().plan).toBeUndefined()
      expect([...jobs(), ...otherTickets()]).toEqual([])
    } finally {
      await engine.stop()
    }
  })

  // A leading "no" answers the question that was asked; what follows says how the Wi-Fi is.
  it.each([
    ['de', 'Ne, jetzt geht es wieder'],
    ['de', 'Nein, jetzt läuft es wieder, danke'],
    ['de', 'Nein, WLAN ist wieder da'],
    ['de', 'Nein, jetzt klappt es wieder, vielen Dank für die schnelle Hilfe!'],
    ['en', 'No, it works again'],
    ['en', "No, it's back up and running"],
    ['en', 'No problem, it works again now'],
  ] as const)('%s "%s": read as restored, never as a failed step', async (language, answer) => {
    const { engine, say, c, jobs, otherTickets, lastAgent } = await wifiCase(language)
    try {
      await say(answer)
      expect(c().selfHelp).toMatchObject([{ stepId: 'reconnect_device', worked: true }])
      expect(c().facts['wifi.restored']?.value).toBe(true)
      expect(c().status).toBe('resolved')
      expect([...jobs(), ...otherTickets()]).toEqual([])
      expect(lastAgent()?.text ?? '').not.toMatch(/Fernprüfung|remote check/)
    } finally {
      await engine.stop()
    }
  })

  it.each(['Nein, geht immer noch nicht', 'Nö', 'Nein, leider nicht', 'Ne, es geht wieder nicht'])('"%s" stays a failed step', async answer => {
    const { engine, say, c, jobs } = await wifiCase()
    try {
      await say(answer)
      expect(c().selfHelp).toMatchObject([{ stepId: 'reconnect_device', worked: false }])
      expect(jobs()).toHaveLength(1)
    } finally {
      await engine.stop()
    }
  })

  it('the "it worked" button resolves the case: the step asserts the fact it resolves, no technician plan follows', async () => {
    const { engine, id, submit, c, jobs, otherTickets } = await wifiCase()
    try {
      await submit({ type: 'self_help.result', caseId: id, stepId: 'reconnect_device', worked: true, via: 'guest_report' })
      expect(c().facts['wifi.restored']).toMatchObject({ value: true, provenance: 'guest_confirmed' })
      expect(c().status).toBe('resolved')
      expect(c().plan).toBeUndefined()
      expect([...jobs(), ...otherTickets()]).toEqual([])
    } finally {
      await engine.stop()
    }
  })
})

describe('while the remote Wi-Fi check is open', () => {
  it('"Gibt es was Neues?" and "Wann kommt jemand?" get the status of the check, not a technician plan', async () => {
    const { engine, say, c, jobs, otherTickets, lastAgent } = await wifiCase()
    try {
      await say('Geht immer noch nicht')
      expect(jobs()).toHaveLength(1)
      for (const question of ['Gibt es was Neues?', 'Wann kommt jemand?']) {
        await say(question)
        expect(lastAgent()).toMatchObject({ kind: 'status' })
        expect(lastAgent()?.text).toContain('Wir prüfen die Internetverbindung')
        expect(lastAgent()?.text).not.toContain('Plan')
        expect(c().plan).toBeUndefined()
        expect(otherTickets()).toEqual([])
      }
      // wlan-6: the step has its result, so the guest page no longer asks "Hat es geklappt?".
      expect(c().selfHelp.at(-1)?.worked).toBe(false)
      expect(jobs()).toHaveLength(1)
    } finally {
      await engine.stop()
    }
  })

  it('a working connection closes the remote check but leaves the guest’s independent desk job open', async () => {
    const relapse = 'Jetzt ist das WLAN wieder weg, das Internet funktioniert nicht.'
    const { engine, id, say, c, jobs } = await wifiCase('de', h => {
      const model = h.deps.models.perception
      h.deps.models.perception = { ...model, extractFacts: async input => {
        const result = await model.extractFacts(input)
        return input.text === relapse ? { ...result, facts: [{ key: 'wifi.restored', value: false, confidence: 1 }] } : result
      } }
    })
    try {
      await say('Nein')
      const event = engine.eventsOfCase(id).find(event => event.payload.type === 'ticket.created')
      if (event?.payload.type !== 'ticket.created') throw new Error('no remote check')
      const ticketId = asId<TicketId>('desk_towel')
      await engine.submit([{ actor: event.actor, payload: {
        ...event.payload, ticketId, title: 'Deliver towels', category: 'staff_service_desk',
        dedupeKey: 'desk/cleaning/towels', team: 'cleaning',
        derivedFrom: { playbookId: 'staff_service_desk', playbookVersion: 1, workRuleId: 'towels' },
      } }])
      await say('Jetzt geht es wieder, danke dir!')
      expect(c().facts['wifi.restored']?.value).toBe(true)
      expect(jobs()[0]?.status).toBe('closed')
      expect(engine.world().tickets[ticketId]?.status).not.toBe('closed')
      expect(c().status).not.toBe('resolved')
      await say(relapse)
      expect(c().facts['wifi.restored']?.value).toBe(false)
      expect(c().selfHelp).toMatchObject([{ stepId: 'reconnect_device' }])
      expect(c().selfHelp[0]?.worked).toBeUndefined()
      expect(engine.world().tickets[ticketId]?.status).not.toBe('closed')
      expect(c().status).not.toBe('resolved')
    } finally { await engine.stop() }
  })

  it.each(['other plan', 'requested refund', 'unsolicited refund'])('preserves the applicable guest decision for %s', async scenario => {
    const { engine, id, say, c } = await wifiCase()
    const actor = { kind: 'agent', component: 'decision' } as const
    try {
      await say('Nein')
      if (scenario === 'other plan') {
        await engine.submit([{ actor, payload: {
          type: 'plan.proposed', caseId: id, planId: asId<PlanId>('towel_plan'), version: 1,
          steps: [{ id: 'towels', kind: 'dispatch', workRuleId: 'towels', label: 'Frische Handtücher bringen' }],
          understanding: [], asks: [], basedOnFacts: [], findingMediaIds: [],
        } }])
        expect(c().plan?.status).toBe('proposed')
      } else {
        if (scenario === 'requested refund') await say('Ich möchte eine Erstattung für den Internetausfall.')
        const amount = { amountMinor: 1000, currency: 'EUR' } as const
        const ruleId = 'comp_wifi_outage'
        await engine.submit([
          { actor, payload: {
            type: 'compensation.proposed', caseId: id, ruleId, kind: 'refund', requested: amount,
            policy: { outcome: 'allow', ruleIds: [], reasons: [] },
          } },
          { actor, payload: { type: 'compensation.offered', caseId: id, ruleId, amount } },
        ])
        expect(c().compensation.some(item => item.status === 'offered')).toBe(true)
      }
      await say('Jetzt geht es wieder, danke dir!')
      expect(c().facts['wifi.restored']?.value).toBe(true)
      expect(c().status === 'resolved').toBe(scenario === 'unsolicited refund')
    } finally { await engine.stop() }
  })

  it('the router restart stays reachable: asked for, the guest gets the instruction, and "bringt nix" records its result', async () => {
    const { engine, say, c, jobs, lastAgent } = await wifiCase()
    try {
      await say('Nein')
      expect(jobs()).toHaveLength(1)
      await say('Soll ich den Router neu starten?')
      expect(lastAgent()).toMatchObject({ kind: 'instruction', relatesTo: { stepId: 'restart_router' } })
      expect(lastAgent()?.text).toContain('Netzstecker')
      expect(c().plan).toBeUndefined()
      await say('bringt nix')
      expect(c().selfHelp).toMatchObject([{ stepId: 'reconnect_device', worked: false }, { stepId: 'restart_router', worked: false }])
      expect(c().plan).toBeUndefined()
      expect(jobs()).toHaveLength(1)
    } finally {
      await engine.stop()
    }
  })

  it('"Jetzt geht es wieder, danke dir!" closes the check and the case', async () => {
    const { engine, say, c, jobs } = await wifiCase()
    try {
      await say('Klappt leider nicht')
      expect(jobs()[0]?.status).not.toBe('closed')
      await say('Jetzt geht es wieder, danke dir!')
      expect(c().status).toBe('resolved')
      expect(jobs()[0]?.status).toBe('closed')
      expect(c().plan).toBeUndefined()
    } finally {
      await engine.stop()
    }
  })
})

describe('a sentence about something else after a Wi-Fi instruction', () => {
  it.each(['Die Heizung geht nicht', 'Heizung geht nicht', 'heizung geht nicht', 'Warmwasser geht nicht', 'Fernseher geht auch nicht'])(
    '"%s": the Wi-Fi step keeps no result and no remote check opens',
    async sentence => {
      const { engine, id, say, c, jobs } = await wifiCase()
      try {
        await say(sentence)
        expect(c().selfHelp.find(attempt => attempt.stepId === 'reconnect_device')?.worked).toBeUndefined()
        expect(failedWifiCheck(c())).toBe(false)
        expect(jobs()).toEqual([])
        expect(engine.eventsOfCase(id).filter(event => event.payload.type === 'self_help.result')).toEqual([])
        expect(c().transcript.filter(turn => turn.from === 'agent').map(turn => turn.text).join(' ')).not.toContain('Fernprüfung')
      } finally {
        await engine.stop()
      }
    },
  )

  it('a remote check that opens for another reason does not put a failed step into the guest\'s mouth', async () => {
    const { engine, id, say, c, jobs } = await wifiCase()
    try {
      await say('Die Heizung geht nicht')
      expect(jobs()).toEqual([])
      // The facts say the router was restarted and the internet is still down (a colleague's note, a device
      // reading): the check opens, but the guest never said the step failed.
      const at = isoTime(new Date('2026-11-28T09:05:00.000Z'))
      await engine.submit([{ actor: { kind: 'system', component: 'test' }, payload: { type: 'facts.asserted', caseId: id, source: 'lookup', assertions: [
        { key: 'wifi.restored', value: false, provenance: 'system', at },
        { key: 'wifi.router_restarted', value: true, provenance: 'system', at },
      ] } }])
      expect(jobs()).toHaveLength(1)
      expect(c().selfHelp.find(attempt => attempt.stepId === 'reconnect_device')?.worked).toBeUndefined()
      expect(engine.eventsOfCase(id).filter(event => event.payload.type === 'self_help.result')).toEqual([])
    } finally {
      await engine.stop()
    }
  })

  it('the remote check still records the failed step when the guest said so, also when it is no direct answer', async () => {
    const { engine, id, say, c, jobs } = await wifiCase()
    try {
      // A note of the agent stands between the instruction and the reply: the reply is no direct answer to the
      // step (onGuestMessage records nothing), the check opens from the guest's words (failedWifiCheck).
      await engine.submit([{ actor: { kind: 'agent', component: 'decision' }, payload: { type: 'agent.message_sent', caseId: id, messageId: asId<MessageId>('message_note'), kind: 'info', text: 'Kurzer Hinweis: Die Hausverwaltung ist heute bis 18 Uhr erreichbar.' } }])
      await say('Internet geht immer noch nicht')
      expect(jobs()).toHaveLength(1)
      expect(c().selfHelp).toMatchObject([{ stepId: 'reconnect_device', worked: false }])
      const order = engine.eventsOfCase(id).map(event => event.payload.type)
      expect(order.filter(type => type === 'self_help.result')).toHaveLength(1)
      // The result follows the check, it did not come from the direct-answer path.
      expect(order.indexOf('self_help.result')).toBeGreaterThan(order.indexOf('ticket.created'))
    } finally {
      await engine.stop()
    }
  })
})

describe('reading a reply about the Wi-Fi', () => {
  it('a leading no-word is a failure only when the rest does not say that it works again', () => {
    expect(wifiReply('Ne, jetzt geht es wieder')).toBe('restored')
    expect(wifiReply('Nein, jetzt läuft es wieder, danke')).toBe('restored')
    expect(wifiReply('No, it works again')).toBe('restored')
    expect(wifiReply('No problem, it works again now')).toBe('restored')
    expect(wifiReply('Nö, alles gut, funktioniert wieder')).toBe('restored')
    // Left to perception: "works again" with a restriction, or a bare "geht" after the no.
    expect(wifiReply('Nein, es geht nur am Handy wieder')).toBeUndefined()
    expect(wifiReply('Nein danke, kein Techniker nötig, ist wieder da.')).toBeUndefined()
    expect(wifiReply('No, it is back online. Could you bring more towels?')).toBeUndefined()
    expect(wifiReply('Nein, geht')).toBeUndefined()
    expect(wifiReply('Ne Sekunde, ich probiere es')).toBeUndefined()
    // Still a failure.
    expect(wifiReply('Nö')).toBe('failed')
    expect(wifiReply('Nein, leider nicht')).toBe('failed')
    expect(wifiReply('Nö, tut sich nichts')).toBe('failed')
    expect(wifiReply('Nein, es geht wieder nicht')).toBe('failed')
    expect(wifiReply('Nein, wieder kein Internet')).toBe('failed')
    expect(wifiReply('No luck')).toBe('failed')
    expect(wifiReply('No, still nothing')).toBe('failed')
    expect(wifiReply('Nope, not working again')).toBe('failed')
  })

  it('a bare noun before the verb is a subject too', () => {
    for (const sentence of ['Heizung geht nicht', 'heizung geht nicht', 'Warmwasser geht nicht', 'Fernseher geht auch nicht', 'Jalousie geht nicht', 'Heating doesn’t work', 'Shower still not working', 'Jetzt geht die Heizung nicht mehr']) {
      expect(wifiReply(sentence), sentence).toBeUndefined()
    }
    // A Wi-Fi subject, a device on it, or no subject at all: the reply is about the connection.
    for (const sentence of ['WLAN geht immer noch nicht', 'Internet geht nicht', 'Handy geht immer noch nicht', 'Netflix geht nicht', 'Geht nicht', 'Leider geht es nicht', 'Hier geht nichts', 'Alles probiert, geht trotzdem nicht', 'Neu gestartet geht trotzdem nicht', 'Internet still not working', 'Still not working']) {
      expect(wifiReply(sentence), sentence).toBe('failed')
    }
    // The lights of the router have colours, the lights of a room do not.
    expect(wifiReply('Lampe ist immer noch rot')).toBe('failed')
    expect(wifiReply('Die Lampe ist immer noch rot')).toBe('failed')
    expect(wifiReply('Das Licht geht nicht')).toBeUndefined()
    // A place is no subject: the Wi-Fi does not work there.
    expect(wifiReply('Im Schlafzimmer geht es immer noch nicht')).toBe('failed')
    // Both in one message: the part about the Wi-Fi counts, the other part does not.
    expect(wifiReply('WLAN geht immer noch nicht und die Heizung geht auch nicht')).toBe('failed')
    expect(wifiReply('WLAN geht nicht. Heizung auch nicht.')).toBe('failed')
    expect(wifiReply('Das WLAN geht, aber die Heizung geht nicht')).toBeUndefined()
    expect(wifiReply('Nein. Die Heizung geht nicht')).toBeUndefined()
    expect(wifiReply('Super läuft wieder')).toBe('restored')
    expect(wifiReply('Endlich geht es wieder')).toBe('restored')
  })


  it('a sentence about something else says nothing about the Wi-Fi', () => {
    expect(wifiReply('Die Heizung geht nicht')).toBeUndefined()
    expect(wifiReply('The heating is not working')).toBeUndefined()
    expect(wifiReply('Die Dusche funktioniert wieder')).toBeUndefined()
    expect(wifiReply('Das WLAN geht immer noch nicht')).toBe('failed')
    expect(wifiReply('Das Internet läuft wieder')).toBe('restored')
  })

  it('a question is not a report, and "not again" is not "again"', () => {
    expect(wifiReply('Geht es bei euch wieder?')).toBeUndefined()
    expect(wifiReply('Es geht leider nicht wieder')).toBe('failed')
    expect(wifiReply('Geht nur ganz kurz wieder')).toBeUndefined()
    expect(wifiReply('Ok, ich probiere es')).toBeUndefined()
  })

  it('knows when the guest asks to do something themselves', () => {
    expect(asksForOwnStep('Soll ich den Router neu starten?')).toBe(true)
    expect(asksForOwnStep('Kann ich selbst noch was tun?')).toBe(true)
    expect(asksForOwnStep('Gibt es was Neues?')).toBe(false)
    expect(asksForOwnStep('Wann kommt jemand?')).toBe(false)
  })
})

it.each(['message', 'step result'])('a Wi-Fi recovery %s cannot answer a plumber’s completion check', async source => {
  const { engine, id, say, submit, c } = await wifiCase()
  try {
    const job = ticketCreated(undefined, [id])
    const ticketId = job.ticketId
    await submit(job)
    await submit({ type: 'ticket.work_reported', ticketId, contractorId: asId('plumber'), outcome: 'done',
      details: {}, sourceMessageId: asId('tap-done'), confidence: 1 })
    expect(c().resolution.workCheck?.jobs).toMatchObject([{ ticketId }])
    if (source === 'message') await say('Das Internet läuft wieder.')
    else await submit({ type: 'self_help.result', caseId: id, stepId: 'reconnect_device', worked: true, via: 'guest_report' })
    expect(c().facts['wifi.restored']?.value).toBe(true)
    expect(c().resolution.reportedWorked).toBeUndefined()
    expect(engine.world().tickets[ticketId]?.status).toBe('done_unconfirmed')
    expect(c().status).not.toBe('resolved')
  } finally {
    await engine.stop()
  }
})
