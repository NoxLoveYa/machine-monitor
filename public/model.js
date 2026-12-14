// The page's model: pure functions from /api/state (v1 or v2) to what the views draw. No DOM, no clock, no globals:
// the time is always an argument, so every function here can be tested with invented data.

import { agoShort, awayState, VERB } from './format.js';
import { fixedSinceOf, hasFailed, isExpectedFail, isFailure, isFixable, isGroup, isInfra, isLiveEntry, parentKey } from './journal-model.js';
import { jobKey } from './url.js';

const LIVE = new Set(['online', 'degraded']);
const RUNNING_LIKE = new Set(['running', 'degraded', 'queued']);
export const FAILED_FRESH_SEC = 3600; // a failure this fresh is "failed on Mac 3m ago", "attention" in the lists and the palette
const TILE_FAILED_SEC = 900; // the red "1 failed" on a fleet tile
const MOOD_FAILED_SEC = 900;
const SENTENCE_CLAUSES = 3;
const STATE_ORDER = { running: 0, degraded: 1, queued: 2, failed: 3, stopped: 4, done: 4 };

const arr = (v) => (Array.isArray(v) ? v : []);
const objects = (v) => arr(v).filter((x) => x && typeof x === 'object' && !Array.isArray(x));
const finite = (v, fallback) => (Number.isFinite(v) ? v : fallback);
const text = (v) => (typeof v === 'string' ? v : '');
// A machine that answers: online or degraded, and not paused in the config.
export const isLive = (m) => LIVE.has(m.status) && m.paused !== true;

// What the job policy (src/policy.mjs) says about a job that runs now on a machine that answers: 'warn', 'fallback' or ''. A job of a
// machine that does not answer is not known to run, so it says nothing.
export const policyOf = (m, j) => (isLive(m) && (j.state === 'running' || j.state === 'degraded') && (j.policy?.state === 'warn' || j.policy?.state === 'fallback') ? j.policy.state : '');
export const POLICY_WARN = 'should run on another machine';
// The words that say it, short (a list row) or whole (the banner of the job's pane).
export const policyWords = (j, whole = false) => {
  if (j.policy.state === 'warn') return whole ? `This ${j.kind || 'job'} ${POLICY_WARN}` : POLICY_WARN;
  const reason = j.policy.reason ? (whole ? ` — ${j.policy.reason}` : `: ${j.policy.reason}`) : '';
  return `${whole ? 'Runs' : 'runs'} here as a fallback${reason}`;
};

// Seconds since the snapshot was taken, for a clock that reads `now` (ms). Never negative.
export const sinceSec = (state, now) => (now === undefined ? 0 : Math.max(0, (now - state.generatedAt) / 1000));

// How long ago a finished job finished, at the page clock `now` (ms): the collector's `finishedAgoSec` is as of the machine's own
// report (`updatedAt`), so a machine that reported long ago (offline, paused) has aged jobs, whatever it says now. A machine with no
// `updatedAt` falls back to `extra`, the time since the snapshot (see sinceSec); no `now`: the bare `finishedAgoSec`.
export const finishedAge = (machine, job, now, extra = 0) => finite(job.finishedAgoSec, 0) + (now !== undefined && machine.updatedAt ? Math.max(0, (now - machine.updatedAt) / 1000) : extra);

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);

// `journal` of /api/state (docs/job-journal.md) with every list a list and every object an object, so the views index into it without
// checks. No `journal` (an older server, or no collector): no entries and no sources.
function cleanJournal(j) {
  const o = obj(j) || {};
  const entries = objects(o.entries)
    .filter((e) => typeof e.key === 'string' && e.key && typeof e.id === 'string')
    .map((e) => ({
      ...e,
      kind: text(e.kind) || 'run',
      label: text(e.label) || e.id,
      class: text(e.class),
      project: text(e.project),
      worktree: text(e.worktree),
      times: obj(e.times) || {},
      placement: obj(e.placement) ? { ...e.placement, skipped: objects(e.placement.skipped) } : null,
      wait: obj(e.wait) ? { ...e.wait, machines: objects(e.wait.machines) } : null,
      attempts: objects(e.attempts).map((a) => ({ ...a, link: arr(a.link).map(String) })),
      links: objects(e.links),
      related: objects(e.related),
      folded: objects(e.folded),
      origin: obj(e.origin) || {},
      owner: obj(e.owner) || {},
    }));
  return { entries, sources: objects(o.sources) };
}

// --- the job journal's entries among the jobs
// A process row the server linked to a journal entry (journalId) or folded into one (foldedInto: the dispatcher) is that entry's: the
// entry is the row, the process row leaves the lists (it stays in the machine's own data).
export const isMerged = (j) => Boolean(j.journalId || j.foldedInto);

