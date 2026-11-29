import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { nameRules } from '../security/dictionary'
import { applyRules, GENERIC_RULES, matchForm, PLACEHOLDER, type Rule } from '../security/patterns'
import type { EventEnvelope, NewEvent } from '../../core/contracts/events'
import {
  asId,
  isoTime,
  type BuildingId,
  type CaseId,
  type Clock,
  type IdGenerator,
  type IdKinds,
  type QuestionId,
  type ReservationId,
  type RuleProposalId,
  type StaffId,
  type TicketId,
  type UnitId,
} from '../../core/contracts/ids'
import type { PolicyRules } from '../../core/contracts/policy'
import type { StaffAnswerDraft } from '../../core/contracts/ports'
import type { Directory } from '../../core/contracts/reference'
import type { RateLimiter, RedactedText, Redactor, TokenService } from '../../core/contracts/security'
import type { CaseState, QuestionState, RuleProposalState, WorldState } from '../../core/contracts/state'
import type {
  IssueRow,
  QuestionCard,
  RuleProposalCard,
  StaffCaseRow,
  StaffInboxView,
  StaffNotice,
  TicketRow,
} from '../../core/contracts/views'

const hash = (value: string) => createHash('sha256').update(value).digest()

export interface DemoCaseDetail {
  caseId: string
  unitLabel: string
  buildingName: string
  category: string | null
  status: string
  handledBy: 'assistant' | 'team'
  signals: string[]
  summary: string[]
  transcript: { id: string; from: string; text: string; at: string }[]
  notes: { at: string; text: string }[]
}

export interface DemoSnapshot {
  inbox: StaffInboxView
  caseDetails: Record<string, DemoCaseDetail>
  recentEvents: { seq: number; at: string; type: string; summary: string }[]
}

