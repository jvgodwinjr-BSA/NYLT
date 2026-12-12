import { PACK_ID, isPhone } from './config.js?v=20';
import { loadPack, normalizeActivity } from './pack.js?v=20';
import { state, subscribe, setEvent, setView, undo, redo, currentEvent, replaceSchedule, addPlacement, eventPlacements, select, activities } from './state.js?v=20';
import { localStore, serializeSchedule, downloadText, pickFile } from './store/localStore.js?v=20';
import { renderRail } from './catalog.js?v=20';
import { renderCanvas } from './canvas.js?v=20';
import { installDrag } from './drag.js?v=20';
import { renderBlockEditor, showQuickActivity } from './editor.js?v=20';
import { evaluate, byPlacement, coverageMatrix } from './conflicts.js?v=20';
import { validateSchedule } from './validateSchedule.js?v=20';
import { progress } from './progress.js?v=20';
import { fetchRosterBlob, decryptRoster, cachePassword, cachedPassword, forgetRoster, cryptoAvailable } from './roster.js?v=20';
import { createApiStore, ApiConflict, ApiUnauthorized, ApiReadOnly } from './store/apiStore.js?v=20';
import { el, clear } from './util.js?v=20';
import { renderPrintView, printableEvents } from './export/printView.js?v=20';
import { showHelp, renderHelpCard } from './help.js?v=20';

const $ = (s) => document.querySelector(s);

// The editor password lives in sessionStorage, not localStorage: it closes with the tab. The
// shared password is for everyone and is remembered; this one unlocks changing the schedule, so
// a staff phone left unlocked on a table is not an editing session.
const ED_KEY = 'program-scheduler:editor';
const cachedEditor = () => { try { return sessionStorage.getItem(ED_KEY) ?? ''; } catch { return ''; } };
const cacheEditor = (v) => { try { v ? sessionStorage.setItem(ED_KEY, v) : sessionStorage.removeItem(ED_KEY); } catch {} };
const LAST_EVENT_KEY = (packId) => `program-scheduler:last-event:${packId}`;
const rememberEvent = (id) => { try { localStorage.setItem(LAST_EVENT_KEY(state.pack.id), id); } catch {} };
const recalledEvent = () => { try { return localStorage.getItem(LAST_EVENT_KEY(state.pack.id)); } catch { return null; } };

// Landing on an empty event looks exactly like a failed import — which is what happened when
// SD1, deliberately left blank, sat first in events.csv. Prefer an explicit ?event=, then the
// one this browser last looked at, then the first event that actually has something in it.
function chooseEvent(explicit) {
  const has = (id) => id && state.pack.events.some((e) => e.id === id);
  const withContent = state.pack.events.find((e) => state.placements.some((p) => p.event_id === e.id));
  if (has(explicit)) return explicit;
  const recalled = recalledEvent();
  if (has(recalled) && state.placements.some((p) => p.event_id === recalled)) return recalled;
  return withContent?.id ?? (has(recalled) ? recalled : state.pack.events[0].id);
}
state.panelTab = 'event';
// Phone only. On a desktop all three panes are on screen at once and this is ignored.
state.mobileView = 'schedule';  // schedule | tasks | progress
state.violations = [];
state.remote = null;          // ApiStore when the site is saving for us
state.editorPasswordSet = false; // whether this site has a view-only tier at all
state.sync = 'local';         // local | pending | saving | saved | error | conflict | readonly
state.syncNote = '';
let saveTimer = null, pollTimer = null, retryAt = 0;

// Saving on the site is the point of shared mode, so it is debounced rather than manual:
// a drag fires many mutations, and one write 1.2s after the last of them is plenty.
function scheduleRemoteSave() {
  if (!state.remote) return;
  clearTimeout(saveTimer);
  if (state.sync !== 'conflict') setSync('pending');
  saveTimer = setTimeout(() => void remoteSave(), 1200);
}
function setSync(s, note = '') { state.sync = s; state.syncNote = note; renderHeader(); }

async function remoteSave(force = false) {
  if (!state.remote) return;
  clearTimeout(saveTimer);
  setSync('saving');
  try {
    const r = await state.remote.save(state.pack.id,
      // tasks included deliberately: the server rebuilds the stored document from exactly these
      // fields, so anything left out here is wiped from everyone's copy on the next save.
      { placements: state.placements, customActivities: state.customActivities, tasks: state.tasks }, { force });
    state.fileDirty = false;
    setSync('saved', new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }));
    return r;
  } catch (e) {
    if (e instanceof ApiConflict) { setSync('conflict'); showConflict(e.current); return; }
    if (e instanceof ApiUnauthorized) { state.remote = null; setSync('local', 'the site rejected the password'); return; }
    // The server refused a schedule change from a view-only password. Nothing to retry: tell the
    // person plainly and put the browser back in step with the site.
    if (e instanceof ApiReadOnly) { state.canEdit = false; setSync('readonly', e.message); void reloadFromSite(); return; }
    retryAt = Date.now() + 15000;
    setSync('error', e.message);
    setTimeout(() => { if (state.sync === 'error') void remoteSave(); }, 15000);
  }
}