// The process rows of a machine that the lists show: not the ones that are a journal entry's. (The server keeps the links of a machine
// that stops answering, so its rows stay merged.)
export const visibleJobs = (state, m) => m.jobs.filter((j) => !isMerged(j));

// A process row the server only annotated (inWorktreeOf: the entry whose worktree it runs in) is neither merged nor hidden: it is a
// row of every list with its own verdict. It is not counted as a job of its own while its entry is (the totals count the entry, once).
// An annotated row whose entry is counted: a live entry whose dispatcher and machine answer. When the entry is listed as unknown (its
// dispatcher stopped answering), the row is the only sign of the work, so it counts as a job again.
export const isCoveredRow = (state, j) => Boolean(j.inWorktreeOf) && runsOf(state).some((r) => r.e.key === j.inWorktreeOf && isLiveEntry(r.e) && r.originLive && isLive(r.m));
export const countedJobs = (state, m) => visibleJobs(state, m).filter((j) => !isCoveredRow(state, j));

// What an entry reads as in the job states of the page: running, queued (waiting), done, failed (infra and the time limit too), stopped.
function jobStateOfEntry(e, wantedGate = false, fixed = false) {
  if (e.state === 'running') return 'running';
  if (e.state === 'queued' || e.state === 'waiting') return 'queued';
  if (isExpectedFail(e) || wantedGate) return 'done'; // a fail-first run that failed did what it was for: not a failed job
  if (fixed) return 'done'; // a later run of the same command passed: the failure is history, not a job that needs a look
  if (isFailure(e) || e.outcome === 'infra') return 'failed';
  if (e.outcome === 'stopped' || e.state === 'stopped') return 'stopped';
  return e.state === 'failed' ? 'failed' : 'done';
}

// What the gates (groups) are worth, from their finished children that failed. `wanted`: the keys of the gates that failed only because
// jobs of theirs failed as expected (a failed child and none that failed for real, nor an infra one): they failed as expected too.
// `fixed` (the entries' fixedSinceOf map): a gate whose failing children are all expected or fixed since, with at least one fixed, is
// fixed since too: gate -> the latest of its children's passing runs. A gate that has its own later pass is in the map already.
function gatesOf(entries, fixed) {
  const kids = new Map(); // gate key -> { failed, wanted, fixed, pass }
  for (const e of entries) {
    if (isGroup(e) || !e.parent || isLiveEntry(e) || !(hasFailed(e) || isInfra(e))) continue;
    const k = kids.get(parentKey(e)) ?? { failed: 0, wanted: 0, fixed: 0, pass: null };
    k.failed++;
    const pass = fixed.get(e);
    if (isExpectedFail(e)) k.wanted++;
    else if (pass) {
      k.fixed++;
      if (!k.pass || pass.times.ended > k.pass.times.ended) k.pass = pass;
    }
    kids.set(parentKey(e), k);
  }
  const wanted = new Set([...kids].filter(([, k]) => k.failed === k.wanted).map(([key]) => key));
  for (const e of entries) {
    const k = isGroup(e) && isFixable(e) && !fixed.has(e) ? kids.get(e.key) : undefined;
    if (k && k.fixed && k.failed === k.wanted + k.fixed) fixed.set(e, k.pass);
  }
  return wanted;
}

// Every journal entry as { e, m, j }: the entry, the machine it ran on (else the one that dispatched it, else an empty placeholder with
// id ''), and a job-shaped copy `j` (state, times as of the machine's report, the progress of the process row it is linked to), so
// the groups, sentences and rows that know jobs know entries. Worked out once per state.
const runCache = new WeakMap();
export function runsOf(state) {
  let out = runCache.get(state);
  if (out) return out;
  const byId = new Map(state.machines.map((m) => [m.id, m]));
  const none = { id: '', name: '', status: 'online', paused: false, jobs: [], updatedAt: state.generatedAt };
  const fixed = fixedSinceOf(state.journal?.entries ?? []);
  const wantedGates = gatesOf(state.journal?.entries ?? [], fixed);
  out = (state.journal?.entries ?? []).map((e) => {
    const m = (e.ranOn && byId.get(e.ranOn)) || byId.get(e.originMachine) || none;
    const asOf = m.updatedAt || state.generatedAt;
    const link = e.links[0] ? byId.get(e.links[0].machine)?.jobs.find((x) => x.id === e.links[0].jobId) : undefined;
    // Only a live entry depends on its dispatcher machine: the scheduler's own process (and its file) is what says it still runs.
    const origin = byId.get(e.originMachine);
    const originLive = !isLiveEntry(e) || !origin || isLive(origin);
    const since = Number.isFinite(e.times.started) ? e.times.started : Number.isFinite(e.attempts[0]?.started) ? e.attempts[0].started : e.times.requested;
    const ended = Number.isFinite(e.times.ended) ? e.times.ended : e.updated;
    const live = isLiveEntry(e);
    const j = { id: e.key, kind: e.kind, label: e.label, state: jobStateOfEntry(e, isGroup(e) && isFailure(e) && wantedGates.has(e.key), fixed.has(e)), projectId: e.projectId, worktree: e.worktree, project: e.project, journal: true };
    if (e.state === 'running' && Number.isFinite(since)) j.elapsedSec = Math.max(0, (asOf - since) / 1000);
    if (!live && Number.isFinite(ended)) {
      j.finishedAgoSec = Math.max(0, (asOf - ended) / 1000);
      if (Number.isFinite(since)) j.durationSec = Math.max(0, (ended - since) / 1000);
    }
    if (link?.progress) j.progress = link.progress;
    // `gone`: a live entry whose dispatcher process is not running. Nothing updates it any more and the producer's sweep marks it stopped
    // after 10 minutes: it is never a job that runs or waits (the lists and the counters leave it out; it has a small section of its own).
    return { e, m, j, link, originLive, gone: live && (e.dispatcherGone === true || e.ownerAlive === false), fixedBy: fixed.get(e) ?? null };
  });
  runCache.set(state, out);
  return out;
}

