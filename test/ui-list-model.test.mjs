import test from 'node:test';
import assert from 'node:assert/strict';
import { agoShort } from '../public/format.js';
import { finishedAge, fleetOf, groupJobs, isStale, jobSince, jobState, lastSeen, mood, normalizeState, progressOf } from '../public/model.js';
import { attentionRows, buildList, fleetLede, fleetText, groupFailures, groupJobRows, groupSel, machineJobRows, overviewJobRows, resolveSelection, stepRow, VIEW_SECTION } from '../public/list-model.js';
import { hashWith, readHash, selFromHash } from '../public/url.js';

const T = 1_700_000_000_000;
const machine = (id, name, jobs, extra = {}) => ({ id, name, os: 'linux', transport: 'ssh', status: 'online', updatedAt: T - 1000, health: { cpu: { pct: 10, cores: 4 } }, jobs, ...extra });
const job = (id, state, extra = {}) => ({ id, kind: 'build', label: id, state, elapsedSec: 60, ...(state === 'done' || state === 'failed' ? { finishedAgoSec: 30 } : {}), ...extra });
const v2 = (machines, config = {}) => normalizeState({ generatedAt: T, config: { version: 2, generation: 1, ...config }, projects: [{ id: 'app', name: 'App', machines: machines.map((m) => m.id) }, { id: 'idle', name: 'Idle one', machines: [] }], machines });
const inProject = (extra = {}) => ({ projectId: 'app', worktree: 'main', ...extra });
const sels = (list, id) => list.sections.find((s) => s.id === id)?.rows.map((r) => r.sel);

const MIXED = () =>
  v2(
    [
      machine('a', 'Alpha', [
        job('run1', 'running', inProject({ progress: { done: 25, total: 100 } })),
        job('run2', 'running', inProject({ worktree: 'wt-x' })),
        job('wait', 'queued', inProject()),
        job('bad', 'failed', inProject({ finishedAgoSec: 120 })),
        job('old-bad', 'failed', inProject({ finishedAgoSec: 7200 })),
        job('ok', 'done', inProject({ finishedAgoSec: 300 })),
      ]),
      machine('b', 'Beta', [job('stale', 'running', inProject())], { status: 'offline', updatedAt: T - 600_000, error: 'ssh: timed out' }),
      machine('c', 'Gamma', [], { status: 'degraded', error: 'slow reply' }),
      machine('d', 'Delta', [], { status: 'paused' }),
    ],
    { error: { at: T, messages: ['bad key "x"'] }, warnings: ['wt-* matched nothing'] },
  );

test('buildList: the sections hold what the brief says, in order', () => {
  const list = buildList(MIXED(), T);
  assert.deepEqual(list.sections.map((s) => s.id), ['fleet', 'attention', 'running', 'machines', 'projects', 'recent']);
  assert.deepEqual(sels(list, 'fleet'), ['overview'], 'one Overview row, first: the default selection');
  assert.deepEqual(sels(list, 'attention'), ['job:a/bad', 'machine:b', 'machine:c', 'notice:config-error', 'notice:config-warnings'], 'a failure of the last hour, unwell machines (not the paused one), config notices');
  assert.deepEqual(sels(list, 'running'), ['job:a/run1', 'job:a/run2', 'job:a/wait'], 'running before queued; a machine that does not answer shows no running jobs');
  assert.deepEqual(sels(list, 'machines'), ['machine:a', 'machine:b', 'machine:c', 'machine:d']);
  assert.deepEqual(sels(list, 'recent'), ['job:a/ok', 'job:a/old-bad'], 'done jobs and failures older than the attention hour, newest first');
  assert.ok(!sels(list, 'recent').includes('job:a/bad'), 'a job is not listed twice in the attention and recent sections');
  assert.equal(new Set(list.rows.map((r) => r.key)).size, list.rows.length, 'row keys are unique even when a machine is in two sections');
  assert.equal(list.rows.filter((r) => r.sel === 'machine:b').length, 2, 'the machine with a problem is in attention and in machines');
});

