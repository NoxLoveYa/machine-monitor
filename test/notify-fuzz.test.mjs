import test from 'node:test';
import assert from 'node:assert/strict';
import { createNotifyStore, LOG_MAX, READ_MAX, STORE_KEY, STORE_MAX_BYTES } from '../src/model/notify-store.js';

// Fuzz of the cross-tab write loop (docs/ux-redesign/alerts.md, "Where the read state lives"): 2-3 tabs share one value, every tab reads its
// own stale view of it (another tab's write reaches it only with its event), one clock for all, and a background tab gets its event only when
// it wakes. Random steps: read marks, commits (episodes opened, ended, reopened, milder, harsher, bursts of large History records), the
// clock, freeze and thaw. After every step the tabs must stop writing within a small bound and hold the same stored text.
// The bound counts WRITES per step, not events: each write reaches every other tab, so a slow but finite cascade of 3 tabs passes an event
// cap. A step over the bound drops the events still in flight, so a loop ends the test instead of hanging it. The tab listeners are
// detached before every assert.

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const DAY = 86_400_000;
const SEEDS = 200;
const STEPS = 60;
const WRITES_PER_STEP = 40; // a step that settles takes a handful of writes per tab

// mulberry32: a fixed seed gives the same run on every machine
const rng = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const SEV = ['critical', 'error', 'warning', 'info'];
const END = ['fixed', 'resolved', 'expired'];

function browser() {
  const shared = new Map();
  const tabs = [];
  const log = { writes: 0, step: 0, inflight: 0 };
  const deliver = (tab, key) => {
    log.inflight--;
    if (log.step > WRITES_PER_STEP) return; // over the bound: a loop, which the step reports
    tab.view.set(key, shared.get(key)); // the value as it is when the event arrives
    tab.fire({ key });
  };
  const spawn = (clock) => {
    const tab = { view: new Map(shared), listeners: [], frozen: false, pending: false, fire: (e) => tab.listeners.forEach((fn) => fn(e)), addEventListener: (type, fn) => type === 'storage' && tab.listeners.push(fn) };
    const storage = {
      getItem: (k) => tab.view.get(k) ?? null,
      setItem: (k, v) => {
        tab.view.set(k, String(v));
        shared.set(k, String(v));
        log.writes++;
        log.step++;
        for (const other of tabs) {
          if (other === tab) continue;
          if (other.frozen) {
            other.pending = true;
            continue;
          }
          log.inflight++;
          setImmediate(() => deliver(other, k));
        }
      },
    };
    tabs.push(tab);
    tab.store = createNotifyStore({ storage, target: tab, now: clock });
    return tab;
  };
  const thaw = (tab) => {
    tab.frozen = false;
    if (!tab.pending) return;
    tab.pending = false; // a page that wakes gets its events at once, and each reads the value as it is now
    log.inflight++;
    setImmediate(() => deliver(tab, STORE_KEY));
  };
  // Runs until no event is in flight. -> the writes the step took
  const settle = async () => {
    while (log.inflight > 0) await new Promise((resolve) => setImmediate(resolve));
    const writes = log.step;
    log.step = 0;
    return writes;
  };
  const stop = () => tabs.forEach((t) => (t.listeners.length = 0));
  return { spawn, thaw, settle, stop, shared, tabs, log };
}

const ended = (id, key, endedAt, over) => ({ id, key, sev: 'error', kind: 'machine-down', title: 'down', firstAt: NOW - 10 * MIN, lastAt: NOW - 10 * MIN, endedAt, end: 'resolved', ref: null, ...over });

