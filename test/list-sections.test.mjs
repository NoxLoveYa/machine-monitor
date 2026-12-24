import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { buildList } from '../src/model/list-model.js';
import { fleetOf, groupJobs, normalizeState } from '../src/model/model.js';
import { bellOf, deriveAlerts } from '../src/model/notify-model.js';
import { createAlertSession } from '../src/model/notify-session.js';
import { createNotifyStore } from '../src/model/notify-store.js';

// What the list's sections hold (public/list-model.js): Running and Waiting hold the rows their counters count (check 19), no job is in
// two sections (check 22), what is listed but not counted is "Not counted", and a live entry whose dispatcher is gone is in none of them
// and in no counter: it has a small section of its own.

const MIN = 60_000;
const DIR = new URL('./fixtures/journal-100/', import.meta.url);
const raw = readdirSync(DIR).filter((f) => f.endsWith('.json') && f !== 'expected.json').map((f) => JSON.parse(readFileSync(new URL(f, DIR), 'utf8')));
const NOW = Math.max(...raw.map((e) => e.updated)) + 60_000;
const machine = (id, over = {}) => ({ id, name: id[0].toUpperCase() + id.slice(1), os: 'linux', status: 'online', updatedAt: NOW - 1000, intervalMs: 3000, jobs: [], health: {}, ...over });
const MACHINES = () => ['main', 'builder', 'mini'].map((id) => machine(id));
const sourcesOf = (entries) => [{ machine: 'main', name: 'job-journal', ok: true, entries: entries.length, live: entries.filter((e) => ['queued', 'waiting', 'running'].includes(e.state)).length, skipped: {} }];
const stateOf = (entries, machines = MACHINES()) => normalizeState({ generatedAt: NOW, config: { version: 2 }, projects: [], machines, journal: { entries, sources: sourcesOf(entries) } });
const served = (e) => ({ ...e, key: `main/job-journal/${e.id}`, originMachine: 'main', originStatus: 'online', ranOn: e.kind === 'group' ? null : e.attempts.at(-1)?.machine ?? null, ranOnStatus: 'online', links: [], folded: [], dispatcherGone: false });
const sels = (list, id) => list.sections.find((s) => s.id === id)?.rows.map((r) => r.sel) ?? [];
// the sections that list jobs (not machines or groups of jobs)
const JOB_SECTIONS = ['running', 'waiting', 'uncounted', 'gone', 'recent'];

function entry(id, over = {}) {
  return {
    schema: 'job-journal/1', id, key: `main/job-journal/${id}`, parent: null, kind: 'test', label: `cargo test -p ${id}`, command: `cargo test -p ${id}`, class: 'win-run', project: 'app', worktree: 'docs',
    origin: { machine: 'main', pid: 4242, pidStart: NOW - 90 * MIN }, owner: { pid: 4242, pidStart: NOW - 90 * MIN }, originMachine: 'main', originStatus: 'online',
    state: 'running', wait: null, placement: { kind: 'fastest', machine: 'builder', preferred: 'builder', reason: 'fastest free', skipped: [] },
    times: { requested: NOW - 20 * MIN, started: NOW - 19 * MIN }, attempts: [{ n: 1, machine: 'builder', started: NOW - 19 * MIN, outcome: 'running', link: [] }],
    exit: null, outcome: null, updated: NOW - 2000, ranOn: 'builder', ranOnStatus: 'online', links: [], folded: [], dispatcherGone: false, ownerAlive: true, originAlive: true, ...over,
  };
}
const waiting = (id, over = {}) => entry(id, { state: 'waiting', ranOn: null, placement: null, attempts: [], times: { requested: NOW - 15 * MIN }, wait: { since: NOW - 15 * MIN, position: 1, of: 3, machines: [{ machine: 'builder', why: 'busy flag' }] }, ...over });
const dispatcher = (pid) => ({ origin: { machine: 'main', pid, pidStart: NOW - 90 * MIN }, owner: { pid, pidStart: NOW - 90 * MIN }, ownerAlive: false, originAlive: false, dispatcherGone: true });