test('buildList: project groups (worktrees), idle projects, and the rows say what they show', () => {
  const list = buildList(MIXED(), T);
  assert.deepEqual(sels(list, 'projects'), ['project:app/main', 'project:app/wt-x', 'project:idle/main']);
  const run1 = list.rows.find((r) => r.key === 'running:job:a/run1');
  assert.equal(run1.accText, '25%');
  assert.equal(run1.ratio, 0.25);
  assert.equal(run1.sub, 'App / main · Alpha');
  assert.equal(list.rows.find((r) => r.key === 'running:job:a/run2').accText, 'running', 'no total: the state, no bar');
  assert.equal(list.rows.find((r) => r.key === 'attention:job:a/bad').accText, 'failed · 2m ago', 'the state is in the text: red alone is not a message');
  // red is for what the counter above counts (a failure of the last hour); an older one is quiet text and keeps its red corner dot
  const fresh = list.rows.find((r) => r.key === 'attention:job:a/bad');
  const old = list.rows.find((r) => r.key === 'recent:job:a/old-bad');
  assert.deepEqual([fresh.accTone, fresh.st], ['red', 'bad']);
  assert.deepEqual([old.accText, old.accTone, old.st], ['failed · 2h ago', 'muted', 'bad'], 'past the glance\'s hour: muted text, the dot stays red');
  assert.equal(list.rows.find((r) => r.key === 'attention:machine:b').title, 'Beta is offline');
  assert.equal(list.rows.find((r) => r.key === 'attention:machine:b').sub, 'ssh: timed out');
  assert.equal(list.rows.find((r) => r.key === 'projects:project:idle/main').sub, 'idle · ');
});

test('buildList: version 1 data (no projects): label groups and Unassigned, no config notices', () => {
  const state = normalizeState({
    generatedAt: T,
    machines: [machine('a', 'Alpha', [job('x', 'running', { project: 'photos' }), job('y', 'done', { project: 'photos', finishedAgoSec: 10 }), job('z', 'running')])],
  });
  const list = buildList(state, T);
  assert.deepEqual(list.sections.map((s) => s.id), ['fleet', 'running', 'machines', 'projects', 'recent']);
  assert.deepEqual(sels(list, 'projects'), ['label:photos', 'unassigned']);
  assert.equal(list.counts.running, 2);
});

test('buildList: a failure leaves attention for recent as the page clock moves past the hour', () => {
  const state = v2([machine('a', 'Alpha', [job('bad', 'failed', { finishedAgoSec: 3500 })])]);
  assert.deepEqual(sels(buildList(state, T), 'attention'), ['job:a/bad']);
  const later = buildList(state, T + 200_000);
  assert.equal(sels(later, 'attention'), undefined);
  assert.deepEqual(sels(later, 'recent'), ['job:a/bad']);
});

test('buildList: a search keeps matching rows and drops empty sections; a filter keeps one section', () => {
  const state = MIXED();
  const found = buildList(state, T, { query: 'gamma' });
  assert.deepEqual(found.sections.map((s) => s.id), ['attention', 'machines']);
  assert.deepEqual(found.rows.map((r) => r.sel), ['machine:c', 'machine:c']);
  assert.equal(buildList(state, T, { query: 'zzzz' }).rows.length, 0);
  assert.deepEqual(buildList(state, T, { filter: 'running' }).sections.map((s) => s.id), ['running']);
  assert.deepEqual(buildList(state, T, { filter: 'attention' }).sections.map((s) => s.id), ['attention']);
  assert.deepEqual(buildList(state, T, { query: 'wt-x', filter: 'running' }).rows.map((r) => r.sel), ['job:a/run2']);
});

test('buildList: the counters', () => {
  const { counts } = buildList(MIXED(), T);
  assert.equal(counts.running, 2);
  assert.equal(counts.runningOn, 1);
  assert.equal(counts.queued, 1);
  assert.equal(counts.failed, 1);
  assert.equal(counts.failedAgoSec, 121);
  assert.equal(counts.healthy, 1, 'only Alpha is online and not paused');
  assert.equal(counts.total, 4);
  assert.deepEqual(counts.trouble, { name: 'Beta', status: 'offline', reason: 'ssh: timed out', sel: 'machine:b' });
  assert.deepEqual(counts.targets, { running: 'job:a/run1', queued: 'job:a/wait', failed: 'job:a/bad', fleet: 'machine:b' });
});

