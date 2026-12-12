import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeState, fleetOf, gpusOf, gpuSummary, groupJobs, groupSentence, diffSnapshots, seedEvents, mood, pickBeams, matchesFilter } from '../public/model.js';
import { hashWith, readHash } from '../public/url.js';
import { agoShort, ratioOf, pctTone, degrees, watts } from '../public/format.js';

const T = 1_700_000_000_000;

const job = (id, state, extra = {}) => ({ id, kind: 'process', label: id, state, ...extra });
const machine = (id, name, jobs = [], extra = {}) => ({ id, name, os: 'linux', transport: 'ssh', status: 'online', updatedAt: T, jobs, ...extra });
// What the server sends (v2), then normalized.
const snap = (machines, extra = {}) => normalizeState({ generatedAt: T, config: { version: 2, generation: 1 }, projects: [{ id: 'app', name: 'App', machines: ['desktop', 'laptop'] }], machines, ...extra });
const at = (s, ms) => ({ ...s, generatedAt: s.generatedAt + ms, machines: s.machines.map((m) => ({ ...m, updatedAt: (m.updatedAt || 0) + ms })) });
const inApp = (worktree) => ({ projectId: 'app', worktree });

test('normalizeState: v1 data gets the v2 shape, and the input is left alone', () => {
  const raw = { generatedAt: T, machines: [{ id: 'desktop', status: 'paused' }, { id: 'mac', status: 'online', jobs: [job('a', 'running')] }] };
  const copy = JSON.parse(JSON.stringify(raw));
  const s = normalizeState(raw);
  assert.deepEqual(raw, copy);
  assert.deepEqual(s.config, { version: 1, generation: 0, loadedAt: null, error: null, warnings: [] });
  assert.deepEqual(s.projects, []);
  assert.equal(s.machines[0].paused, true, 'paused comes from the status');
  assert.equal(s.machines[1].paused, false);
  assert.deepEqual(s.machines[0].jobs, []);
  assert.deepEqual(s.machines[0].projects, []);
  assert.equal(s.machines[1].jobs.length, 1);
  assert.deepEqual(normalizeState(null).machines, []);
  assert.equal(normalizeState(undefined).generatedAt, 0);
});

test('normalizeState: v2 fields are kept, bad ones dropped', () => {
  const s = normalizeState({
    generatedAt: T,
    config: { version: 2, generation: 4, loadedAt: T - 1000, error: { at: T - 5, messages: ['bad'] }, warnings: ['w'] },
    projects: [{ id: 'app', name: 'App', machines: ['desktop'] }, { name: 'no id' }, { id: 'lib' }],
    machines: [{ id: 'desktop', status: 'online', paused: false, projects: ['app'], jobs: [job('a', 'running', inApp('wt-x'))] }],
  });
  assert.equal(s.config.generation, 4);
  assert.deepEqual(s.config.error, { at: T - 5, messages: ['bad'] });
  assert.deepEqual(s.projects.map((p) => [p.id, p.name]), [['app', 'App'], ['lib', 'lib']]);
  assert.deepEqual(s.machines[0].projects, ['app']);
});