// 8 entries whose dispatcher is gone (two dispatchers, running and waiting ones, written 3 to 9 minutes ago) and 2 that are fine
const goneFixture = () => [
  ...[0, 1, 2, 3].map((i) => entry(`g${i}`, { ...dispatcher(4242), updated: NOW - (3 + i) * MIN })),
  ...[4, 5, 6, 7].map((i) => waiting(`g${i}`, { ...dispatcher(777), updated: NOW - (3 + i) * MIN })),
  entry('live1'),
  entry('live2', { ranOn: 'mini', attempts: [{ n: 1, machine: 'mini', started: NOW - 5 * MIN, outcome: 'running', link: [] }] }),
];

test('a live entry whose dispatcher is gone is in neither Running nor Waiting nor any counter: 8 gone and 2 live give 2, and a section of their own with 8', () => {
  const state = stateOf(goneFixture());
  const list = buildList(state, NOW);
  assert.deepEqual(sels(list, 'running').sort(), ['run:main/job-journal/live1', 'run:main/job-journal/live2']);
  assert.deepEqual(sels(list, 'waiting'), [], 'no waiting job: the four that wait lost their dispatcher');
  assert.equal(list.sections.some((s) => s.id === 'waiting'), false);
  assert.equal(list.counts.running, 2, 'the counter says 2');
  assert.equal(list.counts.waiting, 0);
  assert.equal(list.running.length, 2);
  assert.match(list.rows.find((r) => r.type === 'overview').sub, /^2 running$/);
  const gone = list.sections.find((s) => s.id === 'gone');
  assert.equal(gone.title, 'Dispatcher gone (will be closed)');
  assert.equal(gone.rows.length, 8);
  assert.equal(gone.collapsed, true, 'collapsed by default');
  assert.deepEqual(gone.rows.map((r) => r.sel).sort(), goneFixture().filter((e) => e.dispatcherGone).map((e) => `run:${e.key}`).sort());
  assert.equal(list.rows.some((r) => r.key.startsWith('gone:')), false, 'its rows are not in the list the keys step through');
  // one line each: the title and how long ago it was last written, greyed, with no bar
  const byTitle = Object.fromEntries(gone.rows.map((r) => [r.sel, r]));
  assert.equal(byTitle['run:main/job-journal/g0'].accText, 'written 3m ago');
  assert.equal(byTitle['run:main/job-journal/g7'].accText, 'written 10m ago');
  for (const row of gone.rows) assert.deepEqual([row.state, row.tone, row.dim, row.pct], ['stale', 'gray', true, null], row.sel);
  assert.deepEqual(gone.rows.map((r) => r.sel.slice(-2)), ['g7', 'g6', 'g5', 'g4', 'g3', 'g2', 'g1', 'g0'], 'the longest silent first');
  // every other count agrees: the fleet tile, the group of jobs
  assert.deepEqual(fleetOf(state, NOW).map((f) => [f.id, f.running]), [['main', 0], ['builder', 1], ['mini', 1]]);
  const group = groupJobs(state).find((g) => g.projectId === '' || g.rows.length);
  assert.deepEqual([group.counts.running, group.counts.queued], [2, 0], 'the project row says 2 running too');
  // opened, or searched, or selected: the rows are in the list
  assert.equal(buildList(state, NOW, { open: ['gone'] }).rows.filter((r) => r.key.startsWith('gone:')).length, 8);
  assert.equal(buildList(state, NOW, { query: 'g3' }).sections.find((s) => s.id === 'gone').collapsed, false);
  assert.equal(buildList(state, NOW, { selected: 'run:main/job-journal/g1' }).sections.find((s) => s.id === 'gone').collapsed, true, 'a selection alone does not open it: the page adds it to `open` (Hide must be able to close it)');
  // the running filter is about jobs that run
  assert.equal(buildList(state, NOW, { filter: 'running' }).sections.some((s) => s.id === 'gone'), false);
});

