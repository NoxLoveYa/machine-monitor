// Cleans what a collector's parse() returns, so a buggy collector cannot break the engine or the app.

import { createHash } from 'node:crypto';
import { compile } from './template.mjs';
import { ID, WORKTREE_MAX } from './ids.mjs';
import { str, num } from './clean.mjs';
import { normalizeJournal } from './journal.mjs';
import { normalizeHistory } from './jobhistory.mjs';
import { normalizeSnapshot } from './queuestate.mjs';

const TONES = new Set(['blue', 'green', 'orange', 'red', 'gray']);
// A project id that does not follow the id rule is dropped, not repaired.
const projectId = (v) => (typeof v === 'string' && ID.test(v) ? v : undefined);

// A job without an id gets one from its content, so it stays the same job from poll to poll.
const stableId = (machine, kind, label) => `job-${createHash('sha1').update([machine, kind, label].join('\0')).digest('hex').slice(0, 10)}`;

const list = (v, max, f) => (Array.isArray(v) ? v.slice(0, max).map(f).filter((x) => x !== undefined && x !== null) : undefined);

const STATES = new Set(['running', 'queued', 'done', 'failed', 'stopped', 'degraded']);
const STAT_KINDS = new Set(['text', 'number', 'bytes', 'duration', 'percent', 'time', 'code']);
const NUMERIC_KINDS = new Set(['number', 'bytes', 'duration', 'percent', 'time']);

// { label, value, unit?, kind? }: a number kind needs a finite number, else the value is shown as text; unknown kinds are text.
function stat(s) {
  if (!s || typeof s !== 'object') return undefined;
  const label = str(s.label, 60);
  if (!label) return undefined;
  const wanted = STAT_KINDS.has(s.kind) ? s.kind : 'text';
  const numeric = NUMERIC_KINDS.has(wanted) && num(s.value) !== undefined;
  const kind = NUMERIC_KINDS.has(wanted) && !numeric ? 'text' : wanted;
  const value = numeric ? s.value : (str(typeof s.value === 'object' ? '' : s.value, kind === 'code' ? 1500 : 200) ?? '');
  return { label, value, unit: kind === 'number' ? str(s.unit, 12) : undefined, kind };
}

// A list item is a text line or a stat without the need for a label.
function item(i) {
  if (typeof i === 'string') {
    const label = str(i, 200);
    return label ? { label, value: '', kind: 'text' } : undefined;
  }
  if (!i || typeof i !== 'object') return undefined;
  const s = stat({ ...i, label: i.label || ' ' });
  return s ? { ...s, label: s.label.trim() ? s.label : '' } : undefined;
}

function section(s) {
  if (!s || typeof s !== 'object') return undefined;
  const out = { title: str(s.title, 60) || '', stats: list(s.stats, 30, stat), items: list(s.items, 20, item) };
  return out.stats?.length || out.items?.length ? out : undefined;
}

// { done, total, unit, label, etaSeconds, estimate }: a bar needs a positive total; without one only the label is shown.
function progress(p) {
  if (!p || typeof p !== 'object') return undefined;
  const out = {
    done: num(p.done),
    total: num(p.total) > 0 ? p.total : undefined,
    unit: str(p.unit, 12),
    label: str(p.label, 100),
    etaSeconds: num(p.etaSeconds) >= 0 ? p.etaSeconds : undefined,
    estimate: p.estimate === true ? true : undefined,
  };
  return out.total !== undefined || out.label ? out : undefined;
}

// The fields that fill the expanded row, shared by jobs and by the annotations a collector adds to another collector's jobs.
function extras(j) {
  return {
    progress: progress(j.progress),
    stats: list(j.stats, 30, stat),
    sections: list(j.sections, 8, section),
    log: list(j.log, 12, (l) => str(l, 240)),
    history: list(j.history, 16, (e) => (e && num(e.at) !== undefined && str(e.text, 120) ? { at: e.at, text: str(e.text, 120) } : undefined)),
  };
}