test('groupJobs: one group per project and worktree, across machines; "main" apart; order as in the design', () => {
  const s = snap([
    machine('desktop', 'Desktop', [job('b1', 'running', { kind: 'build', ...inApp('wt-x') }), job('d1', 'done', { finishedAgoSec: 7200, ...inApp('main') }), job('l1', 'running', { project: 'zeta' }), job('u1', 'running')]),
    machine('laptop', 'Laptop', [job('t1', 'running', { kind: 'test', ...inApp('wt-x') }), job('f1', 'failed', { finishedAgoSec: 60, ...inApp('wt-x') }), job('a1', 'running', { project: 'alpha' }), job('m1', 'queued', { projectId: 'app' })]),
    machine('mac', 'Mac', []),
  ]);
  const groups = groupJobs(s);
  assert.deepEqual(groups.map((g) => g.key), ['app\0main', 'app\0wt-x', '\0label\0alpha', '\0label\0zeta', '\0unassigned']);
  const [main, wt, alpha, zeta, none] = groups;
  assert.deepEqual(groups.map((g) => g.type), ['project', 'project', 'label', 'label', 'unassigned']);
  assert.equal(wt.name, 'App');
  assert.equal(wt.projectId, 'app');
  assert.equal(wt.worktree, 'wt-x');
  assert.deepEqual(wt.counts, { running: 2, queued: 0, degraded: 0, failed: 1, done: 0 });
  assert.equal(wt.active, true);
  assert.deepEqual(wt.machines, ['Desktop', 'Laptop']);
  // rows: running (machine order), then failed
  assert.deepEqual(wt.rows.map((r) => r.key), ['desktop/b1', 'laptop/t1', 'laptop/f1']);
  assert.deepEqual(wt.rows.map((r) => r.machineName), ['Desktop', 'Laptop', 'Laptop']);
  assert.equal(wt.lastAt, T, 'something is running now');
  // a job without a worktree lands in main, with the done job; queued counts as active
  assert.deepEqual(main.rows.map((r) => r.key), ['laptop/m1', 'desktop/d1']);
  assert.equal(main.worktree, 'main');
  assert.equal(main.active, true);
  assert.equal(alpha.name, 'alpha');
  assert.equal(zeta.rows[0].key, 'desktop/l1');
  assert.equal(none.name, 'Unassigned');
  assert.equal(none.rows.length, 1);
});

test('groupJobs: a quiet group, an idle project, a project the config does not list, v1 data', () => {
  const quiet = groupJobs(snap([machine('desktop', 'Desktop', [job('d1', 'done', { finishedAgoSec: 7200, ...inApp('wt-docs') })])]));
  assert.equal(quiet.length, 1, 'the project has a job, so it is not also idle');
  assert.equal(quiet[0].active, false);
  assert.equal(quiet[0].lastAt, T - 7200_000);

  const idle = groupJobs(snap([machine('desktop', 'Desktop'), machine('laptop', 'Laptop'), machine('mac', 'Mac')]));
  assert.equal(idle.length, 1);
  assert.deepEqual([idle[0].idle, idle[0].key, idle[0].rows, idle[0].machines, idle[0].active], [true, 'app\0main', [], ['Desktop', 'Laptop'], false]);

  const unlisted = groupJobs(snap([machine('desktop', 'Desktop', [job('x', 'running', { projectId: 'other', worktree: 'main' })])]));
  assert.deepEqual(unlisted.map((g) => [g.key, g.name, g.idle]), [['app\0main', 'App', true], ['other\0main', 'other', false]], 'projects the config lists come first, in its order; an unlisted id is named by its id');

  const v1 = groupJobs(normalizeState({ generatedAt: T, machines: [{ id: 'desktop', name: 'Desktop', status: 'online', jobs: [job('a', 'running', { project: 'album' }), job('b', 'running')] }] }));
  assert.deepEqual(v1.map((g) => g.type), ['label', 'unassigned']);
});

test('groupJobs: rows of an offline machine are marked not live', () => {
  const s = snap([machine('desktop', 'Desktop', [job('a', 'running', inApp('main'))], { status: 'offline' }), machine('laptop', 'Laptop', [job('b', 'running', inApp('main'))])]);
  assert.deepEqual(groupJobs(s)[0].rows.map((r) => [r.key, r.live]), [['desktop/a', false], ['laptop/b', true]]);
});

test('groupSentence: verbs and machines, then queued, degraded, recent failures', () => {
  const s = snap([
    machine('desktop', 'Desktop', [job('b', 'running', { kind: 'build', ...inApp('wt-x') })]),
    machine('laptop', 'Laptop', [job('t', 'running', { kind: 'test', ...inApp('wt-x') })]),
    machine('mac', 'Mac', [job('f', 'failed', { finishedAgoSec: 180, ...inApp('wt-x') })]),
  ]);
  const [group] = groupJobs(s);
  assert.deepEqual(groupSentence(group, T).map((c) => [c.verb, c.machines, c.tone]), [['building', ['Desktop'], 'blue'], ['testing', ['Laptop'], 'green'], ['failed', ['Mac'], 'red']]);
  assert.equal(groupSentence(group, T)[2].agoSec, 180);
  assert.equal(groupSentence(group, T + 60_000)[2].agoSec, 240, 'the failure ages with the clock');
});