test('the project row of entries whose dispatcher is gone says "dispatcher gone", not "not answering" or "not seen"; its pane counts them apart', () => {
  const state = stateOf(goneFixture().filter((e) => e.dispatcherGone));
  // Branches lists a branch with an open alert: the alerts are the real ones (dispatcher-gone, after a second look), not derived from the groups
  const openItems = (st) => {
    const session = createAlertSession(createNotifyStore({ storage: { getItem: () => null, setItem() {} }, now: () => NOW }));
    session.refresh(st, NOW);
    return new Set(session.refresh(st, NOW + 3000).alerts.flatMap((a) => a.items));
  };
  const row = buildList(state, NOW, { alertItems: openItems(state) }).sections.find((s) => s.id === 'projects').rows[0];
  assert.equal(row.sub, 'dispatcher gone');
  assert.equal(row.accText, '8 gone');
  const group = groupJobs(state)[0];
  assert.deepEqual([group.counts.gone, group.counts.stale, group.counts.running, group.counts.queued], [8, 0, 0, 0]);
  // a machine that does not answer keeps its own words, next to the gone ones
  const mixed = stateOf([...goneFixture().filter((e) => e.dispatcherGone), entry('far', { ranOn: 'mini', attempts: [{ n: 1, machine: 'mini', started: NOW - 5 * MIN, outcome: 'running', link: [] }] })], MACHINES().map((m) => (m.id === 'mini' ? { ...m, status: 'offline', updatedAt: NOW - 5 * MIN } : m)));
  const both = buildList(mixed, NOW, { alertItems: openItems(mixed) }).sections.find((s) => s.id === 'projects').rows[0];
  assert.equal(both.sub, 'not answering: Mini · dispatcher gone');
  assert.equal(both.accText, '1 not seen');
});

// Branches lists a branch whose row an open alert names, whatever text the producer put in `project` and `worktree` (the alert's group is
// that text; the list's group is the configured project id): derived with deriveAlerts, not from the groups.
const failedEntry = (id, over = {}) => entry(id, { state: 'failed', outcome: 'failed', exit: 101, times: { requested: NOW - 6 * MIN, started: NOW - 6 * MIN, ended: NOW - 5 * MIN }, attempts: [{ n: 1, machine: 'builder', started: NOW - 6 * MIN, ended: NOW - 5 * MIN, outcome: 'failed', link: [] }], updated: NOW - 5 * MIN, ...over });
const branchRows = (state) => {
  const alerts = deriveAlerts(state, NOW);
  const alertItems = new Set(alerts.flatMap((a) => a.items));
  return { alerts, rows: buildList(state, NOW, { alertItems }).sections.find((s) => s.id === 'projects')?.rows ?? [], none: buildList(state, NOW).sections.find((s) => s.id === 'projects')?.rows ?? [] };
};
const withProjects = (entries, projects, machines = MACHINES()) => normalizeState({ generatedAt: NOW, config: { version: 2 }, projects, machines, journal: { entries, sources: sourcesOf(entries) } });

test('an open failure lists its branch though nothing runs in it: a label group, a configured project whose entry text is not its id, and a failed process row', () => {
  // a label group (no configured project)
  const label = branchRows(stateOf([failedEntry('bad')]));
  assert.ok(label.alerts.some((a) => a.kind === 'job-failed'), 'a failure alert is open');
  assert.deepEqual(label.none, [], 'without the alert the idle branch is not listed');
  assert.equal(label.rows.length, 1);
  // a configured project: the producer wrote "Gadgets", the config says "rc"
  const configured = branchRows(withProjects([failedEntry('bad2', { projectId: 'rc', project: 'Gadgets' })], [{ id: 'rc', name: 'Gadgets', machines: ['builder'] }]));
  assert.ok(configured.alerts.some((a) => a.kind === 'job-failed'));
  assert.equal(configured.rows.length, 1);
  assert.equal(configured.rows[0].sel, 'project:rc/docs');
  // a failed process row: its alert's group is "<projectId>/<worktree>", its item `job:<machine>/<id>`
  const machines = MACHINES().map((m) => (m.id === 'builder' ? { ...m, jobs: [{ id: 'pf', kind: 'test', label: 'cargo test', state: 'failed', projectId: 'rc', worktree: 'docs', finishedAgoSec: 60 }] } : m));
  const row = branchRows(withProjects([], [{ id: 'rc', name: 'Gadgets', machines: ['builder'] }], machines));
  assert.ok(row.alerts.some((a) => a.kind === 'job-failed' && a.items.includes('job:builder/pf')));
  assert.deepEqual(row.rows.map((r) => r.sel), ['project:rc/docs']);
  // a failure in one branch lists that branch and no other
  const two = branchRows(stateOf([failedEntry('bad'), entry('ok1', { state: 'done', outcome: 'ok', exit: 0, project: 'other', times: { requested: NOW - 6 * MIN, started: NOW - 6 * MIN, ended: NOW - 5 * MIN }, attempts: [{ n: 1, machine: 'builder', started: NOW - 6 * MIN, ended: NOW - 5 * MIN, outcome: 'ok', link: [] }] })]));
  assert.deepEqual(two.rows.map((r) => r.sel), ['label:app']);
});

