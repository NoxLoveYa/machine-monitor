import test from 'node:test';
import assert from 'node:assert/strict';
import { loadCollectors } from '../src/collectors.mjs';
import { validateConfig } from '../src/config.mjs';
import { Poller } from '../src/poller.mjs';
import { createSamples, MAX_SAMPLES, sampleOf, WINDOW_MS } from '../src/history.mjs';
import { demoHistory, demoState } from '../src/demo.mjs';

const GB = 1024 ** 3;

test('sampleOf: CPU, memory and the busiest GPU in percent, null for what is not reported, bounded to 0..100', () => {
  assert.deepEqual(sampleOf({ cpu: { pct: 12.34 }, mem: { used: GB, total: 4 * GB }, gpus: [{ util: 30 }, { util: 80.06 }, {}] }), { cpu: 12.3, mem: 25, gpu: 80.1 });
  assert.deepEqual(sampleOf({}), { cpu: null, mem: null, gpu: null });
  assert.deepEqual(sampleOf(undefined), { cpu: null, mem: null, gpu: null });
  assert.deepEqual(sampleOf({ cpu: { pct: 250 }, mem: { used: 9, total: 3 }, gpus: [{ util: -5 }] }), { cpu: 100, mem: 100, gpu: 0 });
  assert.deepEqual(sampleOf({ cpu: { pct: NaN }, mem: { used: 5, total: 0 }, gpus: 'x' }), { cpu: null, mem: null, gpu: null });
  assert.deepEqual(sampleOf({ mem: { used: null, total: 8 } }), { cpu: null, mem: null, gpu: null }, 'a missing number is not zero');
});

test('createSamples: a ring per machine of the last 5 minutes, in time order, bounded in count, nothing for a report with no number', () => {
  assert.equal(WINDOW_MS, 300_000);
  const s = createSamples();
  s.record('a', 1000, { cpu: { pct: 10 } });
  s.record('a', 2000, { cpu: { pct: 20 }, mem: { used: 1, total: 4 } });
  s.record('a', 2000, { cpu: { pct: 99 } }); // the same report twice
  s.record('a', 3000, {}); // nothing to chart
  s.record('a', NaN, { cpu: { pct: 1 } });
  assert.deepEqual(s.export(3000).a, [[1000, 10, null, null], [2000, 20, 25, null]]);
  // the window is counted from the newest sample when pruning, and from `now` when serving
  s.record('a', 1000 + WINDOW_MS + 1, { cpu: { pct: 30 } });
  assert.deepEqual(s.export(1000 + WINDOW_MS + 1).a, [[2000, 20, 25, null], [301_001, 30, null, null]], 'a sample 300 s old is dropped by the next one');
  assert.deepEqual(s.export(2000 + WINDOW_MS + 5000).a, [[301_001, 30, null, null]], 'and a sample that was not pruned yet is not served once it is out of the window');
  const dense = createSamples();
  for (let i = 0; i < MAX_SAMPLES + 50; i++) dense.record('a', 1000 + i * 10, { cpu: { pct: i % 100 } });
  const rows = dense.export(1000 + (MAX_SAMPLES + 50) * 10).a;
  assert.equal(rows.length, MAX_SAMPLES, 'the count is bounded whatever the interval');
  assert.equal(rows.at(-1)[0], 1000 + (MAX_SAMPLES + 49) * 10, 'the oldest leave first');
});

test('createSamples: a clock that steps back drops the samples of the future that did not happen, so the chart does not freeze', () => {
  const H = { cpu: { pct: 50 }, mem: { used: 1, total: 2 } };
  const s = createSamples();
  const base = 10_000_000;
  for (let i = 0; i < 10; i++) s.record('a', base + i * 5000, H);
  // ten minutes back
  const back = base - 600_000;
  for (let i = 0; i < 10; i++) s.record('a', back + i * 5000, { cpu: { pct: i } });
  const rows = s.export(back + 45_000).a;
  assert.deepEqual(rows.map((r) => r[0]), Array.from({ length: 10 }, (_, i) => back + i * 5000), 'the new times, and none of the old future');
  assert.equal(rows.at(-1)[1], 9, 'the newest point is the one just taken');
  // a small step back (a second) drops only the samples after it
  s.record('a', back + 44_000, { cpu: { pct: 77 } });
  assert.deepEqual(s.export(back + 45_000).a.at(-2).slice(0, 2), [back + 40_000, 8]);
  assert.deepEqual(s.export(back + 45_000).a.at(-1).slice(0, 2), [back + 44_000, 77]);
  s.record('a', back + 44_000, { cpu: { pct: 1 } });
  assert.equal(s.export(back + 45_000).a.at(-1)[1], 77, 'the same time twice is still one sample');
});

test('createSamples.keep: a machine that is not in the list any more is forgotten', () => {
  const s = createSamples();
  s.record('a', 1000, { cpu: { pct: 1 } });
  s.record('b', 1000, { cpu: { pct: 2 } });
  s.keep(['b', 'c']);
  assert.deepEqual(Object.keys(s.export(1000)), ['b']);
});

const { registry } = await loadCollectors();
let load = 10;
const fake = { id: 'fake', title: 'Fake', os: ['windows'], script: () => 'echo fake', parse: () => ({ health: { cpu: { pct: load, cores: 4 }, mem: { used: GB, total: 4 * GB }, gpus: [{ name: 'g', util: 55 }] }, jobs: [] }) };
const reg = new Map([...registry, ['fake', { mod: fake }]]);
const machines = (ids) => validateConfig({ version: 2, defaults: { collectors: [{ id: 'fake' }] }, machines: ids.map((id) => ({ id, os: 'windows' })) }, reg, { hostOs: 'windows' }).machines;
const answer = (script) => {
  const nonce = /@@mm:(\w+):begin/.exec(script)[1];
  let out = '';
  for (const [, id] of script.matchAll(/@@mm:\w+:begin:([\w.-]+)@@/g)) out += `@@mm:${nonce}:begin:${id}@@\nx\n@@mm:${nonce}:end:${id}@@\n`;
  return { ok: true, stdout: out };
};