/** Pull the site's copy back over a local change the server would not take. */
async function reloadFromSite() {
  const peek = await state.remote?.peekVersion(state.pack.id);
  if (!peek) return;
  state.remote.setVersion(peek.version);
  replaceSchedule({ placements: peek.data.placements ?? [], customActivities: peek.data.customActivities ?? [], tasks: peek.data.tasks ?? {} });
  state.fileDirty = false;
  render('data');
}

// Someone else's changes should show up without anyone reloading. Only adopt them when this
// browser has nothing unsaved, so an in-progress edit is never yanked away.
function startPolling() {
  clearInterval(pollTimer);
  pollTimer = setInterval(async () => {
    if (!state.remote || state.sync === 'pending' || state.sync === 'saving' || state.sync === 'conflict') return;
    if (document.hidden) return;
    const peek = await state.remote.peekVersion(state.pack.id);
    if (!peek || peek.version <= state.remote.version) return;
    state.remote.setVersion(peek.version);
    replaceSchedule({ placements: peek.data.placements ?? [], customActivities: peek.data.customActivities ?? [], tasks: peek.data.tasks ?? {} });
    state.fileDirty = false;
    setSync('saved', `updated from the site${peek.data.savedBy ? ' (' + peek.data.savedBy + ')' : ''}`);
  }, 20000);
}

function showConflict(current) {
  const bar = el('div.conflict-bar', {},
    el('strong', {}, 'Someone else saved a newer version of this schedule.'),
    ' Your changes are still on screen but are not saved on the site.',
    el('button.btn', { onClick: () => { document.querySelector('.conflict-bar')?.remove(); state.remote.setVersion(current?.version ?? state.remote.version); replaceSchedule({ placements: current?.placements ?? [], customActivities: current?.customActivities ?? [], tasks: current?.tasks ?? {} }); state.fileDirty = false; setSync('saved', 'loaded the site copy'); } }, 'Use theirs (discard mine)'),
    el('button.btn.primary', { onClick: () => { document.querySelector('.conflict-bar')?.remove(); void remoteSave(true); } }, 'Keep mine (overwrite)'),
    el('button.btn', { onClick: () => { saveJson(); } }, 'Save mine to a file first'));
  document.querySelector('.conflict-bar')?.remove();
  document.body.prepend(bar);
}

// ---------- header ----------
function renderHeader() {
  const h = clear($('#controls'));
  const ev = currentEvent();
  const mine = state.violations.filter((v) => !v.quiet && (v.event_id === state.eventId || v.placement_ids.some((id) => eventPlacements().some((p) => p.id === id))));
  const hard = mine.filter((v) => v.severity === 'hard').length, soft = mine.length - hard;
  // Split into what a phone shows inline and what hides behind "More". On a 390px screen the
  // full row wrapped to 343px — over half the display — and pushed the schedule off the bottom.
  const phone = isPhone();
  const dayToggle = el('div.seg', {},
    el('button', { class: 'seg-btn' + (state.view === 'all' ? ' on' : ''), onClick: () => setView('all') }, 'All days'),
    el('button', { class: 'seg-btn' + (state.view === 'day' ? ' on' : ''), onClick: () => setView('day') }, 'One day'));
  const dayPicker = state.view === 'day' && ev
    ? el('select.sel.day-sel', { onChange: (e) => setView('day', Number(e.target.value)) },
        ev.days.map((d, i) => el('option', { value: i, selected: i === state.dayIndex }, phone ? `${d.label}` : `${d.label} · Day ${d.n}`)))
    : null;
  const issuesBtn = el('button', { class: 'btn issues-btn' + (hard ? ' has-hard' : soft ? ' has-soft' : ''), onClick: () => { select(null); state.panelTab = 'issues'; state.mobileView = 'progress'; render('view'); }, title: 'Open the Issues panel' },
    hard || soft ? `${hard ? hard + ' red' : ''}${hard && soft ? ' · ' : ''}${soft ? soft + ' amber' : ''}` : 'No issues');

  const primary = phone
    ? [el('select.sel.ev-sel', { onChange: (e) => setEvent(e.target.value) }, state.pack.events.map((e) => el('option', { value: e.id, selected: e.id === state.eventId }, e.id))), dayPicker, issuesBtn]
    : [el('select.sel', { onChange: (e) => setEvent(e.target.value) }, state.pack.events.map((e) => el('option', { value: e.id, selected: e.id === state.eventId }, e.name))), dayToggle, dayPicker, issuesBtn];

  const actions = [
    el('button.btn', { onClick: openHelp, title: 'How to use this' }, '? Help'),
    state.canEdit ? el('button.btn', { onClick: undo, title: 'Ctrl/Cmd-Z' }, 'Undo') : null,
    state.canEdit ? el('button.btn', { onClick: redo, title: 'Ctrl/Cmd-Shift-Z' }, 'Redo') : null,
    el('button.btn', { onClick: saveJson }, 'Save JSON'),
    state.canEdit ? el('button.btn', { onClick: loadJson }, 'Load JSON') : null,
  ].filter(Boolean);

  const exports = [
    el('button.btn', { onClick: () => exportRunOfShow() }, 'Run-of-show CSV (this event)'),
    el('button.btn', { onClick: () => exportSheetSync() }, 'Authority sheet sync CSV'),
    el('button.btn', { onClick: () => window.print() }, 'Print / Save as PDF (this event)'),
    el('button.btn', { onClick: printAllEvents, title: 'Every weekend that has something scheduled, each starting on a new page' },
      `Print all weekends (${printableEvents().length})`),
  ];

  // The two locks: names, and editing. Grouped because they are the controls people hunt for.
  const locks = [
    state.rosterBlob ? (state.roster
      ? el('button.btn', { onClick: () => { forgetRoster(); state.roster = null; state.password = null; state.remote = null; clearInterval(pollTimer); setSync('local', 'locked'); render('view'); }, title: 'Forget the password on this device and stop saving to the site' }, '🔓 Names on · Lock')
      : el('button.btn', { onClick: () => showGate(state.rosterBlob).then(async (ok) => { if (ok) await connectToSite(); render('view'); }) }, '🔒 Unlock names')) : null,
    editLockButton(),
  ].filter(Boolean);

  const menu = (label, items) => el('div.menu', {},
    el('button.btn', { onClick: (e) => e.currentTarget.parentElement.classList.toggle('open') }, label),
    el('div.menu-items', {}, items));

  h.append(...(isPhone()
    ? [...primary, el('span.spacer'), menu('⋯', [dayToggle, ...actions, ...exports, ...locks]), syncIndicator()]
    : [...primary, el('span.spacer'), ...actions, menu('Export ▾', exports), ...locks, syncIndicator()]
  ).filter(Boolean));
}

