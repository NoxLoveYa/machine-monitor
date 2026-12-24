// The engine's alerts: which were read, the open episodes and the mutes, kept in one small JSON file (the web page keeps its own in
// the browser). What is an alert, and when it is news, are the page's rules (public/notify-*.js).

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createAlertSession } from '../../public/notify-session.js';
import { createNotifyStore } from '../../public/notify-store.js';
import { renameWithRetry } from '../configfile.mjs';

const SAVE_EVERY_MS = 5000; // some open episodes move at every look: they need not be on disk that often
const MUTE_KINDS = new Set(['job', 'machine', 'project', 'alerts']);
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// The protocol's target of an alert.
export function targetOf(alert) {
  const [, kind, rest] = /^(\w+):(.*)$/s.exec(alert.target) ?? [];
  if (kind === 'job' || kind === 'run') return { kind: 'job', id: alert.target };
  if (kind === 'machine') return { kind: 'machine', id: rest };
  if (kind === 'project') return { kind: 'project', id: rest.split('/')[0] };
  if (kind === 'label') return { kind: 'project', id: `name:${rest}` };
  return { kind: 'alerts', id: alert.id };
}

// -> { doc, writable }. A file that is not ours is set aside as <file>.broken.
function load(file, log) {
  const empty = { v: 1, alerts: null, mutes: {} };
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { doc: empty, writable: true };
    log(`cannot read the alert state, it is kept in memory only: ${err.code}`);
    return { doc: empty, writable: false };
  }
  try {
    const doc = JSON.parse(text);
    if (doc?.v === 1 && isObject(doc.mutes) && (doc.alerts === null || doc.alerts?.v === 1)) return { doc, writable: true };
  } catch {
    /* set aside below */
  }
  try {
    renameSync(file, `${file}.broken`);
    log(`the alert state was not readable: set aside as ${file}.broken`);
    return { doc: empty, writable: true };
  } catch (err) {
    log(`the alert state is not readable and cannot be set aside, it is kept in memory only: ${err.code}`);
    return { doc: empty, writable: false };
  }
}

// file: null keeps the state in memory (the demo).
export function createAlertBook({ file = null, now = Date.now, log = () => {} } = {}) {
  const { doc, writable } = file ? load(file, log) : { doc: { v: 1, alerts: null, mutes: {} }, writable: false };
  let text = doc.alerts ? JSON.stringify(doc.alerts) : null;
  let dirty = false;
  let savedAt = -Infinity;

  function save() {
    dirty = false;
    savedAt = now();
    if (!writable) return;
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify({ v: 1, alerts: text && JSON.parse(text), mutes: doc.mutes }), { mode: 0o600 });
      renameWithRetry(tmp, file);
    } catch (err) {
      log(`cannot save the alert state: ${err.code || err.message}`);
    }
  }

  const store = createNotifyStore({
    now,
    storage: {
      getItem: () => text,
      setItem: (key, value) => {
        text = value;
        dirty = true;
      },
    },
  });
  const session = createAlertSession(store);
  let open = [];

  return {
    // -> { alerts, news }: the open alerts, and those a notice is for (new, back or worse, and not read).
    refresh(state, at) {
      const out = session.refresh(state, at);
      open = out.alerts;
      return out;
    },
    isRead: (alert) => store.isRead(alert),
    read(id) {
      const list = id === 'all' ? open : open.filter((a) => a.id === id);
      if (list.length) store.markRead(list);
      if (dirty) save();
    },
    // `until` (Unix seconds) in the past lifts the mute. -> false for a command that says neither what nor until when.
    mute(target, until) {
      if (!MUTE_KINDS.has(target?.kind) || !Number.isFinite(until)) return false;
      doc.mutes[`${target.kind}:${target.id ?? ''}`] = until;
      for (const [key, end] of Object.entries(doc.mutes)) if (!(end * 1000 > now())) delete doc.mutes[key];
      save();
      return true;
    },
    // The mutes in force, as `view` says them: what the mute command set, also in an earlier run.
    mutes() {
      return Object.entries(doc.mutes)
        .filter(([, until]) => until * 1000 > now())
        .map(([key, until]) => {
          const colon = key.indexOf(':');
          return { target: { kind: key.slice(0, colon), id: key.slice(colon + 1) }, until };
        });
    },
    // Is the notice of this alert muted? `jobs`: id -> the job as `view` has it, to know an alert's machine and project.
    muted(alert, jobs = new Map()) {
      const target = targetOf(alert);
      const keys = ['alerts:', `alerts:${alert.id}`, `${target.kind}:${target.id}`];
      for (const item of [alert.target, ...alert.items]) {
        if (item.startsWith('machine:')) keys.push(item);
        const job = jobs.get(item);
        if (job) keys.push(`job:${job.id}`, `machine:${job.machine}`, `project:${job.project}`);
      }
      return keys.some((key) => doc.mutes[key] * 1000 > now());
    },
    // Writes what changed: at once when `all`, else at most every few seconds.
    flush(all = false) {
      if (dirty && (all || now() - savedAt >= SAVE_EVERY_MS)) save();
    },
  };
}
