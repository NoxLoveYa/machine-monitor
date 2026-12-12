import test from 'node:test';
import assert from 'node:assert/strict';
import { createHistory, MAX_SAMPLES } from '../public/history.js';
import { normalizeState } from '../public/model.js';

const GB = 1024 ** 3;
const machine = (id, at, extra = {}) => ({ id, name: id, os: 'linux', status: 'online', updatedAt: at, jobs: [], health: { cpu: { pct: 10 }, mem: { used: GB, total: 4 * GB }, gpus: [{ name: 'g', util: 40 }, { name: 'h', util: 70 }] }, ...extra });
const state = (...machines) => normalizeState({ generatedAt: 1, machines });

test('history: one sample of CPU, memory and the busiest GPU per new report', () => {
  const h = createHistory();
  h.record(state(machine('a', 1000)));
  assert.deepEqual(h.get('a'), { at: 1000, n: { cpu: 1, mem: 1, gpu: 1 }, cpu: [10], mem: [25], gpu: [70] });
  h.record(state(machine('a', 2000, { health: { cpu: { pct: 30 }, mem: { used: 2 * GB, total: 4 * GB } } })));
  const got = h.get('a');
  assert.deepEqual([got.cpu, got.mem, got.gpu], [[10, 30], [25, 50], [70]], 'a machine with no GPU report adds none');
  assert.deepEqual(got.n, { cpu: 2, mem: 2, gpu: 1 }, 'and its GPU chart keeps its revision: each series counts its own samples');
});

test('history: the same report twice, or a render between polls, adds nothing and keeps the revision', () => {
  const h = createHistory();
  const s = state(machine('a', 1000));
  h.record(s);
  h.record(s);
  h.record(state(machine('a', 1000)));
  assert.equal(h.get('a').cpu.length, 1);
  assert.deepEqual(h.get('a').n, { cpu: 1, mem: 1, gpu: 1 });
});

test('history: at most MAX_SAMPLES, the oldest leave first', () => {
  const h = createHistory();
  for (let i = 1; i <= MAX_SAMPLES + 10; i++) h.record(state(machine('a', i, { health: { cpu: { pct: i % 100 } } })));
  const { cpu } = h.get('a');
  assert.equal(MAX_SAMPLES, 90);
  assert.equal(cpu.length, MAX_SAMPLES);
  assert.equal(cpu[0], 11, 'the first ten are gone');
  assert.equal(cpu.at(-1), (MAX_SAMPLES + 10) % 100);
});

test('history: an offline, paused or never-reporting machine takes no sample; values are clamped to 0..100', () => {
  const h = createHistory();
  h.record(state(machine('off', 1, { status: 'offline' }), machine('pa', 1, { paused: true }), machine('new', 0), machine('hot', 5, { health: { cpu: { pct: 250 }, mem: { used: 9 * GB, total: 4 * GB } } })));
  assert.equal(h.get('off').cpu.length, 0);
  assert.equal(h.get('pa').cpu.length, 0);
  assert.equal(h.get('new').cpu.length, 0);
  assert.deepEqual([h.get('hot').cpu, h.get('hot').mem], [[100], [100]]);
  h.record(state(machine('off', 2, { status: 'offline' })));
  assert.deepEqual(h.get('off').n, { cpu: 0, mem: 0, gpu: 0 }, 'offline stays out');
  h.record(state(machine('off', 3)));
  assert.equal(h.get('off').cpu.length, 1, 'back online: sampling resumes');
});

test('history: a machine that left the state is forgotten, an unknown one reads as empty', () => {
  const h = createHistory();
  h.record(state(machine('a', 1), machine('b', 1)));
  h.record(state(machine('b', 2)));
  assert.deepEqual(h.get('a'), { n: { cpu: 0, mem: 0, gpu: 0 }, cpu: [], mem: [], gpu: [] });
  assert.equal(h.get('b').cpu.length, 2);
  h.record(state(machine('a', 5), machine('b', 5)));
  assert.equal(h.get('a').cpu.length, 1, 'a machine that comes back starts a new history');
});

test('history: bad values (missing health, NaN, a total of 0) are skipped, never stored', () => {
  const h = createHistory();
  h.record(state(machine('a', 1, { health: undefined }), machine('b', 1, { health: { cpu: { pct: NaN }, mem: { used: 5, total: 0 }, gpus: [{ name: 'x' }] } })));
  for (const id of ['a', 'b']) assert.deepEqual([h.get(id).cpu, h.get(id).mem, h.get(id).gpu], [[], [], []]);
});
