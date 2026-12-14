import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeState } from '../public/model.js';
import { createAlertSession } from '../public/notify-session.js';
import { createNotifyStore, STORE_KEY } from '../public/notify-store.js';

// Several tabs of one browser share one localStorage value (docs/ux-redesign/alerts.md, "Where the read state lives"). The tabs here are
// wired as app.js wires them: every draw goes through createAlertSession, a draw that answers another tab's `storage` event writes
// nothing, and the event reaches the other tabs as a later task, as a browser delivers it.

const MIN = 60_000;
const NOW = 1_800_000_000_000;
const machine = (id, over = {}) => ({ id, name: id, os: 'linux', status: 'online', updatedAt: NOW, intervalMs: 3000, health: {}, jobs: [], ...over });
// a running job the job policy flags: an alert that the data does not date (its first time is the page's clock at first sight)
const flagged = () => [machine('b', { jobs: [{ id: 'j', kind: 'build', label: 'cargo build', state: 'running', elapsedSec: 5, policy: { state: 'warn' } }] })];
const stateOf = (machines) => normalizeState({ generatedAt: NOW, config: { version: 2 }, projects: [], machines });
const later = () => new Promise((resolve) => setImmediate(resolve));
const settle = async () => {
  for (let i = 0; i < 6; i++) await later();
};

function browser() {
  const map = new Map();
  const tabs = [];
  const log = { writes: 0 };
  const spawn = (clock) => {
    const tab = { listeners: [], draws: 0, drawn: [], fire: (e) => tab.listeners.forEach((fn) => fn(e)), addEventListener: (type, fn) => type === 'storage' && tab.listeners.push(fn) };
    const storage = {
      getItem: (k) => map.get(k) ?? null,
      setItem: (k, v) => {
        map.set(k, String(v));
        log.writes++;
        for (const other of tabs) if (other !== tab) setImmediate(() => other.fire({ key: k }));
      },
    };
    tabs.push(tab);
    const store = createNotifyStore({ storage, target: tab, now: clock });
    const session = createAlertSession(store);
    let state = stateOf([machine('b')]);
    let follow = false;
    let rendering = false;
    tab.store = store;
    tab.show = (next) => {
      state = next;
    };
    tab.draw = () => {
      rendering = true;
      try {
        tab.draws++;
        const out = session.refresh(state, clock(), { follow });
        follow = false;
        tab.alerts = out.alerts;
        tab.news = out.news;
      } finally {
        rendering = false;
      }
    };
    store.subscribe(() => {
      if (rendering) return;
      follow = true;
      tab.draw();
    });
    return tab;
  };
  return { spawn, map, log };
}

test('C1: two tabs that draw the same data settle at once: at most 2 writes, the same episode ids, no storm of draws', async () => {
  const { spawn, log, map } = browser();
  let tick = 0;
  const A = spawn(() => NOW + tick);
  const B = spawn(() => NOW + tick + 7); // B draws 7 ms later than A: the page's clock dates what the data does not
  const open = stateOf(flagged());
  A.show(open);
  B.show(open);
  A.draw();
  B.draw();
  await settle();
  assert.ok(log.writes <= 2, `writes: ${log.writes}`);
  assert.equal(A.alerts.length, 1);
  assert.equal(A.alerts[0].id, B.alerts[0].id, 'the same id in both tabs');
  assert.ok(A.draws + B.draws <= 6, `draws: ${A.draws} + ${B.draws}`);
  const writes = log.writes;
  tick += 3000; // the next polls: nothing changed
  A.draw();
  B.draw();
  await settle();
  assert.equal(log.writes, writes, 'a poll that finds nothing new writes nothing');
  assert.deepEqual(Object.keys(JSON.parse(map.get(STORE_KEY)).open), ['policy:b'], 'one open episode in the shared value');
});

test('C1: a record of something that ended is written once and has one id in both tabs, whichever tab saw it end first', async () => {
  const { spawn, log } = browser();
  let tick = 0;
  const A = spawn(() => NOW + tick);
  const B = spawn(() => NOW + tick + 7);
  const down = stateOf([machine('b', { status: 'offline', updatedAt: NOW - 5 * MIN, error: 'ssh: timed out' })]);
  A.show(down);
  B.show(down);
  A.draw();
  B.draw();
  await settle();
  const idA = A.alerts[0].id;
  assert.equal(idA, B.alerts[0].id);
  const before = log.writes;
  // the machine answers again: both tabs draw it, B 7 ms after A (so the two clocks give two different `endedAt`)
  const back = stateOf([machine('b', { updatedAt: NOW + 5000 })]);
  tick = 5000;
  A.show(back);
  B.show(back);
  A.draw();
  B.draw();
  await settle();
  assert.ok(log.writes - before <= 2, `writes for the end: ${log.writes - before}`);
  assert.deepEqual(A.store.history().map((r) => [r.id, r.end]), [[idA, 'resolved']], 'one record');
  assert.deepEqual(B.store.history().map((r) => [r.id, r.end, r.endedAt]), A.store.history().map((r) => [r.id, r.end, r.endedAt]), 'the same record in both tabs, the stored one');
  assert.deepEqual(A.alerts, []);
  assert.deepEqual(B.alerts, []);
});

test('C1: a read mark of one tab survives the other tab\'s next write, and shows in the other tab without a toast or a write of its own', async () => {
  const { spawn, log } = browser();
  const A = spawn(() => NOW);
  const B = spawn(() => NOW + 7);
  const open = stateOf(flagged());
  A.show(open);
  B.show(open);
  A.draw();
  B.draw();
  await settle();
  A.store.markRead(A.alerts);
  await settle();
  assert.equal(B.store.isRead(B.alerts[0]), true, 'the storage event brought the mark');
  assert.deepEqual(B.news, [], 'the draw that followed the event is no news');
  const writes = log.writes;
  B.draw(); // B's own next poll commits the same memory: the read mark of A stays
  await settle();
  assert.equal(A.store.isRead(A.alerts[0]), true);
  assert.equal(B.store.isRead(B.alerts[0]), true);
  assert.equal(log.writes, writes, 'nothing new: nothing written');
});

test('C1: a storage event of another key is ignored, and a cleared storage resets the tab without a loop', async () => {
  const { spawn, map, log } = browser();
  const A = spawn(() => NOW);
  const B = spawn(() => NOW);
  A.show(stateOf(flagged()));
  B.show(stateOf(flagged()));
  A.draw();
  B.draw();
  await settle();
  const draws = A.draws;
  A.fire({ key: 'something-else' });
  await settle();
  assert.equal(A.draws, draws, 'not ours: no draw');
  map.delete(STORE_KEY);
  A.fire({ key: null }); // storage.clear()
  await settle();
  assert.ok(A.draws <= draws + 3, `draws after a clear: ${A.draws - draws}`);
  assert.ok(log.writes < 12, `writes: ${log.writes}`);
});
