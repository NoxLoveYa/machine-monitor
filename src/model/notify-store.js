// The browser's alert state (docs/ux-redesign/alerts.md, "Where the read state lives"): which alerts were read, the History log and the
// episodes that are open, in one `localStorage` value. The server stays GET-only. Everything goes through this module (isRead, markRead,
// markAllRead, history, subscribe), so that a shared store on the server could replace it later without touching the views.
// Storage that is blocked, full, or holds something that is not ours never throws: the state is then reset or kept in memory only.
// Several tabs share the value. A write is never a replacement of what another tab wrote: it first takes what the storage holds now
// (`latest`) and merges its own state into that: the stored episode id and `firstAt` win, the History log is the union by id, a read mark
// is the union by id (a History record of one id: the later occurrence wins, see `mergeLog`). Both unions give the same text in either argument order (see `mergeRead`, `mergeLog`), or two tabs would write each
// other's merge back for ever. A tab that commits the same memory twice writes nothing.

import { LAST_SLACK_MS, sevRank } from './notify-model.js';

export const STORE_KEY = 'mm.alerts.v1';
export const LOG_MAX = 300; // History records kept
export const LOG_MAX_AGE_MS = 7 * 86_400_000; // and none older than this
export const READ_MAX = 500; // read marks kept (the oldest go first)
export const STORE_MAX_BYTES = 100 * 1024;
const READ_MAX_AGE_MS = 7 * 86_400_000;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const finite = (v) => Number.isFinite(v);
const ENDS = new Set(['fixed', 'resolved', 'expired']);

const fresh = () => ({ v: 1, read: {}, log: [], open: {}, watch: {} });

// One open episode, cleaned. The fields after `title` are what an alert needs to stay open from memory when the data has a gap.
function cleanOpen(o) {
  const out = { id: o.id, firstAt: o.firstAt, lastAt: o.lastAt, sev: sevRank(o.sev) >= 0 ? o.sev : 'info', kind: String(o.kind ?? ''), title: String(o.title ?? '') };
  if (typeof o.sub === 'string') out.sub = o.sub;
  if (typeof o.group === 'string') out.group = o.group;
  if (typeof o.groupTitle === 'string') out.groupTitle = o.groupTitle;
  if (typeof o.target === 'string') out.target = o.target;
  if (Array.isArray(o.items)) out.items = o.items.filter((x) => typeof x === 'string');
  if (finite(o.count)) out.count = o.count;
  if (Array.isArray(o.origins)) out.origins = o.origins.filter((x) => typeof x === 'string');
  if (finite(o.expiresAt)) out.expiresAt = o.expiresAt;
  if (finite(o.heldAt)) out.heldAt = o.heldAt;
  return out;
}

// What `JSON.parse` of the stored text may be, cleaned: null when it is not a v1 state at all.
function cleaned(raw) {
  if (!isObject(raw) || raw.v !== 1 || !isObject(raw.read) || !Array.isArray(raw.log) || !isObject(raw.open)) return null;
  const out = fresh();
  for (const [id, r] of Object.entries(raw.read)) if (isObject(r) && finite(r.at) && finite(r.lastAt) && sevRank(r.sev) >= 0) out.read[id] = { at: r.at, lastAt: r.lastAt, sev: r.sev };
  for (const r of raw.log) {
    if (!isObject(r) || typeof r.id !== 'string' || typeof r.key !== 'string' || !finite(r.endedAt) || !ENDS.has(r.end)) continue;
    out.log.push({ id: r.id, key: r.key, sev: sevRank(r.sev) >= 0 ? r.sev : 'info', kind: String(r.kind ?? ''), title: String(r.title ?? ''), firstAt: finite(r.firstAt) ? r.firstAt : r.endedAt, lastAt: finite(r.lastAt) ? r.lastAt : r.endedAt, endedAt: r.endedAt, end: r.end, ref: typeof r.ref === 'string' ? r.ref : null });
  }
  for (const [key, o] of Object.entries(raw.open)) if (isObject(o) && typeof o.id === 'string' && finite(o.firstAt) && finite(o.lastAt)) out.open[key] = cleanOpen(o);
  if (isObject(raw.watch)) for (const [key, at] of Object.entries(raw.watch)) if (finite(at)) out.watch[key] = at;
  return out;
}

// The History log within its limits: no record older than 7 days, at most 300, the newest kept. Pure.
export function pruneLog(log, now) {
  return [...log].filter((r) => now - r.endedAt <= LOG_MAX_AGE_MS).sort((a, b) => a.endedAt - b.endedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).slice(-LOG_MAX);
}

