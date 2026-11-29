import type { GuestCaseView, GuestHomeView, KnowledgeRow, RuleProposalCard, StaffCaseRow, StaffCaseView, StaffInboxView } from '@core/contracts'
import { at } from './helpers'
import * as g from './guest'
import * as s from './staff'

/** Things a guest can do on a fixture page; a fixture may name the fixture that follows each one. */
export type GuestDemoAction =
  | 'message'
  | 'media'
  | 'answer'
  | 'self_help_result'
  | 'resolution'
  | 'plan_confirm'
  | 'plan_correct'
  | 'human'
  | 'human_offer'
  | 'compensation'
  | 'verification_start'
  | 'verification_check'
  | 'live'

interface Base {
  name: string
  title: string
  /** The moment of the scene; relative times ("heute", "seit 12 Min.") are computed from it. */
  now: string
}

export type Fixture =
  | (Base & { kind: 'guestCase'; view: GuestCaseView; place?: string; next?: Partial<Record<GuestDemoAction, string>> })
  | (Base & { kind: 'guestHome'; view: GuestHomeView; caseLinks: Record<string, string> })
  | (Base & { kind: 'staffInbox'; view: StaffInboxView })
  | (Base & { kind: 'staffTickets'; view: StaffInboxView })
  | (Base & { kind: 'staffChats'; view: StaffInboxView })
  | (Base & { kind: 'staffCalls'; view: StaffInboxView })
  | (Base & { kind: 'staffCase'; view: StaffCaseView })
  | (Base & { kind: 'staffKnowledge'; rows: KnowledgeRow[]; rules: RuleProposalCard[] })
  | (Base & { kind: 'staffAnalytics'; reports: s.AnalyticsFixture })

export type FixtureKind = Fixture['kind']
export type FixtureOf<K extends FixtureKind> = Extract<Fixture, { kind: K }>

const PLACES: Record<string, string> = {
  'cas-heat-31': 'Lindenhof Loft 31',
  'cas-cold-11': 'Lindenhof Studio 11',
  'cas-wash-41': 'Kanalblick Loft 4.1',
  'cas-clean-41': 'Kanalblick Loft 4.1',
  'cas-net-12': 'Kanalblick 1.2',
}

const guestCase = (name: string, title: string, view: GuestCaseView, next?: Partial<Record<GuestDemoAction, string>>): Fixture => ({
  kind: 'guestCase',
  name,
  title,
  now: view.updatedAt,
  view,
  place: PLACES[view.caseId],
  next,
})

const exampleChats: StaffCaseRow[] = [s.staffCaseHeating, s.staffCaseCleanliness].map(view => {
  const latest = view.messages.at(-1)!
  return {
    caseId: view.caseId, unitLabel: view.unitLabel, buildingName: view.buildingName, category: view.category,
    status: view.status, handledBy: view.handledBy, source: 'import', signals: [],
    openedAt: view.messages[0]!.at, headline: view.summary[0] ?? '',
    chat: { guestName: view.guestName, at: latest.at, from: latest.from, preview: latest.text, hasAttachment: latest.mediaIds.length > 0 },
  }
})

