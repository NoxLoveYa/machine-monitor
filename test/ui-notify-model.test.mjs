import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeState } from '../public/model.js';
import { bellOf, deriveAll, deriveAlerts, FAILURE_EXPIRES_MS, groupAlerts, idOf, needsYou, NOTE_EXPIRES_MS, trackAlerts, unreadOf } from '../public/notify-model.js';
import { createNotifyStore } from '../public/notify-store.js';

// Alerts (public/notify-model.js, docs/ux-redesign/alerts.md): derived from the state, one per group key, with episodes and a read state
// kept apart in the store. Invented names; the numbers in the test names are the acceptance checks of docs/ux-redesign/components-and-checks.md.

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = 1_800_000_000_000;
const machine = (id, over = {}) => ({ id, name: id[0].toUpperCase() + id.slice(1), os: 'linux', status: 'online', updatedAt: NOW - 1000, intervalMs: 3000, jobs: [], health: { cpu: { cores: 32, pct: 5 } }, ...over });
const MACHINES = () => ['main', 'builder', 'mini'].map((id) => machine(id));
const stateOf = (entries, machines = MACHINES(), extra = {}) => normalizeState({ generatedAt: NOW, config: { version: 2 }, projects: [], machines, ...extra, journal: { entries, sources: [{ machine: 'main', name: 'job-journal', ok: true, entries: entries.length, live: 0, skipped: {} }] } });

// A finished entry as /api/state serves it; `ago`: minutes since it ended. It failed, unless `passed`.
function entry(id, ago, over = {}) {
  const ended = NOW - ago * MIN;
  return {
    schema: 'job-journal/1', id, key: `main/job-journal/${id}`, parent: null, kind: 'test', label: 'cargo test -p core', command: 'cargo test -p core', class: 'win-run', project: 'app', worktree: 'docs',
    origin: { machine: 'main', pid: 4242, pidStart: NOW - 600 * MIN }, owner: { pid: 4242, pidStart: NOW - 600 * MIN }, originMachine: 'main', originStatus: 'online',
    state: 'failed', wait: null, placement: { kind: 'fastest', machine: 'builder', preferred: 'builder', reason: 'fastest free', skipped: [] },
    times: { requested: ended - 2 * MIN, started: ended - MIN, ended },
    attempts: [{ n: 1, machine: 'builder', started: ended - MIN, ended, outcome: 'failed', exit: 101, link: [] }],
    exit: 101, outcome: 'failed', updated: ended, ranOn: 'builder', ranOnStatus: 'online', links: [], folded: [], dispatcherGone: false, ...over,
  };
}
const passed = (id, ago, over = {}) => entry(id, ago, { state: 'done', outcome: 'ok', exit: 0, attempts: [{ n: 1, machine: 'builder', started: NOW - (ago + 1) * MIN, ended: NOW - ago * MIN, outcome: 'ok', exit: 0, link: [] }], ...over });
// a job that waits `min` minutes for the builder; its dispatcher is alive
const waiting = (id, min, over = {}) => entry(id, 0, {
  state: 'waiting', outcome: null, exit: null, placement: null, ranOn: null, attempts: [], ownerAlive: true, updated: NOW - 1000,
  times: { requested: NOW - min * MIN }, wait: { since: NOW - min * MIN, position: 1, of: 3, machines: [{ machine: 'builder', why: 'busy flag' }] }, ...over,
});
const running = (id, over = {}) => entry(id, 0, { state: 'running', outcome: null, exit: null, times: { requested: NOW - 3 * MIN, started: NOW - 2 * MIN }, updated: NOW - 1000, attempts: [{ n: 1, machine: 'builder', started: NOW - 2 * MIN, outcome: 'running', link: [] }], ...over });

const memoryStorage = () => {
  const m = new Map();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), map: m };
};
const storeAt = (now = () => NOW) => createNotifyStore({ storage: memoryStorage(), now });
const kinds = (alerts) => alerts.map((a) => a.kind);
const EMPTY = { open: {}, log: [] };