test('groupSentence: two machines in one clause, old failures left out, five clauses become three and "+2 more"', () => {
  const two = snap([machine('desktop', 'Desktop', [job('a', 'running', { kind: 'build', ...inApp('main') })]), machine('laptop', 'Laptop', [job('b', 'running', { kind: 'build', ...inApp('main') }), job('old', 'failed', { finishedAgoSec: 7200, ...inApp('main') })])]);
  const clauses = groupSentence(groupJobs(two)[0], T);
  assert.deepEqual(clauses.map((c) => [c.verb, c.machines]), [['building', ['Desktop', 'Laptop']]], 'failed 2 h ago is not mentioned');

  const many = snap([
    machine('desktop', 'Desktop', [
      job('1', 'running', { kind: 'build', ...inApp('main') }),
      job('2', 'running', { kind: 'test', ...inApp('main') }),
      job('3', 'running', { kind: 'analysis', ...inApp('main') }),
      job('4', 'running', { kind: 'sync', ...inApp('main') }),
      job('5', 'queued', { ...inApp('main') }),
    ]),
  ]);
  const five = groupSentence(groupJobs(many)[0], T);
  assert.deepEqual(five.map((c) => c.verb), ['building', 'testing', 'analysing', '+2 more']);
  assert.equal(five[3].more, 2);
  assert.equal(five[2].tone, 'violet');

  const other = groupSentence(groupJobs(snap([machine('desktop', 'Desktop', [job('4', 'running', { kind: 'sync', ...inApp('main') })])]))[0], T);
  assert.equal(other[0].verb, 'running sync');
  const offline = groupSentence(groupJobs(snap([machine('desktop', 'Desktop', [job('4', 'running', { kind: 'build', ...inApp('main') })], { status: 'offline' })]))[0], T);
  assert.deepEqual(offline, [], 'an offline machine builds nothing now');
});

test('diffSnapshots: the first snapshot gives nothing', () => {
  assert.deepEqual(diffSnapshots(null, snap([machine('desktop', 'Desktop', [job('a', 'running')])])), []);
});

test('diffSnapshots: started, then done once with its duration, never again', () => {
  const s0 = snap([machine('desktop', 'Desktop')]);
  const s1 = at(snap([machine('desktop', 'Desktop', [job('a', 'running', { label: 'cargo test', elapsedSec: 5, ...inApp('wt-x') })])]), 2000);
  const started = diffSnapshots(s0, s1);
  assert.equal(started.length, 1);
  assert.deepEqual([started[0].type, started[0].machineId, started[0].machineName, started[0].jobKey, started[0].label, started[0].group, started[0].seeded], ['started', 'desktop', 'Desktop', 'desktop/a', 'cargo test', 'App / wt-x', false]);
  assert.equal(started[0].at, T + 2000);

  const s2 = at(snap([machine('desktop', 'Desktop', [job('a', 'done', { label: 'cargo test', finishedAgoSec: 1, durationSec: 252, ...inApp('wt-x') })])]), 4000);
  const done = diffSnapshots(s1, s2);
  assert.deepEqual(done.map((e) => [e.type, e.durationSec]), [['done', 252]]);
  assert.equal(done[0].at, T + 4000 - 1000);

  const s3 = at(s2, 2000);
  assert.deepEqual(diffSnapshots(s2, s3), [], 'not again on the next poll');
  assert.equal(new Set([...started, ...done].map((e) => e.id)).size, 2, 'ids differ');
});