test('an annotated row (running in the worktree of a journal job) stays in every list, keeps its warning, and is not counted as a job', () => {
  const entry = {
    key: 'a/job-journal/e1', id: 'e1', kind: 'test', label: 'cargo test -p core', class: 'win-run', project: 'app', projectId: 'app', worktree: 'main', state: 'running', outcome: null,
    times: { requested: T - 70_000, started: T - 60_000 }, attempts: [{ n: 1, machine: 'a', started: T - 60_000, outcome: 'running', link: [] }],
    placement: { kind: 'fastest', machine: 'a', reason: 'fastest free', skipped: [] }, updated: T - 1000, originMachine: 'b', ranOn: 'a', ranOnStatus: 'online',
    links: [], related: [{ machine: 'a', jobId: 'tree' }], folded: [], dispatcherGone: false,
  };
  const s = normalizeState({
    generatedAt: T,
    config: { version: 2, generation: 1 },
    projects: [{ id: 'app', name: 'App', machines: ['a'] }],
    machines: [machine('a', 'Alpha', [job('tree', 'running', inProject({ inWorktreeOf: entry.key, policy: { state: 'warn' } })), job('own', 'running', inProject())]), machine('b', 'Beta', [])],
    journal: { entries: [entry], sources: [{ machine: 'b', name: 'job-journal', ok: true, entries: 1, live: 1, skipped: {} }] },
  });
  const list = buildList(s, T);
  assert.deepEqual(sels(list, 'running').sort(), ['job:a/own', 'job:a/tree', 'run:a/job-journal/e1'], 'listed: the row, the stray and the job');
  assert.equal(list.counts.running, 2, 'counted: the stray and the job; the annotated row is the job\'s');
  assert.equal(list.running.length, 2);
  assert.ok(sels(list, 'attention').includes('notice:policy'), 'its warning is a warning');
  assert.equal(list.counts.policy, 1);
  assert.match(list.rows.find((r) => r.sel === 'job:a/tree').sub, /in the worktree of: cargo test -p core/, 'the row says whose worktree it runs in');
  assert.equal(fleetOf(s, T).find((f) => f.id === 'a').running, 2, 'the fleet tile counts the same');
  assert.equal(overviewJobRows(s, T).length, 2);
  assert.ok(groupJobs(s).find((g) => g.projectId === 'app').rows.some((r) => r.job.id === 'tree'), 'it is in the Projects list');
  assert.ok(machineJobRows(s, s.machines[0], T).some((r) => r.sel === 'job:a/tree'), 'it is in its machine\'s pane');
  assert.equal(fleetOf(s, T).find((f) => f.id === 'a').policy, 1, 'the fleet tile counts its warning');
});

// The entry of a live job on Alpha, dispatched from Beta, and a process row of its worktree on Alpha (annotated by the server).
const treeEntry = (worktree) => ({
  key: 'b/job-journal/e1', id: 'e1', kind: 'test', label: 'cargo test -p core', class: 'win-run', project: 'app', projectId: 'app', worktree, state: 'running', outcome: null,
  times: { requested: T - 70_000, started: T - 60_000 }, attempts: [{ n: 1, machine: 'a', started: T - 60_000, outcome: 'running', link: [] }],
  placement: { kind: 'fastest', machine: 'a', reason: 'fastest free', skipped: [] }, updated: T - 1000, originMachine: 'b', ranOn: 'a', ranOnStatus: 'online',
  links: [], related: [{ machine: 'a', jobId: 'tree' }], folded: [], dispatcherGone: false,
});
const treeState = ({ worktree = 'wt-x', rowTree = worktree, origin = {} } = {}) => normalizeState({
  generatedAt: T, config: { version: 2, generation: 1 }, projects: [{ id: 'app', name: 'App', machines: ['a', 'b'] }],
  machines: [machine('a', 'Alpha', [job('tree', 'running', { projectId: 'app', worktree: rowTree, inWorktreeOf: 'b/job-journal/e1' })]), machine('b', 'Beta', [], origin)],
  journal: { entries: [treeEntry(worktree)], sources: [] },
});

test('an annotated row whose entry is not counted (its dispatcher stopped answering) is counted as a job: header, Overview cards and fleet tile agree', () => {
  const s = treeState({ origin: { status: 'offline', updatedAt: T - 600_000 } });
  const list = buildList(s, T);
  assert.ok(sels(list, 'running').includes('job:a/tree'), 'the row is listed');
  assert.equal(list.counts.running, 1, 'the process that runs on a machine that answers is counted, the entry (unknown) is not');
  assert.equal(list.running.length, 1);
  assert.equal(fleetOf(s, T).find((f) => f.id === 'a').running, 1, 'the fleet tile counts the same');
  assert.equal(overviewJobRows(s, T).length, 1);
  assert.equal(buildList(treeState(), T).counts.running, 1, 'with the dispatcher answering it is the entry that is counted, once');
  assert.equal(fleetOf(treeState(), T).find((f) => f.id === 'a').running, 1);
});

