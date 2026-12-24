import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeState } from '../src/model/model.js';
import { bellOf, deriveAll, deriveAlerts, FAILURE_EXPIRES_MS, groupAlerts, HOLD_MAX_MS, idOf, needsYou, NOTE_EXPIRES_MS, trackAlerts, unreadOf } from '../src/model/notify-model.js';
import { buildList } from '../src/model/list-model.js';
import { createNotifyStore } from '../src/model/notify-store.js';
import { dayOf } from '../src/model/steer-model.js';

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

test('the gate-repeats alert opens the branch pane (it says "Gates today"), not the Jobs pane at its Queue; with no project to name, the Jobs pane', () => {
  const gate = (id, over = {}) => entry(id, 0, { kind: 'group', class: 'gate', state: 'done', outcome: 'ok', exit: 0, attempts: [], ranOn: null, times: { requested: NOW, ended: NOW }, updated: NOW, projectId: 'app', ...over });
  const gates = (over) => ['g1', 'g2', 'g3', 'g4'].map((id) => gate(id, over));
  // a job is what makes a branch pane (a gate makes none)
  const leaf = (id, over = {}) => entry(id, 0, { state: 'done', outcome: 'ok', exit: 0, projectId: 'app', ...over });
  const repeat = (entries, extra) => deriveAll(stateOf(entries, MACHINES(), extra), NOW).open.find((a) => a.kind === 'gate-repeats');
  const named = repeat([...gates(), leaf('l1')]);
  assert.equal(named.title, '4 gates on docs today');
  assert.equal(named.target, 'project:app/docs');
  assert.deepEqual(named.items, ['project:app/docs']);
  // the project of the newest gate of that worktree (the history counts by worktree alone)
  assert.equal(repeat([...gates(), leaf('l1'), leaf('l2', { projectId: 'web' }), gate('g5', { projectId: 'web', updated: NOW + 1000 })]).target, 'project:web/docs');
  // a gate without a worktree is the branch "main"
  assert.equal(repeat([...gates({ worktree: undefined }), leaf('l1', { worktree: undefined })]).target, 'project:app/main');
  // no project on the entries: the only project of the config (its branch has a job); none at all: the Jobs pane
  const lone = { projects: [{ id: 'lone', name: 'Lone', patterns: [], worktrees: [] }] };
  const orphans = gates({ projectId: undefined });
  assert.equal(repeat([...orphans, leaf('l1', { projectId: 'lone' })], lone).target, 'project:lone/docs');
  assert.equal(repeat(orphans).target, 'jobs');
});

test('the gate-repeats alert names a branch pane only when there is one: gates alone make none, so it opens the Jobs pane', () => {
  const gate = (id, over = {}) => entry(id, 0, { kind: 'group', class: 'gate', state: 'done', outcome: 'ok', exit: 0, attempts: [], ranOn: null, times: { requested: NOW, ended: NOW }, updated: NOW, projectId: 'app', ...over });
  const gates = (over) => ['g1', 'g2', 'g3', 'g4'].map((id) => gate(id, over));
  const lone = { projects: [{ id: 'app', name: 'App', patterns: [], worktrees: [] }] };
  const repeat = (entries, extra) => deriveAll(stateOf(entries, MACHINES(), extra), NOW).open.find((a) => a.kind === 'gate-repeats');
  // gates only on "docs", one configured project: no job of that branch
  const gatesOnly = repeat(gates(), lone);
  assert.equal(gatesOnly.target, 'jobs');
  assert.deepEqual(gatesOnly.items, ['jobs']);
  // gates with no worktree: the branch "main" of the configured project is its idle pane, which exists
  assert.equal(repeat(gates({ worktree: undefined }), lone).target, 'project:app/main');
  // the history.csv counts 5 gates on a worktree that has no job and no gate of the journal
  const history = { days: [{ day: dayOf(NOW), jobs: 9, busySec: 0, failed: 0, abandoned: 0, byClass: {}, byMachine: {}, gates: { 'other-wt': 5 } }], rows: 9, bad: 0, missing: false };
  const machines = MACHINES();
  machines[0].history = history;
  const csv = deriveAll(stateOf([], machines, lone), NOW).open.find((a) => a.kind === 'gate-repeats');
  assert.equal(csv.title, '5 gates on other-wt today');
  assert.equal(csv.target, 'jobs');
  // a job of the branch makes the pane
  assert.equal(repeat([...gates(), entry('l1', 0, { state: 'done', outcome: 'ok', exit: 0, projectId: 'app' })], lone).target, 'project:app/docs');
});

