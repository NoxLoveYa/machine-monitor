import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { LOG_MAX, LOG_MAX_AGE_MS, mergeLog, mergeRead, pruneLog, STORE_KEY, STORE_MAX_BYTES, createNotifyStore } from '../src/model/notify-store.js';

// The alert state of this browser (public/notify-store.js): read marks, the History log, the open episodes, in one localStorage value.

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;
const memoryStorage = (initial) => {
  const map = new Map(initial === undefined ? [] : [[STORE_KEY, initial]]);
  return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, String(v)), map };
};
const alertOf = (over = {}) => ({ id: 'fail:app/docs/x#1', key: 'fail:app/docs/x', sev: 'error', lastAt: NOW - 1000, ...over });
const record = (i, over = {}) => ({ id: `k${i}#1`, key: `k${i}`, sev: 'error', kind: 'job-failed', title: `job ${i} failed`, firstAt: NOW - i, lastAt: NOW - i, endedAt: NOW - i * 1000, end: 'fixed', ref: null, ...over });

test('14: invalid JSON, another version or another shape: the store starts empty, rewrites the value, and nothing reaches the console', () => {
  const errors = mock.method(console, 'error', () => {});
  const warns = mock.method(console, 'warn', () => {});
  try {
    for (const bad of ['not json', '{"v":1,', '', 'null', '[]', '"text"', '5', JSON.stringify({ v: 2, read: {}, log: [], open: {} }), JSON.stringify({ v: 1 }), JSON.stringify({ v: 1, read: [], log: {}, open: 0 })]) {
      const storage = memoryStorage(bad);
      const store = createNotifyStore({ storage, now: () => NOW });
      assert.deepEqual(store.history(), [], JSON.stringify(bad));
      assert.deepEqual(store.memory(), { open: {}, log: [], watch: {} });
      assert.equal(store.isRead(alertOf()), false);
      assert.deepEqual(JSON.parse(storage.map.get(STORE_KEY)), { v: 1, read: {}, log: [], open: {} }, `reset: ${JSON.stringify(bad)}`);
      store.markRead(alertOf());
      assert.equal(store.isRead(alertOf()), true, 'and it works');
    }
    // storage that throws (blocked, a quota) is no reason to throw
    const hostile = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('full'); } };
    const store = createNotifyStore({ storage: hostile, now: () => NOW });
    store.markRead(alertOf());
    assert.equal(store.isRead(alertOf()), true, 'kept in memory for the life of the page');
    store.commit({ open: {}, log: [record(1)] });
    assert.equal(store.history().length, 1);
    assert.doesNotThrow(() => createNotifyStore({ storage: null, now: () => NOW }).markRead(alertOf()));
    assert.equal(errors.mock.callCount() + warns.mock.callCount(), 0, 'no error and no warning in the console');
  } finally {
    errors.mock.restore();
    warns.mock.restore();
  }
});

test('14: wrong parts of a good value are dropped, the rest is kept', () => {
  const good = { v: 1, read: { a: { at: NOW, lastAt: NOW, sev: 'error' }, b: { at: 'x' }, c: 5 }, log: [record(1), { id: 5 }, null, record(2, { end: 'exploded' })], open: { k: { id: 'k#1', firstAt: 1, lastAt: 2, sev: 'warning', kind: 'x', title: 't' }, bad: { id: 5 } } };
  const store = createNotifyStore({ storage: memoryStorage(JSON.stringify(good)), now: () => NOW });
  assert.equal(store.isRead({ id: 'a', lastAt: NOW, sev: 'error' }), true);
  assert.equal(store.isRead({ id: 'b', lastAt: 0, sev: 'error' }), false);
  assert.deepEqual(store.history().map((r) => r.id), ['k1#1']);
  assert.deepEqual(Object.keys(store.memory().open), ['k']);
});

