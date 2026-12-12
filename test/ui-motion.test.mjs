import test from 'node:test';
import assert from 'node:assert/strict';
import { tween, ticking, easeOut } from '../public/motion.js';
import { mountBeams, freshMachines } from '../public/beams.js';

// requestAnimationFrame by hand: frames run when the test says so, with the timestamp the test gives.
function frames() {
  const queue = [];
  globalThis.requestAnimationFrame = (fn) => queue.push(fn);
  return {
    get pending() {
      return queue.length;
    },
    step(t) {
      const run = queue.splice(0);
      for (const fn of run) fn(t);
    },
  };
}
const el = () => ({ textContent: '', dataset: {} });
const pct = (n) => (Number.isFinite(n) ? `${n}%` : '—');

test('tween: the first value is written at once, a change counts to it in 400 ms and the loop then stops', () => {
  const f = frames();
  try {
    const e = el();
    tween(e, 10, pct);
    assert.equal(e.textContent, '10%');
    assert.equal(f.pending, 0, 'the first value needs no animation');
    tween(e, 50, pct);
    assert.equal(e.textContent, '10%', 'nothing moves until the first frame');
    assert.ok(ticking());
    f.step(1000);
    assert.equal(e.textContent, '10%', 'the first frame is the start');
    f.step(1200);
    const mid = Number.parseInt(e.textContent, 10);
    assert.ok(mid > 10 && mid < 50, `half way: ${mid}`);
    assert.equal(mid, Math.round(10 + 40 * easeOut(0.5)));
    f.step(1500);
    assert.equal(e.textContent, '50%');
    assert.equal(f.pending, 0, 'no frame is scheduled when nothing moves');
    assert.equal(ticking(), false);
    tween(e, 50, pct);
    assert.equal(f.pending, 0, 'asking for the number already shown costs nothing');
  } finally {
    delete globalThis.requestAnimationFrame;
  }
});

test('tween: a new target on the way restarts from the number shown; animate=false jumps and cancels', () => {
  const f = frames();
  try {
    const e = el();
    tween(e, 0, pct);
    tween(e, 100, pct);
    f.step(0);
    f.step(100);
    const shown = Number.parseInt(e.textContent, 10);
    tween(e, 20, pct);
    f.step(200);
    assert.equal(e.textContent, `${shown}%`, 'the new run starts where the old one was');
    tween(e, 70, pct, false);
    assert.equal(e.textContent, '70%');
    f.step(300);
    f.step(900);
    assert.equal(e.textContent, '70%', 'the cancelled run does not write again');
    assert.equal(f.pending, 0);
  } finally {
    delete globalThis.requestAnimationFrame;
  }
});

test('tween: a missing value is written as the dash and the next value jumps', () => {
  const f = frames();
  try {
    const e = el();
    tween(e, 40, pct);
    tween(e, NaN, pct);
    assert.equal(e.textContent, '—');
    tween(e, 30, pct);
    assert.equal(e.textContent, '30%');
    assert.equal(f.pending, 0);
  } finally {
    delete globalThis.requestAnimationFrame;
  }
});

const row = (key, state = 'running', dim = false) => ({ dataset: { openKey: key, state }, classList: { contains: (c) => c === 'dim' && dim }, isConnected: true });
const fresh = new Set(['m']);

test('beams: the first 12 running rows move, the others show a still line, finished rows nothing', () => {
  const beams = mountBeams(() => {});
  const rows = [...Array.from({ length: 15 }, (_, i) => row(`m/r${i}`)), row('m/done', 'done'), row('m/queued', 'queued')];
  beams.apply(rows, { fresh, connected: true });
  assert.deepEqual(rows.slice(0, 15).map((r) => r.dataset.beam), [...Array(12).fill('run'), ...Array(3).fill('still')]);
  assert.equal(rows[15].dataset.beam, undefined);
  assert.equal(rows[16].dataset.beam, undefined);
});

test('beams: none move without a live connection, on a machine that is not fresh, or on a dimmed row', () => {
  const beams = mountBeams(() => {});
  const rows = [row('m/a'), row('old/b'), row('m/c', 'running', true)];
  beams.apply(rows, { fresh, connected: false });
  assert.deepEqual(rows.map((r) => r.dataset.beam), ['still', 'still', undefined]);
  beams.apply(rows, { fresh, connected: true });
  assert.deepEqual(rows.map((r) => r.dataset.beam), ['run', 'still', undefined], 'only the fresh machine moves');
  rows[0].dataset.state = 'done';
  beams.apply(rows, { fresh, connected: true });
  assert.equal(rows[0].dataset.beam, undefined, 'a row that finished loses its beam');
});

test('freshMachines: live machines with recent data only', () => {
  const now = 1_000_000;
  const m = (id, status, age, extra = {}) => ({ id, status, updatedAt: now - age, ...extra });
  const state = { machines: [m('a', 'online', 1000), m('b', 'online', 60000), m('c', 'offline', 1000), m('d', 'degraded', 2000), m('e', 'online', 20000, { intervalMs: 30000 })] };
  assert.deepEqual([...freshMachines(state, now)].sort(), ['a', 'd', 'e']);
});
