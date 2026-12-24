// The alert state: which alerts were read, the History log and the episodes that are open, as one JSON text in the storage
// the engine gives (engine/alerts.mjs keeps it in a file). It has one writer. Storage that is full, blocked, or holds
// something that is not ours never throws: the state is then reset or kept in memory only.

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

// A History record with its keys in one fixed order, so that equal records have equal text.
const normLog = (r) => ({ id: r.id, key: r.key, sev: r.sev, kind: r.kind, title: r.title, firstAt: r.firstAt, lastAt: r.lastAt, endedAt: r.endedAt, end: r.end, ref: r.ref });
const cmpText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// The union of two History logs by id, in log order (oldest first). Where both hold the id, the later `lastAt` wins (an
// episode that reopened under its id and ended again is the later occurrence), then the earlier `endedAt`.
function mergeLog(a, b) {
  const byId = new Map();
  for (const r of [...a, ...b].map(normLog)) {
    const had = byId.get(r.id);
    const wins = !had || r.lastAt > had.lastAt || (r.lastAt === had.lastAt && (r.endedAt < had.endedAt || (r.endedAt === had.endedAt && cmpText(JSON.stringify(r), JSON.stringify(had)) < 0)));
    if (wins) byId.set(r.id, r);
  }
  return [...byId.values()].sort((x, y) => x.endedAt - y.endedAt || cmpText(x.id, y.id));
}

// A cheap signature of a memory: when it is the same as at the last commit, there is nothing to merge or write.
const signature = (m) => `${JSON.stringify(m.open)}|${JSON.stringify(m.watch ?? {})}|${m.log.length}|${m.log.at(-1)?.id ?? ''}`;

// storage: { getItem, setItem } (null: none, the state lives in memory). now: () => ms.
export function createNotifyStore({ storage, now = Date.now } = {}) {
  let data = fresh();
  let saved = ''; // the text last written or read: nothing is written when nothing changed
  let lastSig = ''; // the signature of the memory committed last
  let bad = false; // the stored text was not ours

  function read() {
    let text = null;
    try {
      text = storage ? storage.getItem(STORE_KEY) : null;
    } catch {
      text = null;
    }
    bad = false;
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

  // The same state always gives the same text, so that nothing is written when nothing changed.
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
    // the oldest go first; the same `at` (mark all read) goes by id
    if (ids.length > READ_MAX) for (const id of ids.sort((a, b) => data.read[a].at - data.read[b].at || (a < b ? -1 : a > b ? 1 : 0)).slice(0, ids.length - READ_MAX)) delete data.read[id];
    let text = JSON.stringify(snapshot());
    while (text.length > STORE_MAX_BYTES && data.log.length) {
      data.log.shift(); // the oldest record goes first
      text = JSON.stringify(snapshot());
    }
    if (text === saved) return;
    saved = text;
    try {
      if (storage) storage.setItem(STORE_KEY, text);
    } catch {
      /* storage that is full or blocked: the state lasts as long as the process */
    }
  }

  const markRead = (alerts) => {
    for (const a of [].concat(alerts)) data.read[a.id] = { at: now(), lastAt: a.lastAt, sev: a.sev };
    write();
  };

  data = read();
  if (bad) write(); // a value that was not ours is replaced at once

  return {
    // Is this alert read? Read stays read until it happens again (a later `lastAt`) or gets worse (a higher severity).
    isRead(alert) {
      const r = data.read[alert.id];
      return Boolean(r) && alert.lastAt <= r.lastAt + LAST_SLACK_MS && sevRank(alert.sev) >= sevRank(r.sev);
    },
    markRead,
    // The History records, newest first.
    history: () => [...data.log].sort((a, b) => b.endedAt - a.endedAt),
    // The episodes' memory for notify-model.trackAlerts: { open, log, watch }.
    memory() {
      return { open: { ...data.open }, log: [...data.log], watch: { ...data.watch } };
    },
    // Merges a memory into the stored state and writes it when that changed anything. An open episode keeps its id and
    // `firstAt`, the History records stay.
    commit(memory) {
      const sig = signature(memory);
      if (sig === lastSig) return;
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
      write();
    },
  };
}
