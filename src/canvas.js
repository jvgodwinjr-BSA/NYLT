// Center canvas: one section per event day, lanes per track, blocks sized by duration on the 15-minute spine.
import { PX_PER_SLOT, SLOT_MIN, GUTTER_PX, laneWidth } from './config.js?v=20';
import { state, canEdit, currentEvent, eventPlacements, activityById, resourceLabel } from './state.js?v=20';
import { el, clear, fmt12, fmtRange } from './util.js?v=20';

export const slotsBetween = (a, b) => (b - a) / SLOT_MIN;
export const minToY = (min, day) => slotsBetween(day.startMin, min) * PX_PER_SLOT;

/**
 * One slot is 16px and the block keeps 6px of padding, so under two slots there is not enough
 * room to stack a name above anything. Those blocks lay out side by side instead.
 */
export const isCompact = (durationMin) => durationMin / SLOT_MIN < 2;

/**
 * The second line of a block: when it runs, and who is on it.
 *
 * Exported because resizing rewrites this line live, and a second copy of the formatting in
 * drag.js would drift from this one. A compact block drops the time rather than the people — the
 * row's position and the gutter already say when it is.
 */
export function blockMetaText(p, durationMin = p.duration_min) {
  const who = (p.resource_ids ?? []).map(resourceLabel);
  if (isCompact(durationMin)) return who.join(', ');
  const range = fmtRange(p.start_min, p.start_min + durationMin);
  return who.length ? `${range} · ${who.join(', ')}` : range;
}
export const yToMin = (y, day) => day.startMin + Math.round(y / PX_PER_SLOT) * SLOT_MIN;

/** Geometry for a placement inside its day body. Returns null if the day is not on the canvas. */
export function blockGeometry(p, ev) {
  const day = ev.days.find((d) => d.date === p.day);
  if (!day) return null;
  const laneIdx = Math.max(0, ev.tracks.findIndex((t) => t.id === p.track_id));
  const track = ev.tracks[laneIdx];
  const top = minToY(p.start_min, day);
  const height = Math.max(PX_PER_SLOT, (p.duration_min / SLOT_MIN) * PX_PER_SLOT);
  const LW = laneWidth(ev.tracks.length);
  const left = GUTTER_PX + (track?.is_all_hands ? 0 : laneIdx * LW);
  const width = track?.is_all_hands ? ev.tracks.length * LW : LW;
  return { day, track, laneIdx, top, height, left, width };
}

