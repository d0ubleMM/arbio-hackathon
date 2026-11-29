import type { CaseId, IsoTime, TicketId } from '../../core/contracts/ids'
import type { LanguageTag, Team, TicketPriority } from '../../core/contracts/common'
import type {
  IssueRow,
  QuestionCard,
  RuleProposalCard,
  StaffCaseRow,
  StaffInboxView,
  StaffNotice,
  TicketRow,
} from '../../core/contracts/views'
import { singleLine } from './redaction'
import type { FocusedUiItem, NavItemKind, RankedInboxItem, TeamFilter } from './types'

const PREFIX_TO_KIND: Record<string, NavItemKind> = {
  q: 'question',
  c: 'case',
  i: 'issue',
  t: 'ticket',
  n: 'notice',
  r: 'rule',
}

const KIND_TO_PREFIX: Record<NavItemKind, string> = {
  question: 'q',
  case: 'c',
  issue: 'i',
  ticket: 't',
  notice: 'n',
  rule: 'r',
}

export function itemKey(kind: NavItemKind, id: string): string {
  return `${KIND_TO_PREFIX[kind]}:${id}`
}

export function parseItemKey(key: string): FocusedUiItem | undefined {
  const sep = key.indexOf(':')
  if (sep <= 0) return undefined
  const kind = PREFIX_TO_KIND[key.slice(0, sep)]
  const id = key.slice(sep + 1)
  if (!kind || !id) return undefined
  return { kind, id }
}

function minutesSince(from: IsoTime | undefined, nowMs: number): number {
  if (!from) return 0
  const ts = Date.parse(from)
  if (!Number.isFinite(ts)) return 0
  return Math.max(0, (nowMs - ts) / 60_000)
}

function minutesUntil(target: IsoTime | undefined, nowMs: number): number | undefined {
  if (!target) return undefined
  const ts = Date.parse(target)
  if (!Number.isFinite(ts)) return undefined
  return (ts - nowMs) / 60_000
}

function priorityWeight(priority: TicketPriority): number {
  switch (priority) {
    case 'emergency': return 400
    case 'high': return 250
    case 'normal': return 100
    case 'low': return 25
  }
}

function questionKindWeight(kind: QuestionCard['kind']): number {
  switch (kind) {
    case 'approval': return 120
    case 'exception': return 100
    case 'ownership': return 80
    case 'knowledge': return 60
    case 'other': return 40
  }
}

function buildSearchTokens(parts: (string | undefined | null)[]): string[] {
  const set = new Set<string>()
  for (const part of parts) {
    if (!part) continue
    for (const token of part.toLowerCase().split(/[^a-z0-9äöüß]+/i)) {
      if (token.length >= 2) set.add(token)
    }
  }
  return [...set]
}

function rankQuestion(q: QuestionCard, nowMs: number, caseMap: Map<CaseId, StaffCaseRow>): RankedInboxItem {
  const ageMin = minutesSince(q.waitingSince, nowMs)
  const firstCase = q.caseIds.map((id) => caseMap.get(id)).find(Boolean)
  const tier: RankedInboxItem['tier'] =
    q.urgency === 'now' && q.waitingGuests >= 2
      ? 1
      : q.urgency === 'now'
        ? 2
        : 5
  const amountBoost = q.amount ? Math.min(80, Math.round(q.amount.amountMinor / 1000)) : 0
  const score = q.waitingGuests * 200 + questionKindWeight(q.kind) + Math.min(300, ageMin) + amountBoost
  const amountPart = q.amount ? ` · €${(q.amount.amountMinor / 100).toFixed(2).replace(/\.00$/, '')}` : ''
  const proposalPart = q.proposal ? ` · Proposal: ${q.proposal.answer}` : ''
  return {
    key: itemKey('question', q.questionId),
    kind: 'question',
    id: q.questionId,
    tier,
    score,
    urgencyLabel: tier <= 2 ? 'now' : 'normal',
    team: q.team,
    caseIds: [...q.caseIds],
    unitLabel: firstCase?.unitLabel,
    buildingName: firstCase?.buildingName,
    title: singleLine(q.text, 240),
    subtitle: singleLine(`[${q.kind}/${q.team}] ${q.scopeLabel} · ${q.waitingGuests} waiting${amountPart}${proposalPart}`, 280),
    waitingGuests: q.waitingGuests,
    waitingSince: q.waitingSince,
    amount: q.amount,
    searchTokens: buildSearchTokens([
      q.questionId,
      q.kind,
      q.team,
      q.text,
      q.why,
      q.scopeLabel,
      firstCase?.unitLabel,
      firstCase?.buildingName,
      firstCase?.category,
    ]),
  }
}