test('diffSnapshots: failed, a new key that is already finished, queued to running, degraded', () => {
  const s0 = snap([machine('desktop', 'Desktop', [job('a', 'running', { elapsedSec: 90 }), job('q', 'queued'), job('g', 'running')])]);
  const s1 = at(snap([machine('desktop', 'Desktop', [job('a', 'failed', { finishedAgoSec: 0 }), job('q', 'running'), job('g', 'degraded'), job('n', 'done', { finishedAgoSec: 2 })])]), 2000);
  const e = diffSnapshots(s0, s1);
  assert.deepEqual(e.map((x) => [x.type, x.jobKey]), [['failed', 'desktop/a'], ['started', 'desktop/q'], ['degraded', 'desktop/g'], ['done', 'desktop/n']]);
  assert.equal(e[0].durationSec, 90, 'the last elapsed time when the collector gives no duration');
  const queued = diffSnapshots(snap([machine('desktop', 'Desktop')]), at(snap([machine('desktop', 'Desktop', [job('q', 'queued')])]), 2000));
  assert.deepEqual(queued.map((x) => x.type), ['queued']);
});

test('diffSnapshots: a key that vanishes from a live machine ended; from an offline or stale one, nothing', () => {
  const s0 = snap([machine('desktop', 'Desktop', [job('a', 'running', { elapsedSec: 60 })])]);
  const gone = diffSnapshots(s0, at(snap([machine('desktop', 'Desktop')]), 2000));
  assert.deepEqual(gone.map((e) => [e.type, e.jobKey, e.durationSec]), [['ended', 'desktop/a', 62]]);

  const offline = diffSnapshots(s0, at(snap([machine('desktop', 'Desktop', [], { status: 'offline' })]), 2000));
  assert.deepEqual(offline.map((e) => e.type), ['offline'], 'only the machine event, no job events');

  const stale = snap([machine('desktop', 'Desktop')]);
  stale.machines[0].updatedAt = T; // the machine has not produced new data
  assert.deepEqual(diffSnapshots(s0, { ...stale, generatedAt: T + 2000 }), [], 'same updatedAt: jobs are not compared');
});

test('diffSnapshots: machines coming and going, offline and online, paused and resumed', () => {
  const s0 = snap([machine('desktop', 'Desktop'), machine('laptop', 'Laptop', [], { status: 'offline' }), machine('mac', 'Mac')]);
  const s1 = at(snap([machine('desktop', 'Desktop', [], { status: 'offline' }), machine('laptop', 'Laptop'), machine('new', 'New')]), 2000);
  const types = diffSnapshots(s0, s1).map((e) => [e.type, e.machineId]);
  assert.deepEqual(types, [['machine-removed', 'mac'], ['offline', 'desktop'], ['online', 'laptop'], ['machine-added', 'new']]);

  const a = snap([machine('desktop', 'Desktop')]);
  const paused = diffSnapshots(a, at(snap([machine('desktop', 'Desktop', [], { status: 'paused' })]), 2000));
  assert.deepEqual(paused.map((e) => e.type), ['paused'], 'paused is not "offline"');
  const resumed = diffSnapshots(at(snap([machine('desktop', 'Desktop', [], { status: 'paused' })]), 0), at(a, 2000));
  assert.deepEqual(resumed.map((e) => e.type), ['resumed']);
  const degraded = diffSnapshots(a, at(snap([machine('desktop', 'Desktop', [], { status: 'degraded' })]), 2000));
  assert.deepEqual(degraded, [], 'online to degraded is still live');
});

test('diffSnapshots: config generation and error', () => {
  const g4 = snap([], { config: { version: 2, generation: 4 } });
  const g5 = at(snap([], { config: { version: 2, generation: 5 } }), 2000);
  assert.deepEqual(diffSnapshots(g4, g5).map((e) => [e.type, e.detail]), [['config', 'applied']]);
  assert.deepEqual(diffSnapshots(g5, at(g5, 2000)), []);
  const bad = at(snap([], { config: { version: 2, generation: 5, error: { at: T, messages: ['x'] } } }), 4000);
  assert.deepEqual(diffSnapshots(g5, bad).map((e) => [e.type, e.detail]), [['config', 'error']]);
  assert.deepEqual(diffSnapshots(bad, at(bad, 2000)), [], 'the same error is not repeated');
  const fixed = at(snap([], { config: { version: 2, generation: 5 } }), 6000);
  assert.deepEqual(diffSnapshots(bad, fixed).map((e) => [e.type, e.detail]), [['config', 'cleared']]);
});