function job(j, machine) {
  const kind = str(j.kind, 20) || 'process';
  const label = str(j.label) || 'job';
  return {
    id: str(j.id, 80) || stableId(machine, kind, label),
    kind,
    label,
    project: str(j.project, 80),
    projectId: projectId(j.projectId),
    worktree: str(j.worktree, WORKTREE_MAX),
    detail: str(j.detail, 200),
    summary: str(j.summary, 200),
    state: STATES.has(j.state) ? j.state : 'running',
    elapsedSec: num(j.elapsedSec),
    finishedAgoSec: num(j.finishedAgoSec),
    durationSec: num(j.durationSec),
    quietSec: num(j.quietSec),
    cpu: num(j.cpu),
    rssBytes: num(j.rssBytes),
    children: num(j.children),
    // Internal: the command lines the job policy is matched on (src/policy.mjs removes it before the job leaves the engine).
    policyText: list(j.policyText, 17, (t) => str(t, 1600)),
    // Internal: the process ids of the job, its root first (src/journal.mjs folds a dispatcher into its job by them; removed with policyText).
    pids: list(j.pids, 64, (p) => (Number.isInteger(p) && p >= 0 ? p : undefined)),
    // Internal, too: the root's ancestors (nearest first, at most 16): a row whose parent chain holds a dispatcher belongs to it.
    ancestorPids: list(j.ancestorPids, 16, (p) => (Number.isInteger(p) && p >= 1 ? p : undefined)), // a pid is 1 or more, as in src/journal.mjs
    // Internal, too: when the row's process started, in the monitor's clock (ms), worked out when its snapshot was parsed (removed with policyText).
    startedAt: num(j.startedAt),
    ...extras(j),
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

const GPU_VENDORS = new Set(['nvidia', 'amd', 'intel', 'apple']);
// A number inside [lo, hi]; anything else is left out, so a bad reading does not show as a value.
const within = (v, lo, hi) => (num(v) !== undefined && v >= lo && v <= hi ? v : undefined);

// { name, vendor, util, memUsed, memTotal, temp, powerW, powerLimitW, encUtil, decUtil }: only the name is always there.
function gpu(g) {
  if (!g || typeof g !== 'object') return undefined;
  return {
    name: str(g.name, 80) || 'GPU',
    vendor: GPU_VENDORS.has(g.vendor) ? g.vendor : 'other',
    util: within(g.util, 0, 100),
    memUsed: within(g.memUsed, 0, 1e15),
    memTotal: within(g.memTotal, 0, 1e15),
    temp: within(g.temp, -50, 250),
    powerW: within(g.powerW, 0, 5000),
    powerLimitW: within(g.powerLimitW, 0, 5000),
    encUtil: within(g.encUtil, 0, 100),
    decUtil: within(g.decUtil, 0, 100),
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
  const gpus = list(h.gpus, 8, gpu);
  if (gpus?.length) out.gpus = gpus;
  return out;
}

// Two jobs with the same id would be one job to the app: the later ones get a counter, bumped past any id already taken
// (['x', 'x', 'x-2'] -> x, x-2, x-2-2).
function uniqueIds(jobs) {
  const seen = new Map();
  const used = new Set();
  for (const j of jobs) {
    const base = j.id;
    let n = seen.get(base) || 1;
    while (used.has(j.id)) j.id = `${base}-${++n}`;
    seen.set(base, n);
    used.add(j.id);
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
  if (Array.isArray(r.annotations)) out.annotations = r.annotations.slice(0, 20).map(annotation);
  if (r.journal && typeof r.journal === 'object') out.journal = normalizeJournal(r.journal, machine);
  if (r.history && typeof r.history === 'object') out.history = normalizeHistory(r.history);
  const queueMachines = normalizeSnapshot(r.queueMachines); // the scheduler's machines snapshot (src/queuestate.mjs); read by the poller, never passed on as is
  if (queueMachines) out.queueMachines = queueMachines;
  return out;
}

// What a collector knows about the running jobs of a project that another collector found (for example the step a build log is at).
// project: the job's project label. projectId: optional; with it a job needs the same projectId and the same label, so two projects whose
// worktrees are both "main" stay apart. jobMatch: optional pattern for the job's "label detail" text. ageSec: seconds since the source was last written.
function annotation(a) {
  return {
    project: str(a.project, 80) ?? '',
    projectId: projectId(a.projectId),
    jobMatch: str(a.jobMatch, 200),
    ageSec: num(a.ageSec),
    ...extras(a),
  };
}

// A source written before the job started is the log of an earlier run, not this one (a little slack for clocks and polling).
const STALE_SLACK_SEC = 60;

function annotate(jobs, annotations) {
  for (const a of annotations) {
    let re = null;
    try {
      re = a.jobMatch ? compile(a.jobMatch, 'jobMatch') : null;
    } catch {
      continue;
    }
    for (const j of jobs) {
      if (j.state !== 'running' || !a.project || j.project !== a.project) continue;
      if (a.projectId && j.projectId !== a.projectId) continue;
      if (re && !re.test(`${j.label} ${j.detail || ''}`)) continue;
      if (a.ageSec !== undefined && j.elapsedSec !== undefined && a.ageSec > j.elapsedSec + STALE_SLACK_SEC) continue;
      j.progress ||= a.progress;
      j.log ||= a.log;
      j.history ||= a.history;
      if (a.stats) j.stats = [...(j.stats || []), ...a.stats].slice(0, 30);
      if (a.sections) j.sections = [...(j.sections || []), ...a.sections].slice(0, 8);
    }
  }
}

// Merges the results of one machine's collectors into the part of the machine state they fill.
export function mergeResults(results) {
  const merged = { health: {}, jobs: [], queues: [], notes: [] };
  const annotations = [];
  for (const r of results) {
    if (r.health) Object.assign(merged.health, r.health);
    if (r.jobs) merged.jobs.push(...r.jobs);
    if (r.queue) merged.queues.push(r.queue);
    if (r.notes) merged.notes.push(...r.notes);
    if (r.annotations) annotations.push(...r.annotations);
    if (r.history) merged.history = r.history; // daily totals of the scheduler's history.csv (collectors/job-history.mjs)
  }
  uniqueIds(merged.jobs); // ids are unique per collector only; the later of two equal ids gets a counter, in collector order
  annotate(merged.jobs, annotations);
  return merged;
}