const EMPTY_TEAMS: ReadonlySet<Team> = new Set<Team>()

function primaryTeam(teams: ReadonlySet<Team> | undefined): Team | undefined {
  if (!teams || teams.size === 0) return undefined
  let best: Team | undefined
  for (const t of teams) {
    if (best === undefined || t < best) best = t
  }
  return best
}

function rankCase(c: StaffCaseRow, nowMs: number, caseTeams: ReadonlySet<Team>): RankedInboxItem {
  const isSafety = c.handoverReason === 'safety' || c.handoverReason === 'guest_distress'
  const isEscalated = c.status === 'handed_over' || c.signals.length > 0
  const tier: RankedInboxItem['tier'] = isSafety ? 0 : isEscalated ? 3 : 5
  const waitMin = minutesSince(c.waitingSince ?? c.openedAt, nowMs)
  const signalBoost =
    c.signals.length * 90 +
    (c.signals.includes('negative_tone') ? 60 : 0) +
    (c.signals.includes('long_wait') ? 50 : 0) +
    (c.status === 'handed_over' ? 120 : 0)
  const score = signalBoost + Math.min(300, waitMin)
  const signalPart = c.signals.length ? ` · signals: ${c.signals.join(', ')}` : ''
  return {
    key: itemKey('case', c.caseId),
    kind: 'case',
    id: c.caseId,
    tier,
    score,
    urgencyLabel: tier === 0 ? 'critical' : tier === 3 ? 'elevated' : 'normal',
    team: primaryTeam(caseTeams),
    caseIds: [c.caseId],
    unitLabel: c.unitLabel,
    buildingName: c.buildingName,
    title: singleLine(`${c.unitLabel} (${c.buildingName}) · ${c.headline}`, 240),
    subtitle: singleLine(`[${c.status}, ${c.handledBy}${c.category ? `, ${c.category}` : ''}]${signalPart}`, 280),
    waitingGuests: c.status === 'waiting_staff' || c.status === 'handed_over' ? 1 : 0,
    waitingSince: c.waitingSince,
    searchTokens: buildSearchTokens([
      c.caseId,
      c.unitLabel,
      c.buildingName,
      c.category,
      c.headline,
      c.status,
      c.handoverReason,
      ...c.signals,
    ]),
  }
}

function rankIssue(issue: IssueRow, nowMs: number, issueTeams: ReadonlySet<Team>): RankedInboxItem {
  const tier: RankedInboxItem['tier'] =
    issue.priority === 'emergency' ? 0 : issue.priority === 'high' ? 4 : 5
  const dueIn = minutesUntil(issue.actBy, nowMs)
  const deadlineBoost = dueIn !== undefined ? Math.max(0, 240 - Math.max(-120, dueIn)) : 0
  const score = priorityWeight(issue.priority) + deadlineBoost + issue.caseIds.length * 40
  const location = [issue.unitLabel, issue.buildingName].filter(Boolean).join(' · ')
  return {
    key: itemKey('issue', issue.issueKey),
    kind: 'issue',
    id: issue.issueKey,
    tier,
    score,
    urgencyLabel: tier === 0 ? 'critical' : tier === 4 ? 'elevated' : 'normal',
    team: primaryTeam(issueTeams),
    caseIds: [...issue.caseIds],
    unitLabel: issue.unitLabel,
    buildingName: issue.buildingName,
    title: singleLine(location ? `${location} · ${issue.summary}` : issue.summary, 240),
    subtitle: singleLine(`[proactive/${issue.kind}, ${issue.priority}, ${issue.category}]`, 280),
    waitingGuests: issue.caseIds.length,
    searchTokens: buildSearchTokens([
      issue.issueKey,
      issue.kind,
      issue.category,
      issue.priority,
      issue.summary,
      issue.unitLabel,
      issue.buildingName,
    ]),
  }
}