/**
 * View-only / editing. Only shown once the site has told us an editor password exists — on a
 * site that never set one there is nothing to unlock, and a button offering it would be a lie.
 */
function editLockButton() {
  if (!state.remote || !state.editorPasswordSet) return null;
  if (state.canEdit) {
    return el('button.btn.editing', {
      title: 'You can change the schedule. Click to go back to view-only on this device.',
      onClick: () => {
        cacheEditor('');
        state.remote.setEditorPassword('');
        state.canEdit = false;
        select(null);
        setSync(state.sync === 'readonly' ? 'saved' : state.sync, 'view only');
        render('all');
      },
    }, '✏️ Editing · Lock');
  }
  return el('button.btn', { onClick: () => showEditorGate(), title: 'Enter the editor password to change the schedule' }, '👁 View only · Unlock editing');
}

/** Password prompt for editing. Verified against the server, never against anything local. */
function showEditorGate() {
  const pw = el('input', { type: 'password', placeholder: 'Editor password', autocomplete: 'current-password' });
  const err = el('p.err', { style: { display: 'none' } });
  const overlay = el('div.gate', {}, el('form', {
    onSubmit: async (e) => {
      e.preventDefault();
      state.remote.setEditorPassword(pw.value);
      let role = 'viewer';
      try { role = (await state.remote.load(state.pack.id)).role; }
      catch (ex) { state.remote.setEditorPassword(cachedEditor()); err.textContent = ex.message; err.style.display = ''; return; }
      if (role !== 'editor') {
        state.remote.setEditorPassword(cachedEditor());
        err.textContent = 'That is not the editor password.';
        err.style.display = '';
        pw.select();
        return;
      }
      cacheEditor(pw.value);
      state.canEdit = true;
      overlay.remove();
      // The load above already pulled the site's current copy; adopt it so editing starts in step.
      await reloadFromSite();
      setSync('saved', 'editing unlocked');
      render('all');
    },
  },
    el('h2', { style: { margin: 0 } }, 'Unlock editing'),
    el('p.muted', { style: { margin: 0 } }, 'The shared password shows the schedule and ticks staff tasks. Moving, adding or reassigning blocks needs the editor password — ask the Course Director.'),
    pw, err,
    el('button.btn.primary', { type: 'submit' }, 'Unlock'),
    el('button.btn', { type: 'button', onClick: () => overlay.remove() }, 'Cancel')));
  document.body.append(overlay);
  setTimeout(() => pw.focus(), 0);
}

