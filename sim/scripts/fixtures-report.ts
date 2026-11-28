/**
 * Plays selected situations against a server and writes, per event, what the system did next to what
 * tests/situations/<id>.json expects after that event (expected.changesOnEvents). The verdict is a reading
 * job; this lines things up and logs slow server calls.
 *   node scripts/fixtures-report.ts [http://localhost:8787] [S01,S02,S04] [report.md] [skip|fire for operator questions]
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { loadTimeline } from '../src/timeline.ts'
import { httpSimApi } from '../src/api.ts'
import { ReplayEngine } from '../src/engine.ts'
import type { SimApi } from '../src/api.ts'

const FIXTURES = fileURLToPath(new URL('../../tests/situations/', import.meta.url))
const [target = 'http://localhost:8787', sel = 'S01,S02,S04', out = 'fixtures-report.md', askAnswer = 'skip'] = process.argv.slice(2)
const ids = sel.split(',')
const timeline = await loadTimeline()
const raw = httpSimApi(target, { timeoutMs: 590_000 })
// Log every slow call, so a hang can be placed.
const timed = <A, R>(name: string, fn: (req: A) => Promise<R>) => async (req: A): Promise<R> => {
  const t0 = Date.now()
  try {
    return await fn(req)
  } finally {
    const ms = Date.now() - t0
    if (ms > 3000) console.log(`slow ${name} ${(req as { id?: string; now?: string } | undefined)?.id ?? (req as { now?: string } | undefined)?.now ?? ''} ${ms} ms`)
  }
}
const api: SimApi = { target: raw.target, clock: timed('clock', raw.clock), event: timed('event', raw.event), observe: () => timed('observe', () => raw.observe())(undefined), reset: timed('reset', raw.reset) }
const engine = new ReplayEngine({ timeline, api })
engine.select(ids)
await engine.reset()
const asked: string[] = []
for (let i = 0; i < 400; i++) {
  const s = engine.snapshot()
  if (s.error) {
    console.log('engine error:', s.error)
    break
  }
  const asking = s.events.find((e: { status: string }) => e.status === 'asking')
  if (asking) {
    asked.push(asking.event.id)
    await engine.decide(asking.event.id, askAnswer as 'fire' | 'skip')
    continue
  }
  if (!s.events.some((e: { status: string; event: { situationId: string } }) => e.status === 'pending' && ids.includes(e.event.situationId))) break
  await engine.next()
}
const snap = engine.snapshot()
const hhmm = (iso: string | null) => (iso ? iso.slice(11, 16) : '')
const lines: string[] = [`# Replay ${ids.join(', ')} against ${target}`, '', `Operator questions (answered "${askAnswer}"): ${asked.join(', ') || 'none'}`, '']
for (const sid of ids) {
  const expected = JSON.parse(readFileSync(`${FIXTURES}${sid}.json`, 'utf8')).expected
  const exp: { afterEventAt: string; change: string }[] = expected.changesOnEvents ?? []
  lines.push(`## ${sid}`, '')
  for (const v of snap.events.filter((e: { event: { situationId: string } }) => e.event.situationId === sid)) {
    const e = v.event
    lines.push(`### ${e.id} ${hhmm(e.at)} ${e.kind} (${v.status}${v.deliveredAt && v.deliveredAt !== e.at ? `, delivered ${hhmm(v.deliveredAt)}` : ''})`)
    lines.push(`Event: ${e.text.slice(0, 220)}`)
    if (v.decision) lines.push(`Rule: ${v.decision.verdict}: ${v.decision.reason}`)
    if (v.response && !v.response.ok) lines.push(`Server: not ok ${v.response.reason ?? ''}`)
    lines.push(v.changes.length ? 'System:' : 'System: (no change)')
    for (const c of v.changes) lines.push(`- ${c.summary}${c.reason ? ` | reason: ${c.reason}` : ''}`)
    const want = exp.filter((x) => x.afterEventAt === e.at)
    for (const w of want) lines.push(`Expected: ${w.change}`)
    lines.push('')
  }
}
writeFileSync(out, lines.join('\n'))
console.log(`wrote ${out}; asked: ${asked.join(', ') || 'none'}; error: ${snap.error ?? 'none'}`)
process.exitCode = snap.error ? 1 : 0