test('a gone entry leaves its section when the producer\'s sweep marks it stopped, and is in Recently finished as stopped', () => {
  const entries = goneFixture().map((e) => (e.id === 'g0' ? { ...e, state: 'stopped', outcome: 'stopped', ownerAlive: undefined, originAlive: undefined, dispatcherGone: false, times: { ...e.times, ended: NOW - MIN }, updated: NOW - MIN } : e));
  const list = buildList(stateOf(entries), NOW);
  assert.equal(sels(list, 'gone').length, 7);
  assert.equal(sels(list, 'gone').includes('run:main/job-journal/g0'), false);
  const recent = list.sections.find((s) => s.id === 'recent').rows.find((r) => r.sel === 'run:main/job-journal/g0');
  assert.ok(recent, 'in Recently finished');
  assert.match(recent.accText, /^stopped/);
  assert.equal(list.counts.running, 2);
});

test('the bell shows at most one alert per dispatcher: 8 gone entries of 2 dispatchers are 2 alerts, once the page has seen the flag for a poll', () => {
  const store = createNotifyStore({ storage: { getItem: () => null, setItem() {} }, now: () => NOW });
  const session = createAlertSession(store);
  const state = stateOf(goneFixture());
  const first = session.refresh(state, NOW);
  assert.deepEqual(first.alerts.filter((a) => a.kind === 'dispatcher-gone'), [], 'one look at the flag is no alert');
  const second = session.refresh(state, NOW + 3000);
  const alerts = second.alerts.filter((a) => a.kind === 'dispatcher-gone');
  assert.deepEqual(alerts.map((a) => [a.key, a.count]).sort(), [['gone:main/4242', 4], ['gone:main/777', 4]]);
  assert.equal(second.alerts.length, 2, 'nothing else needs a look');
  assert.deepEqual(bellOf(second.alerts, store.isRead), { count: 2, error: false }, 'a warning: the bell counts it, and it is not red');
  assert.deepEqual(second.news, [], 'and it is no toast');
});

// A process row annotated as running in the worktree of an entry that is counted (the server's `inWorktreeOf`)
function annotated() {
  const e = entry('e1', { originMachine: 'mini', origin: { machine: 'mini', pid: 9, pidStart: NOW - 90 * MIN }, owner: { pid: 9, pidStart: NOW - 90 * MIN }, ranOn: 'builder', key: 'mini/job-journal/e1', projectId: 'app' });
  const gate = entry('gate1', { kind: 'group', class: 'gate', label: 'gate on builder', command: 'powershell -File checks.ps1', ranOn: null, attempts: [], placement: { kind: 'pinned', machine: 'builder', skipped: [] } });
  const machines = MACHINES().map((m) => (m.id === 'builder' ? { ...m, jobs: [{ id: 'tree', kind: 'test', label: 'cargo test', state: 'running', elapsedSec: 30, projectId: 'app', worktree: 'docs', inWorktreeOf: e.key }, { id: 'own', kind: 'build', label: 'cargo build', state: 'running', elapsedSec: 90 }] } : m));
  return stateOf([e, gate, waiting('w1')], machines);
}

test('19: the Running section has as many rows as the Running counter and Waiting as the Waiting counter, on an annotated state and on journal-100', () => {
  for (const [name, state] of [['annotated', annotated()], ['journal-100', stateOf(raw.map(served))], ['gone', stateOf(goneFixture())]]) {
    const list = buildList(state, NOW);
    assert.equal(sels(list, 'running').length, list.counts.running, `${name}: running rows`);
    assert.equal(sels(list, 'waiting').length, list.counts.waiting, `${name}: waiting rows`);
  }
  const list = buildList(annotated(), NOW);
  assert.deepEqual(sels(list, 'uncounted').sort(), ['job:builder/tree', 'run:main/job-journal/gate1'], 'the annotated row and the gate are listed, not counted');
  assert.deepEqual(sels(list, 'running').sort(), ['job:builder/own', 'run:mini/job-journal/e1']);
  assert.equal(list.counts.running, 2);
  assert.ok(list.counts.running > 0, 'journal-100 has live jobs too');
  assert.ok(buildList(stateOf(raw.map(served)), NOW).counts.running > 0);
});