function rankTicket(t: TicketRow, nowMs: number): RankedInboxItem {
  const dueIn = minutesUntil(t.dueBy, nowMs)
  const overdue = dueIn !== undefined && dueIn < 0
  const tier: RankedInboxItem['tier'] =
    t.priority === 'emergency'
      ? 0
      : t.owner === 'staff' || t.priority === 'high' || overdue
        ? 4
        : 5
  const overdueBoost = overdue ? 180 + Math.min(240, Math.abs(dueIn)) : 0
  const ownerBoost = t.owner === 'staff' ? 100 : 0
  const score = priorityWeight(t.priority) + overdueBoost + ownerBoost + t.caseIds.length * 30
  return {
    key: itemKey('ticket', t.ticketId),
    kind: 'ticket',
    id: t.ticketId,
    tier,
    score,
    urgencyLabel: tier === 0 ? 'critical' : tier === 4 ? 'elevated' : 'normal',
    team: t.team,
    caseIds: [...t.caseIds],
    title: singleLine(`${t.title} (${t.scopeLabel})`, 240),
    subtitle: singleLine(`[${t.team}, ${t.priority}, ${t.status}, owner: ${t.owner}] ${t.nextStep}`, 280),
    waitingGuests: t.caseIds.length,
    searchTokens: buildSearchTokens([
      t.ticketId,
      t.title,
      t.team,
      t.scopeLabel,
      t.priority,
      t.status,
      t.nextStep,
      t.contractorName,
    ]),
  }
}

function rankNotice(
  n: StaffNotice,
  nowMs: number,
  caseMap: Map<CaseId, StaffCaseRow>,
  noticeTeams: ReadonlySet<Team>,
): RankedInboxItem {
  const isCritical = n.kind === 'security' || n.kind === 'incident'
  const tier: RankedInboxItem['tier'] = isCritical ? 0 : 4
  const ageMin = minutesSince(n.at, nowMs)
  const linkedCase = n.caseId ? caseMap.get(n.caseId) : undefined
  const score = (isCritical ? 500 : 180) + Math.min(300, ageMin)
  return {
    key: itemKey('notice', n.id),
    kind: 'notice',
    id: n.id,
    tier,
    score,
    urgencyLabel: isCritical ? 'critical' : 'elevated',
    team: primaryTeam(noticeTeams),
    caseIds: n.caseId ? [n.caseId] : [],
    unitLabel: linkedCase?.unitLabel,
    buildingName: linkedCase?.buildingName,
    title: singleLine(n.text, 240),
    subtitle: `[notice/${n.kind}]`,
    waitingGuests: n.caseId ? 1 : 0,
    waitingSince: n.at,
    searchTokens: buildSearchTokens([n.id, n.kind, n.text, linkedCase?.unitLabel, linkedCase?.buildingName]),
  }
}

function rankRuleProposal(r: RuleProposalCard): RankedInboxItem {
  return {
    key: itemKey('rule', r.ruleProposalId),
    kind: 'rule',
    id: r.ruleProposalId,
    tier: 6,
    score: r.basedOnCount * 20,
    urgencyLabel: 'low',
    caseIds: [],
    title: singleLine(r.text, 240),
    subtitle: `[rule proposal · based on ${r.basedOnCount} decisions]`,
    waitingGuests: 0,
    searchTokens: buildSearchTokens([r.ruleProposalId, r.text, 'rule', 'regel', 'auto']),
  }
}

/**
 * Deterministic Arbio priority ranking over StaffInboxView.
 * Does NOT call any model: per docs/research/verify-gemini.json, urgency scales are more reliable
 * when derived directly from domain signals, waiting counts, SLAs, and escalation flags.
 */
