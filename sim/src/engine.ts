/**
 * Replay engine: simulated clock from the snapshot, play / pause / speed / jump to the next event,
 * one situation or several. Before each event it moves the server clock, then delivers the event.
 * Delivery is idempotent by id. Conditional events are decided by their rule (fire / skip / wait / ask);
 * the operator can override every rule.
 */
import type { SimApi } from './api.ts'
import { diffObservations } from './diff.ts'
import { RULES } from './rules.ts'
import type { ConditionRule, EventView, ReplaySnapshot, RuleDecision, SimObservation, Timeline, TimelineEvent } from './types.ts'

export interface EngineOptions {
  timeline: Timeline
  api: SimApi
  rules?: ConditionRule[]
  start?: string
  /** Simulated minutes per real second. */
  speed?: number
  /** Real milliseconds between ticks while playing. */
  tickMs?: number
  /** Move the server clock at least every N simulated minutes while time passes without events. */
  clockSyncMinutes?: number
}

/** All pack instants are Berlin/Vienna in late November / early December: +01:00. */
export function toIso(ms: number): string {
  return new Date(ms + 3_600_000).toISOString().replace(/\.\d{3}Z$/, '+01:00')
}

const ms = (iso: string) => Date.parse(iso)

export class ReplayEngine {
  readonly timeline: Timeline
  private api: SimApi
  private rules: Map<string, ConditionRule>
  private start: number
  private simNow: number
  private serverClock: number
  private running = false
  private speed: number
  private tickMs: number
  private syncMs: number
  private lastSync = 0
  private selected: Set<string>
  private views = new Map<string, EventView>()
  private delivered = new Set<string>()
  private observation: SimObservation | null = null
  private lastChanges: EventView['changes'] = []
  private lastEventId: string | null = null
  private log: { at: string; text: string }[] = []
  private error: string | null = null
  private timer: ReturnType<typeof setInterval> | null = null
  private queue: Promise<void> = Promise.resolve()
  private listeners = new Set<(s: ReplaySnapshot) => void>()

  constructor(opts: EngineOptions) {
    this.timeline = opts.timeline
    this.api = opts.api
    this.rules = new Map((opts.rules ?? RULES).map((r) => [r.eventId, r]))
    this.start = ms(opts.start ?? opts.timeline.snapshot)
    this.simNow = this.start
    this.serverClock = this.start
    this.speed = opts.speed ?? 1
    this.tickMs = opts.tickMs ?? 250
    this.syncMs = (opts.clockSyncMinutes ?? 10) * 60_000
    this.selected = new Set(opts.timeline.situations.map((s) => s.id))
    this.resetViews()
  }

  // ---- public API (all mutating calls are serialised) -------------------------------------------