test('seedEvents: running jobs started when they began, finished ones when they finished, all seeded', () => {
  const s = snap([machine('desktop', 'Desktop', [job('a', 'running', { label: 'cargo test', elapsedSec: 60, ...inApp('wt-x') }), job('b', 'done', { finishedAgoSec: 600, durationSec: 30 }), job('c', 'failed', { finishedAgoSec: 120 }), job('q', 'queued')])]);
  const events = seedEvents(s);
  assert.deepEqual(events.map((e) => [e.type, e.jobKey, e.at, e.seeded]), [['done', 'desktop/b', T - 600_000, true], ['failed', 'desktop/c', T - 120_000, true], ['started', 'desktop/a', T - 60_000, true]]);
  assert.equal(events[2].group, 'App / wt-x');
  assert.equal(events[0].durationSec, 30);
  assert.equal(new Set(events.map((e) => e.id)).size, 3);
});

test('mood: bad, warn, ok', () => {
  const calm = snap([machine('desktop', 'Desktop', [job('a', 'running'), job('old', 'failed', { finishedAgoSec: 3600 })])]);
  assert.equal(mood(calm, [], T), 'ok');
  const failed = snap([machine('desktop', 'Desktop', [job('f', 'failed', { finishedAgoSec: 100 })])]);
  assert.equal(mood(failed, [], T), 'bad');
  assert.equal(mood(failed, [], T + 900_000), 'ok', 'a failure older than 15 minutes no longer colors the page');
  const offline = snap([machine('desktop', 'Desktop', [], { status: 'offline' })]);
  assert.equal(mood(offline, [], T), 'ok', 'offline since before the page opened');
  assert.equal(mood(offline, [{ type: 'offline', machineId: 'desktop' }], T), 'bad', 'went offline this session');
  assert.equal(mood(calm, [{ type: 'offline', machineId: 'desktop' }], T), 'ok', 'and came back');
  assert.equal(mood(snap([machine('desktop', 'Desktop', [], { status: 'degraded' })]), [], T), 'warn');
  assert.equal(mood(snap([machine('desktop', 'Desktop', [job('a', 'degraded')])]), [], T), 'warn');
  assert.equal(mood(snap([], { config: { version: 2, generation: 2, error: { at: T, messages: ['x'] } } }), [], T), 'warn');
  assert.equal(mood(failed, [], T), 'bad', 'bad wins over warn');
});

test('matchesFilter: running and attention, for rows and for machines', () => {
  const online = { status: 'online', jobs: [job('a', 'done')] };
  const offline = { status: 'offline', jobs: [] };
  const degraded = { status: 'degraded', jobs: [] };
  assert.equal(matchesFilter('', { job: job('a', 'done') }), true);
  assert.equal(matchesFilter('all', { job: job('a', 'done') }), true);
  for (const [state, want] of [['running', true], ['degraded', true], ['queued', true], ['failed', false], ['done', false]]) assert.equal(matchesFilter('running', { job: job('a', state), machine: online }), want, state);
  assert.equal(matchesFilter('attention', { job: job('f', 'failed', { finishedAgoSec: 60 }), machine: online }), true);
  assert.equal(matchesFilter('attention', { job: job('f', 'failed', { finishedAgoSec: 3600 }), machine: online }), false, 'failed an hour ago');
  assert.equal(matchesFilter('attention', { job: job('f', 'failed', { finishedAgoSec: 3500 }), machine: online }, 200), false, 'it aged out between polls');
  assert.equal(matchesFilter('attention', { job: job('a', 'degraded'), machine: online }), true);
  assert.equal(matchesFilter('attention', { job: job('a', 'running'), machine: online }), false);
  assert.equal(matchesFilter('attention', { job: job('a', 'running'), machine: offline }), true, 'rows of an offline machine');
  assert.equal(matchesFilter('attention', { job: job('a', 'running'), machine: degraded }), true);
  assert.equal(matchesFilter('running', { machine: online }), false);
  assert.equal(matchesFilter('running', { machine: { status: 'online', jobs: [job('a', 'queued')] } }), true);
  assert.equal(matchesFilter('attention', { machine: offline }), true);
  assert.equal(matchesFilter('attention', { machine: online }), false);
  assert.equal(matchesFilter('attention', { machine: { status: 'online', jobs: [job('f', 'failed', { finishedAgoSec: 5 })] } }), true);
});