// The entries that ran (or run) on machine `id`, leaves only.
export const runsOn = (state, id) => runsOf(state).filter((r) => r.e.ranOn === id && !isGroup(r.e));

// The failed runs younger than `limitSec`, newest first: [{ e, m, j, age }]. A gate (group) that failed because of a job of its own is
// not listed again: the job is the failure, or, when the job failed as expected, nothing is. A gate whose failing job is gone from the
// window still is one. A failure that a later run of the same command passed (`fixedBy`) is none.
export function runFailures(state, now, limitSec) {
  const runs = runsOf(state);
  const bad = runs.filter((r) => !isLiveEntry(r.e) && !r.fixedBy && (isFailure(r.e) || isInfra(r.e)));
  const parents = new Set(runs.filter((r) => !isLiveEntry(r.e) && !isGroup(r.e) && r.e.parent && (hasFailed(r.e) || isInfra(r.e))).map((r) => parentKey(r.e)));
  return bad
    .filter((r) => !isGroup(r.e) || !parents.has(r.e.key))
    .map((r) => ({ ...r, age: Math.max(0, (now - (Number.isFinite(r.e.times.ended) ? r.e.times.ended : r.e.updated ?? 0)) / 1000) }))
    .filter((r) => r.age < limitSec)
    .sort((a, b) => a.age - b.age);
}

// v1 `{ generatedAt, machines }` and v2 state both come out in one shape: config (version 1 for v1), projects, journal, and per machine
// `paused`, `projects`, `jobs`, `queues`, `notes`. Copies what it changes; the input is left alone.
export function normalizeState(raw) {
  const s = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const c = s.config && typeof s.config === 'object' ? s.config : {};
  const e = c.error && typeof c.error === 'object' ? c.error : null;
  return {
    generatedAt: finite(s.generatedAt, 0),
    journal: cleanJournal(s.journal),
    config: {
      version: finite(c.version, 1),
      generation: finite(c.generation, 0),
      loadedAt: finite(c.loadedAt, null),
      error: e ? { at: finite(e.at, 0), messages: arr(e.messages).map(String) } : null,
      warnings: arr(c.warnings).map(String),
      ...(c.steering && typeof c.steering === 'object' && !Array.isArray(c.steering) ? { steering: c.steering } : {}), // the setup's words and limit (journal-model.js, setSteering)
    },
    projects: arr(s.projects)
      .filter((p) => p && typeof p.id === 'string' && p.id)
      .map((p) => ({ id: p.id, name: text(p.name) || p.id, machines: arr(p.machines).map(String) })),
    // A machine needs a text id, a job an object shape: the views key everything by them.
    machines: arr(s.machines)
      .filter((m) => m && typeof m === 'object' && typeof m.id === 'string' && m.id)
      .map((m) => staleMachine({ ...m, paused: m.paused === true || m.status === 'paused', projects: arr(m.projects), jobs: objects(m.jobs), queues: objects(m.queues), notes: arr(m.notes), queue: cleanQueue(m.queue) }, finite(s.generatedAt, 0))),
  };
}

// What the scheduler says about a machine (`queue`: { state, reason, until? }, src/queuestate.mjs): kept when it is a state the page
// knows, else the machine has none.
const QUEUE_STATES = new Set(['disabled', 'maintenance', 'invalid']);
function cleanQueue(q) {
  if (!q || typeof q !== 'object' || !QUEUE_STATES.has(q.state)) return undefined;
  return { state: q.state, reason: text(q.reason), ...(Number.isFinite(q.until) ? { until: q.until } : {}) };
}

