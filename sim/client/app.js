// Wiring: live snapshots via server-sent events, commands via POST. Logic lives on the server (engine).
import { createStore } from './store.js'
import { render } from './view.js'

const store = createStore({ snap: null, meta: null, open: {} })
store.subscribe(render)

async function command(name, body = {}) {
  const res = await fetch(`/api/replay/${name}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  if (!res.ok) console.warn('command failed', name, await res.text())
}

const meta = await (await fetch('/api/replay/meta')).json()
store.set({ meta })

const stream = new EventSource('/api/replay/stream')
stream.onmessage = (e) => store.set({ snap: JSON.parse(e.data) })

document.getElementById('btn-play').addEventListener('click', () => command(store.get().snap?.running ? 'pause' : 'play'))
document.getElementById('btn-next').addEventListener('click', () => command('next'))
document.getElementById('btn-reset').addEventListener('click', () => command('reset'))
document.getElementById('speed').addEventListener('change', (e) => command('speed', { minutesPerSecond: Number(e.target.value) }))

document.body.addEventListener('click', (e) => {
  const t = e.target
  if (!(t instanceof HTMLElement)) return
  if (t.dataset.decide) return void command('decide', { eventId: t.dataset.event, decision: t.dataset.decide })
  if (t.dataset.select) return void command('select', { situationIds: t.dataset.select.split(',') })
  if (t.dataset.toggle) {
    const sel = new Set(store.get().snap?.selected ?? [])
    if (sel.has(t.dataset.toggle)) sel.delete(t.dataset.toggle)
    else sel.add(t.dataset.toggle)
    return void command('select', { situationIds: [...sel] })
  }
})

// Remember which situations are folded across re-renders.
document.body.addEventListener('toggle', (e) => {
  const d = e.target
  if (!(d instanceof HTMLDetailsElement) || !d.classList.contains('situation')) return
  const id = d.querySelector('summary')?.dataset.sit
  if (id) store.get().open[id] = d.open
}, true)