// A read mark and a History record with their keys in one fixed order, so that equal records have equal text.
const normRead = (r) => ({ at: r.at, lastAt: r.lastAt, sev: r.sev });
const normLog = (r) => ({ id: r.id, key: r.key, sev: r.sev, kind: r.kind, title: r.title, firstAt: r.firstAt, lastAt: r.lastAt, endedAt: r.endedAt, end: r.end, ref: r.ref });
const cmpText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// The union of two read maps by id. Where both hold the id the winner does not depend on the argument order (two tabs that merge each
// other's maps must end with the same text, or each write makes the other tab write again): the later `at`, then the milder `sev` (what
// `commit` lowers a mark to, keeping its `at`), then the later `lastAt`, then the smaller text. Pure.
export function mergeRead(a, b) {
  const out = {};
  for (const id of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort(cmpText)) {
    const x = a[id] && normRead(a[id]);
    const y = b[id] && normRead(b[id]);
    if (!x || !y) {
      out[id] = x ?? y;
      continue;
    }
    const d = x.at - y.at || sevRank(x.sev) - sevRank(y.sev) || x.lastAt - y.lastAt || cmpText(JSON.stringify(y), JSON.stringify(x));
    out[id] = d >= 0 ? x : y;
  }
  return out;
}

// The union of two History logs by id, in log order (oldest first). Where both hold the id the winner does not depend on the argument
// order: the later `lastAt` (an episode that reopened under its id and ended again is the later occurrence, and a tab that slept still
// holds the first end), then the earlier `endedAt` (the tab that saw the end first), then the smaller text. Pure.
export function mergeLog(a, b) {
  const byId = new Map();
  for (const r of [...a, ...b].map(normLog)) {
    const had = byId.get(r.id);
    const wins = !had || r.lastAt > had.lastAt || (r.lastAt === had.lastAt && (r.endedAt < had.endedAt || (r.endedAt === had.endedAt && cmpText(JSON.stringify(r), JSON.stringify(had)) < 0)));
    if (wins) byId.set(r.id, r);
  }
  return [...byId.values()].sort((x, y) => x.endedAt - y.endedAt || cmpText(x.id, y.id));
}

// A cheap signature of a memory: when it is the same as at the last commit (and nobody else wrote), there is nothing to merge or write.
const signature = (m) => `${JSON.stringify(m.open)}|${JSON.stringify(m.watch ?? {})}|${m.log.length}|${m.log.at(-1)?.id ?? ''}`;