// A machine that says "online" but has not reported for longer than a poll can take (two intervals and the time limit of one poll: what
// the runner waits before it ends a session that says nothing) is not known to be there: it reads as offline, with its last data greyed
// out as "last seen". Only when the state carries both times (a stream that stalled keeps its last status until the session is ended).
function staleMachine(m, generatedAt) {
  if (!LIVE.has(m.status) || m.paused || !Number.isFinite(m.intervalMs) || !Number.isFinite(m.timeoutMs) || !Number.isFinite(m.updatedAt)) return m;
  const age = Number.isFinite(m.ageMs) ? m.ageMs : generatedAt - m.updatedAt;
  if (age <= 2 * m.intervalMs + m.timeoutMs) return m;
  return { ...m, status: 'offline', error: m.error || `no update for ${agoShort(age / 1000).replace(' ago', '')}` };
}

const VENDORS = new Set(['nvidia', 'amd', 'intel', 'apple', 'other']);
const optional = (v) => (Number.isFinite(v) ? v : null);
const percent = (v) => (Number.isFinite(v) ? Math.max(0, Math.min(100, v)) : null);

// The GPUs of a machine's `health.gpus`, cleaned: every field but `name` may be missing (null). `memPct` is VRAM in use, null when
// the total is not known (Apple unified memory reports used only). No `gpus` key, or an empty list: [].
export function gpusOf(health) {
  return arr(health?.gpus)
    .filter((g) => g && typeof g === 'object')
    .map((g, i) => {
      const memUsed = optional(g.memUsed);
      const memTotal = g.memTotal > 0 ? g.memTotal : null;
      return {
        name: text(g.name) || `GPU ${i}`,
        vendor: VENDORS.has(g.vendor) ? g.vendor : 'other',
        util: percent(g.util),
        memUsed,
        memTotal,
        memPct: memUsed !== null && memTotal !== null ? Math.max(0, Math.min(100, (memUsed / memTotal) * 100)) : null,
        temp: optional(g.temp),
        powerW: optional(g.powerW),
        powerLimitW: optional(g.powerLimitW),
        encUtil: percent(g.encUtil),
        decUtil: percent(g.decUtil),
      };
    });
}

// The busiest GPU of the machine for its fleet tile: its name, load (null when it reports none), how many GPUs there are. null when
// the machine reports no GPU.
export function gpuSummary(health) {
  const list = gpusOf(health);
  if (!list.length) return null;
  const top = list.reduce((a, g) => ((g.util ?? -1) > (a.util ?? -1) ? g : a), list[0]);
  return { name: top.name, vendor: top.vendor, util: top.util, memPct: top.memPct, temp: top.temp, count: list.length };
}

// One summary per machine for the fleet strip, in machine order. `now` (ms) ages the "failed" count between polls.
export function fleetOf(state, now) {
  const extra = sinceSec(state, now);
  return state.machines.map((m) => {
    const hl = m.health || {};
    const noData = Object.keys(m.collectorErrors || {});
    const items = m.queues.flatMap((q) => arr(q.items));
    const qRunning = items.filter((i) => i.state === 'running').length;
    const qWaiting = items.filter((i) => i.state !== 'running' && i.state !== 'unknown').length;
    const queue = [qRunning ? `${qRunning} running` : '', qWaiting ? `${qWaiting} waiting` : ''].filter(Boolean).join(' · ');
    const jobs = visibleJobs(state, m);
    const counted = countedJobs(state, m);
    const runs = runsOn(state, m.id);
    return {
      id: m.id,
      name: m.name || m.id,
      os: m.os,
      status: m.status,
      live: isLive(m),
      paused: m.paused,
      sched: m.queue || null, // the scheduler's word (disabled, maintenance, invalid); `queue` below is the machine's own run queue
      error: m.error || '',
      updatedAt: m.updatedAt || 0,
      cpu: Number.isFinite(hl.cpu?.pct) ? hl.cpu.pct : null,
      mem: hl.mem?.total ? (hl.mem.used / hl.mem.total) * 100 : null,
      gpu: gpuSummary(hl),
      reason: m.error || (noData.length ? `no data: ${noData.join(', ')}` : ''),
      running: counted.filter((j) => j.state === 'running' || j.state === 'degraded').length + runs.filter((r) => r.e.state === 'running' && r.originLive && !r.gone).length, // an entry whose dispatcher is silent is unknown, one whose dispatcher is gone is not running, as in the header
      failed: jobs.filter((j) => j.state === 'failed' && finishedAge(m, j, now, extra) < TILE_FAILED_SEC).length + runFailures(state, now, TILE_FAILED_SEC).filter((r) => r.e.ranOn === m.id).length,
      policy: m.jobs.filter((j) => policyOf(m, j) === 'warn').length,
      queue: queue ? `queue ${queue}` : '',
      power: hl.power || null,
    };
  });
}