test('1: a failure alert that was read is not in the bell and not in "Needs you"', () => {
  const store = storeAt();
  const [alert] = deriveAlerts(stateOf([entry('bad', 10)]), NOW);
  assert.deepEqual([alert.sev, alert.kind, alert.title, alert.target], ['error', 'job-failed', 'cargo test core failed on Builder', 'run:main/job-journal/bad']);
  assert.deepEqual(bellOf([alert], store.isRead), { count: 1, error: true });
  assert.deepEqual(needsYou([alert], store.isRead), [alert]);
  store.markRead(alert);
  assert.deepEqual(bellOf([alert], store.isRead), { count: 0, error: false });
  assert.deepEqual(needsYou([alert], store.isRead), []);
  assert.deepEqual(unreadOf([alert], store.isRead), [], 'and not in the Unread tab; it is in All, muted');
});

test('2: a read failure alert is unread again when the same command fails again in the same branch (and not for another command or branch)', () => {
  const store = storeAt();
  const [first] = deriveAlerts(stateOf([entry('bad', 30)]), NOW);
  store.markRead(first);
  assert.equal(store.isRead(first), true);
  const [again] = deriveAlerts(stateOf([entry('bad', 30), entry('bad2', 10)]), NOW);
  assert.equal(again.id, first.id, 'the same alert');
  assert.equal(again.count, 2);
  assert.equal(store.isRead(again), false, 'a later occurrence');
  // the same second or two later is only the jitter of "finished N s ago", not a new occurrence
  assert.equal(store.isRead({ ...first, lastAt: first.lastAt + 2000 }), true);
  const other = deriveAlerts(stateOf([entry('bad', 30), entry('x', 10, { command: 'cargo test -p net', label: 'cargo test -p net' })]), NOW);
  assert.equal(other.length, 2, 'another command is another alert');
  assert.equal(store.isRead(other.find((a) => a.title.includes('core'))), true, 'and leaves the read one read');
});

test('3: a wait alert read at 15 minutes is unread again past 60, and is an error then', () => {
  const store = storeAt();
  const at15 = deriveAlerts(stateOf([waiting('w1', 15)]), NOW).find((a) => a.kind === 'long-wait');
  assert.equal(at15.sev, 'warning');
  store.markRead(at15);
  assert.equal(store.isRead(at15), true);
  const at61 = deriveAlerts(stateOf([waiting('w1', 61)]), NOW).find((a) => a.kind === 'long-wait');
  assert.equal(at61.id, at15.id.replace(/#\d+$/, `#${at61.firstAt}`), 'the same key');
  assert.equal(at61.sev, 'error');
  assert.equal(store.isRead({ ...at61, id: at15.id }), false, 'the severity rose: unread again');
});

test('4: a failure with a later pass of the same command, project and branch has no alert; History holds it as fixed, with the passing run', () => {
  const failing = stateOf([entry('bad', 14)]);
  const fixed = stateOf([entry('bad', 14), passed('good', 5)]);
  assert.deepEqual(deriveAlerts(fixed, NOW), []);
  const one = trackAlerts(EMPTY, deriveAll(failing, NOW), NOW, { baseline: true });
  assert.equal(one.alerts.length, 1);
  const two = trackAlerts(one.memory, deriveAll(fixed, NOW + MIN), NOW + MIN);
  assert.deepEqual(two.alerts, []);
  assert.equal(two.ended.length, 1);
  assert.deepEqual([two.ended[0].end, two.ended[0].ref, two.ended[0].id, two.ended[0].endedAt], ['fixed', 'run:main/job-journal/good', one.alerts[0].id, NOW - 5 * MIN]);
  assert.deepEqual(two.memory.log.map((r) => r.end), ['fixed'], 'History keeps it');
  // a pass of another command fixes nothing
  assert.equal(deriveAlerts(stateOf([entry('bad', 14), passed('other', 5, { command: 'cargo test -p net', label: 'cargo test -p net' })]), NOW).length, 1);
});

test('5: two failures of one command in one branch are one alert with count 2, newest first', () => {
  const alerts = deriveAlerts(stateOf([entry('a', 30), entry('b', 10)]), NOW);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].count, 2);
  assert.equal(alerts[0].title, 'cargo test core failed 2× on Builder');
  assert.deepEqual(alerts[0].items, ['run:main/job-journal/b', 'run:main/job-journal/a']);
  assert.equal(alerts[0].target, 'run:main/job-journal/b');
  assert.deepEqual([alerts[0].firstAt, alerts[0].lastAt], [NOW - 30 * MIN, NOW - 10 * MIN]);
});