test('15: the History log never holds more than 300 records or one older than 7 days, and the value stays under 100 KB', () => {
  assert.deepEqual([LOG_MAX, LOG_MAX_AGE_MS, STORE_MAX_BYTES], [300, 7 * DAY, 100 * 1024]);
  const storage = memoryStorage();
  const store = createNotifyStore({ storage, now: () => NOW });
  const many = Array.from({ length: 450 }, (_, i) => record(i, { endedAt: NOW - i * 1000 }));
  store.commit({ open: {}, log: many });
  assert.equal(store.history().length, 300);
  assert.equal(JSON.parse(storage.map.get(STORE_KEY)).log.length, 300);
  assert.equal(store.history()[0].id, 'k0#1', 'the newest kept, newest first');
  assert.equal(store.history().at(-1).id, 'k299#1');
  // none older than 7 days (a commit adds to what the storage holds: a store of its own for this part)
  const week = createNotifyStore({ storage: memoryStorage(), now: () => NOW });
  week.commit({ open: {}, log: [record(1, { endedAt: NOW - 6 * DAY }), record(2, { endedAt: NOW - 7 * DAY - 1 }), record(3, { endedAt: NOW - 8 * DAY })] });
  assert.deepEqual(week.history().map((r) => r.id), ['k1#1']);
  assert.deepEqual(pruneLog([record(1, { endedAt: NOW - 7 * DAY }), record(2, { endedAt: NOW - 7 * DAY - 1 })], NOW).map((r) => r.id), ['k1#1'], 'exactly 7 days is kept');
  // a value that would be over 100 KB loses its oldest records first
  const fatStorage = memoryStorage();
  const fatStore = createNotifyStore({ storage: fatStorage, now: () => NOW });
  const fat = Array.from({ length: 300 }, (_, i) => record(i, { title: 'x'.repeat(2000), endedAt: NOW - i * 1000 }));
  fatStore.commit({ open: {}, log: fat });
  const text = fatStorage.map.get(STORE_KEY);
  assert.ok(text.length <= STORE_MAX_BYTES, `${text.length} bytes`);
  assert.equal(fatStore.history()[0].id, 'k0#1', 'the newest survives');
  assert.ok(fatStore.history().length < 300 && fatStore.history().length > 10);
  // read marks older than 7 days go too
  const oldStorage = memoryStorage(JSON.stringify({ v: 1, read: { old: { at: NOW - 8 * DAY, lastAt: 1, sev: 'info' }, fresh: { at: NOW - DAY, lastAt: 1, sev: 'info' } }, log: [], open: {} }));
  const old = createNotifyStore({ storage: oldStorage, now: () => NOW });
  old.markRead(alertOf());
  assert.deepEqual(Object.keys(JSON.parse(oldStorage.map.get(STORE_KEY)).read).sort(), ['fail:app/docs/x#1', 'fresh'], 'a read mark of 8 days ago is dropped when the store writes');
  assert.equal(old.isRead({ id: 'fresh', lastAt: 1, sev: 'info' }), true);
  assert.equal(old.isRead({ id: 'old', lastAt: 1, sev: 'info' }), false);
});

test('read stays read until it happens again or gets worse; a store writes only when something changed', () => {
  const storage = memoryStorage();
  let sets = 0;
  const counted = { getItem: (k) => storage.getItem(k), setItem: (k, v) => { sets++; storage.setItem(k, v); } };
  const store = createNotifyStore({ storage: counted, now: () => NOW });
  assert.equal(sets, 0, 'an empty storage is not written at load');
  const a = alertOf({ sev: 'warning', lastAt: NOW - 60_000 });
  store.markRead(a);
  assert.deepEqual([store.isRead(a), store.isRead({ ...a, lastAt: a.lastAt + 4000 }), store.isRead({ ...a, lastAt: a.lastAt + 6000 })], [true, true, false], 'a later occurrence (past the second or two of jitter) is unread again');
  assert.deepEqual([store.isRead({ ...a, sev: 'info' }), store.isRead({ ...a, sev: 'error' })], [true, false], 'a milder severity stays read, a worse one is unread');
  store.markAllRead([alertOf({ id: 'b#1' }), alertOf({ id: 'c#1' })]);
  assert.equal(store.isRead({ id: 'b#1', lastAt: NOW, sev: 'error' }), true);
  sets = 0;
  const memory = store.memory();
  store.commit(memory);
  store.commit(memory);
  assert.equal(sets, 0, 'the same memory twice: nothing written');
  store.commit({ open: { k: { id: 'k#1', firstAt: 1, lastAt: 2, sev: 'error', kind: 'job-failed', title: 't' } }, log: [] });
  assert.equal(sets, 1);
});

const episode = (over = {}) => ({ id: 'k#1', firstAt: 1, lastAt: 2, sev: 'error', kind: 'job-failed', title: 't', ...over });

test('C1: a commit adds to what the storage holds: another tab\'s read marks, History records, episode ids and first times stay', () => {
  const storage = memoryStorage();
  const A = createNotifyStore({ storage, now: () => NOW });
  const B = createNotifyStore({ storage, now: () => NOW });
  A.commit({ open: { k: episode({ firstAt: 5 }) }, log: [record(1)] });
  B.markRead(alertOf({ id: 'z#1' }));
  // B's own memory is older than A's write: it commits another id for the same key, and its own History record
  B.commit({ open: { k: episode({ id: 'k#9', firstAt: 9 }) }, log: [record(2)] });
  const C = createNotifyStore({ storage, now: () => NOW });
  assert.equal(C.memory().open.k.id, 'k#1', 'the stored episode id wins');
  assert.equal(C.memory().open.k.firstAt, 5);
  assert.deepEqual(C.history().map((r) => r.id).sort(), ['k1#1', 'k2#1'], 'both records');
  assert.equal(C.isRead({ id: 'z#1', lastAt: NOW, sev: 'error' }), true, 'and the read mark');
  // a record whose episode is open again is no longer History
  A.commit({ open: { x: episode({ id: 'k1#1', firstAt: 1 }) }, log: [] });
  assert.deepEqual(A.history().map((r) => r.id), ['k2#1']);
});