test('pickBeams: the first 12 eligible rows in order, none when the connection is not live', () => {
  const items = Array.from({ length: 13 }, (_, i) => ({ key: `m/${i}`, state: 'running', visible: true, live: true, fresh: true }));
  const picked = pickBeams(items);
  assert.equal(picked.size, 12);
  assert.equal(picked.has('m/11'), true);
  assert.equal(picked.has('m/12'), false);
  const mixed = [
    { key: 'a', state: 'done', visible: true, live: true, fresh: true },
    { key: 'b', state: 'running', visible: false, live: true, fresh: true },
    { key: 'c', state: 'running', visible: true, live: false, fresh: true },
    { key: 'd', state: 'running', visible: true, live: true, fresh: false },
    { key: 'e', state: 'running', visible: true, live: true, fresh: true },
  ];
  assert.deepEqual([...pickBeams(mixed)], ['e']);
  assert.equal(pickBeams(items, { connected: false }).size, 0);
});

test('fleetOf: one summary per machine, with running, failed and queue counts', () => {
  const s = snap([
    machine('desktop', 'Desktop', [job('a', 'running'), job('b', 'degraded'), job('f', 'failed', { finishedAgoSec: 60 }), job('o', 'failed', { finishedAgoSec: 1000 })], {
      health: { cpu: { pct: 62 }, mem: { used: 4, total: 10 }, power: { source: 'battery', percent: 54 } },
      queues: [{ title: 'Runs', items: [{ state: 'running' }, { state: 'waiting' }, { state: 'waiting' }, { state: 'unknown' }] }],
    }),
    machine('mac', 'Mac', [], { status: 'paused' }),
  ]);
  const [d, m] = fleetOf(s, T);
  assert.deepEqual([d.name, d.live, d.cpu, d.mem, d.running, d.failed, d.queue, d.power.percent], ['Desktop', true, 62, 40, 2, 1, 'queue 1 running · 2 waiting', 54]);
  assert.deepEqual([m.live, m.paused, m.cpu, m.mem, m.queue], [false, true, null, null, '']);
  assert.equal(fleetOf(s, T + 900_000)[0].failed, 0, 'a failure older than 15 minutes is not counted');
});

// Invented GPU data in the shape of the gpu collector: every field but `name` may be missing.
const GPUS = [
  { name: 'NVIDIA GeForce RTX 4070', vendor: 'nvidia', util: 47, memUsed: 6 * 1024 ** 3, memTotal: 12 * 1024 ** 3, temp: 62, powerW: 118, powerLimitW: 200, encUtil: 12, decUtil: 0 },
  { name: 'Intel UHD Graphics', vendor: 'intel', util: 5 },
];

test('gpusOf: cleaned GPUs with VRAM percent; a missing key, a bad entry or a missing total is handled', () => {
  const [a, b] = gpusOf({ gpus: GPUS });
  assert.deepEqual([a.name, a.vendor, a.util, a.memPct, a.temp, a.powerW, a.powerLimitW, a.encUtil, a.decUtil], ['NVIDIA GeForce RTX 4070', 'nvidia', 47, 50, 62, 118, 200, 12, 0]);
  assert.deepEqual([b.memUsed, b.memTotal, b.memPct, b.temp, b.powerW, b.encUtil], [null, null, null, null, null, null], 'absent fields are null');
  assert.deepEqual(gpusOf({}), []);
  assert.deepEqual(gpusOf(undefined), []);
  assert.deepEqual(gpusOf({ gpus: 'nope' }), []);
  const unnamed = gpusOf({ gpus: [null, {}, 7] });
  assert.equal(unnamed.length, 1, 'only objects count');
  assert.equal(unnamed[0].name, 'GPU 0', 'an unnamed GPU gets a name');
  const [m] = gpusOf({ gpus: [{ name: 'Apple M2', vendor: 'apple', util: 130, memUsed: 8 * 1024 ** 3, memTotal: 0 }] });
  assert.deepEqual([m.util, m.memTotal, m.memPct, m.memUsed], [100, null, null, 8 * 1024 ** 3], 'unified memory: used only, no total, no percent; load is clamped');
  assert.equal(gpusOf({ gpus: [{ name: 'x', vendor: 'matrox' }] })[0].vendor, 'other');
});

