// The view-only tier. The browser hides the drag handles, but hiding a control is not a
// permission — this is the file that proves the server itself refuses the write, because the
// whole point of handing the shared password to two dozen teenagers is that it cannot move a block.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, cpSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { configFor, renderConfig } from '../scripts/api-password.mjs';

const PW = 'shared-test-passphrase';
const ED = 'editor-test-passphrase';
let php = null, root = null, base = null;
const havePhp = (() => { try { execFileSync('php', ['--version'], { stdio: 'pipe' }); return true; } catch { return false; } })();

before(async () => {
  if (!havePhp) return;
  root = mkdtempSync(join(tmpdir(), 'api-ro-'));
  mkdirSync(join(root, 'api/data'), { recursive: true });
  cpSync(resolve('api/placements.php'), join(root, 'api/placements.php'));
  writeFileSync(join(root, 'api/config.php'), renderConfig(configFor(PW), configFor(ED)));
  const port = 9900 + Math.floor(Math.random() * 90);
  base = `http://127.0.0.1:${port}/api/placements.php`;
  php = spawn('php', ['-S', `127.0.0.1:${port}`, '-t', root], { stdio: 'ignore' });
  for (let i = 0; i < 50; i++) {
    try { await fetch(base); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
});
after(() => { php?.kill(); if (root) rmSync(root, { recursive: true, force: true }); });

const call = (method, pack, body, { editor = false, force = false } = {}) => fetch(
  `${base}?pack=${pack}${force ? '&force=1' : ''}`, {
    method,
    headers: {
      'X-Schedule-Password': PW, 'Content-Type': 'application/json',
      ...(editor ? { 'X-Editor-Password': ED } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const opts = () => ({ skip: havePhp ? false : 'php not installed' });

const BLOCK = { id: 'p1', activity_id: 'lunch', event_id: 'W2', track_id: 'W2-all', day: '2027-02-20', start_min: 720, duration_min: 60, resource_ids: ['TG-1'], flags: [], notes: '' };
const seed = async (pack) => {
  const r = await call('PUT', pack, { version: 0, placements: [BLOCK], customActivities: [], tasks: {} }, { editor: true });
  assert.equal(r.status, 200, 'seeding with the editor password works');
  return (await r.json()).version;
};

test('GET reports which role the caller got', opts(), async () => {
  const viewer = await (await call('GET', 'r1')).json();
  assert.equal(viewer.role, 'viewer');
  assert.equal(viewer.editorPasswordSet, true);
  const editor = await (await call('GET', 'r1', undefined, { editor: true })).json();
  assert.equal(editor.role, 'editor');
});

test('a viewer can still read the whole schedule', opts(), async () => {
  const v = await seed('r2');
  const d = await (await call('GET', 'r2')).json();
  assert.equal(d.version, v);
  assert.deepEqual(d.placements, [BLOCK], 'view-only means view, not a redacted copy');
});

test('a viewer cannot move a block', opts(), async () => {
  const version = await seed('r3');
  const moved = [{ ...BLOCK, start_min: 780 }];
  const r = await call('PUT', 'r3', { version, placements: moved, customActivities: [], tasks: {} });
  assert.equal(r.status, 403);
  assert.equal((await r.json()).error, 'read_only');
  assert.deepEqual((await (await call('GET', 'r3')).json()).placements, [BLOCK], 'the stored block did not move');
});

test('a viewer cannot add, delete, resize or reassign', opts(), async () => {
  const version = await seed('r4');
  const cases = {
    added: [BLOCK, { ...BLOCK, id: 'p2' }],
    deleted: [],
    resized: [{ ...BLOCK, duration_min: 90 }],
    reassigned: [{ ...BLOCK, resource_ids: ['TG-2'] }],
    renoted: [{ ...BLOCK, notes: 'snuck in' }],
    reflagged: [{ ...BLOCK, flags: ['override'] }],
  };
  for (const [what, placements] of Object.entries(cases)) {
    const r = await call('PUT', 'r4', { version, placements, customActivities: [], tasks: {} });
    assert.equal(r.status, 403, `${what} should be refused`);
  }
  assert.deepEqual((await (await call('GET', 'r4')).json()).placements, [BLOCK]);
});

test('a viewer cannot add a custom activity to the catalog', opts(), async () => {
  const version = await seed('r5');
  const r = await call('PUT', 'r5', { version, placements: [BLOCK], tasks: {},
    customActivities: [{ id: 'custom-x', name: 'Mine', duration_min: 60, type: 'staff_task', audience: 'staff', delivery: 'Staff', soft_vs_hard: 'soft', tags: [] }] });
  assert.equal(r.status, 403);
});

// This is the half that has to keep working: the Progress number is the thing the staff card
// tells youth staff to go and move.
test('a viewer CAN tick a staff task off', opts(), async () => {
  const version = await seed('r6');
  const tasks = { 'qm-order-patches': { status: 'done', by: 'QM-1', at: '2026-12-09T10:00:00Z' } };
  const r = await call('PUT', 'r6', { version, placements: [BLOCK], customActivities: [], tasks });
  assert.equal(r.status, 200, await r.text());
  const d = await (await call('GET', 'r6')).json();
  assert.deepEqual(d.tasks, tasks);
  assert.deepEqual(d.placements, [BLOCK], 'and the schedule is untouched');
});

// The client rebuilds these arrays on every render, so "unchanged" has to mean unchanged in
// substance. If order counted, a viewer ticking a task would be refused at random.
test('a task-only write survives the placements coming back reordered or re-keyed', opts(), async () => {
  const second = { ...BLOCK, id: 'p2', start_min: 900 };
  const version = (await (await call('PUT', 'r7', { version: 0, placements: [BLOCK, second], customActivities: [], tasks: {} }, { editor: true })).json()).version;
  const shuffled = [
    // same two placements: reversed, and with their keys in a different order
    { duration_min: second.duration_min, id: second.id, start_min: second.start_min, activity_id: second.activity_id, event_id: second.event_id, track_id: second.track_id, day: second.day, resource_ids: second.resource_ids, flags: second.flags, notes: second.notes },
    BLOCK,
  ];
  const r = await call('PUT', 'r7', { version, placements: shuffled, customActivities: [], tasks: { t: { status: 'doing' } } });
  assert.equal(r.status, 200, await r.text());
});

test('force=1 does not let a viewer past the lock', opts(), async () => {
  const version = await seed('r8');
  const r = await call('PUT', 'r8', { version, placements: [], customActivities: [], tasks: {} }, { force: true });
  assert.equal(r.status, 403, 'force is for resolving conflicts, not for escalating');
  assert.deepEqual((await (await call('GET', 'r8')).json()).placements, [BLOCK]);
});

test('a stale viewer write reads as a conflict, not as a permission problem', opts(), async () => {
  await seed('r9');
  await call('PUT', 'r9', { version: 1, placements: [{ ...BLOCK, start_min: 800 }], customActivities: [], tasks: {} }, { editor: true });
  // The viewer is now a version behind; their tick must report 409 so the client can merge,
  // rather than 403, which would send them to find the Course Director for no reason.
  const r = await call('PUT', 'r9', { version: 1, placements: [BLOCK], customActivities: [], tasks: { t: { status: 'done' } } });
  assert.equal(r.status, 409);
});

test('a wrong editor password is simply a viewer, never an error', opts(), async () => {
  const version = await seed('r10');
  const r = await fetch(`${base}?pack=r10`, { method: 'PUT',
    headers: { 'X-Schedule-Password': PW, 'X-Editor-Password': 'not-it', 'Content-Type': 'application/json' },
    body: JSON.stringify({ version, placements: [], customActivities: [], tasks: {} }) });
  assert.equal(r.status, 403);
});

test('the editor password alone is not enough — the shared one is still required', opts(), async () => {
  const r = await fetch(`${base}?pack=r11`, { headers: { 'X-Editor-Password': ED } });
  assert.equal(r.status, 401);
});

test('neither password appears in the generated config', () => {
  const php = renderConfig(configFor(PW), configFor(ED));
  assert.ok(!php.includes(PW) && !php.includes(ED));
  assert.match(php, /'editor' => \[/);
  // The key, not the word: the file explains 'editor' in a comment whether or not one is set.
  assert.doesNotMatch(renderConfig(configFor(PW)), /'editor' => \[/, 'omitted when there is no editor password');
});