test('Projects: a hashed worktree puts the entry and its annotated row in two groups, the row counted as "related", never a second running job', () => {
  const s = treeState({ worktree: 'app-wt-x', rowTree: 'app-wt-x-0a1b2c3d' });
  const groups = groupJobs(s).filter((g) => g.projectId === 'app' && !g.idle);
  assert.deepEqual(groups.map((g) => [g.worktree, g.counts.running, g.counts.related, g.rows.length]).sort(), [['app-wt-x', 1, 0, 1], ['app-wt-x-0a1b2c3d', 0, 1, 1]]);
  const rows = buildList(s, T).sections.find((x) => x.id === 'projects').rows;
  const row = rows.find((r) => r.sel === 'project:app/app-wt-x-0a1b2c3d');
  assert.equal(row.accText, '1 related');
  assert.equal(row.state, 'idle', 'not a running job of its own');
  assert.equal(rows.find((r) => r.sel === 'project:app/app-wt-x').accText, '1 running');
  // an entry that is not counted leaves the row a running job of its group
  const lost = groupJobs(treeState({ worktree: 'app-wt-x', rowTree: 'app-wt-x-0a1b2c3d', origin: { status: 'offline', updatedAt: T - 600_000 } })).find((g) => g.worktree === 'app-wt-x-0a1b2c3d');
  assert.deepEqual([lost.counts.running, lost.counts.related], [1, 0]);
});

test('resolveSelection: jobs, machines, groups and notices; what is gone gives null', () => {
  const state = MIXED();
  assert.equal(resolveSelection(state, 'job:a/run1').job.id, 'run1');
  assert.equal(resolveSelection(state, 'job:a/run1').machine.id, 'a');
  assert.equal(resolveSelection(state, 'job:a/nope'), null);
  assert.equal(resolveSelection(state, 'job:zz/run1'), null);
  assert.equal(resolveSelection(state, 'machine:c').machine.name, 'Gamma');
  assert.equal(resolveSelection(state, 'machine:nope'), null);
  assert.equal(resolveSelection(state, 'project:app/wt-x').group.rows.length, 1);
  assert.equal(resolveSelection(state, 'notice:config-error').type, 'notice');
  assert.equal(resolveSelection(normalizeState({ generatedAt: T, machines: [] }), 'notice:config-error'), null, 'the error is gone');
  assert.equal(resolveSelection(state, 'bogus:1'), null);
});

test('selection ids: every group in a list resolves back to itself, and survives the address', () => {
  const state = normalizeState({
    generatedAt: T,
    projects: [{ id: 'app', name: 'App', machines: ['a'] }],
    machines: [machine('a', 'Alpha', [job('p', 'running', inProject({ worktree: 'feature/x y' })), job('l', 'running', { project: 'my label' }), job('u', 'running')])],
  });
  const list = buildList(state, T);
  for (const row of list.sections.find((s) => s.id === 'projects').rows) {
    assert.ok(resolveSelection(state, row.sel), `${row.sel} resolves`);
    const hash = hashWith('', { sel: row.sel });
    assert.equal(selFromHash(hash), row.sel, `${row.sel} survives #sel=`);
  }
  assert.equal(groupSel(resolveSelection(state, 'label:my label').group), 'label:my label');
});

test('stepRow: one step, clamped; the first row for an unknown key', () => {
  const rows = [{ key: 'a' }, { key: 'b' }, { key: 'c' }];
  assert.equal(stepRow(rows, 'a', 1).key, 'b');
  assert.equal(stepRow(rows, 'c', 1).key, 'c');
  assert.equal(stepRow(rows, 'a', -1).key, 'a');
  assert.equal(stepRow(rows, 'gone', 1).key, 'a');
  assert.equal(stepRow(rows, 'gone', -1).key, 'c');
  assert.equal(stepRow([], 'a', 1), null);
});

test('detail rows: the jobs of a machine (running first) and of a group', () => {
  const state = MIXED();
  const a = state.machines[0];
  assert.deepEqual(machineJobRows(state, a, T).map((r) => r.sel.slice(6)), ['run1', 'run2', 'wait', 'bad', 'old-bad', 'ok']);
  const group = resolveSelection(state, 'project:app/main').group;
  assert.deepEqual(groupJobRows(state, group, T).map((r) => r.sel), group.rows.map((r) => `job:${r.key}`), 'the group\'s own order');
  assert.equal(group.rows.length, 6, 'the worktree "main" holds the jobs of both machines');
});