function syncIndicator() {
  const phone = isPhone();
  if (!state.remote) {
    const why = state.syncNote ? ` (${state.syncNote})` : '';
    return el('span', { id: 'save-state', class: 'save-state' + (state.fileDirty ? ' dirty' : ''), title: `Changes are kept in this browser only${why}. Use Save JSON to share them.` },
      phone ? 'offline' : `browser only${why}`);
  }
  const map = {
    pending: ['sync', phone ? '●' : '● saving soon'],
    saving: ['sync', phone ? 'saving…' : 'saving to site…'],
    saved: [`sync ok${state.canEdit ? '' : ' view'}`, state.canEdit
      ? (phone ? '✓ saved' : `✓ saved to site${state.syncNote ? ' · ' + state.syncNote : ''}`)
      : (phone ? '👁 view' : '👁 view only · tasks save')],
    readonly: ['sync bad', phone ? '⚠ view only' : '⚠ not saved — view only'],
    error: ['sync bad', phone ? '⚠ unsaved' : '⚠ not saved — retrying'],
    conflict: ['sync bad', phone ? '⚠ clash' : '⚠ conflict — see banner'],
  };
  const [cls, text] = map[state.sync] ?? ['sync', ''];
  return el('span', { id: 'save-state', class: `save-state ${cls}`, title: state.syncNote || 'Everyone with the password sees this schedule.' }, text);
}

// ---------- file save / load ----------
function saveJson() {
  const data = serializeSchedule(state);
  downloadText(JSON.stringify(data, null, 1), `${state.pack.id}-schedule-${data.savedAt.slice(0, 16).replace(/[:T]/g, '-')}.json`);
  state.lastFileSave = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (!state.remote) state.fileDirty = false;
  render('view');
}
/**
 * Loading replaces the whole schedule and force-pushes it to the site, so a bad file does not just
 * inconvenience the person who chose it — it overwrites everyone's copy. Two problems that reached
 * the live schedule this way went unnoticed for weeks: placements on a lane that does not exist,
 * and custom activities missing the fields the rail reads. Both were reported by
 * `npm run check:schedule` the whole time, by people who never ran it.
 *
 * So the same checks run here, before anything is replaced, and a blocking problem has to be
 * overridden deliberately rather than by not knowing.
 */
async function loadJson() {
  const f = await pickFile('.json'); if (!f) return;
  let data;
  try { data = JSON.parse(f.text); }
  catch (e) { alert(`Could not read ${f.name}: ${e.message}`); return; }

  const { blocking, warning, counts } = validateSchedule({ doc: data, pack: state.pack });
  if (data.format !== 'program-scheduler/schedule') { alert(`${f.name} is not a schedule file.`); return; }
  if (data.pack && data.pack !== state.pack.id
    && !confirm(`This file is for pack "${data.pack}", current pack is "${state.pack.id}". Load anyway?`)) return;

  // A file that is perfectly valid can still be the worst one to load: `"placements": []` passes
  // every check and replaces everyone's schedule with nothing. Correctness and destructiveness are
  // different questions, so losing placements opens the dialog on its own.
  const removes = state.placements.length - counts.placements;
  if ((blocking.length || warning.length || removes > 0)
    && !await showImportReport(f.name, { blocking, warning, counts, removes })) return;

  replaceSchedule(data); state.fileDirty = false; state.lastFileSave = `loaded ${f.name}`;
  if (state.remote) await remoteSave(true); // the file the person just chose wins
  render('view');
}

/** @returns {Promise<boolean>} whether to go ahead. Resolves false on cancel or Esc. */
function showImportReport(filename, { blocking, warning, counts, removes = 0 }) {
  return new Promise((resolve) => {
    const done = (go) => { overlay.remove(); document.removeEventListener('keydown', onKey); resolve(go); };
    const onKey = (e) => { if (e.key === 'Escape') done(false); };
    const list = (label, items, cls) => items.length ? el('div.imp-group', {},
      el('h3', { class: cls }, `${items.length} ${label}`),
      el('ul', {}, items.slice(0, 12).map((t) => el('li', {}, t))),
      items.length > 12 ? el('p.muted', {}, `… and ${items.length - 12} more. Run npm run check:schedule for the full list.`) : null) : null;

    const overlay = el('div.gate.imp-gate', {}, el('div.imp-box', {},
      el('h2', { style: { margin: '0 0 2px' } },
        blocking.length ? 'This file has problems'
          : removes > 0 ? `This removes ${removes} placement${removes === 1 ? '' : 's'}`
          : 'Check this before loading'),
      el('p.muted', { style: { margin: 0 } },
        `${filename} — ${counts.placements} placements, ${counts.customActivities} custom activities. `
        + 'Loading replaces everything on screen and overwrites the copy on the site.'),
      removes > 0 ? el('p', { class: 'imp-loss' },
        `You have ${state.placements.length} placements now; this file has ${counts.placements}. `
        + `${removes} would be gone, for everyone.`) : null,
      el('div.imp-body', {}, ...[list('blocking problem(s)', blocking, 'bad'), list('warning(s)', warning, 'warn')].filter(Boolean)),
      blocking.length ? el('p.muted', { style: { fontSize: '11px' } },
        'Blocking means a placement cannot render, or a field the left rail reads is missing. Loading anyway is how bad data gets onto the shared schedule.') : null,
      el('div', { style: { display: 'flex', gap: '6px', marginTop: '12px', flexWrap: 'wrap' } },
        el('button.btn.primary', { onClick: () => done(false) }, 'Cancel'),
        el('button.btn', { onClick: () => { saveJson(); } }, 'Save mine to a file first'),
        el('button.btn', { class: 'btn' + (blocking.length || removes > 0 ? ' danger' : ''), onClick: () => done(true) },
          blocking.length ? 'Load anyway' : removes > 0 ? `Replace and lose ${removes}` : 'Load'))));
    document.body.append(overlay);
    document.addEventListener('keydown', onKey);
  });
}
async function exportRunOfShow() { const m = await import('./export/runOfShow.js?v=20'); m.exportRunOfShowCsv(); }
async function exportSheetSync() { const m = await import('./export/sheetSync.js?v=20'); m.exportSheetSyncCsv(); }