export function renderCanvas(root, { violationsByPlacement = new Map(), onUnlock = null } = {}) {
  clear(root);
  const ev = currentEvent();
  if (!ev) { root.append(el('p.empty', {}, 'No event selected.')); return; }
  const days = state.view === 'day' ? [ev.days[Math.min(state.dayIndex, ev.days.length - 1)]] : ev.days;
  const LW = laneWidth(ev.tracks.length);
  const width = GUTTER_PX + ev.tracks.length * LW;
  const placements = eventPlacements(ev.id);

  if (!placements.length) {
    // Two different nothings, and telling someone the wrong one is how an empty screen gets
    // reported as a broken site. The schedule lives on the website behind the shared password,
    // so a browser without it has no schedule at all — that is not an empty weekend waiting to
    // be filled in, and inviting the person to start dragging would be a lie.
    const neverLoaded = !state.remote && !state.placements.length;
    const others = state.pack.events.filter((e) => e.id !== ev.id && state.placements.some((p) => p.event_id === e.id));
    root.append(neverLoaded
      ? el('div.empty-event.locked', {},
          el('strong', {}, 'The schedule has not loaded, because this browser has no password.'),
          el('p.muted', {}, 'Everyone’s schedule is kept on the website, and the shared password is what opens it. Without it you get this empty copy, which nobody else can see.'),
          onUnlock ? el('button.btn.primary', { onClick: onUnlock }, 'Enter the shared password') : null)
      : el('div.empty-event', {},
          el('strong', {}, `Nothing scheduled in ${ev.name} yet.`),
          el('p.muted', {}, canEdit() ? 'Drag an activity from the left rail onto a lane below to start.' : 'Nothing has been put on this weekend yet.'),
          others.length ? el('p.muted', {}, `Other events do have a schedule: ${others.map((e) => e.name).join(', ')}. Switch with the picker above.`) : null));
  }

  for (const day of days) {
    const height = slotsBetween(day.startMin, day.endMin) * PX_PER_SLOT;
    const body = el('div.day-body', { dataset: { day: day.date, startMin: day.startMin, endMin: day.endMin }, style: { height: `${height}px`, width: `${width}px` } });
    // gutter with hour labels
    const gutter = el('div.gutter', { style: { width: `${GUTTER_PX}px` } });
    for (let m = Math.ceil(day.startMin / 60) * 60; m <= day.endMin; m += 60) gutter.append(el('div.hour', { style: { top: `${minToY(m, day)}px` } }, fmt12(m)));
    body.append(gutter);
    // lanes
    ev.tracks.forEach((t, i) => body.append(el('div.lane', { class: `lane${t.is_all_hands ? ' all-hands' : ''}`, dataset: { trackId: t.id, laneIdx: i },
      style: { left: `${GUTTER_PX + i * LW}px`, width: `${LW}px`, '--slot': `${PX_PER_SLOT}px`, '--hour': `${PX_PER_SLOT * 4}px` } })));
    // blocks
    for (const p of placements.filter((p) => p.day === day.date)) {
      const g = blockGeometry(p, ev); if (!g) continue;
      const a = activityById(p.activity_id);
      const v = violationsByPlacement.get(p.id) ?? [];
      const sev = v.some((x) => x.severity === 'hard') ? 'hard' : v.length ? 'soft' : '';
      // Who is on a block used to be a third stacked line, which only cleared the block's height
      // at 45 minutes — so most assignments were invisible on the canvas. It rides with the time
      // instead, and a block too short for two lines puts the name and the people side by side.
      // Nothing is ever dropped silently: the hover title carries the lot.
      const compact = isCompact(p.duration_min);
      const label = a?.name ?? p.activity_id;
      const who = (p.resource_ids ?? []).map(resourceLabel);
      const range = fmtRange(p.start_min, p.start_min + p.duration_min);
      const block = el('div.block', {
        class: `block type-${a?.type ?? 'other'}${g.track?.is_all_hands ? ' all-hands' : ''}${state.selectedId === p.id ? ' selected' : ''}${sev ? ' viol-' + sev : ''}${compact ? ' compact' : ''}`,
        dataset: { id: p.id },
        title: v.map((x) => x.message).join('\n')
          || `${label}\n${range}${who.length ? '\n' + who.join(', ') : ''}`,
        style: { top: `${g.top}px`, height: `${g.height}px`, left: `${g.left}px`, width: `${g.width}px` } },
        el('div.b-name', {}, label),
        // Compact drops the time rather than the people: the row's position and the gutter already
        // say when it is, and who is on it is the thing that was missing.
        el('div.b-meta', {}, blockMetaText(p, p.duration_min)),
        el('div.b-resize', { dataset: { resize: p.id } }));
      body.append(block);
    }
    const heads = el('div.lane-heads', { style: { width: `${width}px` } }, el('div', { style: { width: `${GUTTER_PX}px` } }),
      ev.tracks.map((t) => el('div.lane-head', { class: `lane-head${t.is_all_hands ? ' all-hands' : ''}`, style: { width: `${LW}px` } }, t.name)));
    root.append(el('section.day', { dataset: { day: day.date } },
      el('header.day-head', {}, el('strong', {}, `${day.label} · Day ${day.n}`), el('span.muted', {}, ` ${fmtRange(day.startMin, day.endMin)}`)),
      heads, body));
  }
}