test('L2: a commit of the memory that was committed last, with nobody else having written, touches nothing: not the storage, not the listeners', () => {
  const storage = memoryStorage();
  let sets = 0;
  const counted = { getItem: (k) => storage.getItem(k), setItem: (k, v) => { sets++; storage.setItem(k, v); } };
  const store = createNotifyStore({ storage: counted, now: () => NOW });
  let calls = 0;
  store.subscribe(() => calls++);
  const memory = { open: { k: episode() }, log: [record(1)], watch: { 'journal:main': NOW } };
  store.commit(memory);
  assert.deepEqual([sets, calls], [1, 1]);
  store.commit(memory);
  store.commit({ ...memory, open: { ...memory.open } });
  assert.deepEqual([sets, calls], [1, 1], 'the same memory: nothing');
  store.commit({ ...memory, watch: {} });
  assert.deepEqual([sets, calls], [2, 2], 'the page forgot a flag: that is a change');
  // another tab wrote in between: the next commit looks again, even for the same memory
  const other = createNotifyStore({ storage, now: () => NOW });
  other.markRead(alertOf({ id: 'z#1' }));
  store.commit({ ...memory, watch: {} });
  assert.equal(store.isRead({ id: 'z#1', lastAt: NOW, sev: 'error' }), true, 'it took what the other tab wrote');
});

test('L3: an alert that got milder keeps its read mark, which follows it down: a later rise is unread again', () => {
  const store = createNotifyStore({ storage: memoryStorage(), now: () => NOW });
  const error = { id: 'k#1', lastAt: 2, sev: 'error' };
  store.commit({ open: { k: episode() }, log: [] });
  store.markRead(error);
  assert.equal(store.isRead(error), true);
  store.commit({ open: { k: episode({ sev: 'warning' }) }, log: [] }); // a wait of 70 min drops to 40 min
  assert.equal(store.isRead({ ...error, sev: 'warning' }), true, 'the milder one is read');
  assert.equal(store.isRead(error), false, 'and the read mark is now a warning one: error again is unread');
});

test('L3: the read marks are capped at 500, the oldest go first', () => {
  const storage = memoryStorage();
  let t = NOW - DAY;
  const store = createNotifyStore({ storage, now: () => t });
  for (let i = 0; i < 600; i++) {
    t += 1000;
    store.markRead(alertOf({ id: `a${i}#1` }));
  }
  const read = JSON.parse(storage.map.get(STORE_KEY)).read;
  assert.equal(Object.keys(read).length, 500);
  assert.equal(read['a0#1'], undefined);
  assert.equal(read['a99#1'], undefined);
  assert.ok(read['a100#1'] && read['a599#1']);
  assert.equal(store.isRead(alertOf({ id: 'a599#1' })), true);
  assert.equal(store.isRead(alertOf({ id: 'a0#1' })), false);
});

test('subscribe: a change calls the listeners; another tab\'s change (the storage event) is read and announced; an unrelated key is ignored', () => {
  const storage = memoryStorage();
  let handler;
  const target = { addEventListener: (type, fn) => type === 'storage' && (handler = fn) };
  const store = createNotifyStore({ storage, target, now: () => NOW });
  let calls = 0;
  const stop = store.subscribe(() => calls++);
  store.markRead(alertOf());
  assert.equal(calls, 1);
  // another tab wrote
  const other = createNotifyStore({ storage, now: () => NOW });
  other.markRead(alertOf({ id: 'z#1' }));
  assert.equal(store.isRead({ id: 'z#1', lastAt: NOW, sev: 'error' }), false, 'not yet: the event has not come');
  handler({ key: 'something-else' });
  assert.equal(calls, 1);
  handler({ key: STORE_KEY });
  assert.equal(calls, 2);
  assert.equal(store.isRead({ id: 'z#1', lastAt: NOW, sev: 'error' }), true, 'the two tabs are in step');
  handler({ key: null }); // storage.clear()
  assert.equal(calls, 3);
  stop();
  store.markRead(alertOf({ id: 'q#1' }));
  assert.equal(calls, 3, 'unsubscribed');
});