// ---------- roster gate ----------
function showGate(blob) {
  return new Promise((resolve) => {
    const err = el('div.err');
    const pw = el('input', { type: 'password', placeholder: 'Shared password', autocomplete: 'current-password' });
    const overlay = el('div.gate', {}, el('form', { onSubmit: async (e) => {
      e.preventDefault(); err.textContent = '';
      try { state.roster = await decryptRoster(blob, pw.value); state.password = pw.value; cachePassword(pw.value); overlay.remove(); resolve(true); }
      catch (ex) { err.textContent = ex.message; pw.select(); }
    } },
      el('h2', { style: { margin: 0 } }, 'Program Scheduler'),
      el('p.muted', { style: { margin: 0 } }, `Enter the shared password to see staff names (${blob.count} on the roster) and to load the schedule everyone shares.`),
      el('p.muted', { style: { margin: 0, fontSize: '12px' } }, 'Without it the schedule does not load at all: you get an empty copy in this browser that nobody else can see. The password is what opens it.'),
      cryptoAvailable() ? null : el('div.err', {}, 'Names need HTTPS or localhost to decrypt.'),
      pw, err,
      el('button.btn.primary', { type: 'submit' }, 'Unlock names'),
      el('button.btn', { type: 'button', onClick: () => { overlay.remove(); resolve(false); } }, 'Continue without the schedule')));
    document.body.append(overlay); setTimeout(() => pw.focus(), 0);
  });
}

// ---------- templates ----------
function applyTemplate(key, dayDate) {
  const t = state.pack.templates[key]; const ev = currentEvent(); if (!t || !ev) return 0;
  const day = ev.days.find((d) => d.date === dayDate); if (!day) return 0;
  const allHands = ev.tracks.find((x) => x.is_all_hands) ?? ev.tracks[0];
  const patrol = ev.tracks.find((x) => /patrol|tg/i.test(x.name) && !x.is_all_hands);
  let n = 0;
  for (const item of t.items) {
    const a = state.pack.activities.find((x) => x.id === item.activity_id); if (!a) continue;
    if (item.start_min < day.startMin || item.start_min >= day.endMin) continue;
    const track = a.delivery === 'TG' && patrol ? patrol : allHands;
    addPlacement({ activity_id: a.id, event_id: ev.id, track_id: track.id, day: day.date, start_min: item.start_min, duration_min: Math.min(item.duration_min, day.endMin - item.start_min) });
    n++;
  }
  return n;
}

/**
 * Print the one-page card. #print-view normally holds the run of show, so swap the help in, print,
 * and put it back — otherwise the next Ctrl-P would silently print the card instead.
 */
function printHelpCard() {
  const root = $('#print-view');
  renderHelpCard(root);
  const restore = () => { renderPrintView(root); window.removeEventListener('afterprint', restore); };
  window.addEventListener('afterprint', restore);
  window.print();
  // Safari and some mobile browsers never fire afterprint; restore anyway so the run of show is
  // not left replaced for the rest of the session.
  setTimeout(restore, 2000);
}
function openHelp() { showHelp({ onPrint: printHelpCard }); }

/** Every weekend with something on it, one page break between each. Restores the single-event view. */
function printAllEvents() {
  const root = $('#print-view');
  const events = printableEvents();
  if (!events.length) { alert('Nothing is scheduled on any weekend yet.'); return; }
  renderPrintView(root, { events });
  const restore = () => { renderPrintView(root); window.removeEventListener('afterprint', restore); };
  window.addEventListener('afterprint', restore);
  window.print();
  setTimeout(restore, 2000); // some browsers never fire afterprint
}

// ---------- right panel ----------
const sdEvents = () => state.pack.constraints.find((c) => c.rule_type === 'practice_coverage')?.params?.sd_events ?? state.pack.events.filter((e) => /^SD/i.test(e.id)).map((e) => e.id);

