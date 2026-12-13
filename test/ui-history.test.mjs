import test from 'node:test';
import assert from 'node:assert/strict';
import { createHistory, gapOf, MAX_SAMPLES, WINDOW_MS } from '../public/history.js';
import { normalizeState } from '../public/model.js';

const GB = 1024 ** 3;
const machine = (id, at, extra = {}) => ({ id, name: id, os: 'linux', status: 'online', updatedAt: at, jobs: [], health: { cpu: { pct: 10 }, mem: { used: GB, total: 4 * GB }, gpus: [{ name: 'g', util: 40 }, { name: 'h', util: 70 }] }, ...extra });
const state = (...machines) => normalizeState({ generatedAt: 1, machines });
const values = (series) => series.map(([, v]) => v);
const times = (series) => series.map(([t]) => t);

test('history: one point of CPU, memory and the busiest GPU per new report, placed by the machine\'s own time', () => {
  const h = createHistory();
  h.record(state(machine('a', 1000)));
  assert.deepEqual(h.get('a'), { at: 1000, n: { cpu: 1, mem: 1, gpu: 1 }, cpu: [[1000, 10]], mem: [[1000, 25]], gpu: [[1000, 70]] });
  h.record(state(machine('a', 2000, { health: { cpu: { pct: 30 }, mem: { used: 2 * GB, total: 4 * GB } } })));
  const got = h.get('a');
  assert.deepEqual([got.cpu, got.mem, got.gpu], [[[1000, 10], [2000, 30]], [[1000, 25], [2000, 50]], [[1000, 70]]], 'a machine with no GPU report adds none');
  assert.deepEqual(got.n, { cpu: 2, mem: 2, gpu: 1 }, 'and its GPU chart keeps its revision: each series counts its own points');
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

test('history: the window is 5 minutes before the newest point and at most MAX_SAMPLES; the oldest leave first', () => {
  assert.equal(WINDOW_MS, 300_000);
  assert.equal(MAX_SAMPLES, 300);
  const h = createHistory();
  for (let i = 0; i <= 300; i++) h.record(state(machine('a', 1000 + i * 2000, { health: { cpu: { pct: i % 100 } } })));
  const { cpu } = h.get('a');
  assert.equal(cpu.length, 151, 'a point every 2 s for 600 s: the 300 s before the newest, both ends in');
  assert.equal(cpu[0][0], 301_000, 'the first hundred and fifty are older than the window');
  assert.equal(cpu.at(-1)[0], 601_000);
  const dense = createHistory();
  for (let i = 0; i < 700; i++) dense.record(state(machine('a', 1000 + i * 100, { health: { cpu: { pct: 5 } } })));
  assert.equal(dense.get('a').cpu.length, MAX_SAMPLES, 'ten points a second: the count caps it');
  assert.equal(dense.get('a').cpu.at(-1)[0], 1000 + 699 * 100);
});

test('history: an offline, paused or never-reporting machine takes no point; values are clamped to 0..100', () => {
  const h = createHistory();
  h.record(state(machine('off', 1, { status: 'offline' }), machine('pa', 1, { paused: true }), machine('new', 0), machine('hot', 5, { health: { cpu: { pct: 250 }, mem: { used: 9 * GB, total: 4 * GB } } })));
  assert.equal(h.get('off').cpu.length, 0);
  assert.equal(h.get('pa').cpu.length, 0);
  assert.equal(h.get('new').cpu.length, 0);
  assert.deepEqual([h.get('hot').cpu, h.get('hot').mem], [[[5, 100]], [[5, 100]]]);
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

test('history.seed: the server\'s points merge with the live ones: ordered by time, no duplicates, the live report that is also in the answer counts once', () => {
  const h = createHistory();
  const T = 1_000_000;
  h.record(state(machine('a', T)));
  h.record(state(machine('a', T + 5000, { health: { cpu: { pct: 20 }, mem: { used: GB, total: 4 * GB } } })));
  // what the server has: the 60 s before (every 5 s) up to the second live report, which is also in it
  const rows = Array.from({ length: 13 }, (_, i) => [T - 55_000 + i * 5000, i, 25, null]);
  h.seed({ generatedAt: T + 6000, machines: { a: rows } }, new Set(['a']));
  const cpu = h.get('a').cpu;
  assert.deepEqual(times(cpu), Array.from({ length: 13 }, (_, i) => T - 55_000 + i * 5000), 'sorted by time');
  assert.equal(new Set(times(cpu)).size, cpu.length, 'no duplicates');
  assert.equal(cpu.at(-1)[1], 20, 'the live value of the newest report stands: the point that was there is not replaced');
  assert.deepEqual(values(cpu).slice(0, 3), [0, 1, 2]);
  assert.deepEqual(h.get('a').gpu, [[T, 70]], 'a null in a row (no GPU report) adds no point; the live GPU point stays');
  // asked again (a reconnect): nothing new, nothing doubled, the revision does not move
  const before = h.get('a').n.cpu;
  h.seed({ machines: { a: rows } });
  assert.equal(h.get('a').cpu.length, 13);
  assert.equal(h.get('a').n.cpu, before, 'the same answer twice changes no revision: the chart is not redrawn');
  // the live state goes on after the seed
  h.record(state(machine('a', T + 10_000)));
  assert.deepEqual(times(h.get('a').cpu).slice(-2), [T + 5000, T + 10_000]);
});

test('history.seed: older points arrive after newer ones and are put before them; points past the window are dropped', () => {
  const h = createHistory();
  h.record(state(machine('a', 600_000)));
  h.seed({ machines: { a: [[100_000, 1, 1, 1], [299_000, 2, 2, 2], [301_000, 3, 3, 3], [599_000, 4, 4, 4]] } });
  assert.deepEqual(h.get('a').cpu, [[301_000, 3], [599_000, 4], [600_000, 10]], 'the 300 s before the newest point: 300000 and older are gone, order kept');
});

test('history.seed: a bad answer changes nothing and throws nothing: wrong shapes, bad times, bad values, unknown machines, too many rows', () => {
  const h = createHistory();
  h.record(state(machine('a', 1000)));
  const before = JSON.stringify(h.get('a'));
  for (const junk of [null, undefined, 5, 'x', [], {}, { machines: null }, { machines: [] }, { machines: { a: 'rows' } }, { machines: { a: [null, 'x', [], [NaN, 1, 1, 1], [-5, 1, 1, 1], [Infinity, 1, 1, 1]] } }]) {
    assert.doesNotThrow(() => h.seed(junk));
  }
  assert.equal(JSON.stringify(h.get('a')), before);
  h.seed({ machines: { a: [[900, 'x', 500, -20]] } });
  assert.deepEqual([h.get('a').cpu.length, h.get('a').mem, h.get('a').gpu], [1, [[900, 100], [1000, 25]], [[900, 0], [1000, 70]]], 'a value that is not a number is left out, others are clamped to 0..100');
  h.seed({ machines: { ghost: [[1, 1, 1, 1]] } }, new Set(['a']));
  assert.equal(h.get('ghost').cpu.length, 0, 'a machine the page does not know takes no rows when it is asked to know');
  const big = createHistory();
  big.seed({ machines: { a: Array.from({ length: 5000 }, (_, i) => [1000 + i, 1, 1, 1]) } });
  assert.equal(big.get('a').cpu.length, MAX_SAMPLES, 'a long answer is bounded');
});

test('history: a server clock that steps back by more than the window starts the line over; a point outside the window takes no revision', () => {
  const T = 10_000_000;
  const cpu = (t, v) => machine('a', t, { health: { cpu: { pct: v } } });
  const h = createHistory();
  h.record(state(cpu(T, 10)));
  h.record(state(cpu(T + 5000, 11)));
  const n = h.get('a').n.cpu;
  // ten minutes back: the line is the new time's, not frozen until the old future comes
  h.record(state(cpu(T - 600_000, 20)));
  h.record(state(cpu(T - 595_000, 21)));
  assert.deepEqual(h.get('a').cpu, [[T - 600_000, 20], [T - 595_000, 21]]);
  assert.ok(h.get('a').n.cpu > n, 'a new revision: the chart is drawn again');
  assert.deepEqual([h.get('a').n.mem > 0, h.get('a').gpu.length], [true, 0], 'every series starts over');
  // a step back inside the window is only an older point, put in its place
  h.record(state(cpu(T - 597_000, 22)));
  assert.deepEqual(times(h.get('a').cpu), [T - 600_000, T - 597_000, T - 595_000]);
  // a future point (a server clock that was ahead) in a seeded answer does not hide the live ones: the next report starts over
  const f = createHistory();
  f.seed({ machines: { a: [[T + 3_600_000, 10, null, null]] } });
  for (let i = 0; i < 5; i++) f.record(state(cpu(T + i * 5000, 20 + i)));
  assert.deepEqual(values(f.get('a').cpu), [20, 21, 22, 23, 24]);
  // put: outside the window of the newest point is refused and counts for nothing
  const g = createHistory();
  g.record(state(cpu(T, 10)));
  const before = JSON.stringify(g.get('a'));
  g.seed({ machines: { a: [[T - WINDOW_MS - 1, 5, 5, 5]] } });
  assert.equal(JSON.stringify(g.get('a')), before, 'a row older than the window: no point, no revision');
  g.seed({ machines: { a: [[T - WINDOW_MS, 5, null, null]] } });
  assert.equal(g.get('a').cpu.length, 2, 'exactly at the edge it is still inside');
});

test('gapOf: a silence of three intervals (at least 10 s) breaks the chart', () => {
  assert.equal(gapOf({ intervalMs: 5000 }), 15_000);
  assert.equal(gapOf({ intervalMs: 1000 }), 10_000);
  assert.equal(gapOf({}), 15_000, 'no interval: the default of 5 s');
  assert.equal(gapOf({ intervalMs: 60_000 }), 180_000);
});
