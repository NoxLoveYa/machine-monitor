import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeState } from '../src/model/model.js';
import { createAlertSession } from '../src/model/notify-session.js';
import { createNotifyStore, STORE_KEY } from '../src/model/notify-store.js';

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

// `stale`: every tab reads its own view of the storage, which another tab's write reaches only with its event (as a browser's per-page
// cache does): a tab can write on top of a value that another tab has already replaced.
function browser({ stale = false } = {}) {
  const map = new Map();
  const tabs = [];
  const log = { writes: 0 };
  const spawn = (clock) => {
    const view = stale ? new Map(map) : map;
    const tab = { view, listeners: [], draws: 0, drawn: [], fire: (e) => tab.listeners.forEach((fn) => fn(e)), addEventListener: (type, fn) => type === 'storage' && tab.listeners.push(fn) };
    const storage = {
      getItem: (k) => view.get(k) ?? null,
      setItem: (k, v) => {
        view.set(k, String(v));
        map.set(k, String(v));
        log.writes++;
        for (const other of tabs) {
          if (other === tab) continue;
          setImmediate(() => {
            if (other.frozen) {
              other.pending = true; // a background tab gets no event until it wakes
              return;
            }
            if (stale) other.view.set(k, String(v));
            other.fire({ key: k });
          });
        }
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
  const stop = () => tabs.forEach((t) => (t.listeners.length = 0)); // a tab that never settles must not keep the process alive
  const freeze = (t) => {
    t.frozen = true;
  };
  const thaw = (t) => { // the page wakes: one event, and it reads the value as it is now
    t.frozen = false;
    if (!t.pending) return;
    t.pending = false;
    setImmediate(() => {
      for (const [k, v] of map) t.view.set(k, v);
      t.fire({ key: STORE_KEY });
    });
  };
  return { spawn, map, log, stop, freeze, thaw };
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

// R3: with a cache that another tab's write reaches late, a tab can commit on top of a value that does not hold the other tab's read mark.
const settleLong = async () => {
  for (let i = 0; i < 12; i++) await later();
};
const downMachine = (id) => machine(id, { status: 'offline', updatedAt: NOW - 5 * MIN, error: 'ssh: timed out' });
// alerts that the data dates (a machine that stopped answering at a known time), so that every tab derives the same episode id
const failing = (extra = []) => stateOf([downMachine('b'), ...extra]);

test('R3: a read mark made while the other tab commits a change in the same moment survives, in the storage and in both tabs', async () => {
  const { spawn, map } = browser({ stale: true });
  const A = spawn(() => NOW);
  const B = spawn(() => NOW + 7);
  A.show(failing());
  B.show(failing());
  A.draw();
  B.draw();
  await settleLong();
  const alert = A.alerts.find((a) => a.key === 'machine:b');
  assert.ok(alert, 'A has the alert');
  // A reads it; before A's write reaches B, B draws a poll with something new (a machine that went down) and commits
  A.store.markRead(A.alerts);
  B.show(failing([downMachine('c')])); // something new: a second machine went down
  B.draw();
  await settleLong();
  assert.ok(JSON.parse(map.get(STORE_KEY)).read[alert.id], 'the read mark is in the stored value');
  assert.equal(A.store.isRead(A.alerts.find((a) => a.id === alert.id)), true, 'A still has it');
  assert.equal(B.store.isRead(B.alerts.find((a) => a.id === alert.id)), true, 'and so does B');
});

test('R3: three tabs, 520 read marks of one `at`, and a flapping machine: the tabs converge on one value with writes bounded by the draws', async () => {
  const { spawn, log, map } = browser({ stale: true });
  const tabs = [spawn(() => NOW), spawn(() => NOW), spawn(() => NOW + 11)]; // the two that mark read share a clock: one `at` for all 520
  const up = stateOf([machine('m')]);
  const down = stateOf([downMachine('m')]);
  for (const t of tabs) {
    t.show(down);
    t.draw();
  }
  await settleLong();
  const marks = Array.from({ length: 520 }, (_, i) => ({ id: `x${i}`, lastAt: NOW, sev: 'warning' }));
  tabs[0].store.markRead(marks.slice(0, 260));
  tabs[1].store.markRead(marks.slice(260));
  await settleLong();
  const before = log.writes;
  let draws = 0;
  for (let i = 0; i < 20; i++) {
    for (const [n, t] of tabs.entries()) {
      t.show((i + n) % 2 ? up : down);
      t.draw();
      draws++;
    }
    await settleLong();
  }
  assert.ok(log.writes - before <= draws, `writes ${log.writes - before} for ${draws} draws`);
  const after = log.writes;
  await settleLong();
  assert.equal(log.writes, after, 'no writes without draws');
  const stored = JSON.parse(map.get(STORE_KEY)).read;
  assert.deepEqual(Object.keys(stored).sort(), marks.map((m) => m.id).sort().slice(20), 'of marks with one `at`, the first 20 by id are the pruned ones, whichever tab prunes');
});

// L1: two tabs that merge each other's state must give the same text in either order, or each write makes the other tab write again, with
// no draw at all. The ticks are capped: a loop would never end, and a test that waits for it would hang.
const TICKS = 50;
const ticks = async (n) => {
  for (let i = 0; i < n; i++) await later();
};
const waitEpisode = (sev) => ({ 'wait:builder/busy': { id: 'wait:builder/busy#1', firstAt: NOW - 30 * MIN, lastAt: NOW - 30 * MIN, sev, kind: 'long-wait', title: 't' } });

test('L1: a read mark that one tab makes milder (commit) and the other keeps, with the same `at`, ends in a few writes and one text in both tabs', async () => {
  const { spawn, log, map, stop } = browser({ stale: true });
  const A = spawn(() => NOW);
  const B = spawn(() => NOW + 5);
  A.store.commit({ open: waitEpisode('error'), log: [], watch: {} });
  await ticks(10);
  A.store.markRead({ id: 'wait:builder/busy#1', lastAt: NOW - 30 * MIN, sev: 'error' }); // read while it was an error
  await ticks(10);
  const before = log.writes;
  B.store.commit({ open: waitEpisode('warning'), log: [], watch: {} }); // the longest waiter started: the wait got milder, the mark follows
  await ticks(TICKS);
  const settled = log.writes;
  await ticks(TICKS);
  stop();
  assert.equal(log.writes, settled, `still writing after ${TICKS} ticks (${settled - before} writes in the first ${TICKS})`);
  assert.ok(settled - before <= 4, `writes: ${settled - before}`);
  assert.equal(A.view.get(STORE_KEY), map.get(STORE_KEY));
  assert.equal(B.view.get(STORE_KEY), map.get(STORE_KEY));
  assert.equal(JSON.parse(map.get(STORE_KEY)).read['wait:builder/busy#1'].sev, 'warning');
});

test('L1: two tabs that each hold another record for one id, and other read marks, converge on one text without a draw', async () => {
  const { spawn, log, map, stop } = browser({ stale: true });
  const A = spawn(() => NOW);
  const B = spawn(() => NOW + 5);
  const rec = (endedAt, end) => ({ id: 'k#1', key: 'k', sev: 'error', kind: 'job-failed', title: 'job failed', firstAt: NOW - MIN, lastAt: NOW - MIN, endedAt, end, ref: null });
  A.store.commit({ open: {}, log: [rec(NOW - 1000, 'fixed')], watch: {} });
  B.store.commit({ open: {}, log: [rec(NOW - 900, 'expired')], watch: {} }); // before A's write reaches B
  A.store.markRead({ id: 'x#1', lastAt: NOW, sev: 'error' });
  B.store.markRead({ id: 'x#1', lastAt: NOW, sev: 'warning' }); // the same `at` is not possible across clocks: B's `at` is later, still one winner
  await ticks(TICKS);
  const settled = log.writes;
  await ticks(TICKS);
  stop();
  assert.equal(log.writes, settled, `still writing after ${TICKS} ticks`);
  assert.equal(A.view.get(STORE_KEY), B.view.get(STORE_KEY));
  assert.equal(A.view.get(STORE_KEY), map.get(STORE_KEY));
  assert.deepEqual(A.store.history().map((r) => [r.id, r.end]), [['k#1', 'fixed']], 'the earlier end wins in both');
  assert.deepEqual(B.store.history(), A.store.history());
});

test('L1: an episode that reopened under its id and ended again keeps its later record when a tab that slept wakes with the first end', async () => {
  const { spawn, log, map, stop, freeze, thaw } = browser({ stale: true });
  const A = spawn(() => NOW);
  const B = spawn(() => NOW + 5);
  const ep = (sev, lastAt) => ({ 'm': { id: 'm#1', firstAt: NOW - 30 * MIN, lastAt, sev, kind: 'machine-down', title: 'down' } });
  const rec = (sev, lastAt, endedAt) => ({ id: 'm#1', key: 'm', sev, kind: 'machine-down', title: 'down', firstAt: NOW - 30 * MIN, lastAt, endedAt, end: 'resolved', ref: null });
  A.store.commit({ open: ep('error', NOW - 10 * MIN), log: [], watch: {} });
  await ticks(10);
  A.store.commit({ open: {}, log: [rec('warning', NOW - 10 * MIN, NOW + 1000)], watch: {} }); // the first end
  await ticks(10);
  assert.equal(B.store.history()[0]?.endedAt, NOW + 1000, 'B saw the first end');
  freeze(B);
  A.store.commit({ open: ep('critical', NOW + 60_000), log: [], watch: {} }); // it reopens within REOPEN_MS: the same id
  A.store.commit({ open: {}, log: [rec('critical', NOW + 60_000, NOW + 120_000)], watch: {} }); // and ends again
  await ticks(10);
  thaw(B);
  await ticks(TICKS);
  const settled = log.writes;
  await ticks(TICKS);
  stop();
  assert.equal(log.writes, settled, 'the tabs settle');
  const stored = JSON.parse(map.get(STORE_KEY)).log.filter((r) => r.id === 'm#1');
  assert.deepEqual(stored.map((r) => [r.endedAt, r.sev]), [[NOW + 120_000, 'critical']], 'the later end is stored, not the stale first one');
  assert.deepEqual(A.store.history().map((r) => r.endedAt), [NOW + 120_000]);
  assert.deepEqual(B.store.history().map((r) => r.endedAt), [NOW + 120_000]);
});