// storage: a localStorage-like { getItem, setItem } (default: the page's; null: none, the state lives in memory). target: an object with
// addEventListener, for the `storage` event of another tab. now: () => ms.
export function createNotifyStore({ storage, target, now = Date.now } = {}) {
  let store = storage;
  if (store === undefined) {
    try {
      store = typeof localStorage !== 'undefined' ? localStorage : null; // reading the property itself throws where storage is blocked
    } catch {
      store = null;
    }
  }
  const listeners = new Set();
  let data = fresh();
  let saved = ''; // the text last written or read: nothing is written when nothing changed
  let known = ''; // the text the storage held when we last looked (a write that failed does not change it)
  let lastSig = ''; // the signature of the memory committed last
  let bad = false; // the stored text was not ours

  function read() {
    let text = null;
    try {
      text = store ? store.getItem(STORE_KEY) : null;
    } catch {
      text = null;
    }
    bad = false;
    known = typeof text === 'string' ? text : '';
    if (text === null || text === undefined) return fresh();
    let parsed = null;
    try {
      parsed = cleaned(JSON.parse(text));
    } catch {
      parsed = null;
    }
    bad = !parsed;
    saved = parsed ? text : '';
    return parsed ?? fresh(); // not ours: reset (the next write replaces it)
  }

  // What another tab wrote since we looked: merged into ours. The open episodes and the watch list are adopted as they are (the
  // writer of them is `commit`, which always starts from a fresh `memory()`). -> whether anything new was found
  function latest() {
    if (!store) return false;
    let text;
    try {
      text = store.getItem(STORE_KEY);
    } catch {
      return false;
    }
    if (typeof text !== 'string' || text === known) return false;
    known = text;
    let other = null;
    try {
      other = cleaned(JSON.parse(text));
    } catch {
      other = null;
    }
    if (!other) {
      saved = ''; // not ours: the next write replaces it
      return true;
    }
    saved = text;
    // a record whose episode is open in the stored value reopened there (the committing tab dropped it): it is no History any more, and
    // keeping it would have this tab write it back, and the other tab drop it again
    const ids = new Set(Object.values(other.open).map((o) => o.id));
    data = { v: 1, read: mergeRead(data.read, other.read), log: mergeLog(data.log, other.log).filter((r) => !ids.has(r.id)), open: other.open, watch: other.watch };
    return true;
  }

  // The same state always gives the same text, whatever order a tab merged it in: two tabs that hold the same state never see a
  // difference to write over each other.
  const byKey = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

  function snapshot() {
    const out = { v: 1, read: byKey(data.read), log: data.log, open: byKey(data.open) };
    if (Object.keys(data.watch).length) out.watch = byKey(data.watch);
    return out;
  }

  function write() {
    const t = now();
    data.log = pruneLog(data.log, t);
    for (const [id, r] of Object.entries(data.read)) if (t - r.at > READ_MAX_AGE_MS) delete data.read[id];
    const ids = Object.keys(data.read);
    // the oldest go first; the same `at` (Mark all read) goes by id, so that two tabs prune the same marks
    if (ids.length > READ_MAX) for (const id of ids.sort((a, b) => data.read[a].at - data.read[b].at || (a < b ? -1 : a > b ? 1 : 0)).slice(0, ids.length - READ_MAX)) delete data.read[id];
    let text = JSON.stringify(snapshot());
    while (text.length > STORE_MAX_BYTES && data.log.length) {
      data.log.shift(); // the oldest record goes first
      text = JSON.stringify(snapshot());
    }
    if (text === saved) return;
    saved = text;
    try {
      if (store) {
        store.setItem(STORE_KEY, text);
        known = text;
      }
    } catch {
      /* storage that is full or blocked: the state lasts until the page is closed */
    }
  }

  const notify = () => {
    for (const fn of [...listeners]) fn();
  };

  const markRead = (alerts) => {
    latest();
    for (const a of [].concat(alerts)) data.read[a.id] = { at: now(), lastAt: a.lastAt, sev: a.sev };
    write();
    notify();
  };

  data = read();
  if (bad) write(); // a value that was not ours is replaced at once
  if (target && typeof target.addEventListener === 'function') {
    // Another tab wrote (or the storage was cleared): merge what it holds into this tab's state, as `latest` does, never replace it (a read
    // mark of this tab that the other tab's commit has not seen yet would be lost in both). When the merge holds something the storage
    // does not, it is written back once; the other tab then finds nothing new and writes nothing.
    target.addEventListener('storage', (e) => {
      if (e && e.key !== undefined && e.key !== null && e.key !== STORE_KEY) return;
      let text = null;
      try {
        text = store ? store.getItem(STORE_KEY) : null;
      } catch {
        text = null;
      }
      if (typeof text !== 'string') {
        if (!store) return;
        saved = ''; // the value is gone: this tab's state goes back
        known = '';
      } else {
        if (!e || e.key === undefined || e.key === null) known = ''; // storage.clear(): look at the value again
        if (!latest()) return;
      }
      write();
      notify();
    });
  }

  return {
    // Is this alert read? Read stays read until it happens again (a later `lastAt`) or gets worse (a higher severity).
    isRead(alert) {
      const r = data.read[alert.id];
      return Boolean(r) && alert.lastAt <= r.lastAt + LAST_SLACK_MS && sevRank(alert.sev) >= sevRank(r.sev);
    },
    markRead,
    markAllRead: markRead,
    // The History records, newest first.
    history: () => [...data.log].sort((a, b) => b.endedAt - a.endedAt),
    // The episodes' memory for notify-model.trackAlerts: { open, log, watch }, as the storage holds it now (another tab's writes included).
    memory() {
      latest();
      return { open: { ...data.open }, log: [...data.log], watch: { ...data.watch } };
    },
    // Merges a memory into the stored state and writes it when that changed anything. Never replaces: the stored id and `firstAt` of an
    // episode stay, the stored History records stay, the read marks of other tabs stay.
    commit(memory) {
      const sig = signature(memory);
      if (!latest() && sig === lastSig) return;
      lastSig = sig;
      const open = {};
      for (const [key, o] of Object.entries(memory.open)) {
        const s = data.open[key];
        open[key] = cleanOpen(s ? { ...o, id: s.id, firstAt: s.firstAt } : o); // the key order the storage gives back, or the text would differ after a reload
      }
      const ids = new Set(Object.values(open).map((o) => o.id));
      data.open = open;
      data.log = mergeLog(memory.log, data.log).filter((r) => !ids.has(r.id)); // an episode that reopened is no longer History
      data.watch = { ...(memory.watch ?? {}) };
      // an alert that got milder: its read mark follows, so that a later rise makes it unread again
      for (const o of Object.values(open)) {
        const r = data.read[o.id];
        if (r && sevRank(o.sev) > sevRank(r.sev)) data.read[o.id] = { ...r, sev: o.sev };
      }
      const before = saved;
      write();
      if (saved !== before) notify();
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    reload() {
      data = read();
      notify();
    },
  };
}