test('the gate-repeats alert takes its project from a gate of the worktree: a later job of another project there does not steal it', () => {
  const gate = (id, over = {}) => entry(id, 0, { kind: 'group', class: 'gate', state: 'done', outcome: 'ok', exit: 0, attempts: [], ranOn: null, times: { requested: NOW, ended: NOW }, updated: NOW - 80 * MIN, projectId: 'A', worktree: '', ...over });
  const leaf = (id, over = {}) => entry(id, 0, { state: 'done', outcome: 'ok', exit: 0, projectId: 'A', worktree: '', ...over });
  const projects = { projects: [{ id: 'A', name: 'A', patterns: [], worktrees: [] }, { id: 'B', name: 'B', patterns: [], worktrees: [] }] };
  // the history.csv counts by worktree alone: "" is shared by both projects
  const state = stateOf([...['g1', 'g2', 'g3', 'g4', 'g5'].map((id) => gate(id)), leaf('ja', { updated: NOW - 80 * MIN }), leaf('jb', { projectId: 'B', updated: NOW - MIN })], MACHINES(), projects);
  const alert = deriveAlerts(state, NOW).find((a) => a.kind === 'gate-repeats');
  assert.equal(alert.target, 'project:A/main');
  assert.deepEqual(alert.items, ['project:A/main']);
  const rows = buildList(state, NOW, { alertItems: new Set(alert.items) }).sections.find((s) => s.id === 'projects').rows.map((r) => r.sel);
  assert.deepEqual(rows, ['project:A/main']);
  // no gate names a project: the newest entry of the worktree does
  const bare = ['g1', 'g2', 'g3', 'g4'].map((id) => gate(id, { projectId: undefined }));
  const fallback = deriveAlerts(stateOf([...bare, leaf('ja', { updated: NOW - 80 * MIN }), leaf('jb', { projectId: 'B', updated: NOW - MIN })], MACHINES(), projects), NOW).find((a) => a.kind === 'gate-repeats');
  assert.equal(fallback.target, 'project:B/main');
});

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
  assert.deepEqual(alerts[0].items, ['run:main/job-journal/g1', 'run:main/job-journal/k1', 'label:app'], 'the runs, then the branch (a gate is no row of it, so the alert names it)');
  assert.match(alerts[0].title, /^gate failed at cargo clippy$/);
  assert.match(alerts[0].sub, /1 failing job$/);
  // a gate whose job is gone from the window is still one
  assert.equal(deriveAlerts(stateOf([gate]), NOW).length, 1);
});