test('progressOf and jobSince: the ratio, the whole percent, the estimate flag, the eta that runs down; frozen numbers for a machine that does not answer', () => {
  assert.deepEqual(progressOf({}), { ratio: null, pct: null, estimate: false, label: '', etaSec: null });
  assert.deepEqual(progressOf({ progress: { label: 'phase 4' } }), { ratio: null, pct: null, estimate: false, label: 'phase 4', etaSec: null });
  assert.deepEqual(progressOf({ progress: { done: 1, total: 3, estimate: true, etaSeconds: 100 } }, 30), { ratio: 1 / 3, pct: 33, estimate: true, label: '', etaSec: 70 });
  assert.equal(progressOf({ progress: { done: 9, total: 3 } }).pct, 100, 'never above 100');
  assert.equal(progressOf({ progress: { done: 1, total: 3, etaSeconds: 5 } }, 60).etaSec, 0, 'never below 0');
  assert.equal(progressOf({ progress: { done: 1, total: 0 } }).ratio, null);
  assert.equal(jobSince({ status: 'online', updatedAt: T - 5000 }, T), 5);
  assert.equal(jobSince({ status: 'offline', updatedAt: T - 5000 }, T), 0);
  assert.equal(jobSince({ status: 'online' }, T), 0);
  assert.equal(jobSince({ status: 'online', updatedAt: T + 5000 }, T), 0, 'never negative');
});

test('the address: #sel= round trip, old #open= links select that job, #view= names a section', () => {
  assert.equal(hashWith('', { sel: 'job:a/b c' }), '#sel=job%3Aa%2Fb%20c');
  assert.equal(readHash('#sel=job%3Aa%2Fb%20c').sel, 'job:a/b c');
  assert.equal(readHash('#sel=machine%3Adesk').sel, 'machine:desk');
  assert.equal(readHash('#sel=evil%3Ax').sel, '', 'an unknown kind is ignored');
  assert.equal(readHash('#sel=job%3Aa%2F%00').sel, '', 'control characters are refused');
  assert.equal(readHash('#sel=job%3A').sel, '', 'a selection needs a name');
  assert.equal(readHash(`#sel=job%3A${'x'.repeat(201)}`).sel, '', 'at most 200 characters');
  assert.equal(readHash('#sel=unassigned').sel, 'unassigned');
  assert.equal(hashWith('#sel=machine%3Aa&f=running', { sel: 'job:b/c' }), '#sel=job%3Ab%2Fc&f=running', 'one place, other settings kept');
  assert.equal(hashWith('#sel=machine%3Aa&view=machines', { sel: 'machine:z', view: '', m: '' }), '#sel=machine%3Az');
  assert.equal(selFromHash('#open=a%2Fj1,a%2Fj2'), 'job:a/j1', 'an old link opens the first job');
  assert.equal(selFromHash('#m=desktop'), 'machine:desktop', 'an old machine link');
  assert.equal(selFromHash('#sel=job%3Ax%2Fy&open=a%2Fj1&m=desktop'), 'job:x/y', 'sel wins');
  assert.equal(selFromHash('#open=%E0%A4%A'), '', 'a malformed key is ignored');
  assert.equal(selFromHash(''), '');
  assert.deepEqual(Object.keys(VIEW_SECTION), ['overview', 'projects', 'machines', 'activity']);
  assert.equal(readHash('#view=activity').view, 'activity');
});

test('Overview: one row that says how the fleet is, resolves to the fleet pane, and is absent with no machines', () => {
  const state = MIXED();
  const row = buildList(state, T).rows.find((r) => r.sel === 'overview');
  assert.equal(row.sub, '2 running · 1 queued · 1 failed · 1 of 4 machines healthy');
  assert.equal(fleetText({ running: 0, healthy: 1, total: 1, failed: 0 }), 'nothing running · 1 of 1 machine healthy');
  assert.deepEqual(resolveSelection(state, 'overview'), { type: 'overview' });
  const empty = normalizeState({ generatedAt: T, machines: [] });
  assert.equal(resolveSelection(empty, 'overview'), null, 'nothing to summarise');
  assert.equal(buildList(empty, T).rows.length, 0);
  assert.deepEqual(buildList(state, T, { query: 'overview' }).rows.map((r) => r.sel), ['overview']);
  assert.equal(selFromHash('#sel=overview'), 'overview', 'the address keeps it');
  assert.deepEqual(overviewJobRows(state, T).map((r) => r.sel), ['job:a/run1', 'job:a/run2', 'job:a/wait'], 'what runs now, on machines that answer');
  const { running } = buildList(state, T);
  assert.deepEqual(overviewJobRows(state, T, running).map((r) => r.sel), ['job:a/run1', 'job:a/run2', 'job:a/wait'], 'buildList hands over the same list, so a render computes it once');
  assert.deepEqual(overviewJobRows(state, T, []), [], 'the one given is the one shown');
});