test('R1/R3: an open episode keeps its origins and when it began to be held; the same state is the same text whatever the order it was merged in', () => {
  const storage = memoryStorage();
  const open = { 'wait:builder:busy': { id: 'wait:builder:busy#1', firstAt: 1, lastAt: 1, sev: 'warning', kind: 'long-wait', title: 'w', origins: ['main', 'mini'], heldAt: NOW } };
  const A = createNotifyStore({ storage, now: () => NOW });
  A.commit({ open, log: [], watch: {} });
  assert.deepEqual(createNotifyStore({ storage, now: () => NOW }).memory().open['wait:builder:busy'], open['wait:builder:busy']);
  const one = memoryStorage();
  const two = memoryStorage();
  const marks = ['b', 'a', 'c'].map((id) => alertOf({ id }));
  const s1 = createNotifyStore({ storage: one, now: () => NOW });
  const s2 = createNotifyStore({ storage: two, now: () => NOW });
  s1.markRead(marks);
  s2.markRead([...marks].reverse());
  assert.equal(one.map.get(STORE_KEY), two.map.get(STORE_KEY));
});

// L1: a merge of two tabs' state gives the same text whichever side is `a`: the tabs merge each other's writes in any order.
const seeded = (seed) => () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 2 ** 32;
};
const pick = (rnd, list) => list[Math.floor(rnd() * list.length)];

test('L1: mergeRead gives the same text in either order (table: same `at`, milder sev, later lastAt)', () => {
  const m = (at, sev, lastAt) => ({ at, sev, lastAt });
  const cases = [
    [m(5, 'error', 1), m(5, 'warning', 1)], // commit lowered one tab's mark and kept its `at`
    [m(5, 'warning', 1), m(5, 'info', 1)],
    [m(5, 'error', 1), m(5, 'error', 2)],
    [m(5, 'error', 2), m(6, 'critical', 1)],
    [m(5, 'error', 1), m(5, 'error', 1)],
  ];
  for (const [x, y] of cases) {
    const ab = JSON.stringify(mergeRead({ k: x }, { k: y }));
    assert.equal(JSON.stringify(mergeRead({ k: y }, { k: x })), ab, JSON.stringify([x, y]));
  }
  assert.deepEqual(mergeRead({ k: m(5, 'error', 1) }, { k: m(5, 'warning', 1) }).k.sev, 'warning', 'the milder wins on one `at`');
  assert.deepEqual(mergeRead({ k: m(5, 'error', 1) }, { k: m(6, 'error', 1) }).k.at, 6, 'the later `at` still wins');
});

test('L1: mergeRead is commutative, associative and idempotent on random maps', () => {
  const rnd = seeded(7);
  const mapOf = () => {
    const out = {};
    for (let i = 0; i < 6; i++) if (rnd() < 0.7) out[`id${i}`] = { at: pick(rnd, [1, 2, 3]), sev: pick(rnd, ['critical', 'error', 'warning', 'info']), lastAt: pick(rnd, [1, 2, 3]) };
    return out;
  };
  const text = (x) => JSON.stringify(x);
  for (let n = 0; n < 300; n++) {
    const a = mapOf(), b = mapOf(), c = mapOf();
    assert.equal(text(mergeRead(a, b)), text(mergeRead(b, a)));
    assert.equal(text(mergeRead(mergeRead(a, b), c)), text(mergeRead(a, mergeRead(b, c))));
    assert.equal(text(mergeRead(a, a)), text(mergeRead(mergeRead(a, a), a)));
  }
});

test('L1: mergeLog and pruneLog give the same text in either order, records of one id included', () => {
  const rnd = seeded(11);
  const logOf = () => Array.from({ length: 6 }, (_, i) => record(i % 4, { lastAt: NOW - pick(rnd, [1, 2, 3]) * 500, endedAt: NOW - pick(rnd, [1, 2, 3]) * 1000, end: pick(rnd, ['fixed', 'resolved', 'expired']), title: pick(rnd, ['a', 'b']) })).filter(() => rnd() < 0.8);
  for (let n = 0; n < 300; n++) {
    const a = logOf(), b = logOf();
    const ab = JSON.stringify(mergeLog(a, b));
    assert.equal(JSON.stringify(mergeLog(b, a)), ab);
    assert.equal(JSON.stringify(pruneLog(mergeLog(a, b), NOW)), JSON.stringify(pruneLog(mergeLog([...b].reverse(), [...a].reverse()), NOW)));
    assert.equal(new Set(JSON.parse(ab).map((r) => r.id)).size, JSON.parse(ab).length, 'one record per id');
  }
  // the same record with its keys in another order is the same text
  const r = record(1);
  assert.equal(JSON.stringify(mergeLog([r], [])), JSON.stringify(mergeLog([Object.fromEntries(Object.entries(r).reverse())], [])));
});
