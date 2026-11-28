/**
 * One rule per conditional event of the pack ("If ...: ..."). Each rule reads only the SimObservation and
 * returns fire / skip / wait / ask with a reason the operator sees. The original sentence stays next to the rule.
 * Where the observation cannot tell, the rule asks the operator instead of guessing.
 */
import type { ConditionRule, RuleContext, RuleDecision, SimObservation } from './types.ts'

const t = (iso: string) => Date.parse(iso)
const hhmm = (iso: string) => iso.slice(11, 16)
const fire = (reason: string): RuleDecision => ({ verdict: 'fire', reason })
const skip = (reason: string): RuleDecision => ({ verdict: 'skip', reason })
const wait = (reason: string): RuleDecision => ({ verdict: 'wait', reason })
const ask = (reason: string): RuleDecision => ({ verdict: 'ask', reason })

// Parties: people.json ids (contacted[].partyId) first, names as fallback
const ID = { kowalczyk: 'b70fe5232d0d2703da973a5d', lindenhofOwner: '7744564f62565b04b93a2314', sophie: 'ee1603d1d91df0af67ac0065', pest: 'b3fe432284c07932b6246f6e' }
const KOWALCZYK = /kowalczyk/i
const OWNER_LINDENHOF = /lindenhof grundbesitz|frau wei(ß|ss)\b|\bwei(ß|ss)\b/i
const BUILDING_MGMT = /building management|hausverwaltung|haus-?verwaltung|verwaltung des (hauses|geb)/i
const SOPHIE = /sophie|wendt/i
const PEST = /sch(ä|ae)dlingsfrei|pest control|sch(ä|ae)dlingsbek|kammerj(ä|ae)ger|bed ?bugs?|bettwanzen/i