export function rankInbox(
  inbox: StaffInboxView,
  options: { teamFilter?: TeamFilter; now?: IsoTime } = {},
): RankedInboxItem[] {
  const nowMs = Date.parse(options.now ?? inbox.updatedAt) || Date.now()
  const caseMap = new Map<CaseId, StaffCaseRow>(inbox.cases.map((c) => [c.caseId, c]))

  // Collect all teams associated with each case across open questions and open tickets (order-independent).
  const caseTeamsMap = new Map<CaseId, Set<Team>>()
  const addCaseTeam = (cid: CaseId, team: Team) => {
    let set = caseTeamsMap.get(cid)
    if (!set) {
      set = new Set<Team>()
      caseTeamsMap.set(cid, set)
    }
    set.add(team)
  }
  for (const q of inbox.questions) {
    for (const cid of q.caseIds) addCaseTeam(cid, q.team)
  }
  const ticketTeamMap = new Map<TicketId, Team>()
  for (const t of inbox.tickets) {
    ticketTeamMap.set(t.ticketId, t.team)
    if (t.status === 'closed') continue
    for (const cid of t.caseIds) addCaseTeam(cid, t.team)
  }

  const entries: { item: RankedInboxItem; teams: ReadonlySet<Team> }[] = []
  for (const q of inbox.questions) {
    entries.push({ item: rankQuestion(q, nowMs, caseMap), teams: new Set([q.team]) })
  }
  for (const c of inbox.cases) {
    if (c.status !== 'resolved') {
      const teams = caseTeamsMap.get(c.caseId) ?? EMPTY_TEAMS
      entries.push({ item: rankCase(c, nowMs, teams), teams })
    }
  }
  for (const issue of inbox.issues) {
    if (issue.status === 'open') {
      const teams = new Set<Team>()
      for (const cid of issue.caseIds) {
        const linked = caseTeamsMap.get(cid)
        if (linked) for (const t of linked) teams.add(t)
      }
      entries.push({ item: rankIssue(issue, nowMs, teams), teams })
    }
  }
  for (const t of inbox.tickets) {
    if (t.status !== 'closed') {
      entries.push({ item: rankTicket(t, nowMs), teams: new Set([t.team]) })
    }
  }
  for (const n of inbox.notices) {
    const teams = new Set<Team>()
    if (n.caseId) {
      const linked = caseTeamsMap.get(n.caseId)
      if (linked) for (const t of linked) teams.add(t)
    }
    if (n.ticketId) {
      const ticketTeam = ticketTeamMap.get(n.ticketId)
      if (ticketTeam) teams.add(ticketTeam)
    }
    entries.push({ item: rankNotice(n, nowMs, caseMap, teams), teams })
  }
  for (const r of inbox.ruleProposals) {
    entries.push({ item: rankRuleProposal(r), teams: EMPTY_TEAMS })
  }

  const team = options.teamFilter
  const filtered =
    team && team !== 'all'
      ? entries.filter((entry) => entry.item.tier === 0 || entry.teams.has(team)).map((entry) => entry.item)
      : entries.map((entry) => entry.item)

  return filtered.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier
    if (a.score !== b.score) return b.score - a.score
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0
  })
}

/** Selects the next item in ranked priority order after the currently focused key (wrapping around). */
export function pickNextUrgent(ranked: readonly RankedInboxItem[], currentKey?: string): RankedInboxItem | undefined {
  if (ranked.length === 0) return undefined
  if (!currentKey) return ranked[0]
  const idx = ranked.findIndex((item) => item.key === currentKey)
  return idx >= 0 ? ranked[(idx + 1) % ranked.length] : ranked[0]
}

/** Selects the previously visited item from client history, or the preceding item in the ranked list. */
export function pickPrevItem(
  ranked: readonly RankedInboxItem[],
  currentKey?: string,
  recentKeys?: readonly string[],
): RankedInboxItem | undefined {
  if (ranked.length === 0) return undefined
  const byKey = new Map(ranked.map((item) => [item.key, item]))
  if (recentKeys && recentKeys.length > 0) {
    for (let i = recentKeys.length - 1; i >= 0; i--) {
      const candidate = recentKeys[i]
      if (candidate !== currentKey && byKey.has(candidate)) return byKey.get(candidate)
    }
  }
  if (!currentKey) return ranked[0]
  const idx = ranked.findIndex((item) => item.key === currentKey)
  if (idx === -1) return ranked[0]
  if (idx > 0) return ranked[idx - 1]
  return ranked[ranked.length - 1]
}