export function createStaffVoiceNavDemoFixture(options: {
  clock?: Clock
  language?: 'de' | 'en'
  secondFactorPasscode?: string
} = {}) {
  const clock = options.clock ?? { now: () => new Date() }
  const language = options.language ?? 'en'
  const passcode = options.secondFactorPasscode ?? randomBytes(3).toString('hex')
  const passcodeDigest = hash(passcode)

  const staffSession = randomBytes(32).toString('base64url')
  const staffHash = hash(staffSession)
  const staffId = asId<StaffId>('staff-demo-cs')
  const expiresAt = isoTime(new Date(clock.now().getTime() + 4 * 3_600_000))

  let seqCounter = 0
  const ids: IdGenerator = {
    next<K extends keyof IdKinds>(kind: K): IdKinds[K] {
      return asId<IdKinds[K]>(`${kind}-demo-${++seqCounter}`)
    },
  }

  const tokens: Pick<TokenService, 'verifyStaffSession' | 'checkStaffPasscode'> = {
    verifyStaffSession(sessionId) {
      if (
        sessionId.length === staffSession.length &&
        clock.now().getTime() < Date.parse(expiresAt) &&
        timingSafeEqual(hash(sessionId), staffHash)
      ) {
        return { staffId }
      }
      return undefined
    },
    checkStaffPasscode(candidate) {
      const candDigest = hash(candidate.trim())
      return timingSafeEqual(candDigest, passcodeDigest)
    },
  }

  const budgets = new Map<string, { windowStart: number; used: number }>()
  const rateLimiter: RateLimiter = {
    take(key, cost = 1) {
      const now = clock.now().getTime()
      const prev = budgets.get(key)
      const bucket = prev && now < prev.windowStart + 60_000 ? prev : { windowStart: now, used: 0 }
      if (bucket.used + cost > 60) {
        return { ok: false, retryAfterSeconds: Math.ceil((bucket.windowStart + 60_000 - now) / 1000) }
      }
      budgets.set(key, { windowStart: bucket.windowStart, used: bucket.used + cost })
      return { ok: true }
    },
  }

  const demoSecretRule: Rule = {
    pattern:
      /((?<![\p{L}\p{M}])(?:door[- ]?code|tu\u0308?e?rcode|zugangscode|access[- ]?code|lockbox[- ]?code|pin|wifi[- ]?password|wlan[- ]?passwort)[\s:=#"'„“(]{0,4}(?:(?:ist|lautet|war|is|was)[\s:]{1,2})?["'„“(]?)[^\s"',;)]+/giu,
    replacement: `$1${PLACEHOLDER.secret}`,
  }
  const demoRedactorRules: readonly Rule[] = [
    demoSecretRule,
    ...nameRules(['Maria Muster', 'Lukas Weber', 'Elena Rossi', 'Thomas Berg'], PLACEHOLDER.guestName),
    ...GENERIC_RULES,
  ]
  const redactFn = (raw: string): RedactedText =>
    applyRules(matchForm(typeof raw === 'string' ? raw : ''), demoRedactorRules).normalize('NFC') as RedactedText

  const redactor: Redactor = {
    generic: redactFn,
    forReservation: () => redactFn,
  }

  const policyRules = {
    money: {
      autoApproveMaxPerCase: { amountMinor: 2500, currency: 'EUR' },
      autoApproveMaxPerReservation: { amountMinor: 5000, currency: 'EUR' },
      maxShareOfReservationTotal: 0.5,
      perCategory: {},
      staffSecondFactorAbove: { amountMinor: 10000, currency: 'EUR' },
      approvalTeam: 'guest_experience',
      seniorApprovalAbove: { amountMinor: 20000, currency: 'EUR' },
      seniorApprovalTeam: 'finance',
      fixFirst: true,
    },
  } as unknown as PolicyRules

  const bMitte = asId<BuildingId>('B-MITTE')
  const bNord = asId<BuildingId>('B-NORD')

  function seedState(): {
    world: WorldState
    extraNotes: Record<string, { at: string; text: string }[]>
    issues: IssueRow[]
    tickets: TicketRow[]
    notices: StaffNotice[]
    eventFeed: { seq: number; at: string; type: string; summary: string }[]
  } {
    const baseMs = clock.now().getTime()
    const t = (offsetMin: number) => isoTime(new Date(baseMs + offsetMin * 60_000))

    const c4B = asId<CaseId>('C-4B')
    const c4C = asId<CaseId>('C-4C')
    const c02 = asId<CaseId>('C-02')
    const c6A = asId<CaseId>('C-6A')

    const qBoiler = asId<QuestionId>('Q-BOILER')
    const qValve = asId<QuestionId>('Q-VALVE')
    const q2FA = asId<QuestionId>('Q-2FA')
    const rWifi = asId<RuleProposalId>('R-WIFI')

    const makeCase = (input: {
      id: CaseId
      resId: string
      unitId: string
      buildingId: BuildingId
      lang: string
      status: CaseState['status']
      owner: CaseState['owner']
      category: string
      summary: string[]
      signals: CaseState['signals']
      questionIds: QuestionId[]
      transcript: CaseState['transcript']
      openedMinAgo: number
    }): CaseState => ({
      id: input.id,
      reservationId: asId<ReservationId>(input.resId),
      unitId: asId<UnitId>(input.unitId),
      buildingId: input.buildingId,
      channel: 'web',
      language: input.lang,
      status: input.status,
      owner: input.owner,
      playbookId: input.category,
      category: input.category,
      facts: {},
      factHistory: [],
      guestSummary: input.summary,
      tone: input.signals.some((s) => s.kind === 'negative_tone') ? 'frustrated' : 'calm',
      wantsHuman: input.owner.kind === 'staff',
      transcript: input.transcript,
      notes: [],
      issueKeys: [],
      media: [],
      selfHelp: [],
      ticketIds: [],
      questionIds: input.questionIds,
      compensation: [],
      systemActions: [],
      verifications: [],
      signals: input.signals,
      resolution: { reopenCount: 0 },
      guestContactCount: input.transcript.filter((m) => m.from === 'guest').length,
      openedAt: t(-input.openedMinAgo),
      lastGuestActivityAt: t(-Math.max(2, Math.floor(input.openedMinAgo / 2))),
      lastSeq: 1,
      source: 'guest',
    })

    const cases: Record<CaseId, CaseState> = {
      [c4B]: makeCase({
        id: c4B,
        resId: 'RES-4B',
        unitId: 'U-4B',
        buildingId: bMitte,
        lang: language,
        status: 'waiting_staff',
        owner: { kind: 'agent' },
        category: 'hot_water',
        summary: ['No hot water in shower or sink since 07:30', 'Plumber dispatched for Building Mitte boiler'],
        signals: [{ kind: 'long_wait', level: 1, at: t(-18), evidence: 'Waiting > 15m on compensation call' }],
        questionIds: [qBoiler],
        transcript: [
          { id: asId('m-4b-1'), from: 'guest', text: 'Morning, the shower water in Unit 4B is completely ice cold.', at: t(-42), mediaIds: [] },
          { id: asId('m-4b-2'), from: 'agent', text: 'I checked Building Mitte — our technician is already en route for the central boiler. Let me confirm a goodwill credit with our team.', at: t(-38), mediaIds: [] },
        ],
        openedMinAgo: 42,
      }),
      [c4C]: makeCase({
        id: c4C,
        resId: 'RES-4C',
        unitId: 'U-4C',
        buildingId: bMitte,
        lang: language,
        status: 'waiting_staff',
        owner: { kind: 'agent' },
        category: 'hot_water',
        summary: ['Same Building Mitte boiler outage affecting Unit 4C', 'Bundled under Q-BOILER'],
        signals: [],
        questionIds: [qBoiler],
        transcript: [
          { id: asId('m-4c-1'), from: 'guest', text: 'Hi, we also have no hot water in 4C before our meeting.', at: t(-31), mediaIds: [] },
          { id: asId('m-4c-2'), from: 'agent', text: 'Our heating technician is on the way for the building boiler. Checking a goodwill credit for your stay right now.', at: t(-29), mediaIds: [] },
        ],
        openedMinAgo: 31,
      }),
      [c02]: makeCase({
        id: c02,
        resId: 'RES-02',
        unitId: 'U-02',
        buildingId: bMitte,
        lang: language,
        status: 'waiting_staff',
        owner: { kind: 'agent' },
        category: 'tap',
        summary: ['Kitchen tap dripping steadily; guest willing to close shut-off valve if told where it is'],
        signals: [{ kind: 'repeat_contact', level: 1, at: t(-12), evidence: '2nd message from guest' }],
        questionIds: [qValve],
        transcript: [
          { id: asId('m-02-1'), from: 'guest', text: 'The tap in Studio 02 keeps dripping. Where is the shut-off valve?', at: t(-25), mediaIds: [] },
          { id: asId('m-02-2'), from: 'agent', text: 'Checking the exact valve location for Studio 02 with our local team.', at: t(-24), mediaIds: [] },
        ],
        openedMinAgo: 25,
      }),
      [c6A]: makeCase({
        id: c6A,
        resId: 'RES-6A',
        unitId: 'U-6A',
        buildingId: bNord,
        lang: language,
        status: 'handed_over',
        owner: { kind: 'staff', staffId },
        category: 'heating',
        summary: ['Penthouse 6A radiator leak; guest relocated to hotel last night, requesting €240 reimbursement'],
        signals: [{ kind: 'negative_tone', level: 2, at: t(-20), evidence: 'Escalated reimbursement request' }],
        questionIds: [q2FA],
        transcript: [
          { id: asId('m-6a-1'), from: 'guest', text: 'Please confirm the €240 reimbursement for last night’s hotel invoice.', at: t(-35), mediaIds: [] },
        ],
        openedMinAgo: 55,
      }),
    }

    const questions: Record<QuestionId, QuestionState> = {
      [qBoiler]: {
        id: qBoiler,
        caseIds: [c4B, c4C],
        kind: 'approval',
        subject: { kind: 'compensation', ruleId: 'comp_hot_water' },
        team: 'guest_experience',
        urgency: 'now',
        text: 'Approve €40 hot water outage credit per affected stay in Building Mitte?',
        why: 'Central boiler outage confirmed; €40 exceeds €25 autonomous per-case cap.',
        proposal: { answer: 'Approve €40 credit', basis: '3 matching Building Mitte precedents' },
        bundleKey: 'hot_water_credit_b_mitte',
        amount: { amountMinor: 4000, currency: 'EUR' },
        scopeHint: { level: 'building', buildingId: bMitte },
        status: 'open',
        askedAt: t(-28),
      },
      [qValve]: {
        id: qValve,
        caseIds: [c02],
        kind: 'knowledge',
        subject: { kind: 'unit_attribute', attributeKey: 'water.main_valve_location', unitId: asId<UnitId>('U-02') },
        team: 'local_ops',
        urgency: 'now',
        text: 'Where is the main water shut-off valve in Studio 02?',
        why: 'Missing from Studio 02 unit record.',
        options: [
          'Cabinet under bathroom sink',
          'Hallway utility closet',
          'Basement meter room',
        ],
        bundleKey: 'valve_studio_02',
        knowledgeKey: 'water.main_valve_location',
        scopeHint: { level: 'unit', unitId: asId<UnitId>('U-02'), buildingId: bMitte },
        status: 'open',
        askedAt: t(-22),
      },
      [q2FA]: {
        id: q2FA,
        caseIds: [c6A],
        kind: 'approval',
        subject: { kind: 'compensation', ruleId: 'comp_relocation' },
        team: 'finance',
        urgency: 'now',
        text: 'Approve €240 hotel reimbursement for Penthouse 6A?',
        why: 'Exceeds €100 staff second-factor threshold (requires 2FA passcode).',
        proposal: { answer: 'Approve €240 reimbursement', basis: 'Verified hotel invoice' },
        bundleKey: 'hotel_reimburse_6a',
        amount: { amountMinor: 24000, currency: 'EUR' },
        scopeHint: { level: 'case' as never },
        status: 'open',
        askedAt: t(-19),
      },
    }
    // Ensure valid KnowledgeScope on q2FA
    questions[q2FA].scopeHint = { level: 'unit', unitId: asId<UnitId>('U-6A'), buildingId: bNord }

    const ruleProposals: Record<RuleProposalId, RuleProposalState> = {
      [rWifi]: {
        id: rWifi,
        basedOn: [],
        text: 'Auto-approve up to €30 credit for verified Wi-Fi outages > 3 hours?',
        effect: { kind: 'auto_approve_compensation', category: 'wifi', max: { amountMinor: 3000, currency: 'EUR' } },
        status: 'proposed',
        proposedAt: t(-90),
      },
    }

    const issues: IssueRow[] = [
      {
        issueKey: 'iss-lock-3b',
        kind: 'device_offline',
        category: 'access',
        priority: 'emergency',
        summary: 'Smart lock offline 25 min before guest arrival',
        unitLabel: 'Unit 3B',
        buildingName: 'Building Nord',
        actBy: t(25),
        status: 'open',
        caseIds: [],
      },
    ]

    const tickets: TicketRow[] = [
      {
        ticketId: asId<TicketId>('T-BOILER'),
        title: 'Central boiler pressure fault',
        team: 'maintenance',
        scope: { level: 'building', buildingId: bMitte },
        scopeLabel: 'Building Mitte',
        priority: 'high',
        status: 'dispatched',
        nextStep: 'Confirm technician ETA (16:00) with waiting guests',
        owner: 'staff',
        contractorName: 'Haustechnik Berlin GmbH',
        dueBy: t(35),
        caseIds: [c4B, c4C],
      },
    ]

    const notices: StaffNotice[] = [
      {
        id: 'N-WAIT-4B',
        kind: 'long_wait',
        text: '2 guests in Building Mitte waiting > 25m on hot-water compensation call',
        at: t(-10),
        caseId: c4B,
      },
    ]

    return {
      world: {
        seq: 12,
        cases,
        tickets: {},
        questions,
        knowledge: {},
        ruleProposals,
        issues: {},
        devices: {},
        effects: {},
        approvedRules: [],
      },
      extraNotes: { [c4B]: [], [c4C]: [], [c02]: [], [c6A]: [] },
      issues,
      tickets,
      notices,
      eventFeed: [
        { seq: 12, at: t(-10), type: 'question.asked', summary: 'Bundled Q-BOILER blocking Unit 4B & Unit 4C (€40)' },
      ],
    }
  }

  let state = seedState()
  const eventLog: EventEnvelope[] = []

  const unitLabels: Record<string, { unitLabel: string; buildingName: string }> = {
    'C-4B': { unitLabel: 'Unit 4B', buildingName: 'Building Mitte' },
    'C-4C': { unitLabel: 'Unit 4C', buildingName: 'Building Mitte' },
    'C-02': { unitLabel: 'Studio 02', buildingName: 'Building Mitte' },
    'C-6A': { unitLabel: 'Penthouse 6A', buildingName: 'Building Nord' },
  }

  const scopeLabels: Record<string, string> = {
    'Q-BOILER': 'Building Mitte',
    'Q-VALVE': 'Studio 02',
    'Q-2FA': 'Penthouse 6A',
  }

  function buildInbox(): StaffInboxView {
    const now = isoTime(clock.now())
    const openQuestions: QuestionCard[] = Object.values(state.world.questions)
      .filter((q) => q.status === 'open')
      .map((q) => ({
        questionId: q.id,
        kind: q.kind,
        team: q.team,
        urgency: q.urgency,
        text: q.text,
        why: q.why,
        context: q.caseIds.map((cid) => {
          const meta = unitLabels[cid]
          const c = state.world.cases[cid]
          return `${meta?.unitLabel ?? cid}: ${c?.guestSummary[0] ?? ''}`
        }),
        ...(q.proposal ? { proposal: q.proposal } : {}),
        ...(q.options ? { options: q.options } : {}),
        ...(q.amount ? { amount: q.amount } : {}),
        waitingGuests: q.caseIds.length,
        waitingSince: q.askedAt,
        caseIds: q.caseIds,
        scopeHint: q.scopeHint,
        scopeLabel: scopeLabels[q.id] ?? 'Property',
      }))

    const caseRows: StaffCaseRow[] = Object.values(state.world.cases).map((c) => {
      const meta = unitLabels[c.id] ?? { unitLabel: c.unitId, buildingName: c.buildingId }
      return {
        caseId: c.id,
        unitLabel: meta.unitLabel,
        buildingName: meta.buildingName,
        category: c.category,
        status: c.status,
        headline: c.guestSummary[0] ?? 'Support case',
        handledBy: c.owner.kind === 'agent' ? 'assistant' : 'team',
        signals: c.signals.map((s) => s.kind),
        openedAt: c.openedAt,
        waitingSince: c.lastGuestActivityAt,
        source: c.source,
      }
    })

    const rules: RuleProposalCard[] = Object.values(state.world.ruleProposals)
      .filter((r) => r.status === 'proposed')
      .map((r) => ({
        ruleProposalId: r.id,
        text: r.text,
        basedOnCount: 5,
        proposedAt: r.proposedAt,
      }))

    const waitingGuests = openQuestions.reduce((sum, q) => sum + q.waitingGuests, 0)
    return {
      questions: openQuestions,
      cases: caseRows,
      tickets: state.tickets,
      notices: state.notices,
      ruleProposals: rules,
      issues: state.issues,
      counts: {
        openCases: caseRows.filter((c) => c.status !== 'resolved').length,
        waitingGuests,
        openTickets: state.tickets.filter((t) => t.status !== 'closed').length,
        questionsOpen: openQuestions.length,
      },
      updatedAt: now,
    }
  }

  async function submit(events: NewEvent[], when?: (world: WorldState) => boolean): Promise<EventEnvelope[]> {
    if (when && !when(state.world)) return []
    const envelopes: EventEnvelope[] = []
    for (const ev of events) {
      const at = isoTime(clock.now())
      const env: EventEnvelope = {
        id: ids.next('event'),
        seq: ++state.world.seq,
        at,
        actor: ev.actor,
        payload: ev.payload,
      }
      envelopes.push(env)
      const p = ev.payload

      if (p.type === 'question.answered') {
        const q = state.world.questions[p.questionId]
        if (q) {
          q.status = 'answered'
          for (const cid of q.caseIds) {
            const c = state.world.cases[cid]
            if (c) {
              c.status = 'open'
              c.owner = { kind: 'agent' }
              c.signals = []
              c.transcript.push({
                id: ids.next('message'),
                from: 'agent',
                text:
                  p.decision === 'approve'
                    ? `Great news — our team approved ${p.amount ? `€${(p.amount.amountMinor / 100).toFixed(0)}` : 'your request'} and I am applying it to your stay right now.`
                    : p.value
                      ? `Update from our local team: ${String(p.value)}. Let me know if that stops the drip!`
                      : `Update from our team: ${p.understoodAs}`,
                at,
                mediaIds: [],
              })
            }
          }
          state.notices = state.notices.filter((n) => !q.caseIds.includes(n.caseId as CaseId))
          state.eventFeed.unshift({
            seq: env.seq,
            at,
            type: p.type,
            summary: `${p.understoodAs} → unblocked ${q.caseIds.length} case(s) [scope: ${p.store.scope.level}]`,
          })
        }
      } else if (p.type === 'rule.decided') {
        const r = state.world.ruleProposals[p.ruleProposalId]
        if (r) {
          r.status = p.approved ? 'approved' : 'rejected'
          state.eventFeed.unshift({
            seq: env.seq,
            at,
            type: p.type,
            summary: `${p.approved ? 'Approved' : 'Rejected'} automation rule ${p.ruleProposalId}`,
          })
        }
      } else if (p.type === 'case.taken_over') {
        const c = state.world.cases[p.caseId]
        if (c) {
          c.owner = { kind: 'staff', staffId: p.staffId }
          c.status = 'handed_over'
          state.eventFeed.unshift({
            seq: env.seq,
            at,
            type: p.type,
            summary: `Staff took over ${unitLabels[p.caseId]?.unitLabel ?? p.caseId}`,
          })
        }
      } else if (p.type === 'staff.message_sent') {
        const c = state.world.cases[p.caseId]
        if (c) {
          c.transcript.push({
            id: p.messageId,
            from: 'staff',
            text: p.text,
            at,
            mediaIds: [],
          })
          state.eventFeed.unshift({
            seq: env.seq,
            at,
            type: p.type,
            summary: `Sent to ${unitLabels[p.caseId]?.unitLabel ?? p.caseId}: “${p.text}”`,
          })
        }
      } else if (p.type === 'case.returned_to_agent') {
        const c = state.world.cases[p.caseId]
        if (c) {
          c.owner = { kind: 'agent' }
          c.status = 'open'
          if (p.note) {
            state.extraNotes[p.caseId] = state.extraNotes[p.caseId] ?? []
            state.extraNotes[p.caseId].push({ at, text: p.note })
          }
          state.eventFeed.unshift({
            seq: env.seq,
            at,
            type: p.type,
            summary: `Returned ${unitLabels[p.caseId]?.unitLabel ?? p.caseId} to agent${p.note ? ` (${p.note})` : ''}`,
          })
        }
      }
    }
    state.eventFeed = state.eventFeed.slice(0, 25)
    eventLog.push(...envelopes)
    return envelopes
  }

  async function interpretStaffAnswer(input: { questionId: QuestionId; text?: string }): Promise<StaffAnswerDraft> {
    const raw = (input.text ?? '').trim()
    const q = state.world.questions[input.questionId]
    const amtMatch = raw.match(/(?:€\s*(\d+(?:[.,]\d{1,2})?)|(\d+(?:[.,]\d{1,2})?)\s*(?:€|eur|euro|euros))/i)
    const parsedMinor = amtMatch
      ? Math.round(Number((amtMatch[1] ?? amtMatch[2]).replace(',', '.')) * 100)
      : undefined
    const isReject = /\b(?:reject|deny|decline|ablehn|nein)\b/i.test(raw)
    const isApprove = !isReject && /\b(?:approve|accept|grant|give|genehmig|freigeb|ja|ok)\b/i.test(raw)

    const scopeLevel: 'case' | 'unit' | 'building' | 'global' =
      /\b(?:building|gebäude|haus)\b/i.test(raw)
        ? 'building'
        : /\b(?:unit|apartment|wohnung)\b/i.test(raw)
          ? 'unit'
          : /\b(?:global|everywhere|alle)\b/i.test(raw)
            ? 'global'
            : 'case'

    if (q?.kind === 'approval' || q?.kind === 'exception') {
      const decision = isReject ? 'reject' : isApprove || parsedMinor !== undefined ? 'approve' : 'approve'
      const amount =
        decision === 'approve'
          ? parsedMinor !== undefined
            ? { amountMinor: parsedMinor, currency: 'EUR' as const }
            : q.amount
          : undefined
      const amtLabel = amount ? ` €${(amount.amountMinor / 100).toFixed(2).replace(/\.00$/, '')}` : ''
      return {
        answerText: raw,
        understoodAs: `Understood: ${decision === 'approve' ? 'Approve' : 'Reject'}${amtLabel} (${scopeLevel} scope)`,
        decision,
        ...(amount ? { amount } : {}),
        suggestedStore: { as: scopeLevel === 'case' ? 'none' : 'precedent', scopeLevel },
      }
    }

    return {
      answerText: raw,
      understoodAs: `Understood: "${raw}"`,
      value: raw,
      suggestedStore: { as: scopeLevel === 'case' ? 'none' : 'fact', scopeLevel },
    }
  }

  function snapshot(): DemoSnapshot {
    const inbox = buildInbox()
    const caseDetails: Record<string, DemoCaseDetail> = {}
    for (const c of Object.values(state.world.cases)) {
      const meta = unitLabels[c.id] ?? { unitLabel: c.unitId, buildingName: c.buildingId }
      caseDetails[c.id] = {
        caseId: c.id,
        unitLabel: meta.unitLabel,
        buildingName: meta.buildingName,
        category: c.category,
        status: c.status,
        handledBy: c.owner.kind === 'agent' ? 'assistant' : 'team',
        signals: c.signals.map((s) => s.kind),
        summary: c.guestSummary,
        transcript: c.transcript.map((m) => ({ id: m.id, from: m.from, text: m.text, at: m.at })),
        notes: state.extraNotes[c.id] ?? [],
      }
    }
    return {
      inbox,
      caseDetails,
      recentEvents: state.eventFeed,
    }
  }

  function reset(): void {
    eventLog.length = 0
    state = seedState()
  }

  return {
    staffSession,
    passcode,
    tokens,
    rateLimiter,
    redactor,
    policyRules,
    clock,
    ids,
    directory: {
      getUnit(unitId: string) {
        const c = Object.values(state.world.cases).find((item) => item.unitId === unitId)
        return c ? { label: unitLabels[c.id]?.unitLabel ?? unitId } : undefined
      },
      getBuilding(buildingId: string) {
        const c = Object.values(state.world.cases).find((item) => item.buildingId === buildingId)
        return c ? { name: unitLabels[c.id]?.buildingName ?? buildingId } : undefined
      },
    } as Directory,
    playbooks: { byId: {}, list: [] } as never,
    engine: {
      world: () => state.world,
      eventsOfCase: (caseId: CaseId) => eventLog.filter(({ payload }) => 'caseId' in payload && payload.caseId === caseId),
      submit,
      interpretStaffAnswer,
    },
    core: {
      visibility: {
        staffInbox: () => buildInbox(),
      },
    },
    snapshot,
    reset,
  }
}