function renderPanel() {
  const p = clear($('#panel'));
  const ev = currentEvent();
  const sel = state.placements.find((x) => x.id === state.selectedId);
  const vmap = byPlacement(state.violations);
  if (sel) { renderBlockEditor(p, sel, vmap.get(sel.id) ?? []); return; }
  const tab = (id, label) => el('button', { class: 'tab' + (state.panelTab === id ? ' on' : ''), onClick: () => { state.panelTab = id; render('view'); } }, label);
  p.append(el('div.tabs', {}, tab('event', 'Event'), tab('issues', 'Issues'), tab('progress', 'Progress'), tab('coverage', 'Practice coverage')));

  if (state.panelTab === 'event') {
    p.append(el('h2', {}, ev?.name ?? ''), el('p.muted', {}, ev?.notes ?? ''),
      el('p.muted', {}, `${ev?.days.length ?? 0} days · ${ev?.tracks.length ?? 0} lanes · ${eventPlacements().length} placements`),
      el('p.muted', {}, 'Drag an activity from the left onto a lane. Click a block to edit it. Blocks in an all-hands lane span every lane.'));
    const keys = Object.keys(state.pack.templates ?? {});
    if (keys.length && ev) {
      const tSel = el('select', {}, keys.map((k) => el('option', { value: k }, state.pack.templates[k].label ?? k)));
      const dSel = el('select', {}, ev.days.map((d) => el('option', { value: d.date }, `${d.label} · Day ${d.n}`)));
      p.append(el('h3', {}, 'Start from last year'),
        el('p.muted', { style: { fontSize: '11px' } }, "Copies one of last year's day layouts onto a day of this event. Items outside the day's bounds are skipped. Undo reverts it."),
        el('label', {}, 'Layout', tSel), el('label', {}, 'Onto', dSel),
        el('button.btn', { style: { marginTop: '8px' }, onClick: () => { applyTemplate(tSel.value, dSel.value); render('data'); } }, 'Apply layout'));
    }
  }

  if (state.panelTab === 'issues') {
    const ids = new Set(eventPlacements().map((x) => x.id));
    const mine = state.violations.filter((v) => v.event_id === state.eventId || v.placement_ids.some((id) => ids.has(id)));
    const loud = mine.filter((v) => !v.quiet).sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'hard' ? -1 : 1));
    const quiet = mine.filter((v) => v.quiet);
    p.append(el('h2', {}, `${loud.length} issue${loud.length === 1 ? '' : 's'} in ${ev?.name ?? ''}`));
    if (!loud.length) p.append(el('p.muted', {}, 'Nothing red or amber on this event.'));
    for (const v of loud) p.append(el('div', { class: `viol ${v.severity}`, onClick: () => { if (v.placement_ids[0]) { select(v.placement_ids[0]); document.querySelector(`.block[data-id="${v.placement_ids[0]}"]`)?.scrollIntoView({ block: 'center', inline: 'center', behavior: 'smooth' }); } } },
      el('strong', {}, v.rule.replace(/_/g, ' ')), ' — ', v.message));
    if (quiet.length) {
      p.append(el('h3', {}, `${quiet.length} notice${quiet.length === 1 ? '' : 's'}`), el('p.muted', { style: { fontSize: '11px' } }, 'Not painted on the canvas: readiness and locked items not yet placed.'));
      for (const v of quiet) p.append(el('div.viol', { style: { background: '#f7f7f9', borderLeftColor: '#c3c9d1' }, onClick: () => { if (v.placement_ids[0]) select(v.placement_ids[0]); } }, v.message));
    }
    const other = state.violations.filter((v) => !v.quiet && !mine.includes(v)).length;
    if (other) p.append(el('p.muted', {}, `${other} more on other events.`));
  }

  if (state.panelTab === 'progress') {
    const r = progress({ activities: activities(), placements: state.placements, events: state.pack.events, tasks: state.tasks });
    if (!r.total) p.append(el('h2', {}, 'Progress'), el('p.muted', {}, 'No staff tasks in this pack yet.'));
    else {
      // The headline is the pace number, not the raw count: finishing 12 of 124 sounds like
      // nothing, while being 12 ahead of what the calendar asked for is the thing worth seeing.
      const ahead = r.aheadBy;
      p.append(el('h2', {}, 'Staff task progress'),
        el('div', { class: 'pace ' + (ahead > 0 ? 'good' : ahead < 0 ? 'bad' : 'level') },
          el('div.pace-n', {}, ahead > 0 ? `${ahead} ahead` : ahead < 0 ? `${-ahead} behind` : 'On pace'),
          el('div.pace-sub', {}, ahead > 0
            ? `${r.datedDone} done, and only ${r.dueByNow} were due by now.`
            : ahead < 0 ? `${r.datedDone} done of the ${r.dueByNow} due by now.`
            : `${r.datedDone} done, exactly what was due by now.`)),
        el('p.muted', {}, `${r.done} of ${r.total} done (${r.percentDone}%) · ${r.hoursDone} of ${r.hours} hours`
          + `${r.doing ? ' · ' + r.doing + ' in progress' : ''}${r.blocked ? ' · ' + r.blocked + ' blocked' : ''}`),
        el('p.muted', { style: { fontSize: '11px', marginTop: '-4px' } },
          `${r.total} pieces of work from ${r.distinct} tasks — ${r.scheduled} are on the schedule, and a task that repeats counts once per time it runs.`),
        el('div.bar', {}, el('div.bar-fill', { style: { width: `${r.percentDone}%` } })));

      if (r.next) p.append(el('p.muted', { style: { marginTop: '10px' } },
        el('strong', {}, r.next.label), ` needs ${r.next.remaining} more of ${r.next.total} — `,
        r.next.daysAway >= 0 ? `${r.next.daysAway} day${r.next.daysAway === 1 ? '' : 's'} away.` : 'already past.'));

      p.append(el('h3', {}, 'By weekend'));
      const table = el('table.cov', {}, el('thead', {}, el('tr', {}, el('th', {}, 'Due by'), el('th', {}, 'Done'), el('th', {}, 'Left'), el('th', {}, 'Hours left'))));
      const body = el('tbody');
      for (const b of r.buckets) body.append(el('tr', { class: b.remaining ? '' : 'unassigned' },
        el('td.name', { title: b.due ? `due ${b.due}` : 'no deadline' }, b.label),
        el('td', {}, `${b.done}/${b.total}`),
        el('td', {}, String(b.remaining)),
        el('td', {}, String(Math.round((b.minutes - b.minutesDone) / 60)))));
      table.append(body); p.append(table);
      p.append(el('p.muted', { style: { fontSize: '11px' } },
        'Deadlines come from each task\'s weekend tag and the event dates — nothing to maintain by hand. Mark tasks done in the left rail or on a block.'));
    }
  }

  if (state.panelTab === 'coverage') {
    const sds = sdEvents();
    const rows = coverageMatrix({ placements: state.placements, activities: activities(), sdEvents: sds });
    const covered = rows.filter((r) => r.covered), inferred = rows.filter((r) => r.inferred), unassigned = rows.filter((r) => !r.assigned && !r.inferred);
    p.append(el('h2', {}, 'Practice coverage'),
      el('p.muted', {}, `${covered.length} of ${rows.length} presentations have a practice slot${inferred.length ? ` (${inferred.length} inferred from where they are placed — the sheet sync export fills Practice SD in)` : ''}. ${unassigned.length ? unassigned.length + ' have no Practice SD in the Authority sheet and are not placed in any SD yet.' : ''}`),
      el('p.muted', { style: { fontSize: '11px' } }, 'Practice SD comes from the Authority sheet (re-import to update). Click an SD cell to open that weekend.'));
    const table = el('table.cov', {}, el('thead', {}, el('tr', {}, el('th', {}, 'Presentation'), sds.map((s) => el('th', {}, s)), el('th', {}, 'Ready'))));
    const body = el('tbody');
    for (const r of rows) body.append(el('tr', { class: r.assigned ? '' : 'unassigned' },
      el('td.name', { title: r.activity.name }, r.activity.name.replace('Historic American Flag Presentation: ', 'Flag: ').replace('Communicating—', 'Com ')),
      sds.map((s) => el('td', { class: r.cells[s], style: { cursor: 'pointer' }, onClick: () => setEvent(s), title: r.cells[s] === 'missing' ? `Assigned to ${s}, not placed yet` : r.cells[s] === 'ok' ? `Placed in ${s}` : '' },
        r.cells[s] === 'ok' ? '✓' : r.cells[s] === 'missing' ? '✗' : r.assigned || r.inferred ? '' : '?')),
      el('td', { style: { fontSize: '10px' } }, r.activity.ready || '—')));
    table.append(body); p.append(table);
  }
}