const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// The selection of a group's pane (its address and its list row): the branch of a project, a label, or the unassigned jobs.
export function groupSel(g) {
  if (g.type === 'project') return `project:${g.projectId}/${g.worktree}`;
  return g.type === 'label' ? `label:${g.name}` : 'unassigned';
}

// The selection of the group a job (or a journal entry: it has the same three fields) falls into in groupJobs: one rule, so an alert can
// name a branch that no row of its own stands for (a gate is no row).
export function jobGroupSel(job) {
  if (job.projectId) return `project:${job.projectId}/${job.worktree || 'main'}`;
  return job.project ? `label:${job.project}` : 'unassigned';
}

// Groups of jobs for the Projects view, in a stable order: projects[] order (worktree "main" first, then alphabetical), projects
// the config does not list, label groups (jobs with only a `project` text) alphabetical, Unassigned last. A project with no job
// at all becomes an idle group (`idle: true`, no rows, `machines` from the config). `state` is the normalized state.
export function groupJobs(state) {
  const names = new Map(state.projects.map((p) => [p.id, p.name]));
  const groups = new Map();
  const machineOrder = new Map(state.machines.map((m, i) => [m.id, i]));
  const add = (key, init) => {
    if (!groups.has(key)) groups.set(key, { key, ...init, active: false, idle: false, counts: { running: 0, queued: 0, degraded: 0, failed: 0, done: 0, stale: 0, gone: 0, related: 0 }, asOf: state.generatedAt, machines: [], rows: [] });
    return groups.get(key);
  };
  // A process row (`run` undefined) or a journal entry (`run`: the entry, `job` its job-shaped copy) is one row of its group.
  const nowhere = { id: '', name: '', status: 'online', paused: false, jobs: [], updatedAt: state.generatedAt };
  const place = (machine, job, index, run, originLive = true, gone = false) => {
    // an entry that has not run anywhere yet (waiting) is on no machine: the sentence of a project never names the dispatcher
    const m = run && !run.ranOn ? nowhere : machine;
    let group; // its selection is jobGroupSel(job): keep the two rules the same
    if (job.projectId) {
      const worktree = job.worktree || 'main';
      group = add(`${job.projectId}\0${worktree}`, { type: 'project', projectId: job.projectId, name: names.get(job.projectId) || job.projectId, worktree });
    } else if (job.project) {
      group = add(`\0label\0${job.project}`, { type: 'label', projectId: '', name: job.project, worktree: '' });
    } else {
      group = add('\0unassigned', { type: 'unassigned', projectId: '', name: 'Unassigned', worktree: '' });
    }
    const live = isLive(m) && originLive && !gone; // a running entry whose dispatcher machine is silent, or whose dispatcher is gone, is not known to run
    const key = run ? `run:${run.key}` : jobKey(m.id, job.id);
    const lost = gone && originLive; // the flag of a dispatcher machine that does not answer is its old file's: that is "not seen", not "gone"
    group.rows.push({ key, machineId: m.id, machineName: m.name || m.id, updatedAt: m.updatedAt, live, gone: lost, job, run, order: [STATE_ORDER[job.state] ?? 5, machineOrder.get(m.id) ?? 1e9, index] });
    // A running process row of an entry's worktree (its entry counted) is that job's: listed here, counted apart, never as a second job.
    if (!run && live && RUNNING_LIKE.has(job.state) && isCoveredRow(state, job)) group.counts.related++;
    // An entry whose dispatcher is gone is its own count: its machine may answer, so it is not "not seen"
    else if (lost && RUNNING_LIKE.has(job.state)) group.counts.gone++;
    // What "is running" says nothing about a machine that is not live: those rows are counted apart, as stale.
    else if (!live && RUNNING_LIKE.has(job.state)) group.counts.stale++;
    else if (job.state in group.counts && job.state !== 'stale') group.counts[job.state]++;
    if ((m.name || m.id) && !group.machines.includes(m.name || m.id)) group.machines.push(m.name || m.id);
  };
  for (const m of state.machines) m.jobs.forEach((job, index) => (isMerged(job) ? undefined : place(m, job, index, undefined)));
  // a gate (a group entry) is not a job of a project: the jobs it started are
  // an entry whose dispatcher is gone is not known to run: it is not a running job of its group; it has its own count (`gone`)
  runsOf(state).forEach(({ e, m, j, originLive, gone }, index) => (isGroup(e) ? undefined : place(m, j, 1e6 + index, e, originLive, gone)));
  for (const g of groups.values()) {
    g.rows.sort((a, b) => a.order[0] - b.order[0] || a.order[1] - b.order[1] || a.order[2] - b.order[2]);
    for (const r of g.rows) delete r.order;
    g.active = g.counts.running + g.counts.queued + g.counts.degraded > 0;
  }
  for (const p of state.projects) {
    if ([...groups.values()].some((g) => g.projectId === p.id)) continue;
    const idle = add(`${p.id}\0main`, { type: 'project', projectId: p.id, name: p.name, worktree: 'main' });
    idle.idle = true;
    idle.machines = p.machines.map((id) => state.machines.find((m) => m.id === id)).filter(Boolean).map((m) => m.name || m.id);
  }
  const projectIndex = new Map(state.projects.map((p, i) => [p.id, i]));
  const rank = (g) => (g.type === 'project' ? 0 : g.type === 'label' ? 1 : 2);
  return [...groups.values()].sort(
    (a, b) =>
      rank(a) - rank(b) ||
      (projectIndex.get(a.projectId) ?? 1e9) - (projectIndex.get(b.projectId) ?? 1e9) ||
      byText(a.projectId, b.projectId) ||
      (a.worktree === 'main' ? 0 : 1) - (b.worktree === 'main' ? 0 : 1) ||
      byText(a.name.toLowerCase(), b.name.toLowerCase()) ||
      byText(a.worktree, b.worktree),
  );
}