test('6: a gate that failed because one of its jobs failed is one alert, the gate\'s, and the job is one of its items', () => {
  const gate = entry('g1', 12, { kind: 'group', class: 'gate', label: 'gate on builder', command: 'powershell -NoProfile -File scripts\\checks.ps1', exit: 1, attempts: [], ranOn: null, placement: { kind: 'pinned', machine: 'builder', skipped: [] } });
  const kid = entry('k1', 13, { parent: 'g1', command: 'cargo clippy', label: 'cargo clippy' });
  const alerts = deriveAlerts(stateOf([gate, kid]), NOW);
  assert.equal(alerts.length, 1);
  assert.deepEqual([alerts[0].kind, alerts[0].key], ['gate-failed', 'gate:app/docs/powershell -NoProfile -File scripts\\checks.ps1']);
  assert.deepEqual(alerts[0].items, ['run:main/job-journal/g1', 'run:main/job-journal/k1']);
  assert.match(alerts[0].title, /^gate failed at cargo clippy$/);
  assert.match(alerts[0].sub, /1 failing job$/);
  // a gate whose job is gone from the window is still one
  assert.equal(deriveAlerts(stateOf([gate]), NOW).length, 1);
});

test('7: five live entries of one dispatcher whose process is gone are one alert; for less than 2 minutes they are none', () => {
  const gone = (i, silent) => running(`r${i}`, { ownerAlive: false, originAlive: false, dispatcherGone: true, updated: NOW - silent });
  const five = (silent) => stateOf([0, 1, 2, 3, 4].map((i) => gone(i, silent)));
  const alerts = deriveAlerts(five(3 * MIN), NOW);
  assert.equal(alerts.length, 1);
  assert.deepEqual([alerts[0].kind, alerts[0].key, alerts[0].count, alerts[0].sev], ['dispatcher-gone', 'gone:main/4242', 5, 'warning']);
  assert.equal(alerts[0].title, '5 jobs lost their dispatcher');
  assert.equal(alerts[0].sub, 'Main, pid 4242');
  assert.deepEqual(deriveAlerts(five(MIN + 59_000), NOW), [], 'silent for less than two minutes: not an alert yet');
  assert.equal(deriveAlerts(five(2 * MIN), NOW).length, 1, 'two minutes is the grace');
  // another dispatcher is another alert
  const other = running('r9', { ownerAlive: false, originAlive: false, dispatcherGone: true, updated: NOW - 5 * MIN, origin: { machine: 'main', pid: 777, pidStart: NOW - 600 * MIN } });
  assert.equal(deriveAlerts(stateOf([gone(0, 3 * MIN), other]), NOW).length, 2);
  // an entry whose dispatcher machine does not answer is old news (the machine is the alert)
  const down = stateOf([gone(0, 3 * MIN)], MACHINES().map((m) => (m.id === 'main' ? { ...m, status: 'offline', updatedAt: NOW - 10 * MIN } : m)));
  assert.deepEqual(kinds(deriveAlerts(down, NOW)), ['machine-down']);
});