// ---------- render ----------
/**
 * Which panes the phone layout shows. Everything else is CSS keyed off these classes, so the
 * desktop layout is untouched by any of it.
 */
function syncBodyClasses() {
  const b = document.body.classList;
  b.toggle('phone', isPhone());
  for (const v of ['schedule', 'tasks', 'progress']) b.toggle(`mv-${v}`, state.mobileView === v);
  // A selected block opens the details as a sheet over the schedule rather than as a third pane.
  b.toggle('has-selection', !!state.selectedId);
}

/** The phone tab bar: the schedule, the jobs, and the number that says how far ahead you are. */
function renderMobileTabs() {
  const nav = clear($('#mtabs'));
  const go = (v) => {
    state.mobileView = v;
    // The Progress tab is the panel's progress view; the Issues button routes here too and keeps
    // its own tab, so only an explicit tap resets it.
    if (v === 'progress') state.panelTab = 'progress';
    if (v !== 'schedule') select(null);
    render('view');
  };
  const tab = (v, label, sub) => el('button', { class: 'mtab' + (state.mobileView === v ? ' on' : ''), onClick: () => go(v) },
    el('span.mtab-l', {}, label), sub ? el('span.mtab-s', {}, sub) : null);
  // The count on the tab is the point of the tab: it shrinks as the team works, which is the
  // whole motivation behind the task feature.
  const r = progress({ activities: activities(), placements: state.placements, events: state.pack.events, tasks: state.tasks });
  nav.append(
    tab('schedule', 'Schedule'),
    tab('tasks', 'My jobs', `${r.done}/${r.total}`),
    tab('progress', 'Progress', r.aheadBy > 0 ? `+${r.aheadBy}` : null));
}