test('Poller: every good poll adds a sample of the machine\'s own report time; /api/history reads them', async () => {
  let clock = 1_000_000;
  const poller = new Poller(machines(['a']), reg, { runner: async (m, script) => answer(script), now: () => clock });
  const [a] = poller.machines;
  await poller.pollOnce(a);
  clock += 5000;
  load = 40;
  a.collectors[0].lastRun = 0; // due again
  await poller.pollOnce(a);
  const h = poller.history();
  assert.equal(h.generatedAt, clock);
  assert.equal(h.windowS, 300);
  assert.deepEqual(Object.keys(h.machines), ['a']);
  assert.deepEqual(h.machines.a, [[1_000_000, 10, 25, 55], [1_005_000, 40, 25, 55]]);
  assert.equal(a.updatedAt, 1_005_000, 'the sample time is the machine\'s updatedAt, as /api/state serves it');
  // 5 minutes later the old ones are out of what is served
  clock += WINDOW_MS + 1;
  assert.deepEqual(poller.history().machines.a, [], 'out of the window: nothing');
});

test('Poller: a poll where the collector that has the health did not run adds no sample (the old health is not a new measurement)', async () => {
  const other = { id: 'other', title: 'Other', os: ['windows'], script: () => 'echo other', parse: () => ({ jobs: [] }) };
  const both = new Map([...reg, ['other', { mod: other }]]);
  const cfg = validateConfig({ version: 2, defaults: { collectors: [{ id: 'fake', intervalMs: 60_000 }, { id: 'other' }] }, machines: [{ id: 'a', os: 'windows' }] }, both, { hostOs: 'windows' }).machines;
  let clock = 3_000_000;
  const poller = new Poller(cfg, both, { runner: async (m, script) => answer(script), now: () => clock });
  const [a] = poller.machines;
  await poller.pollOnce(a);
  clock += 5000; // the health collector asks every 60 s: only the other one is due
  await poller.pollOnce(a);
  assert.equal(a.updatedAt, 3_005_000, 'the poll itself is a fresh report');
  assert.deepEqual(poller.history().machines.a.map((r) => r[0]), [3_000_000], 'but the health in it is the old one: no point');
  clock += 55_000; // due again
  await poller.pollOnce(a);
  assert.deepEqual(poller.history().machines.a.map((r) => r[0]), [3_000_000, 3_060_000]);
});

test('Poller: a failed poll adds no sample', async () => {
  let clock = 5_000_000;
  let ok = true;
  const poller = new Poller(machines(['a']), reg, { runner: async (m, script) => (ok ? answer(script) : { ok: false, stdout: '', error: 'ssh: timed out' }), now: () => clock });
  const [a] = poller.machines;
  await poller.pollOnce(a);
  ok = false;
  clock += 5000;
  a.collectors[0].lastRun = 0;
  await poller.pollOnce(a);
  assert.equal(a.status, 'offline');
  assert.equal(poller.history().machines.a.length, 1, 'the failed poll left no point');
});

test('Poller.apply: the samples of a removed machine are pruned, those of a changed or kept machine stay', async () => {
  const poller = new Poller(machines(['a', 'b']), reg, { runner: async (m, script) => answer(script), now: () => 7_000_000 });
  await Promise.all(poller.machines.map((m) => poller.pollOnce(m)));
  assert.deepEqual(Object.keys(poller.history().machines).sort(), ['a', 'b']);
  poller.apply(machines(['b']));
  assert.deepEqual(Object.keys(poller.history().machines), ['b'], 'a left the config: its history is gone');
  const changed = machines(['b']);
  changed[0].intervalMs = 9000;
  poller.apply(changed);
  assert.equal(poller.history().machines.b.length, 1, 'a changed machine keeps its past (same id)');
  poller.apply(machines(['a', 'b']));
  assert.deepEqual(poller.history().machines.a ?? [], [], 'a machine that comes back starts empty');
});

test('Poller: a machine removed while its poll is running leaves no sample behind', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const poller = new Poller(machines(['a']), reg, { runner: async (m, script) => { await gate; return answer(script); }, now: () => 9_000_000 });
  const [a] = poller.machines;
  const running = poller.pollOnce(a);
  poller.apply(machines([]));
  release();
  await running;
  assert.deepEqual(poller.history().machines, {});
});

test('demoHistory: the last 5 minutes of each demo machine, one row per report, the newest at the machine\'s updatedAt', () => {
  const start = 1_000_000_000;
  const now = start + 600_000;
  const h = demoHistory(start, now);
  const state = demoState(start, now);
  assert.equal(h.generatedAt, now);
  assert.deepEqual(Object.keys(h.machines), state.machines.map((m) => m.id));
  for (const m of state.machines) {
    const rows = h.machines[m.id];
    assert.equal(rows.at(-1)[0], m.updatedAt);
    assert.ok(rows.length >= 59 && rows.length <= 61, `a report every ${m.intervalMs} ms for 5 minutes: ${rows.length}`);
    assert.ok(rows.every((r, i) => i === 0 || r[0] - rows[i - 1][0] === m.intervalMs), 'evenly spaced');
    assert.ok(rows.every((r) => r[0] > now - WINDOW_MS && r[1] >= 0 && r[1] <= 100));
  }
  assert.ok(h.machines['build-box'].every((r) => r[3] === null), 'a machine with no GPU has no GPU series');
});