test('8: a wait of 9 minutes is no alert, 10 a warning, 60 an error (and a dispatcher that is gone waits for nobody)', () => {
  const wait = (min) => deriveAlerts(stateOf([waiting('w1', min)]), NOW).find((a) => a.kind === 'long-wait');
  assert.equal(wait(9), undefined);
  assert.equal(wait(9.99), undefined, 'a second under ten minutes');
  assert.equal(wait(10).sev, 'warning');
  assert.equal(wait(59.9).sev, 'warning');
  assert.equal(wait(60).sev, 'error', 'exactly 60:00 is the limit');
  assert.equal(wait(120).sev, 'error');
  const gone = waiting('w1', 90, { ownerAlive: false, dispatcherGone: true });
  assert.equal(deriveAlerts(stateOf([gone]), NOW).some((a) => a.kind === 'long-wait'), false, 'it waits for nobody');
  // grouped by the machine of the first reason and what kind of reason it is
  const grouped = deriveAlerts(stateOf([waiting('a', 12), waiting('b', 20), waiting('c', 30, { wait: { since: NOW - 30 * MIN, machines: [{ machine: 'mini', why: 'unreachable', downSince: NOW - 40 * MIN }] } }), waiting('d', 25, { wait: null })]), NOW).filter((a) => a.kind === 'long-wait');
  assert.deepEqual(grouped.map((a) => [a.key, a.count]).sort(), [['wait:builder:full', 2], ['wait:mini:unreachable', 1], ['wait:none', 1]]);
  const full = grouped.find((a) => a.key === 'wait:builder:full');
  assert.equal(full.title, '2 jobs waiting over 10m for Builder');
  assert.deepEqual(full.items, ['run:main/job-journal/b', 'run:main/job-journal/a'], 'the longest first');
  assert.match(full.sub, /^Builder busy flag · longest 20m$/);
});

test('9: a fail-first run that failed is no alert; one that passed is a warning', () => {
  const failed = entry('ff', 5, { expect: 'fail' });
  assert.deepEqual(deriveAlerts(stateOf([failed]), NOW), []);
  const surprise = passed('ff2', 5, { expect: 'fail' });
  const alerts = deriveAlerts(stateOf([surprise]), NOW);
  assert.deepEqual(alerts.map((a) => [a.sev, a.kind, a.key]), [['warning', 'failpass', 'failpass:app/docs/cargo test -p core']]);
  // its pass fixes nothing: the plain failure before it is still an alert
  assert.deepEqual(kinds(deriveAlerts(stateOf([entry('bad', 30), surprise]), NOW)).sort(), ['failpass', 'job-failed']);
});

test('10: a machine that did not answer one poll is no alert; after 2 polls and 30 s it is critical, and it resolves when the machine answers', () => {
  const down = (ageMs, over = {}) => stateOf([], [machine('main'), machine('builder', { status: 'offline', updatedAt: NOW - ageMs, error: 'ssh: timed out', ...over })]);
  assert.deepEqual(deriveAlerts(down(3000), NOW), [], 'one poll');
  assert.deepEqual(deriveAlerts(down(29_000), NOW), [], 'two polls but not 30 s');
  assert.deepEqual(deriveAlerts(down(35_000, { intervalMs: 20_000 }), NOW), [], '30 s but not two polls of 20 s: whichever is later');
  const [alert] = deriveAlerts(down(31_000), NOW);
  assert.deepEqual([alert.sev, alert.kind, alert.key, alert.title, alert.sub, alert.target], ['critical', 'machine-down', 'machine:builder', 'Builder is not answering', 'ssh: timed out', 'machine:builder']);
  assert.equal(deriveAlerts(down(41_000, { intervalMs: 20_000 }), NOW).length, 1, 'past both');
  assert.deepEqual(deriveAlerts(down(600_000, { paused: true, status: 'paused' }), NOW), [], 'a paused machine is not down');
  const open = trackAlerts(EMPTY, deriveAll(down(31_000), NOW), NOW, { baseline: true });
  const back = trackAlerts(open.memory, deriveAll(stateOf([], MACHINES()), NOW + 5000), NOW + 5000);
  assert.deepEqual(back.alerts, []);
  assert.deepEqual(back.ended.map((r) => [r.key, r.end, r.sev]), [['machine:builder', 'resolved', 'critical']]);
});

