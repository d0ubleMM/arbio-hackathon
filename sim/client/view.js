// Rendering only. Every string from the pack or the server is set with textContent, never as markup.

const $ = (id) => document.getElementById(id)
const WEEKDAY = ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa']
const KIND = {
  guest_message: 'Gast schreibt',
  phone_call: 'Anruf',
  email: 'E-Mail',
  technician_note: 'Techniker',
  device_event: 'Gerät',
  arrival: 'Ankunft',
  cleaning: 'Reinigung',
  checkout: 'Check-out',
  partner_update: 'Partner',
  new_booking: 'Neue Buchung',
  automation: 'Automatik',
  outside_world: 'Außenwelt',
  review: 'Bewertung',
}
const STATUS = { pending: 'offen', waiting: 'wartet auf Bedingung', asking: 'Entscheidung nötig', delivered: 'zugestellt', skipped: 'tritt nicht ein', failed: 'Fehler' }
const VERDICT = { fire: 'tritt ein', skip: 'tritt nicht ein', wait: 'noch nicht', ask: 'unklar' }

/** "2026-11-28T10:20:00+01:00" -> "Sa 28.11. 10:20" (read from the string, the pack is all +01:00). */
export function fmt(iso, withDay = true) {
  if (!iso) return ''
  const [d, t] = iso.split('T')
  const [y, m, day] = d.split('-').map(Number)
  const wd = WEEKDAY[new Date(Date.UTC(y, m - 1, day)).getUTCDay()]
  return `${withDay ? `${wd} ${String(day).padStart(2, '0')}.${String(m).padStart(2, '0')}. ` : ''}${t.slice(0, 5)}`
}

export function messageKey(m) {
  return m.messageId ? `msg:${m.messageId}` : `msg:${m.reservationResourceId}:${m.at}:${m.from}:${m.text.slice(0, 40)}`
}
export function contactKey(c) {
  return `contact:${c.party}:${c.at}:${c.channel}`
}

function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue
    if (k === 'class') e.className = v
    else if (k === 'text') e.textContent = v
    else if (k.startsWith('data-')) e.setAttribute(k, v)
    else e[k] = v
  }
  for (const c of children) if (c) e.append(c)
  return e
}

function decisionButtons(view) {
  const box = el('div')
  if (view.status === 'delivered') return box
  box.append(
    el('button', { text: 'Auslösen', 'data-decide': 'fire', 'data-event': view.event.id }),
    el('button', { text: 'Überspringen', 'data-decide': 'skip', 'data-event': view.event.id }),
  )
  if (view.override) box.append(el('button', { text: 'Regel entscheidet', 'data-decide': 'auto', 'data-event': view.event.id }))
  return box
}

function eventRow(view, meta, snap) {
  const e = view.event
  const main = el('div', {}, el('div', { text: e.text }), el('div', { class: 'who', text: `${KIND[e.kind] ?? e.kind} · ${e.by}${e.refs.attachments?.length ? ` · ${e.refs.attachments.join(' / ')}` : ''}` }))
  if (e.condition) {
    const rule = meta.rules?.[e.id]
    const cond = el(
      'div',
      { class: 'cond' },
      el('div', { text: `Nur wenn: ${e.condition}` }),
      rule ? el('div', { class: 'why', text: `Regel: ${rule.explains}` }) : null,
      view.decision ? el('div', { class: 'why', text: `→ ${VERDICT[view.decision.verdict]}: ${view.decision.reason}` }) : null,
      view.override ? el('div', { class: 'why', text: `Manuell: ${view.override === 'fire' ? 'auslösen' : 'überspringen'}` }) : null,
      decisionButtons(view),
    )
    main.append(cond)
  }
  if (view.status === 'delivered' && view.changes.length) main.append(el('div', { class: 'who', text: `${view.changes.length} Änderung(en) im System` }))
  const when = view.deliveredAt && view.deliveredAt !== e.at ? `${fmt(e.at)} (→ ${fmt(view.deliveredAt, false)})` : fmt(e.at)
  return el(
    'div',
    { class: `event ${view.status}${snap.lastEventId === e.id ? ' current' : ''}` },
    el('div', { class: 'when', text: when }),
    main,
    el('span', { class: `badge ${view.status}`, text: STATUS[view.status] ?? view.status }),
  )
}

