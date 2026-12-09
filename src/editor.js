// Right-panel block editor and the Quick Activity form.
import { TYPE_ORDER } from './config.js?v=15';
import { state, canEdit, activityById, currentEvent, updatePlacement, removePlacement, addCustomActivity, resourceLabel, select, setTaskStatus } from './state.js?v=15';
import { el, fmtRange, minToHHMM, hhmmToMin, snap } from './util.js?v=15';
import { isTask, taskStatus, taskEntry, taskKey, TASK_STATUSES, TASK_STATUS_LABEL } from './progress.js?v=15';

/**
 * Status control for a staff task. Shown wherever a task is — on a placed block, and in the rail
 * for the ~125 that are not on the clock at all.
 *
 * "Who" is a role id, never a typed name: the dropdown lists roles, the roster turns them into
 * names on screen, and what gets stored and exported is the role.
 */
export function renderTaskStatus(a, placement = null, { compact = false } = {}) {
  if (!isTask(a)) return null;
  // Status belongs to this occurrence. The same task on another weekend has its own.
  const key = taskKey(a, placement);
  const cur = taskStatus(state.tasks, a, placement);
  const entry = taskEntry(state.tasks, a, placement);
  const siblings = placement ? state.placements.filter((p) => p.activity_id === a.id).length : 1;
  const qmFirst = [...state.pack.resources].sort((x, y) => (/QM/i.test(y.id) ? 0 : 1) - (/QM/i.test(x.id) ? 0 : 1));
  const who = el('select', { onChange: (e) => setTaskStatus(key, cur, { by: e.target.value, note: entry?.note ?? '' }) },
    el('option', { value: '' }, '— who? —'),
    qmFirst.map((r) => el('option', { value: r.id, selected: r.id === entry?.by }, resourceLabel(r.id))));

  const buttons = el('div.status-row', {}, TASK_STATUSES.map((st) => el('button', {
    class: 'status-btn s-' + st + (st === cur ? ' on' : ''),
    title: TASK_STATUS_LABEL[st],
    onClick: () => setTaskStatus(key, st, { by: entry?.by ?? '', note: entry?.note ?? '' }),
  }, TASK_STATUS_LABEL[st])));

  return el('div.task-status', {},
    compact ? null : el('h3', {}, 'Status'),
    // Say so plainly when the same task runs on other days, or someone will tick one and assume
    // the rest followed.
    siblings > 1 ? el('p.muted', { style: { fontSize: '11px', margin: '0 0 5px' } },
      `This block only — ${a.name} is scheduled ${siblings} times, each tracked separately.`) : null,
    buttons,
    cur === 'todo' ? null : el('div', { style: { marginTop: '6px' } },
      el('label', {}, 'Who', who),
      cur === 'blocked'
        ? el('label', {}, 'Blocked by what?', el('input', { value: entry?.note ?? '', placeholder: 'e.g. waiting on the council PO',
            onChange: (e) => setTaskStatus(key, 'blocked', { by: entry?.by ?? '', note: e.target.value }) }))
        : null),
    entry?.at ? el('p.muted', { style: { fontSize: '11px', margin: '4px 0 0' } }, `${TASK_STATUS_LABEL[cur]} · ${new Date(entry.at).toLocaleDateString()}`) : null);
}

/** A placement flag as a checkbox. Flags are a free-form array, so add and remove rather than set. */
function flagBox(p, flag, label) {
  return el('label', {}, el('input', {
    type: 'checkbox', style: { width: 'auto' }, checked: p.flags?.includes(flag),
    onChange: (e) => {
      const f = new Set(p.flags ?? []);
      e.target.checked ? f.add(flag) : f.delete(flag);
      updatePlacement(p.id, { flags: [...f] });
    },
  }), ' ' + label);
}