test('11: an unread failure hides after 8 hours (a fail-first pass after 24); History holds it as expired', () => {
  const old = (hours) => stateOf([entry('bad', hours * 60)]);
  assert.equal(FAILURE_EXPIRES_MS, 8 * HOUR);
  assert.equal(NOTE_EXPIRES_MS, 24 * HOUR);
  assert.equal(deriveAlerts(old(7.9), NOW).length, 1);
  assert.equal(deriveAlerts(old(8), NOW).length, 1, 'more than 8 hours is the limit');
  assert.equal(deriveAlerts(old(8.1), NOW).length, 0);
  const all = deriveAll(old(9), NOW);
  assert.deepEqual([all.open.length, all.expired.length], [0, 1]);
  const tracked = trackAlerts(EMPTY, all, NOW, { baseline: true });
  assert.deepEqual(tracked.ended.map((r) => [r.end, r.kind, r.endedAt]), [['expired', 'job-failed', NOW - 9 * HOUR + 8 * HOUR]]);
  assert.equal(tracked.memory.log.length, 1);
  assert.equal(trackAlerts(tracked.memory, all, NOW + MIN).ended.length, 0, 'it is recorded once');
  // one the page saw open ends as expired when it lapses
  const seen = trackAlerts(EMPTY, deriveAll(old(7), NOW), NOW, { baseline: true });
  const lapsed = trackAlerts(seen.memory, deriveAll(old(7), NOW + 2 * HOUR), NOW + 2 * HOUR);
  assert.deepEqual(lapsed.ended.map((r) => r.end), ['expired']);
  // the notes last a day
  const surprise = (hours) => stateOf([passed('s', hours * 60, { expect: 'fail' })]);
  assert.equal(deriveAlerts(surprise(20), NOW).length, 1);
  assert.equal(deriveAlerts(surprise(25), NOW).length, 0);
});

test('12: the bell counts the unread alerts of warning or above: as many as the Unread tab shows without the info ones', () => {
  const infraOk = passed('i1', 5, { command: 'cargo test -p net', label: 'cargo test -p net', attempts: [{ n: 1, machine: 'mini', outcome: 'infra', link: [] }, { n: 2, machine: 'builder', outcome: 'ok', link: [] }] });
  const state = stateOf([entry('bad', 10), passed('s', 6, { expect: 'fail', command: 'cargo test -p x', label: 'cargo test -p x' }), infraOk, waiting('w', 15)]);
  const alerts = deriveAlerts(state, NOW);
  const store = storeAt();
  const unread = unreadOf(alerts, store.isRead);
  assert.equal(unread.length, alerts.length);
  assert.ok(unread.some((a) => a.sev === 'info'), 'an info alert is in the Unread tab');
  assert.equal(bellOf(alerts, store.isRead).count, unread.filter((a) => a.sev !== 'info').length);
  assert.ok(bellOf(alerts, store.isRead).count < unread.length, 'and not in the bell');
  store.markRead(alerts.find((a) => a.kind === 'job-failed'));
  assert.equal(bellOf(alerts, store.isRead).count, unread.filter((a) => a.sev !== 'info').length - 1);
  assert.ok(needsYou(alerts, store.isRead).every((a) => a.sev !== 'info'), 'no info alert in "Needs you"');
  assert.ok(needsYou(alerts, store.isRead, 2).length <= 2);
});