// One run. -> null, or what went wrong
async function fuzz(seed, stats) {
  const r = rng(seed);
  const pick = (a) => a[Math.floor(r() * a.length)];
  let clock = NOW;
  const b = browser();
  const tabs = Array.from({ length: 2 + Math.floor(r() * 2) }, () => b.spawn(() => clock));
  const fat = 'x'.repeat(200 + Math.floor(r() * 600));
  const trail = [];
  const fail = (step, what) => {
    b.stop();
    return { seed, step, what, trail: trail.slice(-6) };
  };
  for (let step = 0; step < STEPS; step++) {
    const tab = pick(tabs);
    const op = r();
    let what;
    if (op < 0.25) {
      const n = r() < 0.2 ? 150 + Math.floor(r() * 300) : 1 + Math.floor(r() * 5);
      what = `markRead ${n}`;
      tab.store.markRead(Array.from({ length: n }, () => ({ id: `k${Math.floor(r() * 900)}#${Math.floor(r() * 2)}`, lastAt: NOW + Math.floor(r() * 3) * 1000, sev: pick(SEV) })));
    } else if (op < 0.75) {
      const m = tab.store.memory();
      const open = { ...m.open };
      for (const k of Object.keys(open)) {
        const x = r();
        if (x < 0.3) {
          const o = open[k]; // ends
          delete open[k];
          m.log.push(ended(o.id, k, r() < 0.5 ? clock : clock - Math.floor(r() * 9 * DAY), { sev: o.sev, lastAt: o.lastAt, title: fat, end: pick(END) }));
        } else if (x < 0.6) open[k] = { ...open[k], sev: pick(SEV) }; // milder or harsher
      }
      for (let i = Math.floor(r() * 4); i > 0; i--) {
        const k = `k${Math.floor(r() * 900)}`;
        const back = m.log.findIndex((x) => x.key === k);
        const id = back >= 0 && r() < 0.5 ? m.log[back].id : `${k}#${Math.floor(r() * 2)}`;
        if (back >= 0 && m.log[back].id === id) m.log.splice(back, 1); // reopened: no longer History
        open[k] = { id, firstAt: clock - MIN, lastAt: clock - Math.floor(r() * 3) * 1000, sev: pick(SEV), kind: 'long-wait', title: 't' };
      }
      // a burst of History (the size trim, LOG_MAX), among them ids that another tab may hold with another end
      for (let i = r() < 0.15 ? 120 + Math.floor(r() * 250) : Math.floor(r() * 3); i > 0; i--) {
        const k = `h${Math.floor(r() * 600)}`;
        m.log.push(ended(`${k}#1`, k, clock - Math.floor(r() * 3) * 3.5 * DAY - Math.floor(r() * 3), { title: r() < 0.5 ? fat : 'y', end: pick(END), sev: pick(SEV), lastAt: clock - Math.floor(r() * 3) * 1000 }));
      }
      const ids = new Set(Object.values(open).map((o) => o.id));
      what = `commit open=${Object.keys(open).length} log=${m.log.length}`;
      tab.store.commit({ open, log: m.log.filter((x) => !ids.has(x.id)), watch: r() < 0.2 ? { [`w${Math.floor(r() * 3)}`]: clock } : m.watch });
    } else if (op < 0.85) {
      const dt = pick([1, 1000, 3000, DAY, 3 * DAY, 7 * DAY]);
      clock += dt;
      what = `clock +${dt}`;
    } else if (tab.frozen) {
      b.thaw(tab);
      what = 'thaw';
    } else if (tabs.filter((x) => !x.frozen).length > 1) {
      tab.frozen = true;
      what = 'freeze';
    } else what = 'nothing';
    trail.push(`${tabs.indexOf(tab)} ${what}`);
    const writes = await b.settle();
    if (writes > WRITES_PER_STEP) return fail(step, `${writes}+ writes in one step`);
    const stored = b.shared.get(STORE_KEY);
    if (stored) {
      const p = JSON.parse(stored);
      stats.read = Math.max(stats.read, Object.keys(p.read).length);
      stats.log = Math.max(stats.log, p.log.length);
      stats.bytes = Math.max(stats.bytes, stored.length);
    }
  }
  for (const tab of tabs) b.thaw(tab);
  const writes = await b.settle();
  b.stop();
  if (writes > WRITES_PER_STEP) return fail('final thaw', `${writes}+ writes after the last thaw`);
  const stored = b.shared.get(STORE_KEY);
  const views = tabs.map((t) => t.view.get(STORE_KEY));
  if (stored !== undefined && views.some((v) => v !== stored)) return fail('end', 'the tabs hold different stored texts');
  return null;
}

test('fuzz: with stale views, frozen tabs and the prune limits, no step leaves the tabs writing, and the tabs end with one stored text', async () => {
  const stats = { read: 0, log: 0, bytes: 0 };
  const bad = [];
  for (let seed = 1; seed <= SEEDS && bad.length < 3; seed++) {
    const out = await fuzz(seed, stats);
    if (out) bad.push(out);
  }
  assert.deepEqual(bad, [], JSON.stringify(bad, null, 1));
  // the runs must reach the limits, or the fuzzer proves nothing about them
  assert.equal(stats.read, READ_MAX, `read marks reached ${stats.read}`);
  assert.equal(stats.log, LOG_MAX, `History records reached ${stats.log}`);
  assert.ok(stats.bytes > STORE_MAX_BYTES * 0.9, `the stored text reached ${stats.bytes} bytes`);
});