test('a job of an offline machine is a stale row: last seen, grey, no bar; a finished one stays as it was', () => {
  const state = MIXED();
  const b = state.machines[1];
  const rows = machineJobRows(state, b, T);
  assert.equal(rows[0].state, 'stale');
  assert.equal(rows[0].accText, 'last seen 10m ago');
  assert.equal(rows[0].tone, 'gray');
  assert.equal(rows[0].ratio, null);
  assert.equal(rows[0].dim, true);
  assert.equal(isStale(b, b.jobs[0]), true);
  assert.equal(isStale(state.machines[0], state.machines[0].jobs[0]), false);
  assert.equal(lastSeen({}, T), 'not seen yet');
  const done = machineJobRows(state, { ...b, jobs: [job('ok', 'done')] }, T)[0];
  assert.equal(done.state, 'done');
});

test('group rows: the active jobs across machines apart from the last results (failed first, then newest first)', () => {
  const state = MIXED();
  const group = resolveSelection(state, 'project:app/main').group;
  assert.deepEqual(groupJobRows(state, group, T, 'active').map((r) => r.sel.slice(4)), ['a/run1', 'b/stale', 'a/wait'], 'the group\'s own order');
  assert.equal(groupJobRows(state, group, T, 'active').find((r) => r.sel === 'job:b/stale').state, 'stale', 'the offline machine\'s job is not "running"');
  assert.deepEqual(groupJobRows(state, group, T, 'results').map((r) => r.sel.slice(4)), ['a/bad', 'a/old-bad', 'a/ok'], 'the failures first (2m ago, then 2h ago), then done 5m ago');
});

// ---- the age of a finished job is counted from the report of its own machine ----

const AGED = () =>
  v2([
    machine('a', 'Alpha', [job('new', 'failed', inProject({ finishedAgoSec: 30 })), job('ok', 'done', inProject({ finishedAgoSec: 500 }))]),
    machine('b', 'Beta', [job('old', 'failed', inProject({ finishedAgoSec: 10 })), job('was-ok', 'done', inProject({ finishedAgoSec: 50 }))], { status: 'offline', updatedAt: T - 4_000_000 }),
    machine('c', 'Gamma', [job('paused-bad', 'failed', inProject({ finishedAgoSec: 5 }))], { status: 'paused', updatedAt: T - 7_200_000 }),
    machine('d', 'Delta', [job('mid', 'failed', inProject({ finishedAgoSec: 20 }))], { updatedAt: T - 600_000 }),
    machine('e', 'Epsilon', [job('later', 'failed', inProject({ finishedAgoSec: 100 }))]),
  ]);

test('finishedAge: counted from the machine\'s own report, live or not; the bare age without a clock', () => {
  const live = { status: 'online', updatedAt: T - 1000 };
  const off = { status: 'offline', updatedAt: T - 4_000_000 };
  assert.equal(finishedAge(live, { finishedAgoSec: 30 }, T), 31);
  assert.equal(finishedAge(off, { finishedAgoSec: 10 }, T), 4010, 'an offline machine\'s failure keeps ageing');
  assert.equal(finishedAge({ status: 'paused', paused: true, updatedAt: T - 60_000 }, { finishedAgoSec: 0 }, T), 60);
  assert.equal(finishedAge({ status: 'online' }, { finishedAgoSec: 30 }, T, 7), 37, 'no report time: the time since the snapshot');
  assert.equal(finishedAge(live, { finishedAgoSec: 30 }, undefined), 30, 'no clock: as reported');
  assert.equal(finishedAge(live, {}, T + 5000), 6, 'no finishedAgoSec counts as 0');
  assert.equal(finishedAge(live, { finishedAgoSec: 30 }, T - 5000), 30, 'never negative');
});