test('13: the same state and time give the same alerts in the same order: critical first, then the newest', () => {
  const entries = [entry('b', 10), entry('x', 40, { command: 'cargo test -p net', label: 'cargo test -p net' }), waiting('w', 15), passed('s', 6, { expect: 'fail', command: 'cargo test -p y', label: 'cargo test -p y' })];
  const machines = [machine('main'), machine('builder', { status: 'offline', updatedAt: NOW - 5 * MIN }), machine('mini')];
  const a = deriveAlerts(stateOf(entries, machines), NOW);
  const b = deriveAlerts(stateOf([...entries].reverse(), machines), NOW);
  assert.deepEqual(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(deriveAlerts(stateOf(entries, machines), NOW))));
  assert.deepEqual(a.map((x) => x.key), b.map((x) => x.key), 'whatever the order of the entries');
  const rank = { critical: 0, error: 1, warning: 2, info: 3 };
  for (let i = 1; i < a.length; i++) assert.ok(rank[a[i - 1].sev] < rank[a[i].sev] || (rank[a[i - 1].sev] === rank[a[i].sev] && a[i - 1].lastAt >= a[i].lastAt), `${a[i - 1].key} before ${a[i].key}`);
  assert.equal(a[0].kind, 'machine-down');
  assert.equal(new Set(a.map((x) => x.key)).size, a.length, 'one alert per key');
});

test('16: a key that comes back within 5 minutes of resolving keeps its id; later it gets a new one', () => {
  const first = entry('f1', 40);
  const fix = passed('p1', 30);
  const t = (state, now, mem, opts) => trackAlerts(mem, deriveAll(state, now), now, opts);
  const a = t(stateOf([first]), NOW - 35 * MIN, EMPTY, { baseline: true });
  const idA = a.alerts[0].id;
  const resolved = t(stateOf([first, fix]), NOW - 29 * MIN, a.memory);
  assert.equal(resolved.alerts.length, 0);
  assert.equal(resolved.ended[0].end, 'fixed');
  // it fails again 3 minutes after the pass: the same episode, the same id, and it is news
  const soon = entry('f2', 27);
  const back = t(stateOf([first, fix, soon]), NOW - 26.5 * MIN, resolved.memory);
  assert.equal(back.alerts[0].id, idA, 'reopened');
  assert.deepEqual(back.fresh.map((x) => x.id), [idA], 'and a toast for it');
  assert.equal(back.memory.log.length, 0, 'the record of the resolved episode is used up');
  // 6 minutes after the pass: a new episode
  const late = entry('f3', 22);
  const fresh = t(stateOf([first, fix, late]), NOW - 21 * MIN, resolved.memory);
  assert.notEqual(fresh.alerts[0].id, idA);
  assert.equal(fresh.alerts[0].id, idOf(fresh.alerts[0].key, NOW - 22 * MIN), 'its id is its key and its first time');
  assert.equal(fresh.memory.log.length, 1, 'the old episode stays in History');
});

test('the episodes: a second look at the same alert is not news, an occurrence that happens again is, and the first look (the baseline) is never', () => {
  const t = (state, now, mem, opts) => trackAlerts(mem, deriveAll(state, now), now, opts);
  const base = t(stateOf([entry('a', 30)]), NOW, EMPTY, { baseline: true });
  assert.deepEqual(base.fresh, [], 'what was open when the page loaded is no news');
  const same = t(stateOf([entry('a', 30)]), NOW + 2000, base.memory);
  assert.deepEqual(same.fresh, []);
  assert.equal(same.alerts[0].id, base.alerts[0].id);
  const again = t(stateOf([entry('a', 30), entry('b', 1)]), NOW + 2000, base.memory);
  assert.deepEqual(again.fresh.map((x) => x.id), [base.alerts[0].id], 'the command failed again: the same alert, news again');
  assert.equal(again.alerts[0].count, 2);
  // a warning is not a toast
  const warn = t(stateOf([waiting('w', 15)]), NOW, EMPTY);
  assert.deepEqual(warn.fresh, []);
  // a wait that turns into an error is
  const worse = t(stateOf([waiting('w', 61)]), NOW, warn.memory);
  assert.deepEqual(worse.fresh.map((x) => x.sev), ['error']);
});