test('gpuSummary and fleetOf: the busiest GPU feeds the fleet tile, and a machine without GPU data has none', () => {
  assert.deepEqual(gpuSummary({ gpus: GPUS }), { name: 'NVIDIA GeForce RTX 4070', vendor: 'nvidia', util: 47, memPct: 50, temp: 62, count: 2 });
  assert.equal(gpuSummary({ gpus: [GPUS[1], { name: 'Big', util: 90 }] }).name, 'Big');
  assert.equal(gpuSummary({ gpus: [{ name: 'Idle', vendor: 'amd' }] }).util, null, 'a GPU that reports no load');
  assert.equal(gpuSummary({}), null);
  const s = snap([machine('desktop', 'Desktop', [], { health: { cpu: { pct: 10 }, gpus: GPUS } }), machine('mac', 'Mac', [], { health: { cpu: { pct: 10 } } })]);
  const [d, m] = fleetOf(s, T);
  assert.equal(d.gpu.util, 47);
  assert.equal(d.gpu.count, 2);
  assert.equal(m.gpu, null);
});

test('fleetOf: the reason line of a degraded machine comes from the error or the collectors that failed', () => {
  const s = snap([machine('a', 'A', [], { status: 'degraded', error: 'timed out after 8s' }), machine('b', 'B', [], { status: 'degraded', collectorErrors: { health: 'x', top: 'y' } }), machine('c', 'C')]);
  assert.deepEqual(fleetOf(s, T).map((f) => f.reason), ['timed out after 8s', 'no data: health, top', '']);
});

test('format: coarse ages, meter ratios, tones, units', () => {
  assert.deepEqual([agoShort(2), agoShort(30), agoShort(180), agoShort(7300), agoShort(200000), agoShort(-1)], ['just now', '30s ago', '3m ago', '2h ago', '2d ago', '']);
  assert.deepEqual([ratioOf(20), ratioOf(27.5), ratioOf(150), ratioOf(NaN), ratioOf(-4)], ['0.2', '0.275', '1', '0', '0']);
  assert.deepEqual([pctTone(10), pctTone(70), pctTone(90)], ['blue', 'orange', 'red']);
  assert.deepEqual([degrees(61.6), degrees(undefined), watts(118.4, 200), watts(80), watts(null)], ['62 °C', '', '118 / 200 W', '80 W', '']);
});

test('hashWith: sets page settings, keeps the rest, an empty value removes', () => {
  assert.equal(hashWith('#open=a%2F1&view=compact', { f: 'running' }), '#open=a%2F1&view=compact&f=running');
  assert.equal(hashWith('#open=a%2F1&view=compact', { view: '' }), '#open=a%2F1');
  assert.equal(hashWith('#view=machines&f=running', { view: 'projects' }), '#view=projects&f=running');
  assert.equal(hashWith('', { m: 'desktop' }), '#m=desktop');
  assert.equal(hashWith('#m=desktop', { m: '' }), '');
  assert.equal(hashWith('#view=projects', {}), '#view=projects');
  assert.equal(hashWith('#open=x', { open: 'y' }), '#open=x', 'open rows are not a page setting');
  assert.deepEqual(readHash('#open=x&view=machines&f=running&m=desk%20top'), { view: 'machines', f: 'running', m: 'desk top' });
  assert.deepEqual(readHash(''), { view: '', f: '', m: '' });
});