export const FIXTURES: Fixture[] = [
  { kind: 'guestHome', name: 'guest-home', title: 'Startseite: Wohnung, Aufenthalt, Anliegen', now: at(28, 15, 59), view: g.guestHome, caseLinks: { 'cas-heat-31': 'guest-on-the-way', 'cas-cot-31': 'guest-resolved' } },
  { kind: 'guestHome', name: 'guest-home-new', title: 'Startseite bei Ankunft, noch nichts gemeldet', now: at(28, 15, 5), view: g.guestHomeNew, caseLinks: {} },
  guestCase('guest-first-message', 'Erste Nachricht, Assistent übernimmt', g.guestFirstMessage, { message: 'guest-question' }),
  guestCase('guest-question', 'Eine Frage mit Antwort-Chips', g.guestQuestion, { answer: 'guest-self-help', message: 'guest-self-help' }),
  guestCase('guest-self-help', 'Handgriff mit „Hat es geklappt?“', g.guestSelfHelp, { self_help_result: 'guest-waiting-team' }),
  guestCase('guest-waiting-team', 'Wir klären das mit dem Team, Antwort bis 10:40', g.guestWaitingTeam),
  guestCase('guest-plan', 'Plan-Karte wartet auf Bestätigung', g.guestPlan, { plan_confirm: 'guest-scheduled', plan_correct: 'guest-plan' }),
  guestCase('guest-scheduled', 'Techniker eingeplant, Zeitfenster geändert', g.guestScheduled),
  guestCase('guest-on-the-way', 'Techniker unterwegs, Ankunft gegen 16:10', g.guestOnTheWay),
  guestCase('guest-work-done', 'Arbeit gemeldet, „Ist es behoben?“', g.guestWorkDone, { resolution: 'guest-resolved' }),
  guestCase('guest-resolved', 'Gelöst', g.guestResolved),
  guestCase('guest-handed-over-waiting', 'An das Team übergeben, noch niemand übernommen', g.guestHandedOverWaiting),
  guestCase('guest-handed-over', 'Eine Kollegin hat übernommen', g.guestHandedOver),
  guestCase('guest-night', 'Nachts, Team ab 07:00 (englisch)', g.guestNight, { human: 'guest-night' }),
  guestCase('guest-media-ask', 'Bitte um Foto oder kurzes Video', g.guestMediaAsk, { media: 'guest-live' }),
  guestCase('guest-live', 'Angebot: live mit dem Assistenten', g.guestLive),
  guestCase('guest-cleanliness', 'Sauberkeit: Fotos mit markierten Befunden', g.guestCleanliness),
  guestCase('guest-compensation', 'Entschädigungsangebot (englisch)', g.guestCompensation, { compensation: 'guest-verification' }),
  guestCase('guest-verification', 'Bestätigung mit Code (englisch)', g.guestVerification),
  { kind: 'staffInbox', name: 'staff-inbox', title: 'Fragen-Eingang, Samstag 10:36', now: s.staffInbox.updatedAt, view: s.staffInbox },
  { kind: 'staffInbox', name: 'staff-inbox-evening', title: 'Fragen-Eingang mit Foto-Vergleich, 15:52', now: s.staffInboxEvening.updatedAt, view: s.staffInboxEvening },
  { kind: 'staffTickets', name: 'staff-tickets', title: 'Ticket-Board: wer ist dran', now: s.staffInbox.updatedAt, view: s.staffInbox },
  { kind: 'staffChats', name: 'staff-chats', title: 'Bewohner-Chats', now: s.staffInboxEvening.updatedAt, view: { ...s.staffInboxEvening, cases: exampleChats } },
  { kind: 'staffCalls', name: 'staff-calls', title: 'Anrufe: ein Gast wartet auf dich', now: s.staffCalls.updatedAt, view: s.staffCalls },
  { kind: 'staffCase', name: 'staff-case-heating', title: 'Fall Loft 31: Fakten, Notizen, Entscheidungen, Verlauf', now: at(28, 10, 36), view: s.staffCaseHeating },
  { kind: 'staffCase', name: 'staff-case-cleanliness', title: 'Fall Loft 4.1: Sauberkeit mit Medien', now: at(28, 15, 52), view: s.staffCaseCleanliness },
  { kind: 'staffKnowledge', name: 'staff-knowledge', title: 'Wissen und vorgeschlagene Regeln', now: at(28, 10, 36), rows: s.staffKnowledge, rules: s.staffRuleProposals },
  { kind: 'staffAnalytics', name: 'staff-analytics', title: 'Fünf Auswertungen', now: at(28, 10, 36), reports: s.staffAnalytics },
]

/** The heating case of S01 from first message to resolved, in order (for "next state" in the demo badge). */
export const HEATING_STORY = [
  'guest-first-message',
  'guest-question',
  'guest-self-help',
  'guest-waiting-team',
  'guest-plan',
  'guest-scheduled',
  'guest-on-the-way',
  'guest-work-done',
  'guest-resolved',
]

const DEFAULTS: Record<FixtureKind, string> = {
  guestCase: 'guest-on-the-way',
  guestHome: 'guest-home',
  staffInbox: 'staff-inbox',
  staffTickets: 'staff-tickets',
  staffChats: 'staff-chats',
  staffCalls: 'staff-calls',
  staffCase: 'staff-case-heating',
  staffKnowledge: 'staff-knowledge',
  staffAnalytics: 'staff-analytics',
}

export function findFixture(name: string): Fixture | undefined {
  return FIXTURES.find((fixture) => fixture.name === name)
}

/** The named fixture if it fits the page, otherwise the page's default fixture. */
export function fixtureFor<K extends FixtureKind>(name: string, kind: K): FixtureOf<K> {
  const named = findFixture(name)
  if (named && named.kind === kind) return named as FixtureOf<K>
  return findFixture(DEFAULTS[kind]) as FixtureOf<K>
}

/** Where a fixture is shown. */
export function fixturePath(fixture: Fixture): string {
  const q = `?demo=${fixture.name}`
  switch (fixture.kind) {
    case 'guestCase':
      return `/demo/c/demo/case/${encodeURIComponent(fixture.view.caseId)}${q}`
    case 'guestHome':
      return `/demo/c/demo${q}`
    case 'staffInbox':
      return `/demo/staff${q}`
    case 'staffTickets':
      return `/demo/staff/tickets${q}`
    case 'staffChats':
      return `/demo/staff/chats${q}`
    case 'staffCalls':
      return `/demo/staff/calls${q}`
    case 'staffCase':
      return `/demo/staff/case/${encodeURIComponent(fixture.view.caseId)}${q}`
    case 'staffKnowledge':
      return `/demo/staff/knowledge${q}`
    case 'staffAnalytics':
      return `/demo/staff/analytics${q}`
  }
}

/** In fixture mode, links between staff pages keep showing fixtures. */
export function demoStaffLink(path: string): string {
  const caseMatch = /^\/staff\/case\/([^/?]+)/.exec(path)
  if (caseMatch) {
    const caseId = decodeURIComponent(caseMatch[1]!)
    const fixture = FIXTURES.find((f) => f.kind === 'staffCase' && f.view.caseId === caseId)
    return fixture ? fixturePath(fixture) : '/demo/unavailable'
  }
  const fixture = FIXTURES.find(item => item.kind.startsWith('staff') && fixturePath(item).split('?')[0] === '/demo' + path)
  return fixture ? fixturePath(fixture) : path
}
