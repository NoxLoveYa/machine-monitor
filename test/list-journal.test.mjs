import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { buildList } from '../src/model/list-model.js';
import { fleetOf, groupJobs, normalizeState } from '../src/model/model.js';
import { bellOf } from '../src/model/notify-model.js';
import { deriveAlerts } from './support/alerts.mjs';
import { sels } from './support/sels.mjs';
import { createAlertSession } from '../src/model/notify-session.js';
import { createNotifyStore } from '../src/model/notify-store.js';

// What is counted and what the alerts name, over job journal states: a job is counted once; an annotated row, a gate or an entry
// whose dispatcher is gone is not counted; a failure alert names its branch.

const MIN = 60_000;
const DIR = new URL('./fixtures/journal-100/', import.meta.url);
const raw = readdirSync(DIR).filter((f) => f.endsWith('.json') && f !== 'expected.json').map((f) => JSON.parse(readFileSync(new URL(f, DIR), 'utf8')));
const NOW = Math.max(...raw.map((e) => e.updated)) + 60_000;
const machine = (id, over = {}) => ({ id, name: id[0].toUpperCase() + id.slice(1), os: 'linux', status: 'online', updatedAt: NOW - 1000, intervalMs: 3000, jobs: [], health: {}, ...over });
const MACHINES = () => ['main', 'builder', 'mini'].map((id) => machine(id));
const sourcesOf = (entries) => [{ machine: 'main', name: 'job-journal', ok: true, entries: entries.length, live: entries.filter((e) => ['queued', 'waiting', 'running'].includes(e.state)).length, skipped: {} }];
const stateOf = (entries, machines = MACHINES()) => normalizeState({ generatedAt: NOW, config: { version: 2 }, projects: [], machines, journal: { entries, sources: sourcesOf(entries) } });
const served = (e) => ({ ...e, key: `main/job-journal/${e.id}`, originMachine: 'main', originStatus: 'online', ranOn: e.kind === 'group' ? null : e.attempts.at(-1)?.machine ?? null, ranOnStatus: 'online', links: [], folded: [], dispatcherGone: false });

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

test('a live entry whose dispatcher is gone is in neither list nor any counter: 8 gone and 2 live give 2', () => {
  const state = stateOf(goneFixture());
  const list = buildList(state, NOW);
  assert.deepEqual(sels(list.jobs.running).sort(), ['run:main/job-journal/live1', 'run:main/job-journal/live2']);
  assert.deepEqual(sels(list.jobs.waiting), [], 'no waiting job: the four that wait lost their dispatcher');
  assert.equal(list.counts.running, 2, 'the counter says 2');
  assert.equal(list.counts.waiting, 0);
  // every other count agrees: the fleet tile, the group of jobs
  assert.deepEqual(fleetOf(state, NOW).map((f) => [f.id, f.running]), [['main', 0], ['builder', 1], ['mini', 1]]);
  const group = groupJobs(state).find((g) => g.projectId === '' || g.rows.length);
  assert.deepEqual([group.counts.running, group.counts.queued], [2, 0], 'the project says 2 running too');
});

test('the group of entries whose dispatcher is gone counts them apart: not stale, not running, not queued', () => {
  const { counts } = groupJobs(stateOf(goneFixture().filter((e) => e.dispatcherGone)))[0];
  assert.deepEqual([counts.gone, counts.stale, counts.running, counts.queued], [8, 0, 0, 0]);
});

const failedEntry = (id, over = {}) => entry(id, { state: 'failed', outcome: 'failed', exit: 101, times: { requested: NOW - 6 * MIN, started: NOW - 6 * MIN, ended: NOW - 5 * MIN }, attempts: [{ n: 1, machine: 'builder', started: NOW - 6 * MIN, ended: NOW - 5 * MIN, outcome: 'failed', link: [] }], updated: NOW - 5 * MIN, ...over });const withProjects = (entries, projects, machines = MACHINES()) => normalizeState({ generatedAt: NOW, config: { version: 2 }, projects, machines, journal: { entries, sources: sourcesOf(entries) } });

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

test('an annotated process row and a gate are not counted, and no job is counted twice', () => {
  const list = buildList(annotated(), NOW);
  assert.deepEqual(sels(list.jobs.running).sort(), ['job:builder/own', 'run:mini/job-journal/e1']);
  assert.equal(list.counts.running, 2);
  for (const state of [stateOf(raw.map(served)), annotated(), stateOf(goneFixture())]) {
    const { jobs } = buildList(state, NOW);
    const seen = sels([...jobs.running, ...jobs.waiting]);
    assert.equal(new Set(seen).size, seen.length, seen.join(', '));
    assert.ok(seen.length > 0);
  }
});

test('a failed gate whose own step failed (no failing job in it) names its branch', () => {
  const done = (id, over = {}) => entry(id, { state: 'done', outcome: 'ok', exit: 0, times: { requested: NOW - 6 * MIN, started: NOW - 6 * MIN, ended: NOW - 5 * MIN }, attempts: [{ n: 1, machine: 'builder', started: NOW - 6 * MIN, ended: NOW - 5 * MIN, outcome: 'ok', link: [] }], updated: NOW - 5 * MIN, ...over });
  const gateItems = (state) => deriveAlerts(state, NOW).find((a) => a.kind === 'gate-failed').items;
  // the gate failed, its one job passed: only the gate's own alert names the branch
  assert.ok(gateItems(stateOf([failedEntry('g2', { kind: 'group', class: 'gate', worktree: 'gwt2', ranOn: null, attempts: [] }), done('k2', { parent: 'g2', worktree: 'gwt2' })])).includes('label:app'), 'by the rule of groupJobs');
  // the same rule for a configured project, whose branch is `project:<id>/<worktree>`, and for a job with no project at all
  assert.ok(gateItems(withProjects([failedEntry('g3', { kind: 'group', class: 'gate', projectId: 'rc', worktree: 'gwt3', ranOn: null, attempts: [] }), done('k3', { parent: 'g3', projectId: 'rc', worktree: 'gwt3' })], [{ id: 'rc', name: 'RC', machines: ['builder'] }])).includes('project:rc/gwt3'));
  assert.ok(gateItems(stateOf([failedEntry('g4', { kind: 'group', class: 'gate', project: undefined, ranOn: null, attempts: [] })])).includes('unassigned'));
});

test('five gates today in a branch where nothing runs: the repeat alert names the branch', () => {
  const done = (id, over = {}) => entry(id, { state: 'done', outcome: 'ok', exit: 0, times: { requested: NOW - 6 * MIN, started: NOW - 6 * MIN, ended: NOW - 5 * MIN }, attempts: [{ n: 1, machine: 'builder', started: NOW - 6 * MIN, ended: NOW - 5 * MIN, outcome: 'ok', link: [] }], updated: NOW - 5 * MIN, ...over });
  const gates = Array.from({ length: 5 }, (_, i) => done(`gr${i}`, { kind: 'group', class: 'gate', projectId: 'rc', worktree: 'rep', ranOn: null, attempts: [], times: { requested: NOW - i * 1000, ended: NOW - i * 1000 }, updated: NOW - i * 1000 }));
  const alerts = deriveAlerts(withProjects([...gates, done('repjob', { projectId: 'rc', worktree: 'rep' })], [{ id: 'rc', name: 'RC', machines: ['builder'] }]), NOW);
  assert.deepEqual(alerts.find((a) => a.kind === 'gate-repeats').items, ['project:rc/rep']);
});