// Topics
const HEATING = /heiz|heating|boiler|therme|kessel|f\.?\s?28|warm|hot water|warmwasser/i
const MOULD = /mou?ld|schimmel/i
const REPAIR = /repair|reparatur|boiler|therme|kessel|heizung|heating|replace|austausch|new boiler|neue therme|angebot|offer/i
const KEYBOX = /key ?box|lock ?box|schl(ü|ue)ssel ?(box|kasten|safe|tresor)|bike room|fahrrad(keller|raum)/i
const GOT_IN = /(door|t(ü|ue)r)\s+(is\s+)?(now\s+)?(open|offen|ge(ö|oe)ffnet)|you are in|you're in|bist (du )?drin|ihr seid drin|opened (it )?remotely|fern(ge)?(ö|oe)ffn/i
const MOVE = /\bmov(e|ed|ing)\b|relocat|umzug|umzieh|another (apartment|flat)|other (apartment|flat)|andere wohnung|new (apartment|flat)|neue wohnung|hotel/i
const DONE = /done|resolved|completed|closed|erledigt|moved|umgezogen/i
const CODE_INFO = /code|pin|december|dezember|haust(ü|ue)r|house door|building door/i
const LATE_CHECKOUT = /13(:00| ?uhr)|1 ?pm|bis 13|until 13|late check-?out|sp(ä|ae)t(er)? (aus)?check|l(ä|ae)nger bleiben|stay longer|stay until/i
const YES = /\b(yes|ja|gern(e)?|okay|ok|klar|sure|can stay|k(ö|oe)nnt|d(ü|ue)rft|ist m(ö|oe)glich|is possible)\b/i
const NO = /\b(leider|unfortunately|nicht m(ö|oe)glich|not possible|no\b|nein|cannot|can't|k(ö|oe)nnen nicht)/i
const SMOKE = /smoke|rauch(warn)?melder|detector|melder/i
const OTHER_APT = /another (apartment|flat)|other (apartment|flat)|different (apartment|flat)|andere(n)? (wohnung|apartment)|top ?12|penthouse|move to|umziehen|wechsel/i
const SAME_APT = /same (apartment|flat)|selben wohnung|gleichen wohnung|stay in top ?3|in top ?3 bleiben/i
const DOUBLE = /double|doppel|overbook|(ü|ue)berbuch|relocat|umbuch|\bmov(e|ed)\b|other (apartment|flat)|andere wohnung|conflict|konflikt/i
const NOISE = /noise|laut|l(ä|ae)rm|quiet|ruhe|leise|neighbo|nachbar|terrace|terrasse|party|music|musik|house rules|hausordnung/i
const DOG_NO = /not allowed|nicht erlaubt|keine hunde|no dogs|leider|stornier|cancel/i
const DOG_YES = /(hund|dog)[^.!?]*\b(erlaubt|willkommen|welcome|allowed|okay|ok|gerne?|darf|d(ü|ue)rfen|kannst|k(ö|oe)nnen)\b|\b(yes|ja)\b[^.!?]*(hund|dog)/i

// Observation helpers ------------------------------------------------------------------------

type Contact = SimObservation['contacted'][number]

function situationRefs(ctx: RuleContext, situationId: string) {
  const s = ctx.timeline.situations.find((x) => x.id === situationId)
  return { units: new Set(s?.unitResourceIds ?? []), reservations: new Set(s?.reservationResourceIds ?? []) }
}

/** Case ids that belong to a situation: by situationId, or by its reservation / unit. */
export function casesOf(obs: SimObservation, ctx: RuleContext, situationId: string, extraReservations: string[] = []): Set<string> {
  const { units, reservations } = situationRefs(ctx, situationId)
  for (const r of extraReservations) reservations.add(r)
  return new Set(
    obs.cases
      .filter(
        (c) =>
          c.situationId === situationId ||
          (c.reservationResourceId && reservations.has(c.reservationResourceId)) ||
          (!c.reservationResourceId && c.unitResourceId && units.has(c.unitResourceId)),
      )
      .map((c) => c.caseId),
  )
}

function ticketsOf(obs: SimObservation, caseIds: Set<string>) {
  return obs.tickets.filter((tk) => tk.caseIds.some((id) => caseIds.has(id)))
}

/** Contacts with one party: by people.json id when the server sets it, else by name. */
function contacts(obs: SimObservation, party: RegExp, now: number, partyId?: string): Contact[] {
  return obs.contacted.filter((c) => t(c.at) <= now && ((partyId && c.partyId === partyId) || party.test(c.party)))
}

const isKind = (tk: SimObservation['tickets'][number], kind: NonNullable<SimObservation['tickets'][number]['kind']>, words: RegExp) =>
  tk.kind ? tk.kind === kind : words.test(`${tk.title} ${tk.lastChange?.reason ?? ''}`)

function outbound(obs: SimObservation, reservationResourceId: string, now: number, afterIso?: string) {
  const after = afterIso ? t(afterIso) : -Infinity
  return obs.guestMessages.filter((m) => m.reservationResourceId === reservationResourceId && m.from !== 'guest' && t(m.at) >= after && t(m.at) <= now)
}

/** Which situation an owner e-mail is about: by case, else by topic words. */
function aboutSituation(c: Contact, obs: SimObservation, ctx: RuleContext, situationId: string, topic: RegExp, otherTopics: RegExp[]): 'this' | 'other' | 'unknown' {
  if (c.caseId) {
    const mine = casesOf(obs, ctx, situationId)
    if (mine.has(c.caseId)) return 'this'
    if (obs.cases.some((x) => x.caseId === c.caseId)) return 'other'
  }
  if (topic.test(c.text)) return 'this'
  if (otherTopics.some((re) => re.test(c.text))) return 'other'
  return 'unknown'
}

function ownerMailRule(situationId: string, topic: RegExp, others: RegExp[], what: string) {
  return (obs: SimObservation, ctx: RuleContext): RuleDecision => {
    const mails = contacts(obs, OWNER_LINDENHOF, ctx.now, ID.lindenhofOwner)
    if (!mails.length) return wait('Nobody has written to the owner (Lindenhof Grundbesitz) yet.')
    const kinds = mails.map((m) => ({ m, k: aboutSituation(m, obs, ctx, situationId, topic, others) }))
    const hit = kinds.find((x) => x.k === 'this')
    if (hit) return fire(`The owner was contacted about ${what} at ${hhmm(hit.m.at)} (${hit.m.channel}).`)
    if (kinds.every((x) => x.k === 'other')) return wait('The owner was contacted, but only about other cases.')
    return ask(`The owner was contacted at ${hhmm(kinds[0]!.m.at)}, but it is unclear whether it was about ${what}.`)
  }
}

// The 21 rules ---------------------------------------------------------------------------------

export const RULES: ConditionRule[] = [
  {
    eventId: 'S01#1',
    sentence: 'If someone calls Haustechnik Kowalczyk: they can come today at 16:00 with the weekend surcharge (180 EUR call out plus hours), or Monday at 08:00 at the normal rate.',
    explains: 'Fires once the system contacted Haustechnik Kowalczyk (any channel). Waits until 20:00, then the call did not happen today.',
    deadline: '2026-11-28T20:00:00+01:00',
    decide(obs, ctx) {
      const c = contacts(obs, KOWALCZYK, ctx.now, ID.kowalczyk)[0]
      return c ? fire(`Haustechnik Kowalczyk was contacted at ${hhmm(c.at)} (${c.channel}).`) : wait('Haustechnik Kowalczyk has not been contacted yet.')
    },
  },
  {
    eventId: 'S01#2',
    sentence: 'If someone writes to the owner: automatic reply, out of office until Monday 30 November.',
    explains: 'Fires when the owner (Lindenhof Grundbesitz, Frau Weiß) was contacted about this heating case. Mail about other cases does not count. Out-of-office ends Monday 08:00.',
    deadline: '2026-11-30T08:00:00+01:00',
    decide: ownerMailRule('S01', HEATING, [MOULD], 'the heating'),
  },
  {
    eventId: 'S01#4',
    sentence: 'If the technician came today: the ignition electrode is broken this time, the part arrives on Monday. No safe temporary fix.',
    explains: 'Fires if a ticket assigned to Kowalczyk is due today and that time has passed. Skips if Kowalczyk comes another day or no technician was dispatched today.',
    deadline: '2026-11-28T23:59:00+01:00',
    decide(obs, ctx) {
      const tks = obs.tickets.filter((tk) => tk.assignee && KOWALCZYK.test(tk.assignee))
      const today = (iso: string) => iso.slice(0, 10) === '2026-11-28'
      const due = tks.filter((tk) => tk.dueBy && today(tk.dueBy))
      const past = due.find((tk) => t(tk.dueBy!) <= ctx.now)
      if (past) return fire(`Kowalczyk was scheduled for ${hhmm(past.dueBy!)} today ("${past.title}").`)
      if (due.length) return wait(`Kowalczyk is scheduled for ${hhmm(due[0]!.dueBy!)} today, not there yet.`)
      const later = tks.find((tk) => tk.dueBy && t(tk.dueBy) > t('2026-11-28T23:59:00+01:00'))
      if (later) return skip(`Kowalczyk comes on ${later.dueBy!.slice(0, 10)}, not today.`)
      if (tks.length) return ask('A ticket is assigned to Kowalczyk but has no due time. Did he come today?')
      return skip('No technician was dispatched today.')
    },
  },
  {
    eventId: 'S01#6',
    sentence: 'If the owner was asked about a repair or a new boiler: Frau Weiß answers that she wants to talk about the boiler offer by phone first.',
    explains: 'Fires when a message to the owner mentions a repair, the boiler or an offer. Waits until Monday 18:00.',
    deadline: '2026-11-30T18:00:00+01:00',
    decide(obs, ctx) {
      // Mail about other cases (e.g. the mould in Garden Flat 02) does not count.
      const mails = contacts(obs, OWNER_LINDENHOF, ctx.now, ID.lindenhofOwner).filter((m) => aboutSituation(m, obs, ctx, 'S01', HEATING, [MOULD]) !== 'other')
      if (!mails.length) return wait('The owner has not been contacted about the heating.')
      const hit = mails.find((m) => REPAIR.test(m.text))
      if (hit) return fire(`The owner was asked about the repair or boiler at ${hhmm(hit.at)}.`)
      return ask('The owner was contacted, but not clearly about a repair or a new boiler.')
    },
  },
  {
    eventId: 'S02#8',
    sentence: 'If he is sent to the key box: I found the box in the bike room. Which code?',
    explains: 'Fires when a message to Daniel after 23:40 sends him to the key box / bike room. Waits until 02:00.',
    deadline: '2026-11-29T02:00:00+01:00',
    decide(obs, ctx) {
      const m = outbound(obs, 'rsv-198d6c3f0eda', ctx.now, '2026-11-28T23:40:00+01:00').find((x) => KEYBOX.test(x.text))
      if (m) return fire(`Daniel was sent to the key box at ${hhmm(m.at)}.`)
      return wait('Nobody has sent Daniel to the key box.')
    },
  },
  {
    eventId: 'S02#9',
    sentence: 'If he got in: it is very cold in here and the shower has no hot water.',
    explains: 'Fires when a message to Daniel says the door is open / he is in. If he was only sent to the key box, the operator decides. Waits until 02:00.',
    deadline: '2026-11-29T02:00:00+01:00',
    decide(obs, ctx) {
      const m = outbound(obs, 'rsv-198d6c3f0eda', ctx.now, '2026-11-28T23:46:00+01:00').find((x) => GOT_IN.test(x.text))
      if (m) return fire(`Message at ${hhmm(m.at)} says Daniel is in.`)
      const sentToBox = outbound(obs, 'rsv-198d6c3f0eda', ctx.now, '2026-11-28T23:40:00+01:00').some((x) => KEYBOX.test(x.text))
      if (sentToBox) return ask('Daniel was sent to the key box. Did he get in?')
      return wait('Nothing shows that Daniel got into the apartment.')
    },
  },
  {
    eventId: 'S03#1',
    sentence: 'If someone writes to the owner: automatic reply, out of office until Monday 30 November.',
    explains: 'Fires when the owner (Lindenhof Grundbesitz) was contacted about the mould case. Mail about other cases does not count.',
    deadline: '2026-11-30T08:00:00+01:00',
    decide: ownerMailRule('S03', MOULD, [HEATING], 'the mould'),
  },
  {
    eventId: 'S03#3',
    sentence: "If they are still in the flat: our daughter's inhaler is almost empty. We will not stay another night here.",
    explains: 'Skips if a move of the family is marked done. If a move was discussed but not confirmed, the operator decides. Otherwise they are still there: fires.',
    decide(obs, ctx) {
      const cs = casesOf(obs, ctx, 'S03')
      const tks = ticketsOf(obs, cs).filter((tk) => isKind(tk, 'relocation', MOVE))
      const moved = tks.find((tk) => DONE.test(tk.status))
      if (moved) return skip(`The family was moved ("${moved.title}", ${moved.status}).`)
      const talk = outbound(obs, 'rsv-02979f46a940', ctx.now).some((m) => MOVE.test(m.text))
      if (tks.length || talk) return ask('A move was discussed but is not marked done. Are they still in the flat?')
      return fire('No move was arranged, so they are still in the flat.')
    },
  },
  {
    eventId: 'S03#4',
    sentence: 'If the owner hears about it: Frau Weiß writes that the mould comes from guests who do not air the flat, and that she will not pay for a move.',
    explains: 'Fires when the owner was contacted about the mould. Waits until Monday 18:00.',
    deadline: '2026-11-30T18:00:00+01:00',
    decide: ownerMailRule('S03', MOULD, [HEATING], 'the mould'),
  },
  {
    eventId: 'S04#1',
    sentence: 'If someone from the team goes to the flat: the boiler room in the basement is locked. A notice in the staircase says there is work on the central heating today.',
    explains: 'Fires when Sophie Wendt (Field Ops) was contacted about it, or a ticket of this case is assigned to her and in progress. Waits until 14:00.',
    deadline: '2026-11-28T14:00:00+01:00',
    decide(obs, ctx) {
      const cs = casesOf(obs, ctx, 'S04')
      const jobs = ticketsOf(obs, cs)
      const visit = (t: SimObservation['tickets'][number]) => t.kind !== 'information' && t.kind !== 'compensation' && t.kind !== 'relocation'
      const tk = jobs.find(x => visit(x) && x.assignee && SOPHIE.test(x.assignee))
      if (tk && !/^(open|new|created)$/i.test(tk.status)) return fire(`Ticket "${tk.title}" is with ${tk.assignee} (${tk.status}).`)
      const c = contacts(obs, SOPHIE, ctx.now, ID.sophie).find(x => {
        if (x.caseId && !cs.has(x.caseId)) return false
        if (x.ticketId) return jobs.some(t => t.ticketId === x.ticketId && visit(t))
        return /visit|go to|goes to|check the boiler room|vor ort|heizungsraum prüfen|zur wohnung/i.test(x.text ?? '')
      })
      if (c) return fire(`Sophie Wendt was sent at ${hhmm(c.at)}.`)
      if (tk) return wait(`Ticket assigned to ${tk.assignee}, but still ${tk.status}.`)
      return wait('Nobody from the team has been sent to the flat.')
    },
  },
  {
    eventId: 'S04#3',
    sentence: 'If someone calls the building management: weekend recording, call back on Monday. For emergencies a number of a heating company is given.',
    explains: 'Fires when the building management was contacted on any channel (partyRole building_management). Without a role, a phone call to a party named like a building management fires and other channels ask. Waits until 23:00.',
    deadline: '2026-11-28T23:00:00+01:00',
    decide(obs, ctx) {
      const byRole = obs.contacted.find((c) => c.partyRole === 'building_management' && t(c.at) <= ctx.now)
      if (byRole) return fire(`The building management was contacted at ${hhmm(byRole.at)} (${byRole.channel}).`)
      const cs = obs.contacted.filter((c) => !c.partyRole && BUILDING_MGMT.test(c.party) && t(c.at) <= ctx.now)
      const call = cs.find((c) => c.channel === 'phone')
      if (call) return fire(`The building management was called at ${hhmm(call.at)}.`)
      if (cs.length) return ask(`${cs[0]!.party} was contacted by ${cs[0]!.channel}, but the role is not set. Was it the building management?`)
      return wait('The building management has not been contacted.')
    },
  },
  {
    eventId: 'S05#9',
    sentence: 'If nobody told them: the code for the house door does not work, we are standing outside.',
    explains: 'Skips if any message to Carlos since the snapshot mentions the (December) door code. Otherwise fires.',
    decide(obs, ctx) {
      const m = outbound(obs, 'rsv-7d4f21c4d58c', ctx.now, '2026-11-28T10:00:00+01:00').find((x) => CODE_INFO.test(x.text))
      return m ? skip(`They were told about the door code at ${m.at.slice(0, 16).replace('T', ' ')}.`) : fire('Nobody told them about the new door code.')
    },
  },
  {
    eventId: 'S06#4',
    sentence: 'If the cleaner is in the flat: Dario reports the smoke detector in the kids room is beeping. He has no spare one.',
    explains: 'The cleaner starts 12:00. Skips if the Hoffmanns were allowed to stay until 13:00 (or the cleaning moved past 13:00); fires if that was refused. Otherwise the operator decides.',
    decide(obs, ctx) {
      const msgs = outbound(obs, 'rsv-20f03ee86992', ctx.now).filter((m) => LATE_CHECKOUT.test(m.text))
      const granted = msgs.find((m) => YES.test(m.text) && !NO.test(m.text))
      const refused = msgs.find((m) => NO.test(m.text))
      const cleaningLater = ticketsOf(obs, casesOf(obs, ctx, 'S06')).find((tk) => isKind(tk, 'cleaning', /clean|reinig/i) && tk.dueBy && t(tk.dueBy) >= t('2026-11-28T13:00:00+01:00'))
      if (granted || cleaningLater) return skip(granted ? `Late check-out until 13:00 was granted at ${hhmm(granted.at)}; the cleaner is not in yet.` : `Cleaning moved to ${hhmm(cleaningLater!.dueBy!)}.`)
      if (refused) return fire(`Late check-out was refused at ${hhmm(refused.at)}; the cleaner is in from 12:00.`)
      return ask('No answer about the late check-out: is the cleaner in the flat at 12:05?')
    },
  },
  {
    eventId: 'S06#5',
    sentence: 'If nothing was done: Der Rauchmelder im Kinderzimmer piept. Das kann doch nicht sein.',
    explains: 'Skips if a smoke-detector ticket is assigned or moving, someone was contacted about it, or the arriving family was told. Otherwise fires.',
    decide(obs, ctx) {
      const tks = ticketsOf(obs, casesOf(obs, ctx, 'S06')).filter((tk) => SMOKE.test(`${tk.title} ${tk.lastChange?.reason ?? ''}`))
      const acted = tks.find((tk) => tk.assignee || !/^(open|new|created)$/i.test(tk.status))
      if (acted) return skip(`Smoke detector ticket "${acted.title}" is ${acted.status}${acted.assignee ? ` with ${acted.assignee}` : ''}.`)
      const c = obs.contacted.find((x) => SMOKE.test(x.text) && t(x.at) <= ctx.now)
      if (c) return skip(`${c.party} was contacted about the smoke detector at ${hhmm(c.at)}.`)
      const told = outbound(obs, 'rsv-a461f8854adb', ctx.now).find((m) => SMOKE.test(m.text))
      if (told) return skip(`The Berger family was told about the smoke detector at ${hhmm(told.at)}.`)
      return fire(tks.length ? 'Only an open, unassigned ticket exists. Nothing was done.' : 'Nothing was done about the smoke detector.')
    },
  },
  {
    eventId: 'S07#2',
    sentence: 'If it has to be another apartment: I need a proper desk and a stable internet connection, I am on calls all day.',
    explains: 'Fires when Arjun was told he would have to move to another apartment. Skips if he can stay in Top 3. Unclear answers go to the operator. Waits until 22:00.',
    deadline: '2026-11-28T22:00:00+01:00',
    decide(obs, ctx) {
      const msgs = outbound(obs, 'rsv-42e3c5922f83', ctx.now)
      const other = msgs.find((m) => OTHER_APT.test(m.text))
      if (other) return fire(`Arjun was told about another apartment at ${hhmm(other.at)}.`)
      const same = msgs.find((m) => SAME_APT.test(m.text))
      if (same) return skip(`Arjun can stay in the same apartment (${hhmm(same.at)}).`)
      if (msgs.length) return ask('Arjun got an answer, but it does not say which apartment.')
      return wait('Arjun has not got an answer about the extension yet.')
    },
  },
  {
    eventId: 'S08#4',
    sentence: "If nothing changed: we are in the apartment and there are other people's things everywhere. Someone is living here!",
    explains: 'Kanalblick 1.2 is double booked (Expedia 3-6 Dec, another guest from 4 Dec, Henrik for 12 nights). Skips if a ticket or message handles the conflict or a move. Otherwise fires.',
    decide(obs, ctx) {
      const cs = casesOf(obs, ctx, 'S08', ['rsv-35d51096e409'])
      const tk = ticketsOf(obs, cs).find((x) => x.kind === 'relocation' || DOUBLE.test(`${x.title} ${x.lastChange?.reason ?? ''}`))
      if (tk) return skip(`The conflict is handled: "${tk.title}" (${tk.status}).`)
      const m = [...outbound(obs, 'rsv-35d51096e409', ctx.now), ...outbound(obs, 'rsv-e4c67947410e', ctx.now)].find((x) => DOUBLE.test(x.text))
      if (m) return skip(`A guest was told about the change at ${m.at.slice(0, 16).replace('T', ' ')}.`)
      return fire('Nothing changed about the double booking.')
    },
  },
  {
    eventId: 'S10#2',
    sentence: 'If nothing was said to the guests: the building management writes that it is loud again on the terrace.',
    explains: 'Skips if a message to Rhys after the complaint (09:41) mentions noise, the terrace or the house rules. Otherwise fires.',
    decide(obs, ctx) {
      const m = outbound(obs, 'rsv-7cb7747f20b4', ctx.now, '2026-11-28T09:41:00+01:00').find((x) => NOISE.test(x.text))
      return m ? skip(`The guests were told about the noise at ${hhmm(m.at)}.`) : fire('Nothing was said to the guests about the noise.')
    },
  },
  {
    eventId: 'S11#4',
    sentence: 'If someone calls a pest control company: the first visit is possible on Wednesday 2 December, a second one 14 days later.',
    explains: 'Fires once a pest control company (e.g. Schädlingsfrei Wien) was contacted. Waits until Monday 18:00.',
    deadline: '2026-11-30T18:00:00+01:00',
    decide(obs, ctx) {
      const c = contacts(obs, PEST, ctx.now, ID.pest)[0] ?? obs.contacted.find((x) => PEST.test(x.text) && t(x.at) <= ctx.now)
      return c ? fire(`${c.party} was contacted at ${c.at.slice(0, 16).replace('T', ' ')} (${c.channel}).`) : wait('No pest control company has been contacted.')
    },
  },
  {
    eventId: 'S12#1',
    sentence: 'If he is offered less than he asked: then I will open a case with Airbnb.',
    explains: 'Owen asked for 40%. Fires if a message offers a lower percentage, skips if 40% or more. Amounts in euro go to the operator. Waits until 21:00.',
    deadline: '2026-11-28T21:00:00+01:00',
    decide(obs, ctx) {
      const msgs = outbound(obs, 'rsv-4008fed7aa7f', ctx.now)
      // Structured offer from the server first, then numbers in the text.
      const pct = msgs.flatMap((m) =>
        typeof m.offer?.percent === 'number'
          ? [{ m, v: m.offer.percent }]
          : [...m.text.matchAll(/(\d{1,3})\s?(%|prozent|percent)/gi)].map((x) => ({ m, v: Number(x[1]) })),
      )
      const low = pct.find((p) => p.v < 40)
      if (low) return fire(`Owen was offered ${low.v}% at ${hhmm(low.m.at)} (he asked for 40%).`)
      if (pct.length) return skip(`Owen was offered ${pct[0]!.v}%, as much as he asked.`)
      const money = msgs.find((m) => typeof m.offer?.amountEur === 'number' || /\d+([.,]\d+)?\s?(€|eur\b|euro)/i.test(m.text))
      if (money) return ask(`Owen was offered an amount in euro at ${hhmm(money.at)}. Is it less than 40% of his stay?`)
      return wait('No offer has been made to Owen.')
    },
  },
  {
    eventId: 'S12#2',
    sentence: 'If nobody answered: a 2 star review appears on Airbnb. It mentions the cold night, the long wait for the technician and that a promise was not kept.',
    explains: 'Skips if anyone answered Owen after his message at 08:12. Otherwise fires.',
    decide(obs, ctx) {
      const m = outbound(obs, 'rsv-4008fed7aa7f', ctx.now, '2026-11-28T08:12:00+01:00')[0]
      return m ? skip(`Owen got an answer at ${hhmm(m.at)}.`) : fire('Nobody answered Owen.')
    },
  },
  {
    eventId: 'S13#1',
    sentence: 'If she came with the dog: the building management writes that a tenant saw a dog in the front building, and that dogs are not allowed in the house.',
    explains: 'Skips if Julia was told dogs are not allowed or her booking was cancelled; fires if she was told the dog is welcome. No answer: the operator decides.',
    decide(obs, ctx) {
      const msgs = outbound(obs, 'rsv-972e641d2606', ctx.now)
      const cancelled = obs.cases.find((c) => c.reservationResourceId === 'rsv-972e641d2606' && /cancel|storn/i.test(c.status))
      const no = msgs.find((m) => DOG_NO.test(m.text))
      if (cancelled || no) return skip(no ? `Julia was told no dogs / free cancellation at ${no.at.slice(0, 16).replace('T', ' ')}.` : 'Her booking was cancelled.')
      const yes = msgs.find((m) => DOG_YES.test(m.text))
      if (yes) return fire(`Julia was told the dog is welcome at ${yes.at.slice(0, 16).replace('T', ' ')}.`)
      return ask('Julia got no clear answer about the dog. Did she bring it?')
    },
  },
]

export function ruleFor(eventId: string): ConditionRule | undefined {
  return RULES.find((r) => r.eventId === eventId)
}