export function render(state) {
  const { snap, meta, open } = state
  if (!snap || !meta) return
  const [day, time] = fmt(snap.now).split(/ (?=\d\d:\d\d$)/)
  $('clock-day').textContent = day
  $('clock-time').textContent = time
  $('btn-play').textContent = snap.running ? '⏸ Pause' : '▶ Abspielen'
  $('btn-play').className = snap.running ? '' : 'primary'
  const speedSel = $('speed')
  if (document.activeElement !== speedSel) speedSel.value = String(snap.speed)
  $('target').textContent = `Server: ${snap.target}`
  $('error').textContent = snap.error ? `Fehler: ${snap.error}` : ''

  // Selection chips
  const sel = new Set(snap.selected)
  $('clusters').replaceChildren(
    el('button', { class: `chip${sel.size === meta.situations.length ? ' on' : ''}`, text: 'Alle', 'data-select': meta.situations.map((s) => s.id).join(',') }),
    ...meta.clusters.map((c) => el('button', { class: `chip${c.situationIds.length === sel.size && c.situationIds.every((id) => sel.has(id)) ? ' on' : ''}`, text: c.label, 'data-select': c.situationIds.join(',') })),
  )
  $('situations').replaceChildren(...meta.situations.map((s) => el('button', { class: `chip${sel.has(s.id) ? ' on' : ''}`, text: s.id, title: s.title, 'data-toggle': s.id })))

  // Decisions the operator has to take now
  const asking = snap.events.filter((v) => v.status === 'asking')
  $('asking').hidden = !asking.length
  $('asking').replaceChildren(
    el('h3', { text: 'Entscheidung nötig: die Regel kann das nicht aus dem Systemzustand ablesen' }),
    ...asking.map((v) =>
      el(
        'div',
        { class: 'q' },
        el('div', { text: `${v.event.id} · ${fmt(v.event.at)} · ${v.event.original}` }),
        el('div', { class: 'muted', text: v.decision?.reason ?? '' }),
        decisionButtons(v),
      ),
    ),
  )

  // Timeline grouped by situation
  const bySit = new Map(meta.situations.map((s) => [s.id, []]))
  for (const v of snap.events) bySit.get(v.event.situationId)?.push(v)
  $('timeline').replaceChildren(
    ...meta.situations
      .filter((s) => sel.has(s.id))
      .map((s) => {
        const views = bySit.get(s.id) ?? []
        const done = views.filter((v) => v.status === 'delivered' || v.status === 'skipped').length
        const d = el('details', { class: 'situation', open: open[s.id] !== false }, el('summary', { text: `${s.id} · ${s.title} (${done}/${views.length})`, 'data-sit': s.id }), el('p', { class: 'about', text: s.whatIsGoingOn }))
        for (const v of views) d.append(eventRow(v, meta, snap))
        return d
      }),
  )

  // System reaction
  const changed = new Map(snap.lastChanges.map((c) => [c.key, c]))
  $('changed-by').textContent = snap.lastEventId ? `nach ${snap.lastEventId}` : ''
  $('changes').replaceChildren(
    ...(snap.lastChanges.length
      ? snap.lastChanges.map((c) => el('li', {}, el('div', { text: c.summary }), c.reason ? el('div', { class: 'reason', text: `Grund: ${c.reason}` }) : null))
      : [el('li', { class: 'muted', text: 'Noch nichts.' })]),
  )
  const obs = snap.observation ?? { tickets: [], guestMessages: [], contacted: [], questions: [], cases: [] }
  $('tickets').querySelector('tbody').replaceChildren(
    ...obs.tickets.map((t) => {
      const ch = changed.get(t.ticketId)
      const f = new Set(ch?.fields ?? [])
      const td = (text, field) => el('td', { class: field && f.has(field) ? 'changed' : '', text: text ?? '–' })
      return el(
        'tr',
        { class: ch ? 'new' : '' },
        td(t.title, 'title'),
        td(t.scopeLevel, 'scopeLevel'),
        td(`${t.team}${t.assignee ? ` / ${t.assignee}` : ''}`, f.has('assignee') ? 'assignee' : 'team'),
        td(t.status, 'status'),
        td(t.priority, 'priority'),
        td(t.dueBy ? fmt(t.dueBy) : '–', 'dueBy'),
        el('td', {}, el('div', { text: t.lastChange?.reason ?? '–' }), el('div', { class: 'reason', text: t.lastChange ? fmt(t.lastChange.at) : '' })),
      )
    }),
  )
  $('messages').replaceChildren(
    ...[...obs.guestMessages]
      .reverse()
      .slice(0, 40)
      .map((m) => el('li', { class: changed.has(messageKey(m)) ? 'new' : '' }, el('div', { class: 'head', text: `${fmt(m.at)} · ${m.from} → ${m.reservationResourceId}` }), el('div', { text: m.text }))),
  )
  $('contacted').replaceChildren(
    ...[...obs.contacted].reverse().map((c) => el('li', { class: changed.has(contactKey(c)) ? 'new' : '' }, el('div', { class: 'head', text: `${fmt(c.at)} · ${c.party} · ${c.channel}` }), el('div', { text: c.text }))),
  )
  $('questions').replaceChildren(
    ...obs.questions.map((q) => el('li', { class: changed.has(q.questionId) ? 'new' : '' }, el('div', { text: q.text }), el('div', { class: 'reason', text: `${q.status} · wartende Gäste: ${q.waitingGuests}` }))),
  )
  $('cases').replaceChildren(
    ...obs.cases.map((c) => el('li', { class: changed.has(c.caseId) ? 'new' : '' }, el('div', { text: c.headline }), el('div', { class: 'reason', text: `${c.caseId} · ${c.status} · ${c.handledBy === 'assistant' ? 'Assistent' : 'Team'}` }))),
  )
  $('log').replaceChildren(...[...snap.log].reverse().map((l) => el('li', { text: `${fmt(l.at)} ${l.text}` })))
}