function countFilteredQueue(ranked: readonly RankedInboxItem[]): { questionsOpen: number; waitingGuests: number } {
  let questionsOpen = 0
  const waitingCaseIds = new Set<string>()
  let extraWaiting = 0
  for (const item of ranked) {
    if (item.kind === 'question') {
      questionsOpen++
      for (const cid of item.caseIds) waitingCaseIds.add(cid)
      if (item.waitingGuests > item.caseIds.length) {
        extraWaiting += item.waitingGuests - item.caseIds.length
      }
    } else if (item.kind === 'case' && item.waitingGuests > 0) {
      waitingCaseIds.add(item.id)
    }
  }
  return { questionsOpen, waitingGuests: waitingCaseIds.size + extraWaiting }
}

/** Builds a concise 1-2 sentence spoken/display summary for the focused item or top urgent queue item. */
export function buildSpokenBrief(
  inbox: StaffInboxView,
  ranked: readonly RankedInboxItem[],
  focused: FocusedUiItem | undefined,
  language: LanguageTag,
  options?: { teamFilter?: TeamFilter },
): { text: string; item?: RankedInboxItem } {
  const de = language.toLowerCase().startsWith('de')
  const totalRankable =
    inbox.questions.length +
    inbox.cases.filter((c) => c.status !== 'resolved').length +
    inbox.issues.filter((i) => i.status === 'open').length +
    inbox.tickets.filter((t) => t.status !== 'closed').length +
    inbox.notices.length +
    inbox.ruleProposals.length
  const isFiltered =
    (options?.teamFilter !== undefined && options.teamFilter !== 'all') || ranked.length < totalRankable

  const focusedKey = focused ? itemKey(focused.kind, focused.id) : undefined
  const active = (focusedKey ? ranked.find((r) => r.key === focusedKey) : undefined) ?? ranked[0]

  if (!active) {
    if (isFiltered && (totalRankable > 0 || inbox.counts.questionsOpen > 0 || inbox.counts.waitingGuests > 0)) {
      return {
        text: de
          ? 'Keine Einträge für den aktuellen Teamfilter.'
          : 'No items match the current team filter.',
      }
    }
    return {
      text: de
        ? 'Der Posteingang ist leer. Aktuell wartet kein Fall auf eine Entscheidung.'
        : 'The inbox is clear. No cases are waiting for a decision right now.',
    }
  }

  if (active.kind === 'question') {
    const q = inbox.questions.find((item) => item.questionId === active.id)
    if (q) {
      const amountText = q.amount
        ? de
          ? ` Betrag: ${(q.amount.amountMinor / 100).toFixed(2).replace(/\.00$/, '')} Euro.`
          : ` Amount: ${(q.amount.amountMinor / 100).toFixed(2).replace(/\.00$/, '')} euros.`
        : ''
      const proposalText = q.proposal
        ? de
          ? ` Vorschlag: ${q.proposal.answer}.`
          : ` Proposal: ${q.proposal.answer}.`
        : ''
      const text = de
        ? `${q.waitingGuests} ${q.waitingGuests === 1 ? 'Gast wartet' : 'Gäste warten'} (${q.scopeLabel}). ${q.text}${amountText}${proposalText}`
        : `${q.waitingGuests} ${q.waitingGuests === 1 ? 'guest waiting' : 'guests waiting'} (${q.scopeLabel}). ${q.text}${amountText}${proposalText}`
      return { text, item: active }
    }
  }

  const { questionsOpen, waitingGuests } = isFiltered
    ? countFilteredQueue(ranked)
    : { questionsOpen: inbox.counts.questionsOpen, waitingGuests: inbox.counts.waitingGuests }

  const queuePrefix = de
    ? `${questionsOpen} ${questionsOpen === 1 ? 'offene Entscheidung' : 'offene Entscheidungen'}, ${waitingGuests} ${waitingGuests === 1 ? 'wartender Gast' : 'wartende Gäste'}.`
    : `${questionsOpen} ${questionsOpen === 1 ? 'open decision' : 'open decisions'}, ${waitingGuests} ${waitingGuests === 1 ? 'waiting guest' : 'waiting guests'}.`

  return {
    text: `${queuePrefix} ${active.title}.`,
    item: active,
  }
}