test('the other kinds: config error and warnings, a journal that cannot be read, policy, idle capacity, gate repeats, an infra retry', () => {
  const state = stateOf([], MACHINES(), {});
  state.config.error = { at: NOW - 2000, messages: ['bad key "x"'] };
  state.config.warnings = ['wt-* matched nothing'];
  state.journal.sources.push({ machine: 'builder', name: 'job-journal', ok: false, error: 'folder missing', entries: 0, live: 0, skipped: {} });
  state.machines[1].jobs = [{ id: 'j1', kind: 'build', label: 'cargo build', state: 'running', elapsedSec: 5, policy: { state: 'warn' } }];
  const byKey = Object.fromEntries(deriveAlerts(state, NOW).map((a) => [a.key, a]));
  assert.deepEqual(Object.keys(byKey).sort(), ['config:error', 'config:warnings', 'journal:builder', 'policy:builder']);
  assert.deepEqual([byKey['config:error'].sev, byKey['config:error'].target, byKey['config:error'].sub], ['critical', 'notice:config-error', 'bad key "x"']);
  assert.deepEqual([byKey['config:warnings'].sev, byKey['config:warnings'].target, byKey['config:warnings'].title], ['warning', 'notice:config-warnings', '1 config warning']);
  assert.deepEqual([byKey['journal:builder'].sev, byKey['journal:builder'].sub], ['critical', 'Builder: folder missing']);
  assert.deepEqual([byKey['policy:builder'].sev, byKey['policy:builder'].title, byKey['policy:builder'].target], ['warning', '1 job should run on another machine', 'job:builder/j1']);
  // the conditions the data does not date are dated by the page's memory
  const seen = deriveAlerts(state, NOW + 5 * MIN, { 'policy:builder': { firstAt: NOW - HOUR } });
  assert.equal(seen.find((a) => a.key === 'policy:builder').firstAt, NOW - HOUR);
  assert.equal(seen.find((a) => a.key === 'config:warnings').firstAt, NOW + 5 * MIN);
  // idle capacity: a machine that has room while jobs wait for 10 minutes or more (steer-model's own rule)
  const idle = deriveAlerts(stateOf([waiting('w1', 25)]), NOW).find((a) => a.kind === 'idle-capacity');
  assert.deepEqual([idle.key, idle.sev, idle.target], ['idle:builder', 'warning', 'machine:builder']);
  assert.match(idle.title, /^Builder 32 of 32 threads idle for 24m, busy flag, 1 waiting/);
  assert.equal(deriveAlerts(stateOf([waiting('w1', 8)]), NOW).some((a) => a.kind === 'idle-capacity'), false);
  // an infra retry that passed is info
  const retry = passed('i1', 5, { attempts: [{ n: 1, machine: 'mini', outcome: 'infra', link: [] }, { n: 2, machine: 'builder', outcome: 'ok', link: [] }] });
  assert.deepEqual(deriveAlerts(stateOf([retry]), NOW).map((a) => [a.sev, a.kind]), [['info', 'infra-retry']]);
});

test('alerts of one branch are grouped under one heading, the fleet last; a long command gives an id that fits an address', () => {
  const alerts = deriveAlerts(stateOf([entry('a', 10), entry('b', 20, { worktree: 'parser', command: 'cargo test -p net', label: 'cargo test -p net' }), waiting('w', 15)], [machine('main'), machine('builder', { status: 'offline', updatedAt: NOW - 5 * MIN }), machine('mini')]), NOW);
  const groups = groupAlerts(alerts);
  assert.deepEqual(groups.map((g) => g.title), ['docs', 'parser', 'Fleet']);
  assert.equal(groups.at(-1).alerts.every((a) => a.group === 'Fleet'), true);
  const long = `cargo test ${'-p x '.repeat(60)}`;
  const [one] = deriveAlerts(stateOf([entry('l', 10, { command: long, label: long })]), NOW);
  assert.ok(one.id.length < 150, one.id);
  assert.match(decodeURIComponent(encodeURIComponent(`alert:${one.id}`)), /^alert:.{1,200}$/);
  assert.equal(idOf('fail:a', 5), 'fail:a#5');
});