export function render(what = 'all') {
  rememberEvent(state.eventId);
  if (what === 'data') { localStore.save(state.pack.id, serializeSchedule(state)); scheduleRemoteSave(); }
  state.violations = evaluate({ placements: state.placements, activities: activities(), events: state.pack.events, constraints: state.pack.constraints });
  renderHeader();
  renderRail($('#rail'), { onQuickAdd: () => showQuickActivity(() => render('data')) });
  renderCanvas($('#canvas'), {
    violationsByPlacement: byPlacement(state.violations),
    // The way back in from the empty-canvas message, so the person is not left hunting the header.
    onUnlock: state.rosterBlob ? () => showGate(state.rosterBlob).then(async (ok) => { if (ok) await connectToSite(); render('all'); }) : null,
  });
  renderPanel();
  renderMobileTabs();
  syncBodyClasses();
  renderPrintView($('#print-view'));
}

// Prefer the copy on the website. Falls back to this browser when the API is absent (local
// dev, PHP off) or unreachable, so the app still works rather than showing nothing.
async function connectToSite() {
  if (!state.password || new URLSearchParams(location.search).has('local')) { setSync('local', state.password ? '' : 'no password'); return; }
  const api = createApiStore({ password: state.password, editorPassword: cachedEditor() });
  try {
    const remote = await api.load(state.pack.id);
    state.remote = api;
    state.editorPasswordSet = remote.editorPasswordSet;
    state.canEdit = remote.role === 'editor';
    // A cached editor password the server no longer accepts (it was changed) is worse than none:
    // it would keep being sent and keep failing.
    if (!state.canEdit && cachedEditor()) { cacheEditor(''); api.setEditorPassword(''); }
    const localCount = state.placements.length;
    if (remote.version === 0 && localCount) {
      // First run against a fresh server: push what this browser already has rather than
      // silently replacing the person's work with an empty schedule.
      await api.save(state.pack.id, { placements: state.placements, customActivities: state.customActivities, tasks: state.tasks }, { force: true });
      setSync('saved', 'moved this browser\'s plan to the site');
    } else {
      replaceSchedule({ placements: remote.placements, customActivities: remote.customActivities, tasks: remote.tasks });
      state.fileDirty = false;
      // Unlocking mid-session loads the schedule but leaves the picker where it was, and where it
      // was is often SD1 — deliberately blank — so the screen stays empty and the password looks
      // like it did nothing. Land on a weekend that has something on it, unless ?event= asked.
      if (!new URLSearchParams(location.search).get('event') && !eventPlacements(state.eventId).length) {
        state.eventId = chooseEvent(null);
      }
      setSync('saved', remote.savedAt ? `site copy v${remote.version}` : 'site copy is empty');
    }
    startPolling();
  } catch (e) {
    state.remote = null;
    // Offline or unconfigured: this browser keeps its own copy, and editing it harms nobody
    // because nothing here reaches the site.
    state.canEdit = true;
    setSync('local', e.code === 'unavailable' && e.status === 503 ? 'shared saving not set up yet' : e.message);
  }
}

async function init() {
  try { state.pack = await loadPack(PACK_ID); }
  catch (e) { $('#canvas').textContent = `Could not load content pack: ${e.message}`; return; }
  const saved = localStore.load(PACK_ID);
  if (saved) { state.placements = saved.placements ?? []; state.customActivities = (saved.customActivities ?? []).map(normalizeActivity); state.tasks = saved.tasks ?? {}; }
  const q = new URLSearchParams(location.search);
  state.eventId = chooseEvent(q.get('event'));
  state.rosterBlob = await fetchRosterBlob();
  const cached = cachedPassword();
  if (state.rosterBlob && cached) {
    try { state.roster = await decryptRoster(state.rosterBlob, cached); state.password = cached; } catch { forgetRoster(); }
  }
  if (state.rosterBlob && !state.roster && !q.has('nogate')) await showGate(state.rosterBlob);
  // Three days side by side needs ~1,400px of sideways scrolling on a phone; one day needs none.
  if (isPhone() && !q.has('view')) state.view = 'day';
  await connectToSite();
  if (!q.get('event')) state.eventId = chooseEvent(null);
  subscribe(render);
  installDrag({ rail: $('#rail'), canvas: $('#canvas') });
  // Crossing the breakpoint changes the layout AND the lane width, which is baked into every
  // block's inline style — so a rotation has to re-render, not just restyle.
  let wasPhone = isPhone();
  addEventListener('resize', () => {
    const now = isPhone();
    if (now !== wasPhone) { wasPhone = now; if (now) state.view = 'day'; render('all'); }
    else if (now) render('view');   // width changed within phone range: lanes resize with it
  });
  document.addEventListener('keydown', (e) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); } });
  document.addEventListener('click', (e) => { if (!e.target.closest('.menu')) document.querySelectorAll('.menu.open').forEach((m) => m.classList.remove('open')); });
  render('all');
}
init();