test('buildList: the old failure of an offline or paused machine is not "new": not in Needs attention, not in the counter, in Recently finished with its true age', () => {
  const list = buildList(AGED(), T);
  assert.deepEqual(sels(list, 'attention').filter((s) => s.startsWith('job:')), ['job:a/new', 'job:e/later', 'job:d/mid'], 'newest first across machines that reported at different times');
  assert.ok(sels(list, 'attention').includes('machine:b'), 'the machine itself is still a problem');
  assert.equal(list.counts.failed, 3);
  assert.equal(list.counts.failedAgoSec, 31);
  assert.equal(list.counts.targets.failed, 'job:a/new');
  const recent = list.sections.find((s) => s.id === 'recent').rows;
  assert.deepEqual(recent.map((r) => r.sel), ['job:a/ok', 'job:b/old', 'job:b/was-ok', 'job:c/paused-bad'], 'by how long ago it happened: 8m, 1h6m, 1h7m, 2h');
  assert.equal(recent.find((r) => r.sel === 'job:b/old').accText, `failed · ${agoShort(4010)}`);
  assert.equal(recent.find((r) => r.sel === 'job:a/ok').accText, agoShort(480), 'a job that finished well is only its age (its dot says done)');
  assert.equal(recent.find((r) => r.sel === 'job:c/paused-bad').accText, `failed · ${agoShort(7205)}`);
  assert.equal(mood(AGED(), new Set(), T), 'bad', 'the fresh failures of the live machines');
  const stale = v2([machine('b', 'Beta', [job('old', 'failed', inProject({ finishedAgoSec: 10 }))], { status: 'offline', updatedAt: T - 4_000_000 })]);
  assert.equal(mood(stale, new Set(), T), 'ok', 'an old failure of an offline machine does not make the background red');
  assert.equal(buildList(stale, T).counts.failed, 0);
  assert.equal(sels(buildList(stale, T), 'attention').includes('job:b/old'), false);
});

test('groups and detail rows: the age of a result and the "failed" mark use the machine\'s report time too', () => {
  const state = AGED();
  const group = resolveSelection(state, 'project:app/main').group;
  assert.deepEqual(groupJobRows(state, group, T, 'results').map((r) => r.sel.slice(4)), ['a/new', 'e/later', 'd/mid', 'b/old', 'c/paused-bad', 'a/ok'], 'the failures first, each by when it happened, across machines; the done ones after');
  assert.equal(groupFailures(group, T), 3, 'the last hour: not the failures of the machines that reported long ago');
  const row = buildList(state, T).rows.find((r) => r.key === 'projects:project:app/main');
  assert.equal(row.state, 'failed');
  assert.match(row.sub, /^failed on Alpha, Delta, Epsilon$/);
  const old = v2([machine('b', 'Beta', [job('old', 'failed', inProject({ finishedAgoSec: 10 }))], { status: 'offline', updatedAt: T - 4_000_000 })]);
  const g = resolveSelection(old, 'project:app/main').group;
  assert.equal(groupFailures(g, T), 0);
  assert.notEqual(buildList(old, T).rows.find((r) => r.key === 'projects:project:app/main').state, 'failed');
});

test('jobState: a job that was going on a machine that does not answer (offline, paused, connecting) is "stale", never running', () => {
  const run = job('r', 'running');
  assert.equal(jobState({ status: 'online' }, run), 'running');
  assert.equal(jobState({ status: 'degraded' }, run), 'running', 'a degraded machine still answers');
  for (const m of [{ status: 'offline' }, { status: 'paused', paused: true }, { status: 'connecting' }, { status: 'online', paused: true }]) {
    assert.equal(jobState(m, run), 'stale', m.status);
    assert.equal(jobState(m, job('d', 'degraded')), 'stale');
    assert.equal(jobState(m, job('q', 'queued')), 'stale');
    assert.equal(jobState(m, job('f', 'failed')), 'failed', 'a finished job stays what it was');
    assert.equal(jobState(m, job('o', 'done')), 'done');
  }
  const state = v2([machine('c', 'Gamma', [job('r', 'running', inProject({ progress: { done: 1, total: 2 } }))], { status: 'paused', updatedAt: T - 120_000 })]);
  const row = machineJobRows(state, state.machines[0], T)[0];
  assert.deepEqual([row.state, row.tone, row.ratio, row.dim, row.accText], ['stale', 'gray', null, true, 'last seen 2m ago'], 'a paused machine reads like an offline one');
  assert.equal(sels(buildList(state, T), 'running'), undefined, 'and is not in Running');
  assert.equal(buildList(state, T).counts.running, 0);
});

