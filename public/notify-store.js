// The browser's alert state (docs/ux-redesign/alerts.md, "Where the read state lives"): which alerts were read, the History log and the
// episodes that are open, in one `localStorage` value. The server stays GET-only. Everything goes through this module (isRead, markRead,
// markAllRead, history, subscribe), so that a shared store on the server could replace it later without touching the views.
// Storage that is blocked, full, or holds something that is not ours never throws: the state is then reset or kept in memory only.

import { LAST_SLACK_MS, sevRank } from './notify-model.js';

export const STORE_KEY = 'mm.alerts.v1';
export const LOG_MAX = 300; // History records kept
export const LOG_MAX_AGE_MS = 7 * 86_400_000; // and none older than this
export const STORE_MAX_BYTES = 100 * 1024;
const READ_MAX_AGE_MS = 7 * 86_400_000;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const finite = (v) => Number.isFinite(v);
const ENDS = new Set(['fixed', 'resolved', 'expired']);

const fresh = () => ({ v: 1, read: {}, log: [], open: {} });

// What `JSON.parse` of the stored text may be, cleaned: null when it is not a v1 state at all.
function cleaned(raw) {
  if (!isObject(raw) || raw.v !== 1 || !isObject(raw.read) || !Array.isArray(raw.log) || !isObject(raw.open)) return null;
  const out = fresh();
  for (const [id, r] of Object.entries(raw.read)) if (isObject(r) && finite(r.at) && finite(r.lastAt) && sevRank(r.sev) >= 0) out.read[id] = { at: r.at, lastAt: r.lastAt, sev: r.sev };
  for (const r of raw.log) {
    if (!isObject(r) || typeof r.id !== 'string' || typeof r.key !== 'string' || !finite(r.endedAt) || !ENDS.has(r.end)) continue;
    out.log.push({ id: r.id, key: r.key, sev: sevRank(r.sev) >= 0 ? r.sev : 'info', kind: String(r.kind ?? ''), title: String(r.title ?? ''), firstAt: finite(r.firstAt) ? r.firstAt : r.endedAt, lastAt: finite(r.lastAt) ? r.lastAt : r.endedAt, endedAt: r.endedAt, end: r.end, ref: typeof r.ref === 'string' ? r.ref : null });
  }
  for (const [key, o] of Object.entries(raw.open)) if (isObject(o) && typeof o.id === 'string' && finite(o.firstAt) && finite(o.lastAt)) out.open[key] = { id: o.id, firstAt: o.firstAt, lastAt: o.lastAt, sev: sevRank(o.sev) >= 0 ? o.sev : 'info', kind: String(o.kind ?? ''), title: String(o.title ?? '') };
  return out;
}

// The History log within its limits: no record older than 7 days, at most 300, the newest kept. Pure.
export function pruneLog(log, now) {
  return [...log].filter((r) => now - r.endedAt <= LOG_MAX_AGE_MS).sort((a, b) => a.endedAt - b.endedAt).slice(-LOG_MAX);
}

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
  let bad = false; // the stored text was not ours

  function read() {
    let text = null;
    try {
      text = store ? store.getItem(STORE_KEY) : null;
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

  function write() {
    const t = now();
    data.log = pruneLog(data.log, t);
    for (const [id, r] of Object.entries(data.read)) if (t - r.at > READ_MAX_AGE_MS) delete data.read[id];
    let text = JSON.stringify(data);
    while (text.length > STORE_MAX_BYTES && data.log.length) {
      data.log.shift(); // the oldest record goes first
      text = JSON.stringify(data);
    }
    if (text === saved) return;
    saved = text;
    try {
      if (store) store.setItem(STORE_KEY, text);
    } catch {
      /* storage that is full or blocked: the state lasts until the page is closed */
    }
  }

  const notify = () => {
    for (const fn of [...listeners]) fn();
  };

  const markRead = (alerts) => {
    for (const a of [].concat(alerts)) data.read[a.id] = { at: now(), lastAt: a.lastAt, sev: a.sev };
    write();
    notify();
  };

  data = read();
  if (bad) write(); // a value that was not ours is replaced at once
  if (target && typeof target.addEventListener === 'function') {
    target.addEventListener('storage', (e) => {
      if (e && e.key !== undefined && e.key !== null && e.key !== STORE_KEY) return;
      data = read();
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
    // The episodes' memory for notify-model.trackAlerts: { open, log }.
    memory: () => ({ open: { ...data.open }, log: [...data.log] }),
    commit(memory) {
      data.open = { ...memory.open };
      data.log = [...memory.log];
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
