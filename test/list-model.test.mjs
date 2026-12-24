import test from 'node:test';
import assert from 'node:assert/strict';
import { finishedAge, fleetOf, groupJobs, jobState, lastSeen, normalizeState, progressOf } from '../src/model/model.js';
import { buildList } from '../src/model/list-model.js';
import { deriveAlerts } from './support/alerts.mjs';
import { sels } from './support/sels.mjs';

const T = 1_700_000_000_000;
const machine = (id, name, jobs, extra = {}) => ({ id, name, os: 'linux', transport: 'ssh', status: 'online', updatedAt: T - 1000, health: { cpu: { pct: 10, cores: 4 } }, jobs, ...extra });
const job = (id, state, extra = {}) => ({ id, kind: 'build', label: id, state, elapsedSec: 60, ...(state === 'done' || state === 'failed' ? { finishedAgoSec: 30 } : {}), ...extra });
const v2 = (machines, config = {}) => normalizeState({ generatedAt: T, config: { version: 2, generation: 1, ...config }, projects: [{ id: 'app', name: 'App', machines: machines.map((m) => m.id) }, { id: 'idle', name: 'Idle one', machines: [] }], machines });
const inProject = (extra = {}) => ({ projectId: 'app', worktree: 'main', ...extra });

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

test('buildList: version 1 data (no projects): both running jobs are counted', () => {
  const state = normalizeState({
    generatedAt: T,
    machines: [machine('a', 'Alpha', [job('x', 'running', { project: 'photos' }), job('y', 'done', { project: 'photos', finishedAgoSec: 10 }), job('z', 'running')])],
  });
  assert.equal(buildList(state, T).counts.running, 2);
});

test('buildList: the counters', () => {
  const { counts, jobs } = buildList(MIXED(), T);
  assert.equal(counts.running, 2);
  assert.equal(counts.waiting, 1);
  assert.deepEqual(sels(jobs.running), ['job:a/run1', 'job:a/run2'], 'a machine that does not answer shows no running jobs');
  assert.deepEqual(sels(jobs.waiting), ['job:a/wait']);
  // a failure and a machine that does not answer are the alerts'
  const failures = deriveAlerts(MIXED(), T).filter((a) => a.kind === 'job-failed');
  assert.deepEqual(failures.map((a) => a.items), [['job:a/bad'], ['job:a/old-bad']], 'both failures are open: the alert has no hour of its own');
  assert.deepEqual(deriveAlerts(MIXED(), T).filter((a) => a.kind === 'machine-down').map((a) => [a.key, a.title, a.sub]), [['machine:b', 'Beta is not answering', 'ssh: timed out']]);
});

test('an annotated row (running in the worktree of a journal job) keeps its warning and is not counted as a job', () => {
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
  assert.deepEqual(sels(list.jobs.running).sort(), ['job:a/own', 'run:a/job-journal/e1'], 'counted: the stray and the job; the annotated row is the job\'s');
  assert.equal(list.counts.running, 2);
  assert.deepEqual(deriveAlerts(s, T).filter((a) => a.kind === 'policy').map((a) => [a.key, a.items]), [['policy:a', ['job:a/tree']]], 'its warning is an alert: policy:<machine>');
  assert.equal(fleetOf(s, T).find((f) => f.id === 'a').running, 2, 'the fleet tile counts the same');
  assert.ok(groupJobs(s).find((g) => g.projectId === 'app').rows.some((r) => r.job.id === 'tree'), 'it is in its project group');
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

test('an annotated row whose entry is not counted (its dispatcher stopped answering) is counted as a job, on the fleet tile too', () => {
  const s = treeState({ origin: { status: 'offline', updatedAt: T - 600_000 } });
  const list = buildList(s, T);
  assert.deepEqual(sels(list.jobs.running), ['job:a/tree'], 'the process that runs on a machine that answers is counted, the entry (unknown) is not');
  assert.equal(fleetOf(s, T).find((f) => f.id === 'a').running, 1, 'the fleet tile counts the same');
  assert.equal(buildList(treeState(), T).counts.running, 1, 'with the dispatcher answering it is the entry that is counted, once');
  assert.equal(fleetOf(treeState(), T).find((f) => f.id === 'a').running, 1);
});

test('Projects: a hashed worktree puts the entry and its annotated row in two groups, the row counted as "related", never a second running job', () => {
  const s = treeState({ worktree: 'app-wt-x', rowTree: 'app-wt-x-0a1b2c3d' });
  const groups = groupJobs(s).filter((g) => g.projectId === 'app' && !g.idle);
  assert.deepEqual(groups.map((g) => [g.worktree, g.counts.running, g.counts.related, g.rows.length]).sort(), [['app-wt-x', 1, 0, 1], ['app-wt-x-0a1b2c3d', 0, 1, 1]]);
  // an entry that is not counted leaves the row a running job of its group
  const lost = groupJobs(treeState({ worktree: 'app-wt-x', rowTree: 'app-wt-x-0a1b2c3d', origin: { status: 'offline', updatedAt: T - 600_000 } })).find((g) => g.worktree === 'app-wt-x-0a1b2c3d');
  assert.deepEqual([lost.counts.running, lost.counts.related], [1, 0]);
});

test('progressOf: the ratio, the whole percent, the estimate flag, the eta that runs down', () => {
  assert.deepEqual(progressOf({}), { ratio: null, pct: null, estimate: false, label: '', etaSec: null });
  assert.deepEqual(progressOf({ progress: { label: 'phase 4' } }), { ratio: null, pct: null, estimate: false, label: 'phase 4', etaSec: null });
  assert.deepEqual(progressOf({ progress: { done: 1, total: 3, estimate: true, etaSeconds: 100 } }, 30), { ratio: 1 / 3, pct: 33, estimate: true, label: '', etaSec: 70 });
  assert.equal(progressOf({ progress: { done: 9, total: 3 } }).pct, 100, 'never above 100');
  assert.equal(progressOf({ progress: { done: 1, total: 3, etaSeconds: 5 } }, 60).etaSec, 0, 'never below 0');
  assert.equal(progressOf({ progress: { done: 1, total: 0 } }).ratio, null);
  assert.equal(lastSeen({}, T), 'not seen yet');
});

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
  assert.equal(buildList(state, T).counts.running, 0, 'and it is not counted');
});

test('progressOf: the whole percent does not lose one to floating point (58 of 100 is 58%, 29 of 100 is 29%)', () => {
  for (const done of [1, 7, 14, 28, 29, 56, 57, 58, 100]) assert.equal(progressOf({ progress: { done, total: 100 } }).pct, done, `${done} of 100`);
  assert.equal(progressOf({ progress: { done: 199, total: 200 } }).pct, 99, 'never rounded up');
});
