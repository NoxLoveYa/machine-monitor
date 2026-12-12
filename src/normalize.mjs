// Cleans what a collector's parse() returns, so a buggy collector cannot break the page or the API.

import { createHash } from 'node:crypto';

const TONES = new Set(['blue', 'green', 'orange', 'red', 'gray']);
const str = (v, max = 200) => (v === undefined || v === null || v === '' ? undefined : String(v).slice(0, max));
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

// A job without an id gets one from its content, so the page keeps the same row from poll to poll.
const stableId = (machine, kind, label) => `job-${createHash('sha1').update([machine, kind, label].join('\0')).digest('hex').slice(0, 10)}`;

function job(j, machine) {
  const kind = str(j.kind, 20) || 'process';
  const label = str(j.label) || 'job';
  return {
    id: str(j.id, 80) || stableId(machine, kind, label),
    kind,
    label,
    project: str(j.project, 80),
    detail: str(j.detail, 200),
    state: j.state === 'done' ? 'done' : 'running',
    elapsedSec: num(j.elapsedSec),
    finishedAgoSec: num(j.finishedAgoSec),
    quietSec: num(j.quietSec),
    cpu: num(j.cpu),
    rssBytes: num(j.rssBytes),
    children: num(j.children),
  };
}

function queueItem(i) {
  return { n: num(i.n) ?? null, state: str(i.state, 20) || 'unknown', label: str(i.label) || '', owner: str(i.owner, 80) };
}

function note(n) {
  return {
    id: str(n.id, 100) || 'note',
    label: str(n.label, 60) || 'Note',
    value: str(n.value, 120) ?? '',
    detail: str(n.detail, 200),
    tone: TONES.has(n.tone) ? n.tone : undefined,
    items: Array.isArray(n.items) ? n.items.slice(0, 12).map((i) => ({ label: str(i.label, 60) ?? '', value: str(i.value, 60), sub: str(i.sub, 60) })) : undefined,
  };
}

function health(h) {
  const out = {};
  if (h.cpu) out.cpu = { pct: num(h.cpu.pct) ?? null, cores: num(h.cpu.cores) ?? null };
  if (h.mem) out.mem = { total: num(h.mem.total) ?? null, used: num(h.mem.used) ?? null };
  if (Array.isArray(h.disks)) out.disks = h.disks.slice(0, 8).map((d) => ({ name: str(d.name, 60) || '?', total: num(d.total) ?? null, free: num(d.free) ?? null }));
  if (h.power) {
    out.power = {
      source: ['ac', 'battery'].includes(h.power.source) ? h.power.source : 'unknown',
      percent: num(h.power.percent) ?? null,
      charging: Boolean(h.power.charging),
      mode: str(h.power.mode, 40) ?? null,
      sleepDisabled: Boolean(h.power.sleepDisabled),
    };
  }
  if (num(h.uptimeSec) !== undefined) out.uptimeSec = h.uptimeSec;
  return out;
}

// Two jobs with the same id would share one row on the page: the later ones get a counter.
function uniqueIds(jobs) {
  const seen = new Map();
  for (const j of jobs) {
    const n = seen.get(j.id) || 0;
    seen.set(j.id, n + 1);
    if (n) j.id = `${j.id}-${n + 1}`;
  }
  return jobs;
}

export function normalizeResult(r, machine = '') {
  const out = {};
  if (!r || typeof r !== 'object') return out;
  if (r.health && typeof r.health === 'object') out.health = health(r.health);
  if (Array.isArray(r.jobs)) out.jobs = uniqueIds(r.jobs.slice(0, 100).map((j) => job(j, machine)));
  if (r.queue && typeof r.queue === 'object') out.queue = { title: str(r.queue.title, 60) || 'Queue', items: (Array.isArray(r.queue.items) ? r.queue.items : []).slice(0, 100).map(queueItem) };
  if (Array.isArray(r.notes)) out.notes = r.notes.slice(0, 30).map(note);
  return out;
}

// Merges the results of one machine's collectors into the part of the machine state they fill.
export function mergeResults(results) {
  const merged = { health: {}, jobs: [], queues: [], notes: [] };
  for (const r of results) {
    if (r.health) Object.assign(merged.health, r.health);
    if (r.jobs) merged.jobs.push(...r.jobs);
    if (r.queue) merged.queues.push(r.queue);
    if (r.notes) merged.notes.push(...r.notes);
  }
  return merged;
}