export function renderBlockEditor(root, p, violations = []) {
  const a = activityById(p.activity_id);
  const ev = currentEvent();
  const day = ev.days.find((d) => d.date === p.day);
  const res = state.pack.resources;
  const teams = [...new Set(res.map((r) => r.team))];
  if (!canEdit()) return renderBlockReadOnly(root, p, a, ev, violations);
  // append() inserts the string "null" for a null argument — el() filters its children, this does
  // not. Two of the rows below are conditional, so the list is filtered before it goes in.
  root.append(...[
    el('h2', {}, a?.name ?? p.activity_id),
    el('p.muted', {}, `${a?.type ?? ''}${a?.delivery ? ' · ' + a.delivery + ' delivery' : ''}${a?.group ? ' · group ' + a.group : ''}${a?.syllabus_day ? ' · syllabus day ' + a.syllabus_day : ''}`),
    violations.length ? el('div', {}, violations.map((v) => el('div', { class: `viol ${v.severity}` }, v.message))) : null,
    el('label', {}, 'Day', el('select', { onChange: (e) => updatePlacement(p.id, { day: e.target.value }) }, ev.days.map((d) => el('option', { value: d.date, selected: d.date === p.day }, `${d.label} · Day ${d.n}`)))),
    el('label', {}, 'Lane', el('select', { onChange: (e) => updatePlacement(p.id, { track_id: e.target.value }) }, ev.tracks.map((t) => el('option', { value: t.id, selected: t.id === p.track_id }, t.name)))),
    el('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' } },
      el('label', {}, 'Start', el('input', { type: 'time', step: 900, value: minToHHMM(p.start_min), onChange: (e) => { if (e.target.value) updatePlacement(p.id, { start_min: snap(hhmmToMin(e.target.value)) }); } })),
      el('label', {}, 'Minutes', el('input', { type: 'number', min: 15, step: 15, value: p.duration_min, onChange: (e) => updatePlacement(p.id, { duration_min: Math.max(15, snap(Number(e.target.value) || 15)) }) }))),
    el('p.muted', {}, fmtRange(p.start_min, p.start_min + p.duration_min), a && p.duration_min !== a.duration_min ? ` (catalog says ${a.duration_min})` : ''),
    el('h3', {}, 'People'),
    el('div.people', {}, teams.map((team) => el('div', {}, el('div.muted', { style: { fontSize: '11px', marginTop: '6px' } }, team),
      res.filter((r) => r.team === team).map((r) => el('label.person', { style: { display: 'inline-flex', gap: '4px', marginRight: '10px', fontSize: '12px', color: 'inherit' } },
        el('input', { type: 'checkbox', style: { width: 'auto' }, checked: p.resource_ids?.includes(r.id), onChange: (e) => {
          const ids = new Set(p.resource_ids ?? []); e.target.checked ? ids.add(r.id) : ids.delete(r.id); updatePlacement(p.id, { resource_ids: [...ids] }); } }),
        el('span', { title: r.role }, resourceLabel(r.id))))))),
    flagBox(p, 'override', 'Override: intentionally in this lane (silences the TG-delivery warning)'),
    // overlap-ok was readable by the rule engine and settable by nothing, so a block flagged as
    // deliberate parallel work looked identical to one nobody had looked at. Now it is a tick box
    // like any other decision, and can be taken back.
    flagBox(p, 'overlap-ok', 'Overlap is deliberate: this runs alongside whatever else is on (silences the lane clash)'),
    renderTaskStatus(a, p),
    el('label', {}, 'Notes', el('textarea', { rows: 2, onChange: (e) => updatePlacement(p.id, { notes: e.target.value }) }, p.notes ?? '')),
    el('div', { style: { display: 'flex', gap: '6px', marginTop: '10px' } },
      el('button.btn', { onClick: () => removePlacement(p.id) }, 'Remove from schedule'),
      el('button.btn', { onClick: () => select(null) }, 'Close')),
    el('p.muted', { style: { fontSize: '11px' } }, 'Arrow keys nudge 15 min (Shift = 1 hour), ← → change lane, Delete removes, Esc closes.'),
  ].filter(Boolean));
}


/**
 * The same block, for someone holding only the shared password: everything legible, nothing
 * clickable. Written as a separate view rather than as twenty disabled inputs — a greyed-out
 * form invites people to keep poking it, and the task status, which they *can* change, would be
 * lost in the middle of it.
 */
function renderBlockReadOnly(root, p, a, ev, violations) {
  const day = ev.days.find((d) => d.date === p.day);
  const track = ev.tracks.find((t) => t.id === p.track_id);
  const who = (p.resource_ids ?? []).map(resourceLabel);
  const row = (k, v) => el('div.ro-row', {}, el('span.ro-k', {}, k), el('span.ro-v', {}, v));
  root.append(...[
    el('h2', {}, a?.name ?? p.activity_id),
    el('p.muted', {}, `${a?.type ?? ''}${a?.delivery ? ' · ' + a.delivery + ' delivery' : ''}`),
    violations.length ? el('div', {}, violations.map((v) => el('div', { class: `viol ${v.severity}` }, v.message))) : null,
    el('div.ro-rows', {},
      row('When', `${day ? day.label + ' · ' : ''}${fmtRange(p.start_min, p.start_min + p.duration_min)}`),
      row('Lane', track?.name ?? p.track_id),
      row('People', who.length ? who.join(', ') : 'nobody assigned yet'),
      p.notes ? row('Notes', p.notes) : null),
    // The one thing a viewer may change, so it keeps its full control and sits on its own.
    renderTaskStatus(a, p),
    el('p.muted.ro-note', {}, 'View only — ask the Course Director to move or reassign this. You can still tick your own tasks above.'),
    el('button.btn', { onClick: () => select(null) }, 'Close'),
  ].filter(Boolean));
}

export function showQuickActivity(onDone) {
  const name = el('input', { placeholder: 'e.g. Set up QM shed', required: true });
  const mins = el('input', { type: 'number', min: 15, step: 15, value: 60 });
  const type = el('select', {}, TYPE_ORDER.map((t) => el('option', { value: t, selected: t === 'staff_task' }, t)));
  const aud = el('select', {}, ['staff', 'troop', 'patrol'].map((t) => el('option', { value: t }, t)));
  const overlay = el('div.gate', {}, el('form', { onSubmit: (e) => {
    e.preventDefault();
    const n = name.value.trim(); if (!n) return;
    const id = 'custom-' + n.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') + '-' + Date.now().toString(36).slice(-3);
    addCustomActivity({ id, name: n, duration_min: Math.max(15, snap(Number(mins.value) || 15)), type: type.value, audience: aud.value,
      delivery: aud.value === 'patrol' ? 'TG' : aud.value === 'staff' ? 'Staff' : 'Troop', group: '', syllabus_day: null, soft_vs_hard: 'soft',
      practice_sd: '', owner_id: '', ready: '', location: '', tags: ['custom'], notes: '', source: 'custom' });
    overlay.remove(); onDone?.();
  } },
    el('h2', { style: { margin: 0 } }, 'Quick activity'),
    el('p.muted', { style: { margin: 0 } }, 'For things that are not in the catalog, like SD-weekend staff tasks. Saved with the schedule; never written back to the Authority sheet.'),
    el('label', {}, 'Name', name), el('label', {}, 'Minutes', mins), el('label', {}, 'Type', type), el('label', {}, 'Who', aud),
    el('button.btn.primary', { type: 'submit' }, 'Add to catalog'),
    el('button.btn', { type: 'button', onClick: () => overlay.remove() }, 'Cancel')));
  document.body.append(overlay); setTimeout(() => name.focus(), 0);
}
