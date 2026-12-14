// The machines snapshot of a scheduler (docs/job-journal.md, "Machines the scheduler switched off"): a file `machines.json` in the
// journal folder, schema `mq-machines/1`. It says which machines the scheduler no longer places jobs on (disabled by hand, in a
// maintenance window, or with a config it refused). Two steps:
//   cleanSnapshot(raw, nameToId)  the parsed file -> { at, machines: [entry] } (bounded), or null when it is no such file
//   queueStateOf(entry, nowMs)    what a machine's card says now, or null when the machine is simply enabled
// The collector does the first (job-journal), the poller the second, at the monitor's clock: a `disabledUntil` that has passed since
// the file was written reads as enabled, and a maintenance window is looked up in the monitor host's local time (the scheduler's
// `Time` is its own local time, and the monitor runs there).

import { ID, isObj } from './ids.mjs';

export const SNAPSHOT_SCHEMA = 'mq-machines/1';
export const MAX_SNAPSHOT_BYTES = 64 * 1024; // the collector reads no more than this (a machine entry is about 300 bytes)
export const QUEUE_STATES = ['disabled', 'maintenance', 'invalid'];

const MAX_MACHINES = 64;
const MAX_WINDOWS = 8;
const TEXT_MAX = 200;
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const text = (v, max = TEXT_MAX) => (typeof v === 'string' && v.trim() ? v.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max) : undefined);
const isTime = (v) => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);

function windowOf(w) {
  if (!isObj(w) || !DAYS.includes(w.day) || !isTime(w.time) || !Number.isInteger(w.minutes) || w.minutes < 1 || w.minutes > 720) return null;
  return { day: w.day, time: w.time, minutes: w.minutes, reason: text(w.reason) };
}

// One machine of the file, or null. `id` is the monitor's id of the machine (the collector's `machines` map applied).
function machineOf(m, nameToId) {
  if (!isObj(m) || typeof m.name !== 'string') return null;
  const id = nameToId(m.name);
  if (typeof id !== 'string' || !ID.test(id)) return null;
  let until = null;
  if (typeof m.disabledUntil === 'string' && m.disabledUntil) {
    until = Date.parse(m.disabledUntil);
    if (!Number.isFinite(until)) until = null;
  }
  return {
    id,
    name: m.name.slice(0, 40),
    enabled: m.enabled !== false,
    disabledUntil: until,
    reason: text(m.reason),
    maintenance: (Array.isArray(m.maintenance) ? m.maintenance : []).slice(0, MAX_WINDOWS).map(windowOf).filter(Boolean),
    invalid: text(m.invalid),
  };
}

// The parsed file -> { at, machines } or null (not an object, another schema, no machine list). A machine entry that is not valid is
// left out; the rest is kept. A name the map does not turn into a valid machine id is left out too.
export function cleanSnapshot(raw, nameToId = (n) => n) {
  if (!isObj(raw) || raw.schema !== SNAPSHOT_SCHEMA || !Array.isArray(raw.machines)) return null;
  const seen = new Set();
  const machines = [];
  for (const m of raw.machines.slice(0, MAX_MACHINES)) {
    const e = machineOf(m, nameToId);
    if (!e || seen.has(e.id)) continue;
    seen.add(e.id);
    machines.push(e);
  }
  return { at: Number.isFinite(raw.at) ? raw.at : null, machines };
}

// Bounds a collector's `queueMachines` result again (src/normalize.mjs), so a custom collector cannot break the page.
export function normalizeSnapshot(q) {
  if (!isObj(q) || !Array.isArray(q.machines)) return undefined;
  const seen = new Set();
  const machines = [];
  for (const m of q.machines.slice(0, MAX_MACHINES)) {
    if (!isObj(m) || typeof m.id !== 'string' || !ID.test(m.id) || seen.has(m.id)) continue;
    seen.add(m.id);
    machines.push({
      id: m.id,
      name: text(m.name, 40) ?? m.id,
      enabled: m.enabled !== false,
      disabledUntil: Number.isFinite(m.disabledUntil) ? m.disabledUntil : null,
      reason: text(m.reason),
      maintenance: (Array.isArray(m.maintenance) ? m.maintenance : []).slice(0, MAX_WINDOWS).map(windowOf).filter(Boolean),
      invalid: text(m.invalid),
    });
  }
  return { at: Number.isFinite(q.at) ? q.at : null, machines };
}

// The end (epoch ms) of the maintenance window that holds `nowMs` in local time, with its reason, or null. A window lasts at most 12
// hours, so the one that began today or yesterday is the only candidate. Built from calendar fields, so a daylight saving step is right.
export function maintenanceNow(windows, nowMs) {
  const now = new Date(nowMs);
  for (const w of windows) {
    const [hh, mm] = w.time.split(':').map(Number);
    for (const back of [0, 1]) {
      const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back);
      if (DAYS[day.getDay()] !== w.day) continue;
      const start = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hh, mm).getTime();
      const end = start + w.minutes * 60_000;
      if (nowMs >= start && nowMs < end) return { until: end, reason: w.reason || 'maintenance' };
    }
  }
  return null;
}

// What a machine's card says at `nowMs`: { state: 'invalid' | 'disabled' | 'maintenance', reason, until? } or null (enabled).
// Order as in the scheduler: invalid, then disabled (a `disabledUntil` that has passed reads as enabled), then maintenance.
export function queueStateOf(e, nowMs) {
  if (!e) return null;
  if (e.invalid) return { state: 'invalid', reason: e.invalid };
  if (!e.enabled && !(e.disabledUntil !== null && e.disabledUntil <= nowMs)) {
    return { state: 'disabled', reason: e.reason || 'disabled', ...(e.disabledUntil !== null ? { until: e.disabledUntil } : {}) };
  }
  const w = maintenanceNow(e.maintenance, nowMs);
  return w ? { state: 'maintenance', reason: w.reason, until: w.until } : null;
}