  onChange(fn: (s: ReplaySnapshot) => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  snapshot(): ReplaySnapshot {
    return {
      now: toIso(this.simNow),
      running: this.running,
      speed: this.speed,
      selected: [...this.selected],
      target: this.api.target,
      events: this.timeline.events.map((e) => this.views.get(e.id)!),
      observation: this.observation,
      lastChanges: this.lastChanges,
      lastEventId: this.lastEventId,
      log: this.log.slice(-50),
      error: this.error,
    }
  }

  reset(): Promise<void> {
    return this.serial(async () => {
      this.stopTimer()
      this.running = false
      const res = await this.api.reset({ now: toIso(this.start) })
      this.simNow = this.start
      this.serverClock = res.now ? Math.max(this.start, ms(res.now)) : this.start
      this.lastSync = this.start
      this.delivered.clear()
      this.resetViews()
      this.lastChanges = []
      this.lastEventId = null
      this.log = []
      this.error = null
      this.observation = await this.api.observe()
      this.note('Reset to the snapshot.')
    })
  }

  play(): void {
    if (this.running) return
    this.running = true
    this.timer = setInterval(() => void this.serial(() => this.advanceInternal(this.tickMs)), this.tickMs)
    this.emit()
  }

  pause(): void {
    this.running = false
    this.stopTimer()
    this.emit()
  }

  setSpeed(minutesPerSecond: number): void {
    if (!Number.isFinite(minutesPerSecond) || minutesPerSecond <= 0 || minutesPerSecond > 24 * 60) return
    this.speed = minutesPerSecond
    this.emit()
  }

  select(situationIds: string[]): void {
    const known = new Set(this.timeline.situations.map((s) => s.id))
    this.selected = new Set(situationIds.filter((id) => known.has(id)))
    this.emit()
  }

  /** Advance simulated time by a real duration at the current speed (also used by tests). */
  advance(realMs: number): Promise<void> {
    return this.serial(() => this.advanceInternal(realMs))
  }

  /** Jump to the next selected event that is still open and process it. */
  next(): Promise<void> {
    return this.serial(async () => {
      await this.recheckWaiting()
      const ev = this.timeline.events.find((e) => this.selected.has(e.situationId) && this.views.get(e.id)!.status === 'pending')
      if (!ev) return this.note('No more events in the selected situations.')
      await this.moveClock(Math.max(this.simNow, ms(ev.at)))
      await this.process(this.views.get(ev.id)!)
    })
  }

  /** Operator override: 'fire' or 'skip' this conditional event, or 'auto' to go back to the rule. */
  decide(eventId: string, decision: 'fire' | 'skip' | 'auto'): Promise<void> {
    return this.serial(async () => {
      const v = this.views.get(eventId)
      if (!v || v.status === 'delivered') return
      v.override = decision === 'auto' ? null : decision
      if (v.status === 'skipped' && decision !== 'skip') v.status = 'pending'
      this.note(`Operator: ${eventId} -> ${decision}.`)
      // Due now (waiting, asking, or already in the past): apply at once.
      if (v.status === 'waiting' || v.status === 'asking' || (v.status === 'pending' && ms(v.event.at) <= this.simNow)) await this.process(v)
    })
  }

  /** Deliver one event regardless of time (retry after a failure, or a manual push). */
  deliverNow(eventId: string): Promise<void> {
    return this.serial(async () => {
      const v = this.views.get(eventId)
      if (v) await this.deliver(v, 'manual')
    })
  }

  stop(): void {
    this.stopTimer()
  }

  // ---- internals ----------------------------------------------------------------------------------

  private serial(fn: () => Promise<void>): Promise<void> {
    const run = this.queue.then(fn).catch((err) => {
      this.error = String(err instanceof Error ? err.message : err)
      this.note(`Error: ${this.error}`)
    })
    this.queue = run.then(() => this.emit())
    return this.queue
  }

  private stopTimer(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  private resetViews(): void {
    this.views = new Map(
      this.timeline.events.map((event) => [
        event.id,
        { event, status: 'pending', decision: null, override: null, deliveredAt: null, response: null, changes: [] } satisfies EventView,
      ]),
    )
  }

  private emit(): void {
    const s = this.snapshot()
    for (const fn of this.listeners) fn(s)
  }

  private note(text: string): void {
    this.log.push({ at: toIso(this.simNow), text })
  }

  private async advanceInternal(realMs: number): Promise<void> {
    const target = this.simNow + (realMs / 1000) * this.speed * 60_000
    for (;;) {
      const due = this.timeline.events.find(
        (e) => this.selected.has(e.situationId) && this.views.get(e.id)!.status === 'pending' && ms(e.at) <= target,
      )
      if (!due) break
      await this.moveClock(Math.max(this.simNow, ms(due.at)))
      // Conditions that were waiting may have become true in the meantime: they go first, in time order.
      await this.recheckWaiting()
      await this.process(this.views.get(due.id)!)
      if (this.views.get(due.id)!.status === 'asking') return // paused for the operator
    }
    await this.moveClock(target)
    await this.recheckWaiting()
  }

  private async moveClock(to: number): Promise<void> {
    if (to > this.simNow) this.simNow = to
    // Always before an event; otherwise every syncMs of simulated time so time-based work runs on the server.
    if (this.simNow > this.serverClock && (this.simNow - this.lastSync >= this.syncMs || this.pendingAt(this.simNow))) {
      const res = await this.api.clock({ now: toIso(this.simNow) })
      if (!res.ok) throw new Error(`server refused clock ${toIso(this.simNow)}`)
      this.serverClock = this.simNow
      this.lastSync = this.simNow
      this.observation = await this.api.observe()
    }
  }

  /** True if an open event is due exactly now (the clock must be on the server before it is delivered). */
  private pendingAt(t: number): boolean {
    return this.timeline.events.some((e) => this.selected.has(e.situationId) && ms(e.at) === t && ['pending', 'waiting'].includes(this.views.get(e.id)!.status))
  }

  private ruleDecision(v: EventView): RuleDecision {
    if (v.override) return { verdict: v.override, reason: 'Decided by the operator.' }
    const rule = this.rules.get(v.event.id)
    if (!rule) return { verdict: 'ask', reason: 'No rule for this condition.' }
    if (!this.observation) return { verdict: 'ask', reason: 'No observation from the server yet.' }
    const d = rule.decide(this.observation, { event: v.event, now: this.simNow, timeline: this.timeline, delivered: this.delivered })
    if (d.verdict === 'wait' && rule.deadline && this.simNow > ms(rule.deadline)) return { verdict: 'skip', reason: `Deadline ${rule.deadline.slice(0, 16).replace('T', ' ')} passed: ${d.reason}` }
    return d
  }

  private async process(v: EventView): Promise<void> {
    if (v.status === 'delivered' || (v.status === 'skipped' && v.override !== 'fire')) return
    if (!v.event.condition) return this.deliver(v, 'scheduled')
    if (!this.observation) this.observation = await this.api.observe()
    const d = this.ruleDecision(v)
    v.decision = d
    switch (d.verdict) {
      case 'fire':
        return this.deliver(v, 'condition met')
      case 'skip':
        v.status = 'skipped'
        this.note(`${v.event.id} skipped: ${d.reason}`)
        return
      case 'wait':
        if (v.status !== 'waiting') this.note(`${v.event.id} waits: ${d.reason}`)
        v.status = 'waiting'
        return
      case 'ask':
        v.status = 'asking'
        this.note(`${v.event.id} needs a decision: ${d.reason}`)
        this.running = false
        this.stopTimer()
        return
    }
  }

  private async recheckWaiting(): Promise<void> {
    const waiting = [...this.views.values()].filter((v) => v.status === 'waiting' && this.selected.has(v.event.situationId))
    if (!waiting.length) return
    this.observation = await this.api.observe()
    for (const v of waiting) await this.process(v)
  }

  private async deliver(v: EventView, why: string): Promise<void> {
    if (this.delivered.has(v.event.id)) return // idempotent by id
    this.delivered.add(v.event.id)
    const at = toIso(Math.max(this.simNow, ms(v.event.at)))
    const before = this.observation
    try {
      const { id, situationId, kind, by, text, refs } = v.event
      const res = await this.api.event({ id, situationId, at, kind, by, text, refs })
      v.response = { ok: res.ok, ...(res.reason ? { reason: res.reason } : {}), caseIds: [...(res.caseIds ?? [])] }
      v.status = 'delivered'
      v.deliveredAt = at
      this.observation = await this.api.observe()
      v.changes = diffObservations(before, this.observation)
      this.lastChanges = v.changes
      this.lastEventId = v.event.id
      this.note(`${v.event.id} delivered (${why}): ${v.changes.length} change(s).`)
    } catch (err) {
      this.delivered.delete(v.event.id)
      v.status = 'failed'
      throw err
    }
  }
}

export type { TimelineEvent }
