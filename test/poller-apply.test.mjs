import test from 'node:test';
import assert from 'node:assert/strict';
import { loadCollectors } from '../src/collectors.mjs';
import { validateConfig } from '../src/config.mjs';
import { Poller } from '../src/poller.mjs';

const { registry } = await loadCollectors();
// A collector that answers with two jobs: one without and one with a projectId.
const fake = {
  id: 'fake',
  title: 'Fake',
  os: ['windows'],
  script: () => 'echo fake',
  parse: () => ({ jobs: [{ id: 'plain', label: 'plain' }, { id: 'own', label: 'own', projectId: 'other' }] }),
};
const reg = new Map([...registry, ['fake', { mod: fake }]]);

function machines(list, projects = [{ id: 'app', folder: 'app' }]) {
  return validateConfig({ version: 2, defaults: { collectors: [] }, projects, machines: list.map((m) => ({ os: 'windows', ...m })) }, reg, { hostOs: 'windows' }).machines;
}

// Answers every asked section with the text "x"; `gate` holds the answer until released.
function runner(calls = [], gate = null) {
  return async (machine, script) => {
    calls.push(machine.id);
    if (gate) await gate;
    const nonce = /@@mm:(\w+):begin/.exec(script)[1];
    let out = '';
    for (const [, id] of script.matchAll(/@@mm:\w+:begin:([\w.-]+)@@/g)) out += `@@mm:${nonce}:begin:${id}@@\nx\n@@mm:${nonce}:end:${id}@@\n`;
    return { ok: true, stdout: out };
  };
}

const flag = (path) => ({ id: 'flag-file', options: { path } });

test('apply: an unchanged machine keeps its object, its memory and its state', () => {
  const poller = new Poller(machines([{ id: 'a', collectors: [flag('C:\\one')] }]), reg);
  const [before] = poller.machines;
  before.memory.cpu = 1;
  before.collectors[0].memory.seen = 2;
  poller.apply(machines([{ id: 'a', collectors: [flag('C:\\one')] }]));
  assert.equal(poller.machines[0], before);
  assert.equal(before.stopped, false);
});

test('apply: a changed machine gets a new state; only entries with equal name, id and options keep their memory; the last view stays', () => {
  const list = (path) => machines([{ id: 'a', collectors: [flag('C:\\one'), { id: 'flag-file', name: 'second', options: { path } }] }]);
  const poller = new Poller(list('C:\\two'), reg);
  const [old] = poller.machines;
  old.memory.cpu = 1;
  old.view = { health: { cpu: { pct: 7 } }, jobs: [], queues: [], notes: [] };
  old.updatedAt = 123;
  old.collectors[0].memory.seen = 'first';
  old.collectors[1].memory.seen = 'second';
  poller.apply(list('C:\\three'));
  const [next] = poller.machines;
  assert.notEqual(next, old);
  assert.equal(old.stopped, true);
  assert.equal(next.stopped, false);
  assert.equal(next.memory, old.memory, 'machine-level memory (cpu samples) is carried over');
  assert.equal(next.collectors[0].memory.seen, 'first', 'unchanged entry keeps its memory');
  assert.deepEqual(next.collectors[1].memory, {}, 'an entry whose options changed starts fresh');
  assert.equal(poller.snapshot()[0].health.cpu.pct, 7, 'the last view is shown until the first poll');
  assert.equal(next.updatedAt, 123);
});

test('apply: a removed machine stops and leaves the snapshot at once; the poll still in flight is dropped', async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const poller = new Poller(machines([{ id: 'a', collectors: [{ id: 'fake' }] }, { id: 'b', collectors: [{ id: 'fake' }] }]), reg, { runner: runner([], gate) });
  const [a] = poller.machines;
  const polling = poller.pollOnce(a);
  poller.apply(machines([{ id: 'b', collectors: [{ id: 'fake' }] }]));
  assert.equal(a.stopped, true);
  assert.deepEqual(poller.snapshot().map((s) => s.id), ['b']);
  release();
  await polling;
  assert.equal(a.status, 'connecting', 'the late result was not written');
  assert.equal(a.view.jobs.length, 0);
});

test('apply: a changed machine\'s late result is dropped and its memory is not touched by the old poll', async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const list = (path) => machines([{ id: 'a', collectors: [{ id: 'fake' }, flag(path)] }]);
  const poller = new Poller(list('C:\\one'), reg, { runner: runner([], gate) });
  const [old] = poller.machines;
  old.memory.cpu = 1;
  const polling = poller.pollOnce(old);
  poller.apply(list('C:\\two'));
  const [next] = poller.machines;
  assert.notEqual(next, old);
  release();
  await polling;
  assert.equal(old.status, 'connecting', 'the old state was not written');
  assert.equal(old.collectors[0].result, null);
  assert.equal(next.status, 'connecting', 'the new state was not written either');
  assert.equal(next.collectors[0].result, null);
  assert.deepEqual(next.memory, { cpu: 1 }, 'the carried memory was not changed by the old poll');
  assert.equal(next.view.jobs.length, 0);
});

// A runner that never answers by itself: each call stays open until its signal aborts (or `answer` is called).
function hangingRunner() {
  const r = { calls: [], inFlight: 0, peak: 0, aborted: 0, signals: [] };
  r.runner = (machine, script, { signal } = {}) => {
    r.calls.push(machine.id);
    r.signals.push(signal);
    r.inFlight++;
    r.peak = Math.max(r.peak, r.inFlight);
    return new Promise((resolve) => {
      signal.addEventListener('abort', () => {
        r.aborted++;
        r.inFlight--;
        resolve({ ok: false, stdout: '', error: 'aborted' });
      }, { once: true });
    });
  };
  return r;
}