// The sentence under a group's name, as clauses: running jobs by verb and machine, then queued, degraded, and failed within
// the hour. At most 3 clauses; more become one `{ more: N }` clause. `now` (ms) ages the failures; rows of a machine that is not
// live say nothing about what is happening now.
export function groupSentence(group, now) {
  const extra = sinceSec({ generatedAt: group.asOf }, now);
  const clauses = [];
  const clause = (verb, tone, row, agoSec) => {
    let c = clauses.find((x) => x.verb === verb);
    if (!c) clauses.push((c = { verb, machines: [], tone, ...(agoSec === undefined ? {} : { agoSec }) }));
    if (row.machineName && !c.machines.includes(row.machineName)) c.machines.push(row.machineName); // a waiting entry has no machine yet
    if (agoSec !== undefined) c.agoSec = Math.min(c.agoSec, agoSec);
  };
  const live = group.rows.filter((r) => r.live);
  for (const r of live.filter((x) => x.job.state === 'running')) {
    const v = VERB[r.job.kind];
    clause(v ? v.verb : `running ${r.job.kind || 'job'}`, v ? v.tone : 'gray', r);
  }
  for (const r of live.filter((x) => x.job.state === 'queued')) clause('waiting', 'gray', r);
  for (const r of live.filter((x) => x.job.state === 'degraded')) clause('degraded', 'orange', r);
  for (const r of group.rows.filter((x) => x.job.state === 'failed')) {
    const agoSec = finishedAge(r, r.job, now, extra);
    if (agoSec < FAILED_FRESH_SEC) clause('failed', 'red', r, agoSec);
  }
  if (clauses.length <= SENTENCE_CLAUSES) return clauses;
  const more = clauses.length - SENTENCE_CLAUSES;
  return [...clauses.slice(0, SENTENCE_CLAUSES), { verb: `+${more} more`, machines: [], tone: 'gray', more }];
}

const eventOf = (next, type, m, extra = {}) => ({ id: `${next.generatedAt}:${type}:${extra.jobKey || m?.id || ''}`, at: next.generatedAt, type, machineId: m?.id, machineName: m ? m.name || m.id : undefined, seeded: false, ...extra });

// What a job's group reads as in the feed and the list: "App / wt-x", a label, or nothing.
export function groupOfJob(job, projects) {
  if (job.projectId) return `${projects.find((p) => p.id === job.projectId)?.name || job.projectId} / ${job.worktree || 'main'}`;
  return job.project || undefined;
}

const FINISHED = new Set(['done', 'failed', 'stopped']);
const jobMap = (m) => new Map(m.jobs.map((j) => [jobKey(m.id, j.id), j]));

// The events of one machine's jobs the page did not see happen: running jobs as `started` at `generatedAt − elapsedSec`, finished
// jobs as `done`/`failed` at `generatedAt − finishedAgoSec`. All `seeded: true`. Queued jobs are not events.
function seedMachine(state, m) {
  const out = [];
  for (const j of m.jobs) {
    const key = jobKey(m.id, j.id);
    const info = { jobKey: key, label: j.label, group: groupOfJob(j, state.projects), machineId: m.id, machineName: m.name || m.id, seeded: true };
    if (j.state === 'running' || j.state === 'degraded') {
      out.push({ id: `seed:${key}:started`, at: state.generatedAt - finite(j.elapsedSec, 0) * 1000, type: 'started', ...info });
    } else if (FINISHED.has(j.state)) {
      out.push({ id: `seed:${key}:${j.state}`, at: state.generatedAt - finite(j.finishedAgoSec, 0) * 1000, type: j.state, ...(j.durationSec === undefined ? {} : { durationSec: j.durationSec }), ...info });
    }
  }
  return out;
}