test('7: five live entries of one dispatcher whose process is gone are one alert; for less than 2 minutes they are none', () => {
  const gone = (i, silent) => running(`r${i}`, { ownerAlive: false, originAlive: false, dispatcherGone: true, updated: NOW - silent });
  const five = (silent) => stateOf([0, 1, 2, 3, 4].map((i) => gone(i, silent)));
  // The flag is counted from when the page first saw it (`watch`): the producer does not rewrite `updated` while a job runs.
  const alerts = deriveAlerts(five(3 * MIN), NOW, {}, { 'gone:main/4242': NOW - 3 * MIN });
  assert.equal(alerts.length, 1);
  assert.deepEqual([alerts[0].kind, alerts[0].key, alerts[0].count, alerts[0].sev], ['dispatcher-gone', 'gone:main/4242', 5, 'warning']);
  assert.equal(alerts[0].title, '5 jobs lost their dispatcher');
  assert.equal(alerts[0].sub, 'Main, pid 4242');
  const seenFor = (ms) => ({ 'gone:main/4242': NOW - ms });
  assert.deepEqual(deriveAlerts(five(0), NOW, {}, seenFor(MIN + 59_000)), [], 'seen for less than two minutes, and written just now: not an alert yet');
  assert.equal(deriveAlerts(five(0), NOW, {}, seenFor(2 * MIN)).length, 1, 'two minutes is the grace');
  assert.deepEqual(deriveAlerts(five(30 * MIN), NOW, {}, seenFor(2000)), [], 'one poll that saw the flag is no alert, however old `updated` is (M1)');
  assert.equal(deriveAlerts(five(30 * MIN), NOW, {}, seenFor(3000)).length, 1, 'a second poll that sees it, with the entries silent for two minutes: an alert');
  // another dispatcher is another alert
  const other = running('r9', { ownerAlive: false, originAlive: false, dispatcherGone: true, updated: NOW - 5 * MIN, origin: { machine: 'main', pid: 777, pidStart: NOW - 600 * MIN } });
  assert.equal(deriveAlerts(stateOf([gone(0, 3 * MIN), other]), NOW, {}, { 'gone:main/4242': NOW - 3 * MIN, 'gone:main/777': NOW - 3 * MIN }).length, 2);
  // an entry whose dispatcher machine does not answer is old news (the machine is the alert)
  const down = stateOf([gone(0, 3 * MIN)], MACHINES().map((m) => (m.id === 'main' ? { ...m, status: 'offline', updatedAt: NOW - 10 * MIN } : m)));
  assert.deepEqual(kinds(deriveAlerts(down, NOW, {}, seenFor(3 * MIN))), ['machine-down']);
});