test('apply: a change aborts the old poll; with quick saves at most one call per machine is in flight', async () => {
  const hung = hangingRunner();
  const list = (interval) => machines([{ id: 'a', intervalMs: interval, collectors: [{ id: 'fake' }] }, { id: 'b', collectors: [{ id: 'fake' }] }]);
  const poller = new Poller(list(5000), reg, { runner: hung.runner, sleep: () => new Promise(() => {}) });
  poller.start();
  assert.deepEqual(hung.calls, ['a', 'b']);
  const first = hung.signals[0];
  for (const interval of [6000, 7000, 8000]) {
    poller.apply(list(interval));
    await new Promise((r) => setImmediate(r));
  }
  assert.equal(first.aborted, true, 'the first poll of a was aborted');
  assert.equal(hung.aborted, 3, 'one abort per change; b is untouched');
  assert.equal(hung.inFlight, 2, 'one call for a, one for b');
  assert.equal(hung.peak, 2, 'never two calls for the same machine');
  assert.equal(hung.signals[1].aborted, false, 'the unchanged b keeps its poll');
  poller.apply(machines([{ id: 'b', collectors: [{ id: 'fake' }] }]));
  assert.equal(hung.aborted, 4, 'a removed machine is aborted too');
  poller.stop();
  assert.equal(hung.inFlight, 0, 'stop() aborts every poll');
  assert.equal(hung.signals.every((s) => s.aborted), true);
});

test('apply: the new states are in place before an old one is aborted and before a new loop starts', async () => {
  const seen = [];
  let poller;
  const runnerSeesList = (machine, script, { signal }) => {
    seen.push(poller.machines.map((m) => m.cfg.id).join(','));
    return new Promise((resolve) => signal.addEventListener('abort', () => resolve({ ok: false, stdout: '', error: 'aborted' }), { once: true }));
  };
  poller = new Poller(machines([{ id: 'a', collectors: [{ id: 'fake' }] }]), reg, { runner: runnerSeesList, sleep: () => new Promise(() => {}) });
  poller.start();
  poller.apply(machines([{ id: 'x', collectors: [{ id: 'fake' }] }, { id: 'a', intervalMs: 9000, collectors: [{ id: 'fake' }] }, { id: 'y', collectors: [{ id: 'fake' }] }]));
  assert.deepEqual(seen, ['a', 'x,a,y', 'x,a,y', 'x,a,y'], 'every new loop sees the finished list');
  poller.stop();
});

test('apply: an added machine starts polling at once when the poller runs, not when it is paused or the poller never started', async () => {
  const calls = [];
  let seen;
  const first = new Promise((r) => (seen = r));
  const forever = () => new Promise(() => {});
  const run = runner(calls);
  const poller = new Poller(machines([{ id: 'a', collectors: [{ id: 'fake' }] }]), reg, {
    runner: async (m, s) => {
      const r = await run(m, s);
      if (m.id === 'new') seen();
      return r;
    },
    sleep: forever,
  });
  poller.apply(machines([{ id: 'a', collectors: [{ id: 'fake' }] }, { id: 'idle', paused: true, collectors: [{ id: 'fake' }] }, { id: 'new', collectors: [{ id: 'fake' }] }]));
  assert.deepEqual(calls, [], 'not started: nothing polls (a loop reaches its first runner call synchronously)');
  poller.start();
  await first;
  assert.deepEqual([...new Set(calls)].sort(), ['a', 'new'], 'the paused machine is not polled');
  poller.apply(machines([{ id: 'a', collectors: [{ id: 'fake' }] }, { id: 'idle', collectors: [{ id: 'fake' }] }]));
  assert.equal(poller.machines[1].status, 'connecting', 'a machine that is no longer paused is a new state');
  poller.stop();
});

test('apply: the snapshot follows the new order, with paused and the project ids', () => {
  const poller = new Poller(machines([{ id: 'a', collectors: [] }, { id: 'b', collectors: [] }, { id: 'c', paused: true, collectors: [] }]), reg);
  poller.apply(machines([{ id: 'c', paused: true, collectors: [] }, { id: 'a', collectors: [] }, { id: 'b', projects: { app: false }, collectors: [] }]));
  const snap = poller.snapshot();
  assert.deepEqual(snap.map((s) => s.id), ['c', 'a', 'b']);
  assert.deepEqual(snap.map((s) => s.paused), [true, false, false]);
  assert.deepEqual(snap.map((s) => s.projects), [['app'], ['app'], []]);
});

test('an entry with a project gives its jobs that projectId, without overwriting one a collector set', async () => {
  const poller = new Poller(machines([{ id: 'a', collectors: [{ id: 'fake', project: 'app' }] }]), reg, { runner: runner() });
  await poller.pollOnce(poller.machines[0]);
  const jobs = poller.snapshot()[0].jobs;
  assert.equal(jobs.find((j) => j.id === 'plain').projectId, 'app');
  assert.equal(jobs.find((j) => j.id === 'plain').worktree, undefined, 'no worktree is invented');
  assert.equal(jobs.find((j) => j.id === 'own').projectId, 'other');
  const bare = new Poller(machines([{ id: 'a', collectors: [{ id: 'fake' }] }]), reg, { runner: runner() });
  await bare.pollOnce(bare.machines[0]);
  assert.equal(bare.snapshot()[0].jobs.find((j) => j.id === 'plain').projectId, undefined);
});