test('22: no job is in two sections of the list, over journal-100 and over the annotated and gone states', () => {
  for (const [name, state] of [['journal-100', stateOf(raw.map(served))], ['annotated', annotated()], ['gone', stateOf(goneFixture())]]) {
    const list = buildList(state, NOW, { open: ['gone'] });
    const seen = list.sections.filter((s) => JOB_SECTIONS.includes(s.id)).flatMap((s) => s.rows.map((r) => r.sel));
    assert.equal(new Set(seen).size, seen.length, `${name}: a job once: ${seen.filter((s, i) => seen.indexOf(s) !== i).join(', ')}`);
    assert.ok(seen.length > 3, name);
  }
});

// An alert may name a branch that none of its rows stands for (a gate is no row): the alert's items then carry the branch itself.
test('a failed gate whose own step failed (no failing job in it) lists its branch', () => {
  const done = (id, over = {}) => entry(id, { state: 'done', outcome: 'ok', exit: 0, times: { requested: NOW - 6 * MIN, started: NOW - 6 * MIN, ended: NOW - 5 * MIN }, attempts: [{ n: 1, machine: 'builder', started: NOW - 6 * MIN, ended: NOW - 5 * MIN, outcome: 'ok', link: [] }], updated: NOW - 5 * MIN, ...over });
  // the gate failed, its one job passed: only the gate's own alert names the branch, and `run:<gate>` is no row
  const failedGate = branchRows(stateOf([failedEntry('g2', { kind: 'group', class: 'gate', worktree: 'gwt2', ranOn: null, attempts: [] }), done('k2', { parent: 'g2', worktree: 'gwt2' })]));
  const alert = failedGate.alerts.find((a) => a.kind === 'gate-failed');
  assert.ok(alert, 'the gate failed: an alert');
  assert.ok(alert.items.includes('label:app'), 'its items name the branch, by the rule of groupJobs');
  assert.deepEqual(failedGate.none, [], 'without the alert the idle branch is not listed');
  assert.deepEqual(failedGate.rows.map((r) => r.sel), ['label:app']);
  // the same rule for a configured project, whose branch is `project:<id>/<worktree>`, and for a job with no project at all
  const configured = branchRows(withProjects([failedEntry('g3', { kind: 'group', class: 'gate', projectId: 'rc', worktree: 'gwt3', ranOn: null, attempts: [] }), done('k3', { parent: 'g3', projectId: 'rc', worktree: 'gwt3' })], [{ id: 'rc', name: 'RC', machines: ['builder'] }]));
  assert.ok(configured.alerts.find((a) => a.kind === 'gate-failed').items.includes('project:rc/gwt3'));
  assert.deepEqual(configured.rows.map((r) => r.sel), ['project:rc/gwt3']);
  assert.ok(branchRows(stateOf([failedEntry('g4', { kind: 'group', class: 'gate', project: undefined, ranOn: null, attempts: [] })])).alerts.find((a) => a.kind === 'gate-failed').items.includes('unassigned'));
});

test('five gates today in a branch where nothing runs: the repeat alert names the branch, and Branches lists it', () => {
  const done = (id, over = {}) => entry(id, { state: 'done', outcome: 'ok', exit: 0, times: { requested: NOW - 6 * MIN, started: NOW - 6 * MIN, ended: NOW - 5 * MIN }, attempts: [{ n: 1, machine: 'builder', started: NOW - 6 * MIN, ended: NOW - 5 * MIN, outcome: 'ok', link: [] }], updated: NOW - 5 * MIN, ...over });
  const gates = Array.from({ length: 5 }, (_, i) => done(`gr${i}`, { kind: 'group', class: 'gate', projectId: 'rc', worktree: 'rep', ranOn: null, attempts: [], times: { requested: NOW - i * 1000, ended: NOW - i * 1000 }, updated: NOW - i * 1000 }));
  const repeats = branchRows(withProjects([...gates, done('repjob', { projectId: 'rc', worktree: 'rep' })], [{ id: 'rc', name: 'RC', machines: ['builder'] }]));
  assert.deepEqual(repeats.alerts.find((a) => a.kind === 'gate-repeats').items, ['project:rc/rep']);
  assert.deepEqual(repeats.none, [], 'idle without the alert');
  assert.deepEqual(repeats.rows.map((r) => r.sel), ['project:rc/rep'], 'listed because of the alert');
});