test('M1: the dispatcher-gone grace counts the flag, not `updated` (the producer does not refresh it while a job runs)', () => {
  const gone = () => stateOf([0, 1].map((i) => running(`r${i}`, { ownerAlive: false, originAlive: false, dispatcherGone: true, updated: NOW - 30 * MIN })));
  const poll = (memory, at) => {
    const derived = deriveAll(gone(), at, memory.open, memory.watch);
    return trackAlerts(memory, derived, at);
  };
  const one = poll({ open: {}, log: [], watch: {} }, NOW);
  assert.deepEqual(one.alerts, [], '`updated` is 30 minutes old and the flag is on in one poll: no alert');
  assert.deepEqual(Object.keys(one.memory.watch), ['gone:main/4242'], 'the page remembers when it first saw the flag');
  const next = poll(one.memory, NOW + 3000);
  assert.equal(next.alerts.length, 1, 'a later poll with the flag still on and `updated` older than the grace: an alert');
  assert.equal(next.alerts[0].kind, 'dispatcher-gone');
  // `updated` that is fresh: it takes the 2 minutes of the flag
  const fresh = () => stateOf([running('r0', { ownerAlive: false, originAlive: false, dispatcherGone: true, updated: NOW })]);
  let memory = { open: {}, log: [], watch: {} };
  const seenAt = (at) => {
    const t = trackAlerts(memory, deriveAll(fresh(), at, memory.open, memory.watch), at);
    memory = t.memory;
    return t.alerts.length;
  };
  assert.deepEqual([seenAt(NOW), seenAt(NOW + MIN), seenAt(NOW + 2 * MIN - 1)], [0, 0, 0]);
  assert.equal(seenAt(NOW + 2 * MIN), 1, '2 minutes of the flag: an alert');
  // the flag going away forgets it
  memory = trackAlerts(memory, deriveAll(stateOf([]), NOW + 3 * MIN, memory.open, memory.watch), NOW + 3 * MIN).memory;
  assert.deepEqual(memory.watch, {});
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

test('an expired failure whose journal times move by a few ms from one poll to the next is one History record', () => {
  const at = (minutes) => deriveAll(stateOf([entry('bad', minutes)]), NOW);
  const moved = (ms) => at(9 * 60 + ms / MIN); // the same failure, converted by a slightly different clock
  const first = trackAlerts(EMPTY, at(9 * 60), NOW, { baseline: true });
  const again = trackAlerts(first.memory, moved(7), NOW);
  assert.deepEqual([again.ended.length, trackAlerts(again.memory, moved(-7), NOW).memory.log.length], [0, 1]);
  // one the page saw open, lapsed, and then read with moved times
  const seen = trackAlerts(EMPTY, at(7 * 60), NOW, { baseline: true });
  const lapsed = trackAlerts(seen.memory, deriveAll(stateOf([entry('bad', 7 * 60)]), NOW + 2 * HOUR), NOW + 2 * HOUR);
  const later = trackAlerts(lapsed.memory, deriveAll(stateOf([entry('bad', 7 * 60 + 7 / MIN)]), NOW + 2 * HOUR), NOW + 2 * HOUR);
  assert.equal(later.memory.log.length, 1);
  // a later occurrence is a record of its own
  assert.equal(trackAlerts(first.memory, at(8.5 * 60), NOW).memory.log.length, 2);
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
  assert.deepEqual(deriveAlerts(state, NOW).map((a) => a.key).sort(), ['config:error', 'config:warnings', 'policy:builder'], 'M5: a journal that failed one poll is no alert yet');
  const byKey = Object.fromEntries(deriveAlerts(state, NOW, {}, { 'journal:builder': NOW - 31_000 }).map((a) => [a.key, a]));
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

// One poll of a page: the data of `state` at `at`, tracked against `memory`. `watch` travels in the memory as the store keeps it.
const poll = (memory, state, at, opts) => trackAlerts(memory, deriveAll(state, at, memory.open, memory.watch), at, opts);
const withSource = (state, ok) => {
  state.journal.sources[0].ok = ok;
  if (!ok) state.journal.sources[0].error = 'timed out';
  return state;
};

test('H1: a poll where the journal cannot be read does not end the failures: [fail], [] with ok:false, [fail] is one episode, no toast, no History', () => {
  const bad = entry('bad', 30);
  const first = poll({ open: {}, log: [], watch: {} }, stateOf([bad]), NOW, { baseline: true });
  const id = first.alerts[0].id;
  const gap = poll(first.memory, withSource(stateOf([]), false), NOW + 3000);
  assert.deepEqual(gap.alerts.map((a) => [a.kind, a.id]), [['job-failed', id]], 'the failure stays open, from memory');
  assert.deepEqual([gap.ended, gap.fresh], [[], []]);
  assert.equal(gap.alerts[0].title, first.alerts[0].title);
  assert.deepEqual(gap.alerts[0].items, first.alerts[0].items, 'with its items');
  const back = poll(gap.memory, stateOf([bad]), NOW + 6000);
  assert.deepEqual(back.alerts.map((a) => a.id), [id], 'the same id');
  assert.deepEqual([back.fresh, back.ended, back.memory.log], [[], [], []], 'a key that returns unchanged is not news, and was never History');
  // a read mark survives the gap, too
  const store = storeAt();
  store.markRead(first.alerts[0]);
  assert.equal(store.isRead(back.alerts[0]), true);
});

test('H1: a failure that rolled out of the newest 100 stays open until it is fixed or expires; then it is "fixed" or "expired", never "resolved"', () => {
  const bad = entry('bad', 30); // lastAt = NOW - 30 min, so it expires at NOW + 7.5 h
  const first = poll({ open: {}, log: [], watch: {} }, stateOf([bad]), NOW, { baseline: true });
  const rolled = (at, memory, entries = []) => poll(memory, stateOf(entries), at);
  let memory = first.memory;
  for (const hours of [1, 4, 7]) {
    const t = rolled(NOW + hours * HOUR, memory);
    assert.equal(t.alerts.length, 1, `still open after ${hours} h`);
    assert.deepEqual([t.ended, t.fresh], [[], []]);
    memory = t.memory;
  }
  const expired = rolled(NOW + 8 * HOUR, memory);
  assert.deepEqual(expired.alerts, []);
  assert.deepEqual(expired.ended.map((r) => [r.id, r.end, r.endedAt]), [[first.alerts[0].id, 'expired', NOW - 30 * MIN + FAILURE_EXPIRES_MS]]);
  // a later pass of the same command, seen after the failure left the window, ends it as fixed
  const fixed = rolled(NOW + 2 * HOUR, first.memory, [passed('good', 5)]);
  assert.deepEqual(fixed.ended.map((r) => [r.end, r.ref]), [['fixed', 'run:main/job-journal/good']], 'the failure is no longer in the data, the pass is: it ends as fixed');
  assert.deepEqual(fixed.alerts, []);
  const again = rolled(NOW + 3 * HOUR, first.memory, [entry('bad', 30), passed('good', 5)]);
  assert.deepEqual(again.ended.map((r) => [r.end, r.ref]), [['fixed', 'run:main/job-journal/good']]);
  // a gate and a hang are failures too
  const gate = entry('g1', 12, { kind: 'group', class: 'gate', label: 'gate on builder', command: 'powershell -File checks.ps1', exit: 1, attempts: [], ranOn: null });
  const hung = entry('h1', 20, { outcome: 'limit', command: 'cargo test -p net', label: 'cargo test -p net' });
  const both = poll({ open: {}, log: [], watch: {} }, stateOf([gate, hung]), NOW, { baseline: true });
  assert.deepEqual(both.alerts.map((a) => a.kind).sort(), ['gate-failed', 'job-hung']);
  assert.equal(rolled(NOW + HOUR, both.memory).alerts.length, 2, 'both stay');
});

test('H1: what the journal says (a wait, a dispatcher gone, a note) is held while its source cannot be read, and ends when it reads again', () => {
  const start = poll({ open: {}, log: [], watch: {} }, stateOf([waiting('w1', 15)]), NOW, { baseline: true });
  assert.deepEqual(start.alerts.map((a) => a.kind).filter((k) => k === 'long-wait'), ['long-wait']);
  const down = poll(start.memory, withSource(stateOf([]), false), NOW + 3000);
  assert.ok(down.alerts.some((a) => a.kind === 'long-wait'), 'held');
  assert.deepEqual(down.ended, []);
  assert.deepEqual(down.alerts.filter((a) => a.kind === 'long-wait').map((a) => a.id), start.alerts.filter((a) => a.kind === 'long-wait').map((a) => a.id));
  // it reads again and the wait is over: it ends, as resolved
  const over = poll(down.memory, stateOf([]), NOW + 6000);
  assert.deepEqual(over.ended.filter((r) => r.kind === 'long-wait').map((r) => r.end), ['resolved']);
  // a machine alert is not held by it: the machine answers, whatever the journal says
  const m = poll({ open: {}, log: [], watch: {} }, stateOf([], [machine('main'), machine('builder', { status: 'offline', updatedAt: NOW - 5 * MIN })]), NOW, { baseline: true });
  const answers = poll(m.memory, withSource(stateOf([]), false), NOW + 3000);
  assert.deepEqual(answers.ended.map((r) => [r.kind, r.end]), [['machine-down', 'resolved']]);
});

test('H2: a wait alert read at error does not come back unread, and is no toast, when a third job crosses 10 minutes or the oldest one leaves', () => {
  const store = storeAt();
  // jobs that began to wait at fixed times (the wait of each grows with the clock)
  const waitFrom = (id, since) => waiting(id, 0, { times: { requested: since }, wait: { since, position: 1, of: 3, machines: [{ machine: 'builder', why: 'busy flag' }] } });
  const A = NOW - 70 * MIN;
  const B = NOW - 30 * MIN;
  const first = poll({ open: {}, log: [], watch: {} }, stateOf([waitFrom('a', A), waitFrom('b', B)]), NOW, { baseline: true });
  const read = first.alerts.find((a) => a.kind === 'long-wait');
  assert.deepEqual([read.sev, read.count], ['error', 2]);
  store.markRead(read);
  // a minute later a third job has waited 10 minutes: one more waiter, the same alert, no toast, still read
  const later = NOW + MIN;
  const s2 = stateOf([waitFrom('a', A), waitFrom('b', B), waitFrom('c', later - 10 * MIN)]);
  const second = poll(first.memory, s2, later);
  const w2 = second.alerts.find((a) => a.kind === 'long-wait');
  assert.equal(w2.count, 3);
  assert.equal(w2.id, read.id);
  assert.equal(w2.lastAt, read.lastAt, 'a longer list of waiters is no new occurrence');
  assert.equal(store.isRead(w2), true);
  assert.deepEqual(second.fresh.filter((a) => a.kind === 'long-wait'), [], 'no toast');
  // the oldest waiter starts running and leaves: the alert's `lastAt` never moves later
  const t3 = NOW + 2 * MIN;
  const third = poll(second.memory, stateOf([waitFrom('b', B), waitFrom('c', later - 10 * MIN)]), t3);
  const w3 = third.alerts.find((a) => a.kind === 'long-wait');
  assert.equal(w3.count, 2);
  assert.equal(w3.lastAt, read.lastAt, 'it is as old as the oldest wait it ever had');
  assert.equal(store.isRead(w3), true, 'a milder alert stays read');
  assert.deepEqual(third.fresh.filter((a) => a.kind === 'long-wait'), []);
});

test('M2: a process row whose "finished N s ago" moves in steps (a collector slower than the poll) is dated once: a read alert stays read, no toast', () => {
  for (const every of [3000, 6000, 15_000]) {
    const store = storeAt();
    const finishedAt = NOW - 120_000;
    let memory = { open: {}, log: [], watch: {} };
    let unreadPolls = 0;
    let toasts = 0;
    for (let t = 0; t <= 60_000; t += 3000) {
      const reported = Math.floor(t / every) * every; // the last time the collector ran
      const ago = Math.round((NOW + reported - finishedAt) / 1000);
      const state = stateOf([], [machine('m', { updatedAt: NOW + t, jobs: [{ id: 'g', kind: 'analysis', label: 'Ghidra x', state: 'failed', finishedAgoSec: ago }] })]);
      const tracked = poll(memory, state, NOW + t, { baseline: t === 0 });
      memory = tracked.memory;
      toasts += tracked.fresh.length;
      if (t === 0) store.markRead(tracked.alerts[0]);
      if (!store.isRead(tracked.alerts[0])) unreadPolls++;
    }
    assert.deepEqual([unreadPolls, toasts], [0, 0], `collector every ${every / 1000} s`);
  }
});

test('M5: a journal source that fails one poll is no alert; after 30 s of failing polls it is critical; a good poll in between starts the count again', () => {
  const bad = (at) => withSource(stateOf([]), false);
  let memory = { open: {}, log: [], watch: {} };
  const step = (state, at) => {
    const t = poll(memory, state, at);
    memory = t.memory;
    return t.alerts.filter((a) => a.kind === 'journal-unreadable');
  };
  assert.deepEqual(step(bad(), NOW), []);
  assert.deepEqual(Object.keys(memory.watch), ['journal:main']);
  assert.deepEqual(step(bad(), NOW + 3000), []);
  assert.deepEqual(step(stateOf([]), NOW + 6000), [], 'it reads again');
  assert.deepEqual(memory.watch, {}, 'and the page forgets the failing poll');
  assert.deepEqual(step(bad(), NOW + 9000), []);
  assert.deepEqual(step(bad(), NOW + 38_999), [], 'less than 30 s from the first failing poll');
  const [alert] = step(bad(), NOW + 40_000);
  assert.deepEqual([alert.sev, alert.key, alert.sub], ['critical', 'journal:main', 'Main: timed out']);
});

test('the kinds job-hung and limit: a run that hit its time limit, or whose attempt says it hung, is "hit its limit", an error, and one alert per command', () => {
  const limit = entry('l1', 20, { outcome: 'limit', attempts: [{ n: 1, machine: 'builder', started: NOW - 21 * MIN, ended: NOW - 20 * MIN, outcome: 'limit', link: [] }] });
  const [one] = deriveAlerts(stateOf([limit]), NOW);
  assert.deepEqual([one.kind, one.sev, one.title], ['job-hung', 'error', 'cargo test core hit its limit on Builder']);
  const hung = entry('h1', 20, { command: 'cargo test -p net', label: 'cargo test -p net', attempts: [{ n: 1, machine: 'builder', started: NOW - 21 * MIN, ended: NOW - 20 * MIN, outcome: 'failed', reason: 'hung: no output for 10 min', link: [] }] });
  const [two] = deriveAlerts(stateOf([hung]), NOW);
  assert.deepEqual([two.kind, two.title], ['job-hung', 'cargo test net hit its limit on Builder']);
  const twice = deriveAlerts(stateOf([limit, entry('l2', 10, { outcome: 'limit' })]), NOW);
  assert.deepEqual([twice.length, twice[0].count, twice[0].title], [1, 2, 'cargo test core hit its limit 2× on Builder']);
  assert.equal(deriveAlerts(stateOf([limit, passed('p', 5)]), NOW).length, 0, 'fixed since: none');
  // a hung run toasts like any error
  assert.deepEqual(trackAlerts(EMPTY, deriveAll(stateOf([limit]), NOW), NOW).fresh.map((a) => a.kind), ['job-hung']);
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

// R1: an alert is held for a source that cannot be read only while one of the machines it came from is that source
const addDownSource = (state, machineId) => {
  state.journal.sources.push({ machine: machineId, name: 'job-journal', ok: false, error: 'timed out', entries: 0, live: 0, skipped: {} });
  return state;
};
const FRESH = () => ({ open: {}, log: [], watch: {} });
const journalKinds = (alerts) => alerts.map((a) => a.kind).filter((k) => ['long-wait', 'idle-capacity'].includes(k)).sort();

test('R1: a wait of a healthy source ends when it is over, however long another source stays unreadable', () => {
  let t = poll(FRESH(), stateOf([waiting('w1', 15)]), NOW, { baseline: true });
  assert.deepEqual(journalKinds(t.alerts), ['idle-capacity', 'long-wait'], 'the wait and the idle machine are open');
  // the waiter on main's healthy journal starts and passes; the mini's journal keeps failing for 72 h
  for (const h of [0.001, 1, 6, 24, 72]) t = poll(t.memory, addDownSource(stateOf([passed('w1', 1)]), 'mini'), NOW + h * HOUR);
  assert.deepEqual(journalKinds(t.alerts), []);
  assert.deepEqual(Object.keys(t.memory.open).filter((k) => /^(?:wait|idle):/.test(k)), []);
  // the first poll that saw the wait over ended it, as resolved, though mini was down
  const once = poll(poll(FRESH(), stateOf([waiting('w1', 15)]), NOW, { baseline: true }).memory, addDownSource(stateOf([passed('w1', 1)]), 'mini'), NOW + 3000);
  assert.deepEqual(once.ended.map((r) => [r.kind, r.end]).sort(), [['idle-capacity', 'resolved'], ['long-wait', 'resolved']]);
  // and the machine that does hold it: a wait of main's journal is held while main's source is down
  const held = poll(poll(FRESH(), stateOf([waiting('w1', 15)]), NOW, { baseline: true }).memory, withSource(stateOf([]), false), NOW + 3000);
  assert.deepEqual(journalKinds(held.alerts), ['idle-capacity', 'long-wait']);
});

test('R1: a held alert with no expiry closes as resolved at the cap (an hour), and one with an expiry is not cut by it', () => {
  const start = poll(FRESH(), stateOf([waiting('w1', 15)]), NOW, { baseline: true });
  const down = (memory, at) => poll(memory, withSource(stateOf([]), false), at);
  const first = down(start.memory, NOW + 3000);
  assert.ok(first.alerts.some((a) => a.kind === 'long-wait'), 'held');
  const waitKey = Object.keys(first.memory.open).find((k) => k.startsWith('wait:'));
  assert.equal(first.memory.open[waitKey].heldAt, NOW + 3000, 'since the first poll that held it');
  const nearly = down(first.memory, NOW + 3000 + HOLD_MAX_MS);
  assert.ok(nearly.alerts.some((a) => a.kind === 'long-wait'), 'still held at the cap itself');
  assert.deepEqual(nearly.ended, []);
  const over = down(nearly.memory, NOW + 3001 + HOLD_MAX_MS);
  assert.deepEqual(journalKinds(over.alerts), []);
  assert.deepEqual(over.ended.filter((r) => r.kind === 'long-wait').map((r) => [r.end, r.endedAt]), [['resolved', NOW + 3001 + HOLD_MAX_MS]]);
  // a note with an expiry (24 h) is held while its source is down, whatever the cap: its own expiry ends it
  const retry = passed('i1', 5, { attempts: [{ n: 1, machine: 'mini', outcome: 'infra', link: [] }, { n: 2, machine: 'builder', outcome: 'ok', link: [] }] });
  const note = poll(FRESH(), stateOf([retry]), NOW, { baseline: true });
  assert.equal(note.alerts.length, 1);
  const held = down(down(note.memory, NOW + 3000).memory, NOW + 3 * HOUR);
  assert.deepEqual(held.alerts.map((a) => a.kind).filter((k) => k !== 'journal-unreadable'), ['infra-retry']);
});

test('R2: a failure that rolled out of the newest 100 is closed as fixed by a later pass, not by an earlier one', () => {
  const first = poll(FRESH(), stateOf([entry('bad', 30)]), NOW, { baseline: true });
  const earlier = poll(first.memory, stateOf([passed('old', 60)]), NOW + HOUR);
  assert.deepEqual(earlier.alerts.map((a) => a.kind), ['job-failed'], 'a pass from before the failure fixes nothing');
  assert.deepEqual(earlier.ended, []);
  const after = poll(earlier.memory, stateOf([passed('good', 5)]), NOW + HOUR + 3000);
  assert.deepEqual(after.alerts, []);
  assert.deepEqual(after.ended.map((r) => [r.end, r.ref]), [['fixed', 'run:main/job-journal/good']]);
  assert.deepEqual(bellOf(after.alerts, () => false), { count: 0, error: false });
});

test('R2: the failure of a process row that left the lists is closed as fixed by a later done row of the same command', () => {
  const row = (over) => ({ id: 'j1', kind: 'build', label: 'cargo build', state: 'failed', finishedAgoSec: 10, ...over });
  const at = (job, updatedAt) => stateOf([], [machine('main'), machine('builder', { updatedAt, jobs: job ? [job] : [] }), machine('mini')]);
  const first = poll(FRESH(), at(row(), NOW - 1000), NOW, { baseline: true });
  assert.deepEqual(first.alerts.map((a) => [a.kind, a.key]), [['job-failed', 'fail://cargo build']]);
  const gap = poll(first.memory, at(null, NOW + HOUR - 1000), NOW + HOUR);
  assert.deepEqual(gap.alerts.map((a) => a.kind), ['job-failed'], 'held while nothing says it was fixed');
  const done = poll(gap.memory, at(row({ id: 'j2', state: 'done', finishedAgoSec: 5 }), NOW + 2 * HOUR - 1000), NOW + 2 * HOUR);
  assert.deepEqual(done.alerts, []);
  assert.deepEqual(done.ended.map((r) => [r.end, r.ref]), [['fixed', 'job:builder/j2']]);
});
