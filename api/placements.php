<?php
// Shared schedule storage for the Program Scheduler.
//
//   GET  /api/placements.php?pack=nylt-27-1   -> the current schedule
//   PUT  /api/placements.php?pack=nylt-27-1   -> replace it
//
// Both require the shared password — the same one that unlocks the roster — sent as the
// X-Schedule-Password header. The password itself is never stored; api/config.php holds a
// PBKDF2-SHA256 hash, and is a .php file so the server executes it rather than serving it.
//
// Optimistic locking: every write bumps `version`, and a PUT carrying a stale version is
// rejected with 409 and the current document, so two people editing at once cannot silently
// clobber each other. flock() serialises concurrent writes.
declare(strict_types=1);

header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');
header('X-Content-Type-Options: nosniff');
header('X-Robots-Tag: noindex, nofollow');

function out(int $code, array $body) {
    http_response_code($code);
    echo json_encode($body, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    exit;
}

$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
if ($method === 'OPTIONS') out(204, []);

$configPath = __DIR__ . '/config.php';
if (!is_file($configPath)) {
    out(503, ['error' => 'not_configured', 'message' => 'api/config.php is missing. Run: npm run api-password']);
}
$cfg = require $configPath;

// --- auth ---------------------------------------------------------------
// Two passwords. The shared one is the price of entry and is all most of the staff ever get;
// the editor one is what lets you change the schedule. `editor` missing from the config means
// the site was set up before the split, so the shared password still does everything.
function verify(string $given, array $rule): bool {
    if ($given === '' || !isset($rule['salt'], $rule['hash'], $rule['iterations'])) return false;
    $calc = hash_pbkdf2('sha256', $given, (string)base64_decode((string)$rule['salt']), (int)$rule['iterations'], 32, true);
    return hash_equals((string)base64_decode((string)$rule['hash']), $calc);
}

if (!verify((string)($_SERVER['HTTP_X_SCHEDULE_PASSWORD'] ?? ''), $cfg)) {
    usleep(250000); // blunt the rate of online guessing
    out(401, ['error' => 'unauthorized']);
}

$hasEditorPassword = isset($cfg['editor']) && is_array($cfg['editor']);
$role = 'editor';
if ($hasEditorPassword) {
    $role = verify((string)($_SERVER['HTTP_X_EDITOR_PASSWORD'] ?? ''), $cfg['editor']) ? 'editor' : 'viewer';
    if ($role === 'viewer' && ($_SERVER['HTTP_X_EDITOR_PASSWORD'] ?? '') !== '') usleep(250000);
}

// --- storage ------------------------------------------------------------
$pack = preg_replace('/[^A-Za-z0-9._-]/', '', (string)($_GET['pack'] ?? ''));
if ($pack === '' || strpos($pack, '..') !== false) out(400, ['error' => 'bad_pack']);

$dir = __DIR__ . '/data';
if (!is_dir($dir) && !@mkdir($dir, 0775, true)) out(500, ['error' => 'no_data_dir', 'message' => 'api/data is missing and could not be created']);
$file = $dir . '/' . $pack . '.json';

$empty = [
    'format' => 'program-scheduler/schedule', 'version' => 0, 'pack' => $pack,
    'placements' => [], 'customActivities' => [], 'tasks' => new stdClass(), 'savedAt' => null, 'savedBy' => null,
];

/**
 * `tasks` is a map keyed by activity id, and an empty map must stay `{}`.
 *
 * Everything here is decoded with json_decode($s, true), which turns `{}` into an empty PHP
 * array — and an empty array re-encodes as `[]`. The client spreads this value, so handing it an
 * array instead of an object is a real difference. Re-cast it on the way out.
 */
function withTasksAsObject(array $doc): array {
    $doc['tasks'] = (object)(isset($doc['tasks']) && is_array($doc['tasks']) ? $doc['tasks'] : []);
    return $doc;
}

if ($method === 'GET') {
    $data = is_file($file) ? json_decode((string)file_get_contents($file), true) : null;
    $doc = is_array($data) ? withTasksAsObject($data) : $empty;
    // The browser hides what it cannot use, but this is only a hint: the PUT below is the gate.
    $doc['role'] = $role;
    $doc['editorPasswordSet'] = $hasEditorPassword;
    out(200, $doc);
}

if ($method !== 'PUT' && $method !== 'POST') out(405, ['error' => 'method_not_allowed']);

$body = json_decode((string)file_get_contents('php://input'), true);
if (!is_array($body) || !isset($body['placements']) || !is_array($body['placements'])) {
    out(400, ['error' => 'bad_body', 'message' => 'expected {version, placements[], customActivities[]}']);
}

$fh = @fopen($file, 'c+');
if ($fh === false) out(500, ['error' => 'cannot_open', 'message' => 'api/data is not writable']);
if (!flock($fh, LOCK_EX)) { fclose($fh); out(500, ['error' => 'cannot_lock']); }

$cur = json_decode((string)stream_get_contents($fh), true);
$curVersion = (is_array($cur) && isset($cur['version'])) ? (int)$cur['version'] : 0;
$sent = isset($body['version']) ? (int)$body['version'] : -1;
$force = (($_GET['force'] ?? '') === '1');

if (!$force && $sent !== $curVersion) {
    flock($fh, LOCK_UN); fclose($fh);
    out(409, [
        'error' => 'conflict', 'yourVersion' => $sent, 'currentVersion' => $curVersion,
        'current' => is_array($cur) ? withTasksAsObject($cur) : $empty,
    ]);
}

// A viewer may tick a staff task and nothing else. Checked here rather than trusted from the
// browser, and checked after the version test above so that someone else's edit arriving mid-tick
// reads as the conflict it is rather than as a permission problem.
//
// The comparison is order- and key-insensitive: the client rebuilds these arrays constantly, and
// a viewer whose placements merely came back in a different order has still changed nothing.
function canon($v) {
    if (!is_array($v)) return $v;
    if ($v !== [] && array_keys($v) === range(0, count($v) - 1)) return array_map('canon', $v);
    ksort($v);
    return array_map('canon', $v);
}
function sig($list): string {
    $l = is_array($list) ? array_values($list) : [];
    usort($l, fn($a, $b) => strcmp((string)($a['id'] ?? ''), (string)($b['id'] ?? '')));
    return (string)json_encode(canon($l));
}

if ($role === 'viewer') {
    $curPlacements = (is_array($cur) && isset($cur['placements']) && is_array($cur['placements'])) ? $cur['placements'] : [];
    $curCustom = (is_array($cur) && isset($cur['customActivities']) && is_array($cur['customActivities'])) ? $cur['customActivities'] : [];
    $newCustom = isset($body['customActivities']) && is_array($body['customActivities']) ? $body['customActivities'] : [];
    if (sig($body['placements']) !== sig($curPlacements) || sig($newCustom) !== sig($curCustom)) {
        flock($fh, LOCK_UN); fclose($fh);
        out(403, ['error' => 'read_only',
            'message' => 'This password can read the schedule and tick staff tasks, but not change the schedule itself.']);
    }
}

$next = [
    'format' => 'program-scheduler/schedule',
    'version' => $curVersion + 1,
    'pack' => $pack,
    'placements' => $body['placements'],
    'customActivities' => isset($body['customActivities']) && is_array($body['customActivities']) ? $body['customActivities'] : [],
    // Task status, keyed by activity id. Must be listed here: this array is rebuilt from scratch on
    // every write, so a key that is missing is silently dropped and the client sees its change
    // save and then vanish on the next load.
    // Cast, not a bare array: an empty PHP array encodes as [] and the client expects an object.
    'tasks' => (object)(isset($body['tasks']) && is_array($body['tasks']) ? $body['tasks'] : []),
    'savedAt' => gmdate('c'),
    'savedBy' => substr((string)($body['savedBy'] ?? ''), 0, 40),
];
$json = json_encode($next, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
ftruncate($fh, 0);
rewind($fh);
fwrite($fh, (string)$json);
fflush($fh);
flock($fh, LOCK_UN);
fclose($fh);

out(200, ['ok' => true, 'version' => $next['version'], 'savedAt' => $next['savedAt']]);