test('Needs attention holds ten rows and a "+N more" row that opens the rest; the rest resolves only while there are more than ten', () => {
  const failures = Array.from({ length: 13 }, (_, i) => job(`f${i}`, 'failed', inProject({ finishedAgoSec: 10 + i })));
  const state = v2([machine('a', 'Alpha', failures)]);
  const list = buildList(state, T);
  const rows = list.sections.find((s) => s.id === 'attention').rows;
  assert.equal(rows.length, 11);
  assert.equal(rows[10].sel, 'notice:attention');
  assert.equal(rows[10].title, '+3 more');
  assert.deepEqual(rows.slice(0, 10).map((r) => r.sel), failures.slice(0, 10).map((j) => `job:a/${j.id}`), 'newest first');
  assert.equal(list.counts.failed, 13, 'the counter counts them all');
  assert.equal(attentionRows(state, T).length, 13, 'the pane lists all of them');
  assert.deepEqual(resolveSelection(state, 'notice:attention', T), { type: 'notice', name: 'attention' });
  assert.equal(new Set(list.rows.map((r) => r.key)).size, list.rows.length);
  const few = v2([machine('a', 'Alpha', failures.slice(0, 10))]);
  assert.equal(buildList(few, T).sections.find((s) => s.id === 'attention').rows.length, 10, 'ten fit');
  assert.equal(resolveSelection(few, 'notice:attention', T), null, 'nothing hidden: no such row');
  assert.equal(buildList(state, T, { query: 'f12' }).sections.find((s) => s.id === 'attention').rows.length, 1, 'a search is applied before the cap');
});

test('a job kind the page does not know gets the generic job icon, not the grid', () => {
  const state = v2([machine('a', 'Alpha', [job('x', 'running', { kind: 'compile-farm' }), job('y', 'running', { kind: 'test' }), job('z', 'failed')])]);
  const icons = Object.fromEntries(buildList(state, T).rows.filter((r) => r.type === 'job').map((r) => [r.sel, r.icon]));
  assert.deepEqual(icons, { 'job:a/x': 'job', 'job:a/y': 'test', 'job:a/z': 'build' }, 'a failed job keeps its kind icon: the red dot says it failed');
  const rows = buildList(state, T).rows;
  const failedRow = rows.find((r) => r.sel === 'job:a/z');
  assert.deepEqual([failedRow.st, rows.find((r) => r.sel === 'job:a/y').st], ['bad', null], 'the state is the corner dot');
  assert.equal(rows.find((r) => r.sel === 'job:a/y').iconTone, 'green', 'the tint is the kind (test: green)');
  assert.equal(rows.find((r) => r.type === 'machine').iconTone, 'neutral', 'a machine is neutral glass');
  assert.equal(rows.find((r) => r.type === 'machine').st, 'ok');
  assert.equal(rows.find((r) => r.type === 'overview').iconTone, 'neutral');
});
test('progressOf: the whole percent does not lose one to floating point (58 of 100 is 58%, 29 of 100 is 29%)', () => {
  for (const done of [1, 7, 14, 28, 29, 56, 57, 58, 100]) assert.equal(progressOf({ progress: { done, total: 100 } }).pct, done, `${done} of 100`);
  assert.equal(progressOf({ progress: { done: 199, total: 200 } }).pct, 99, 'never rounded up');
});

test('fleetLede: one bright fact and the rest muted, the failed count marked, with every combination reading as a sentence', () => {
  const text = (c) => {
    const l = fleetLede({ running: 0, runningOn: 0, queued: 0, failed: 0, trouble: null, total: 3, ...c });
    return [l.hi, l.lo.map((p) => p.text).join(''), l.lo.filter((p) => p.bad).map((p) => p.text)];
  };
  assert.deepEqual(text({ running: 4, runningOn: 2, failed: 1, trouble: { name: 'Build Box', status: 'degraded' } }), ['4 jobs running on 2 machines.', '1 failed, Build Box is degraded.', ['1 failed']]);
  assert.deepEqual(text({}), ['All quiet.', '3 machines idle.', []], 'the second line adds a fact (how many machines), it never says "nothing is running" again');
  assert.deepEqual(text({ healthy: 2 }), ['All quiet.', '2 of 3 machines answer.', []]);
  assert.deepEqual(text({ total: 1 }), ['All quiet.', '1 machine idle.', []]);
  assert.deepEqual(text({ total: 0 }), ['All quiet.', 'No machines.', []]);
  assert.deepEqual(text({ running: 1, runningOn: 1 }), ['1 job running on 1 machine.', 'Every machine is healthy.', []]);
  assert.deepEqual(text({ running: 1, runningOn: 1, queued: 2, failed: 3 }), ['1 job running on 1 machine.', '3 failed, 2 queued.', ['3 failed']]);
  assert.deepEqual(text({ queued: 2 }), ['2 queued, none running.', 'Waiting for a free slot.', []]);
  assert.deepEqual(text({ trouble: { name: 'Laptop', status: 'offline' } }), ['All quiet.', 'Laptop is offline.', []]);
  assert.deepEqual(text({ running: 2, runningOn: 1, total: 0 }), ['2 jobs running on 1 machine.', 'No machines.', []]);
});