// Turns a series of normalized snapshots into events. Stateful, because one snapshot can lie: a collector that failed to parse
// drops its jobs for a poll while the machine stays online, and an offline blip keeps the machine's old data. Per machine it
// remembers the last jobs it saw live, and the keys it already reported as done or failed.
//   step(next) -> events since the previous step, oldest first. The first step only takes a baseline and gives []. A machine that gets data later (added by a config reload, first poll answered late) gives seeded events.
//   wentOffline -> Set of the machine ids that went offline during this session and have not come back (for `mood`).
// Jobs are compared only for a live machine whose `updatedAt` changed, against what it last reported live, so a stale or offline
// machine never invents "ended" events and a job that finished during a blip is not lost. A machine with collector errors, or
// degraded, may be missing jobs it still has: its remembered jobs stay and nothing "ends" until it is clean again.
// A done/failed key is reported once; it can be reported again after the job was seen running, queued or degraded (a new run).
export function createFeed() {
  const known = new Map(); // machine id -> { updatedAt, jobs: Map(key -> { job, at }) }
  const reported = new Set();
  const wentOffline = new Set();
  let prev = null;

  const remember = (m, at, entries = new Map()) => {
    for (const [key, job] of jobMap(m)) entries.set(key, { job, at });
    known.set(m.id, { updatedAt: m.updatedAt, jobs: entries });
  };
  const seed = (next, m) => {
    const events = seedMachine(next, m).filter((e) => !(FINISHED.has(e.type) && reported.has(e.jobKey)));
    for (const e of events) if (FINISHED.has(e.type)) reported.add(e.jobKey);
    // A machine removed and added again seeds the same jobs again: the poll time keeps the ids unique.
    return events.map((e) => ({ ...e, id: `${next.generatedAt}:${e.id}` }));
  };

  function jobEvents(next, m, rec) {
    const events = [];
    const unsure = m.status === 'degraded' || Object.keys(m.collectorErrors || {}).length > 0;
    const now = jobMap(m);
    for (const [key, j] of now) {
      const was = rec.jobs.get(key)?.job;
      if (!FINISHED.has(j.state)) reported.delete(key);
      const info = { jobKey: key, label: j.label, group: groupOfJob(j, next.projects) };
      if (was && was.state === j.state) continue;
      if (j.state === 'running') {
        if (!was || was.state !== 'degraded') events.push(eventOf(next, 'started', m, info));
      } else if (j.state === 'queued') events.push(eventOf(next, 'queued', m, info));
      else if (j.state === 'degraded') events.push(eventOf(next, 'degraded', m, info));
      else if (FINISHED.has(j.state) && !reported.has(key)) {
        reported.add(key);
        const durationSec = j.durationSec ?? durationOf(was, rec.jobs.get(key)?.at, next);
        const at = Number.isFinite(j.finishedAgoSec) ? next.generatedAt - j.finishedAgoSec * 1000 : next.generatedAt;
        events.push({ ...eventOf(next, j.state, m, { ...info, ...(durationSec === undefined ? {} : { durationSec }) }), at });
      }
    }
    if (unsure) {
      remember(m, next.generatedAt, rec.jobs);
      return events;
    }
    for (const [key, { job: j, at }] of rec.jobs) {
      if (now.has(key) || (j.state !== 'running' && j.state !== 'degraded')) continue;
      const durationSec = durationOf(j, at, next);
      events.push(eventOf(next, 'ended', m, { jobKey: key, label: j.label, group: groupOfJob(j, prev.projects), ...(durationSec === undefined ? {} : { durationSec }) }));
    }
    remember(m, next.generatedAt);
    return events;
  }

  return {
    wentOffline,
    step(next) {
      if (!prev) {
        for (const m of next.machines) {
          if (m.updatedAt == null) continue;
          remember(m, next.generatedAt);
          for (const e of seedMachine(next, m)) if (FINISHED.has(e.type)) reported.add(e.jobKey);
        }
        prev = next;
        return [];
      }
      const events = [];
      const before = new Map(prev.machines.map((m) => [m.id, m]));
      const after = new Set(next.machines.map((m) => m.id));
      for (const m of prev.machines) {
        if (after.has(m.id)) continue;
        events.push(eventOf(next, 'machine-removed', m));
        known.delete(m.id);
        wentOffline.delete(m.id);
      }
      for (const m of next.machines) {
        const p = before.get(m.id);
        if (!p) events.push(eventOf(next, 'machine-added', m));
        else {
          // a machine the scheduler disabled or put in maintenance is expected to be down: no "offline" event while it is
          if (isLive(p) && m.status === 'offline' && !awayState(m)) {
            events.push(eventOf(next, 'offline', m));
            wentOffline.add(m.id);
          } else if (p.status === 'offline' && isLive(m) && !awayState(p)) {
            events.push(eventOf(next, 'online', m));
            wentOffline.delete(m.id);
          }
          if (m.paused && !p.paused) events.push(eventOf(next, 'paused', m));
          else if (!m.paused && p.paused) events.push(eventOf(next, 'resumed', m));
        }
        const rec = known.get(m.id);
        if (m.updatedAt == null) continue; // no data yet
        if (!rec) {
          remember(m, next.generatedAt);
          events.push(...seed(next, m));
        } else if (isLive(m) && m.updatedAt !== rec.updatedAt) events.push(...jobEvents(next, m, rec));
      }
      const pe = prev.config.error;
      const ne = next.config.error;
      const config = (detail) => events.push({ id: `${next.generatedAt}:config:${detail}`, at: next.generatedAt, type: 'config', detail, seeded: false });
      if (ne && (!pe || pe.at !== ne.at)) config('error');
      else if (!ne && next.config.generation > prev.config.generation) config('applied');
      else if (!ne && pe) config('cleared');
      prev = next;
      return events.sort((a, b) => a.at - b.at); // stable: events at the same time keep the order above
    },
  };
}

// How long a job ran: its last known elapsed time plus the time since it was last seen. One rule for finished and ended jobs.
function durationOf(was, seenAt, next) {
  if (!was || !Number.isFinite(was.elapsedSec)) return undefined;
  return Math.round(was.elapsedSec + Math.max(0, (next.generatedAt - seenAt) / 1000));
}

// The mood of the page background: `bad` = a job failed in the last 15 minutes, or a machine that went offline during this session
// (`wentOffline` from createFeed, a Set of ids) is still offline; `warn` = a degraded machine or job, a job the job policy flags, or a
// config error; else `ok`.
export function mood(state, wentOffline = new Set(), now) {
  const extra = sinceSec(state, now);
  if (state.machines.some((m) => visibleJobs(state, m).some((j) => j.state === 'failed' && finishedAge(m, j, now, extra) < MOOD_FAILED_SEC))) return 'bad';
  if (runFailures(state, now, MOOD_FAILED_SEC).length) return 'bad';
  if (state.machines.some((m) => m.status === 'offline' && wentOffline.has(m.id) && !awayState(m))) return 'bad';
  if (state.machines.some((m) => m.status === 'degraded') || state.machines.some((m) => m.jobs.some((j) => jobState(m, j) === 'degraded')) || state.machines.some((m) => m.jobs.some((j) => policyOf(m, j) === 'warn')) || state.config.error) return 'warn';
  return 'ok';
}

// Seconds a live machine's running job has gone on since the machine's data was taken (elapsed time, the ETA); 0 for a machine that
// is not live, whose numbers are frozen. (A finished job's age is finishedAge: that one keeps counting.)
export function jobSince(machine, now) {
  return isLive(machine) && machine.updatedAt ? Math.max(0, (now - machine.updatedAt) / 1000) : 0;
}

// How a job of a machine that is not live reads: "last seen 3m ago". Its numbers are frozen at the machine's last report, so the
// page never calls such a job "running".
export function lastSeen(machine, now) {
  return machine.updatedAt ? `last seen ${agoShort(Math.max(0, (now - machine.updatedAt) / 1000))}` : 'not seen yet';
}

// What the page may claim about a job: its own state, except 'stale' for a job that was running, degraded or queued on a machine
// that is not live (offline, paused, connecting): its numbers are the last report's, so the page never calls it running.
export const jobState = (machine, job) => (!isLive(machine) && RUNNING_LIKE.has(job.state) ? 'stale' : job.state);
export const isStale = (machine, job) => jobState(machine, job) === 'stale';

// A job's progress: `ratio` 0..1 (null without a total), `pct` whole percent (null), `estimate` (the total is a guess), the
// collector's `label`, and `etaSec` (null when the collector gave none). `since`: see jobSince.
export function progressOf(job, since = 0) {
  const p = job.progress;
  if (!p) return { ratio: null, pct: null, estimate: false, label: '', etaSec: null };
  const ratio = p.total > 0 && Number.isFinite(p.done) ? Math.max(0, Math.min(1, p.done / p.total)) : null;
  return {
    ratio,
    pct: ratio === null ? null : Math.floor(ratio * 100 + 1e-9), // 58/100 * 100 is 57.999…: "57%" for a job at 58 of 100 without the epsilon
    estimate: p.estimate === true,
    label: text(p.label),
    etaSec: Number.isFinite(p.etaSeconds) ? Math.max(0, p.etaSeconds - since) : null,
  };
}
