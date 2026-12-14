// The job journal as the page reads it (docs/job-journal.md): which jobs a scheduler placed where and why. Pure: no DOM, no clock (the
// time is an argument), and it imports nothing but format.js, so model.js and list-model.js can build on it.
//   windowOf     the entries that count: the live ones and the newest 100 finished
//   splitStats   the counts of the window: per machine (jobs, busy time, fallbacks …) and per class (preferred machine, median wait)
//   filterEntries / facetsOf / sortEntries / groupEntries   the Jobs pane's filters, sort and groups
//   placementWords, waitWords, timelineOf, outcomeWords   the sentences of a row and of the job pane
// The counting rules are the plan's (shared with the scheduler's own history report, and tested against the same fixture): only leaf
// entries count (a group entry is a gate), a leaf ran on the machine of its last attempt, busy time sums the attempts that ended.

import { clockShort, coarse, duration } from './format.js';

export const KEEP = 100;
export const LIVE_STATES = new Set(['queued', 'waiting', 'running']);
export const isLiveEntry = (e) => LIVE_STATES.has(e.state);
export const isGroup = (e) => e.kind === 'group';
// A "fail-first" run (`expect: "fail"`) is made on purpose against old code, to show that a new test catches a bug. Its failure is the
// wanted result: it is no failure of the lists and the totals. The same run that passed means the test did not catch the bug.
export const hasFailed = (e) => e.outcome === 'failed' || e.outcome === 'limit';
// Exit 126 (found, not runnable) and 127 (not found) mean the run could not start: no test ran, so no bug was caught.
export const isExpectedFail = (e) => e.expect === 'fail' && e.outcome === 'failed' && e.exit !== 126 && e.exit !== 127;
export const isFailPassed = (e) => e.expect === 'fail' && e.outcome === 'ok';
export const isFailure = (e) => hasFailed(e) && !isExpectedFail(e);
export const isInfra = (e) => e.outcome === 'infra';
export const hasSource = (state) => Boolean(state.journal && state.journal.sources.length);
const num = (v) => (Number.isFinite(v) ? v : undefined);

// --- "fixed since": a failure that a later run of the same command in the same worktree has passed
// A finished entry that failed, hit its time limit or ended in an infra failure, and is no fail-first run (`expect: "fail"` keeps its own
// words). A fail-first run that passed is no pass either: it says the test did not catch the bug.
export const isFixable = (e) => !isLiveEntry(e) && e.expect !== 'fail' && (hasFailed(e) || isInfra(e));
const isPass = (e) => !isLiveEntry(e) && e.outcome === 'ok' && e.expect !== 'fail';
// The command as the rule compares it: whitespace runs collapsed, nothing else. The label stands in for a missing command. '' = none.
export const commandKey = (e) => String(e.command || e.label || '').replace(/\s+/g, ' ').trim();
const sameRun = (e) => `${e.project ?? ''}\0${e.worktree ?? ''}\0${commandKey(e)}`;

// Map: failed entry (the object) -> the first entry that passed after it with the same project, worktree and command. Only entries
// with an end time count. Gates are worked out in model.js (they have children as well).
export function fixedSinceOf(entries) {
  const passes = new Map(); // project, worktree, command -> passes, oldest first
  for (const e of entries) {
    if (!isPass(e) || num(e.times?.ended) === undefined || !commandKey(e)) continue;
    const k = sameRun(e);
    if (!passes.has(k)) passes.set(k, []);
    passes.get(k).push(e);
  }
  for (const list of passes.values()) list.sort((a, b) => a.times.ended - b.times.ended);
  const out = new Map();
  for (const e of entries) {
    const ended = num(e.times?.ended);
    if (!isFixable(e) || ended === undefined || !commandKey(e)) continue;
    const pass = passes.get(sameRun(e))?.find((p) => p.times.ended > ended);
    if (pass) out.set(e, pass);
  }
  return out;
}
const endedOf = (e) => num(e.times?.ended) ?? num(e.updated) ?? 0;
// The time a finished job ended (the order of the history), a live one's last write.
export const endedAt = endedOf;
export const WAIT_ALERT_MS = 10 * 60_000; // a job that has waited this long, for any reason, is a thing to look at
export const DESKTOP_WAIT_MS = 60 * 60_000; // the default: past this wait the dispatching machine should take the job (see setSteering)

// The setup's own limit and words (the config's "steering" object, README): the wait after which the dispatching machine (the
// "desktop") should take a job, what to call that machine's role, and what the producer's wait estimate is an estimate of. The page
// sets them from every state it takes in; before that, and for a config without them, these defaults stand.
export const STEERING_DEFAULTS = { desktopWaitMinutes: DESKTOP_WAIT_MS / 60_000, dispatcherRole: 'desktop', waitEstimateLabel: 'laptop wait' };
let steering = { ...STEERING_DEFAULTS };
export function setSteering(raw) {
  const o = raw && typeof raw === 'object' ? raw : {};
  const text = (v, fallback) => (typeof v === 'string' && v.trim() && v.length <= 30 ? v.trim() : fallback);
  steering = {
    desktopWaitMinutes: Number.isFinite(o.desktopWaitMinutes) && o.desktopWaitMinutes >= 1 ? o.desktopWaitMinutes : STEERING_DEFAULTS.desktopWaitMinutes,
    dispatcherRole: text(o.dispatcherRole, STEERING_DEFAULTS.dispatcherRole),
    waitEstimateLabel: text(o.waitEstimateLabel, STEERING_DEFAULTS.waitEstimateLabel),
  };
}
export const steeringNow = () => steering;
export const desktopWaitMs = () => steering.desktopWaitMinutes * 60_000;
// "an hour", "2 hours", "90 min": the limit in words.
export function desktopWaitWords() {
  const m = steering.desktopWaitMinutes;
  return m === 60 ? 'an hour' : m % 60 === 0 ? `${m / 60} hours` : `${m} min`;
}

// The key of an entry's group (its gate): the same key without the id, then the parent's id. null when it has no parent. (A key is
// `<machine>/<source name>/<id>`, so a gate and its jobs share the front of it.)
export const parentKey = (e) => (e.parent ? e.key.slice(0, e.key.length - e.id.length) + e.parent : null);

// The machine an entry ran on: the scheduler's name (mapped to a monitor machine id by the collector's `machines` option). A finished
// job: the machine of its last attempt. A live job: the machine of its running attempt, and none between two attempts (the first was
// dropped, the next is not placed yet). A group (a gate) has no attempt of its own and takes the machine it was placed on.
// null: it ran nowhere (yet).
export function machineOf(e) {
  if (isGroup(e)) return e.placement?.machine ?? null;
  if (!isLiveEntry(e)) return e.attempts.at(-1)?.machine ?? null;
  return e.attempts.findLast((a) => a.outcome === 'running' && num(a.ended) === undefined)?.machine ?? null;
}

// The display name of a machine key: the monitor machine's name, else the scheduler's text.
export function namer(machines) {
  const names = new Map(machines.map((m) => [m.id, m.name || m.id]));
  return (key) => (key ? names.get(key) ?? key : '');
}

// The window the figures count: every live entry and the newest `keep` finished ones (by end time).
export function windowOf(entries, keep = KEEP) {
  const live = entries.filter(isLiveEntry);
  const finished = entries.filter((e) => !isLiveEntry(e)).sort((a, b) => endedOf(b) - endedOf(a)).slice(0, keep);
  return { live, finished, all: [...live, ...finished] };
}

const medianOf = (list) => {
  if (!list.length) return null;
  const s = [...list].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : Math.floor((s[mid - 1] + s[mid]) / 2);
};
const bump = (o, k, n = 1) => {
  o[k] = (o[k] || 0) + n;
};

// The figures of a window of entries. -> { window: { finished, live, groups, waiting, nowhere: { jobs, infra } },
//   machines: { name: { jobs, busyMs, infraMs, fallbacks, owner, failures, infra, byClass: { class: busyMs }, classJobs: { class: n } } },
//   classes:  { name: { preferred, total, ranThere, elsewhere: { machine: n }, fallbacks, failures, nowhere, medianWaitMs } } }
// Every entry of the window is in exactly one count: a gate (groups), a live job on no machine yet (waiting), a finished job that ran
// on no machine (nowhere), or a job of a machine (machines[..].jobs), so finished + live = groups + waiting + nowhere.jobs + the jobs of the machines.
// `fixed` (a fixedSinceOf map): the failures in it are not counted in `failures`. Left out, every failure counts: the plain rules.
export function splitStats(entries, keep = KEEP, fixed = new Map()) {
  const w = windowOf(entries, keep);
  const machines = {};
  const classes = {};
  const waits = {};
  const nowhere = { jobs: 0, infra: 0 };
  let waiting = 0;
  const machine = (name) => (machines[name] ??= { jobs: 0, busyMs: 0, infraMs: 0, fallbacks: 0, owner: 0, failures: 0, infra: 0, byClass: {}, classJobs: {} });
  const klass = (name) => (classes[name] ??= { preferred: null, total: 0, ranThere: 0, elsewhere: {}, fallbacks: 0, failures: 0, nowhere: 0, medianWaitMs: null });
  for (const e of w.all) {
    if (isGroup(e)) continue;
    const cls = e.class || 'other';
    for (const a of e.attempts) {
      const start = num(a.started);
      const end = num(a.ended);
      if (!a.machine || start === undefined || end === undefined) continue; // a live attempt adds no busy time
      const ms = Math.max(0, end - start);
      const m = machine(a.machine);
      m.busyMs += ms;
      if (a.outcome === 'infra') m.infraMs += ms;
      bump(m.byClass, cls, ms);
    }
    const on = machineOf(e);
    if (!on) {
      // it is on no machine: a live one waits for a place; a finished one ran nowhere (an infra failure that never got a machine)
      if (isLiveEntry(e)) waiting++;
      else {
        nowhere.jobs++;
        if (isInfra(e)) nowhere.infra++;
        klass(cls).nowhere++;
      }
      continue;
    }
    const m = machine(on);
    m.jobs++;
    bump(m.classJobs, cls);
    if (e.placement?.kind === 'fallback') m.fallbacks++;
    if (e.placement?.kind === 'owner') m.owner++;
    if (isFailure(e) && !fixed.has(e)) m.failures++;
    if (isInfra(e)) m.infra++;
    const c = klass(cls);
    c.preferred ??= e.placement?.preferred || null; // the newest entry that knows it (the window is newest first)
    c.total++;
    if (e.placement?.kind === 'fallback') c.fallbacks++;
    if (isFailure(e) && !fixed.has(e)) c.failures++;
    const waited = num(e.times?.started) !== undefined && num(e.times?.requested) !== undefined ? e.times.started - e.times.requested : undefined;
    if (waited !== undefined) (waits[cls] ??= []).push(waited);
  }
  // where each class ran, against its preferred machine (known once every entry has been seen), and the median wait
  for (const [name, c] of Object.entries(classes)) {
    for (const e of w.all) {
      if (isGroup(e) || (e.class || 'other') !== name) continue;
      const on = machineOf(e);
      if (!on) continue;
      if (c.preferred && on === c.preferred) c.ranThere++;
      else bump(c.elsewhere, on);
    }
    c.medianWaitMs = medianOf(waits[name] || []);
  }
  // `gone`: the live entries whose dispatcher is gone (they are in `window.live` and in the machines' counts, but nothing runs them)
  return { window: { finished: w.finished.length, live: w.live.length, groups: w.all.filter(isGroup).length, waiting, nowhere }, gone: w.live.filter(isGone).length, machines, classes };
}

// splitStats of one list of entries, worked out once per list (a new poll is a new list). The page's figures leave out the failures that
// are fixed since; `splitStats` alone keeps the plain counting rules (the shared fixture's table).
const statsCache = new WeakMap();
export function statsOf(entries) {
  if (!statsCache.has(entries)) statsCache.set(entries, splitStats(entries, KEEP, fixedSinceOf(entries)));
  return statsCache.get(entries);
}

// "last 100 finished + 3 live · Laptop 61 (3 fallback, 1 -Local) · Mac 34 · 3 ran nowhere · 1 waiting · 4 gates": the split in a line
// (the Job split row, the Overview). The parts add up to the window: the machines' jobs, the jobs that ran nowhere, the live ones still
// waiting for a machine, and the gates (which are no job of a machine).
export function splitSentence(stats, nameOf) {
  const w = stats.window;
  const rows = Object.entries(stats.machines).filter(([, m]) => m.jobs > 0).sort((a, b) => b[1].jobs - a[1].jobs || (a[0] < b[0] ? -1 : 1));
  if (!(w.finished + w.live)) return 'No jobs recorded yet.';
  const gone = stats.gone ?? 0; // a live entry whose dispatcher is gone is no live job: it is counted apart
  const live = w.live - gone;
  const head = `last ${w.finished} finished${live ? ` + ${live} live` : ''}`;
  const lost = gone ? `${gone} dispatcher gone` : '';
  if (!rows.length) return [`${head} · no job has run yet`, lost].filter(Boolean).join(' · ');
  const words = (m) => [m.fallbacks ? `${m.fallbacks} fallback` : '', m.owner ? `${m.owner} -Local` : ''].filter(Boolean).join(', ');
  return [
    head,
    ...rows.map(([k, m]) => `${nameOf(k)} ${m.jobs}${words(m) ? ` (${words(m)})` : ''}`),
    w.nowhere.jobs ? `${w.nowhere.jobs} ran nowhere` : '',
    w.waiting ? `${w.waiting} waiting` : '',
    w.groups ? `${w.groups} ${w.groups === 1 ? 'gate' : 'gates'}` : '',
    lost,
  ].filter(Boolean).join(' · ');
}

// "3 jobs ran nowhere (infra) · 4 gates": the jobs of the window that are in no machine's count, in words ('' when there are none).
export function nowhereWords(stats) {
  const { nowhere, groups } = stats.window;
  const n = nowhere.jobs;
  const why = nowhere.infra === n ? ' (infra)' : nowhere.infra ? ` (${nowhere.infra} infra)` : '';
  return [n ? `${n} ${n === 1 ? 'job' : 'jobs'} ran nowhere${why}` : '', groups ? `${groups} ${groups === 1 ? 'gate' : 'gates'}` : ''].filter(Boolean).join(' · ');
}

// The machine pane's line: "Last 100: 61 jobs here, 1h 52m busy; win-run 40 · gate 12". '' when nothing ran there.
export function machineLine(stats, key) {
  const m = stats.machines[key];
  if (!m || (!m.jobs && !m.busyMs)) return '';
  const classes = Object.entries(m.classJobs).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 4).map(([c, n]) => `${c} ${n}`);
  return `Last ${stats.window.finished}: ${m.jobs} ${m.jobs === 1 ? 'job' : 'jobs'} here, ${duration(m.busyMs / 1000) || '0s'} busy${classes.length ? `; ${classes.join(' · ')}` : ''}`;
}

// "Dispatching 3 jobs: Laptop 2, Mac 1": what a machine that runs the scheduler has live. '' when nothing is.
export function dispatchLine(entries, key, nameOf) {
  const mine = entries.filter((e) => isLiveEntry(e) && !isGroup(e) && e.originMachine === key);
  if (!mine.length) return '';
  const by = {};
  for (const e of mine) bump(by, machineOf(e) ? nameOf(machineOf(e)) : 'waiting');
  return `Dispatching ${mine.length} ${mine.length === 1 ? 'job' : 'jobs'}: ${Object.entries(by).map(([k, n]) => `${k} ${n}`).join(', ')}`;
}

// --- the Jobs pane's filters: machine (m), class (c), project (p), outcome (o), text (q), state (st), branch (b), wave (w)

// Besides the filters (state st, branch b, wave w), the pane keeps what it shows of them in the address: the tab t, the sort s and the
// group g. They are not filters (`filterActive` ignores them), but they travel together (`NO_JOBS`, the address and "Save view").
export const NO_FILTER = { m: '', c: '', p: '', o: '', q: '', st: '', b: '', w: '' };
export const NO_VIEW = { t: '', s: '', g: '' };
export const NO_JOBS = { ...NO_FILTER, ...NO_VIEW };
export const OUTCOME_FILTERS = ['ok', 'failed', 'infra', 'stopped'];
export const STATE_FILTERS = ['running', 'waiting', 'failed', 'done'];
export const JOBS_TABS = ['queue', 'history', 'split', 'steering'];
export const SORTS = ['default', 'newest', 'wait', 'duration', 'machine', 'branch', 'class'];
export const GROUPS = ['none', 'machine', 'branch', 'class', 'state'];
export const filterActive = (f) => Object.keys(NO_FILTER).some((k) => Boolean(f[k]));

// A live entry whose dispatcher process is gone: nothing updates it, so it is neither running nor waiting (the same test as model.js).
export const isGone = (e) => isLiveEntry(e) && (e.dispatcherGone === true || e.ownerAlive === false);
// The word the state filter and the groups use: `gone` (own section, never counted as running or waiting), `running`, `waiting`, `failed`
// (a failure that is no fail-first run and not fixed since: `fixed` is a fixedSinceOf map) or `done` (every other finished entry).
export function stateFilterOf(e, fixed) {
  if (isGone(e)) return 'gone';
  if (isLiveEntry(e)) return e.state === 'running' ? 'running' : 'waiting';
  return isFailure(e) && !fixed?.has(e) ? 'failed' : 'done';
}
// A branch is "project/worktree" (the Jobs filter `b`); an entry with only one of them has that one.
export const branchOf = (e) => [e.project, e.worktree].filter(Boolean).join('/');
const waveOf = (e) => (typeof e.wave === 'string' ? e.wave : '');

const searchText = (e, nameOf) => [e.label, e.kind, e.class, e.project, e.worktree, e.wave, e.command, e.id, nameOf(machineOf(e)), machineOf(e), ...e.attempts.flatMap((a) => [a.runId, a.machine])].filter(Boolean).join(' ').toLowerCase();

// `fixed`: a fixedSinceOf map, for the `failed` state (left out: no failure counts as fixed).
export function filterEntries(entries, f, nameOf = (x) => x, fixed = undefined) {
  const terms = (f.q || '').toLowerCase().split(/\s+/).filter(Boolean);
  return entries.filter((e) => {
    if (f.st && stateFilterOf(e, fixed) !== f.st) return false;
    if (f.m && machineOf(e) !== f.m) return false;
    if (f.c && e.class !== f.c) return false;
    if (f.p && e.project !== f.p) return false;
    if (f.b && branchOf(e) !== f.b) return false;
    if (f.w && waveOf(e) !== f.w) return false;
    if (f.o && !(f.o === 'failed' ? hasFailed(e) : e.outcome === f.o)) return false;
    if (!terms.length) return true;
    const hay = searchText(e, nameOf);
    return terms.every((t) => hay.includes(t));
  });
}

// What the filters can name: the machines the window ran on, its classes, projects, branches and waves (none when no entry has one).
export function facetsOf(entries) {
  const uniq = (list) => [...new Set(list.filter(Boolean))].sort();
  return { machines: uniq(entries.map(machineOf)), classes: uniq(entries.map((e) => e.class)), projects: uniq(entries.map((e) => e.project)), branches: uniq(entries.map(branchOf)), waves: uniq(entries.map(waveOf)) };
}

// --- the Jobs pane's sort (s) and groups (g)

const requestedOf = (e) => num(e.times?.requested) ?? num(e.updated);
const startedOf = (e) => num(e.times?.started) ?? num(e.attempts?.find((a) => num(a.started) !== undefined)?.started);
// How long an entry waited: a live one with no start yet has waited until `now`; any other, until it started. undefined: no request time, or
// it ended without ever starting.
function waitedMs(e, now) {
  const req = num(e.times?.requested);
  if (req === undefined) return undefined;
  const started = startedOf(e);
  if (started !== undefined) return Math.max(0, started - req);
  return isLiveEntry(e) ? Math.max(0, now - req) : undefined;
}
// How long it ran: a running one until `now`, a finished one until it ended. undefined: it never started.
function ranMs(e, now) {
  const started = startedOf(e);
  if (started === undefined) return undefined;
  const ended = num(e.times?.ended);
  if (ended !== undefined) return Math.max(0, ended - started);
  return e.state === 'running' ? Math.max(0, now - started) : undefined;
}
// Comparators: a missing value is always last, whichever the direction.
const byNumber = (get, dir) => (a, b) => {
  const x = get(a);
  const y = get(b);
  if (x === undefined || y === undefined) return x === y ? 0 : x === undefined ? 1 : -1;
  return dir * (x - y);
};
const byText = (get) => (a, b) => {
  const x = get(a) || '';
  const y = get(b) || '';
  if (!x || !y) return x === y ? 0 : !x ? 1 : -1;
  return x < y ? -1 : x > y ? 1 : 0;
};
const DEFAULT_RANK = { running: 0, waiting: 1, failed: 2, done: 2, gone: 3 };

// A new list in the sort's order. `sort`: '' or 'default' (running, longest elapsed first; waiting, longest wait first; finished, newest
// first), 'newest' (by request time), 'wait' (longest wait first), 'duration' (longest run first), 'machine', 'branch' or 'class'. Ties:
// the newest request first, then the key, so the order never depends on the order of the input. opts: { now, nameOf }.
export function sortEntries(entries, sort, { now = 0, nameOf = (x) => x } = {}) {
  const requested = byNumber(requestedOf, -1);
  const key = byText((e) => e.key || e.id);
  const main = {
    newest: () => 0,
    wait: byNumber((e) => waitedMs(e, now), -1),
    duration: byNumber((e) => ranMs(e, now), -1),
    machine: byText((e) => nameOf(machineOf(e))),
    branch: byText(branchOf),
    class: byText((e) => e.class),
  }[sort];
  const rank = (e) => DEFAULT_RANK[stateFilterOf(e)];
  const within = {
    0: byNumber(startedOf, 1), // longest elapsed first
    1: byNumber(requestedOf, 1), // longest wait first
    2: byNumber(endedOf, -1), // newest first
    3: byNumber((e) => num(e.updated), 1), // the longest silent first
  };
  const order = main
    ? (a, b) => main(a, b) || requested(a, b) || key(a, b)
    : (a, b) => rank(a) - rank(b) || within[rank(a)](a, b) || requested(a, b) || key(a, b);
  return [...entries].sort(order);
}

const GROUP_KEY = {
  machine: (e, nameOf) => ({ id: machineOf(e) || '', label: machineOf(e) ? nameOf(machineOf(e)) : isLiveEntry(e) ? 'no machine yet' : 'ran nowhere' }),
  branch: (e) => ({ id: branchOf(e), label: branchOf(e) || 'no branch' }),
  class: (e) => ({ id: e.class || '', label: e.class || 'no class' }),
};
const STATE_LABEL = { running: 'Running', waiting: 'Waiting', failed: 'Failed', done: 'Done' };
const STATE_ORDER = ['running', 'waiting', 'failed', 'done', 'gone'];

// Entries (already sorted) cut into groups: [{ id, label, entries }]. `group`: 'machine', 'branch', 'class' or 'state'; anything else is
// one list (no group). Groups are in the order of their label (the entries without a value last); the states in the order of the default
// sort. Within a group the order of the input stays. A gone entry has no group of its own here: the pane lists those apart.
export function groupEntries(entries, group, nameOf = (x) => x, fixed = undefined) {
  if (!(group in GROUP_KEY) && group !== 'state') return [{ id: '', label: '', entries }];
  const groups = new Map();
  for (const e of entries) {
    const g = group === 'state' ? { id: stateFilterOf(e, fixed), label: STATE_LABEL[stateFilterOf(e, fixed)] ?? 'Dispatcher gone' } : GROUP_KEY[group](e, nameOf);
    if (!groups.has(g.id)) groups.set(g.id, { ...g, entries: [] });
    groups.get(g.id).entries.push(e);
  }
  const list = [...groups.values()];
  if (group === 'state') return list.sort((a, b) => STATE_ORDER.indexOf(a.id) - STATE_ORDER.indexOf(b.id));
  return list.sort((a, b) => (!a.id || !b.id ? (a.id ? -1 : b.id ? 1 : 0) : a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
}

// --- words

const KIND_WORDS = { fastest: 'fastest free', only: 'only machine for this class', pinned: 'pinned to a machine', fallback: 'fallback', owner: 'this machine was asked for', direct: 'direct run, no placement', fixed: 'work only this machine does' };

// How the scheduler chose the machine, in words: the reason it gave, else the kind's own words.
export function placementWords(e) {
  const p = e.placement;
  if (!p) return '';
  const reason = p.reason || '';
  // the producer's laptop wait estimate, when its reason does not already say it
  const estimate = estimateWords(e);
  const said = estimate && /~\s*\d/.test(reason) ? '' : estimate;
  const words = p.kind === 'fallback' ? (reason ? `fallback: ${reason}` : 'fallback') : reason || KIND_WORDS[p.kind] || '';
  return [words, said].filter(Boolean).join(' · ');
}

// "Laptop busy flag · Mac slot taken": the machines passed over and why.
export const skippedWords = (e, nameOf) => (e.placement?.skipped || []).map((s) => `${nameOf(s.machine)} ${s.why}`.trim()).join(' · ');

// A wait in words: "2 of 3 · Laptop busy flag · Mac unreachable since 14:02, 12m". `now`: the page clock (ms).
export function waitWords(e, nameOf, now) {
  const w = e.wait;
  if (!w) return '';
  const place = w.position && w.of ? `${w.position} of ${w.of}` : '';
  const why = (w.machines || []).map((m) => (Number.isFinite(m.downSince) ? `${nameOf(m.machine)} unreachable since ${clockShort(m.downSince)}${now ? `, ${coarse(Math.max(0, (now - m.downSince) / 1000))}` : ''}` : `${nameOf(m.machine)} ${m.why || ''}`.trim()));
  return [place, ...why].filter(Boolean).join(' · ');
}

export const waitSince = (e) => num(e.wait?.since) ?? num(e.times?.requested);

// What a machine's `why` in a wait says, as one word: the scheduler's text is short and free ("busy flag", "held for a gate",
// "slot taken", "exclusive job running"), so this reads it by keywords. 'other' keeps the scheduler's own words on show.
export function reasonKind(why) {
  const t = String(why || '');
  if (/unreachable|down since|offline/i.test(t)) return 'unreachable';
  if (/exclusive/i.test(t)) return 'exclusive';
  if (/held|hold|reserved|gate|lease/i.test(t)) return 'held';
  if (/full|slot|busy|cap\b|cpu|mem|load|no room|taken/i.test(t)) return 'full';
  return 'other';
}

// Why an entry waits, per machine, in words: "Mac unreachable since 14:02 · Laptop held for a gate". `kinds`: the reason words
// (unreachable, exclusive, held, full, other), each once, in the order of the machines.
export function waitReasons(e, nameOf) {
  const parts = [];
  const kinds = [];
  for (const m of e.wait?.machines || []) {
    const down = Number.isFinite(m.downSince) || /unreachable/i.test(m.why || '');
    const kind = down ? 'unreachable' : reasonKind(m.why);
    if (!kinds.includes(kind)) kinds.push(kind);
    parts.push(down ? `${nameOf(m.machine)} unreachable${Number.isFinite(m.downSince) ? ` since ${clockShort(m.downSince)}` : ''}` : `${nameOf(m.machine)} ${m.why || ''}`.trim());
  }
  return { text: parts.join(' · '), kinds };
}

// A waiting entry that has waited over WAIT_ALERT_MS, whatever the reason (a machine unreachable, held for a gate, full, exclusive, none
// given): the thing worth a look. -> { waitedSec, text, kinds, overDesktopLimit } | null. `overDesktopLimit`: past the limit after which the
// dispatching machine should take the job (desktopWaitMs). An entry whose dispatcher process is gone (`ownerAlive === false`) waits for
// nobody: it is no wait (the "dispatcher gone" row says it).
export function longWait(e, nameOf, now) {
  if (e.state !== 'waiting' && e.state !== 'queued') return null;
  if (e.ownerAlive === false) return null;
  const since = waitSince(e);
  if (since === undefined || now - since < WAIT_ALERT_MS) return null;
  const why = waitReasons(e, nameOf);
  return { waitedSec: (now - since) / 1000, text: why.text || 'no reason in the journal', kinds: why.kinds, overDesktopLimit: now - since > desktopWaitMs() };
}

// "laptop wait ~35 min" from the optional `placement.waitEstimateMin` (the producer's estimate when it chose the machine), else ''.
export const estimateWords = (e) => (num(e.placement?.waitEstimateMin) !== undefined ? `${steering.waitEstimateLabel} ~${Math.round(e.placement.waitEstimateMin)} min` : '');

// Is the dispatcher of a live entry still there, in words. The collector cannot always tell (no start time in the file, no process
// snapshot, a machine it does not map): `ownerAlive` is then missing, and that is "not known", never "gone".
export const dispatcherWords = (e) => (e.ownerAlive === true ? 'dispatcher running' : e.ownerAlive === false ? 'dispatcher gone' : 'dispatcher not known');

// What the sources' counters say about the folders read, as notes: files skipped, and the read that stopped at its time budget.
// The notes the collector put on its machine's pane (an origin name no machine maps, a pidStart that is no time) are repeated here: they
// say why a dispatcher shows "not known".
const JOURNAL_NOTES = new Set(['job-journal-origin', 'job-journal-start']);
export function sourceNotes(sources, machines = []) {
  const notes = [];
  for (const s of sources) {
    const m = machines.find((x) => x.id === s.machine);
    for (const n of m?.notes || []) if (JOURNAL_NOTES.has(n.id) && n.value) notes.push(`${m.name || m.id}: ${n.value}.`);
    const k = s.skipped || {};
    const parts = [k.bad ? `${k.bad} unreadable` : '', k.big ? `${k.big} too big` : '', k.unknownSchema ? `${k.unknownSchema} of an unknown schema` : ''].filter(Boolean);
    if (parts.length) notes.push(`${s.name || 'job-journal'}: files skipped (${parts.join(', ')}).`);
    if (k.more) notes.push(`${s.name || 'job-journal'}: the read hit its time budget, so older jobs may be missing from this view.`);
  }
  return notes;
}

// The state of an entry as a word: "Running", "Waiting", "Done", "Failed · exit 101", "Time limit reached", "Infra failure", "Stopped".
export function outcomeWords(e) {
  if (e.state === 'running') return 'Running';
  if (e.state === 'waiting') return 'Waiting';
  if (e.state === 'queued') return 'Queued';
  switch (e.outcome) {
    case 'ok':
      return e.expect === 'fail' ? 'Fail-first run passed' : 'Done';
    case 'failed': {
      const word = e.expect === 'fail' ? 'Failed as expected' : 'Failed';
      return Number.isInteger(e.exit) ? `${word} · exit ${e.exit}` : word;
    }
    case 'limit':
      return 'Time limit reached';
    case 'infra':
      return 'Infra failure';
    case 'stopped':
      return 'Stopped';
    default:
      return e.state === 'done' ? 'Done' : e.state === 'stopped' ? 'Stopped' : 'Failed';
  }
}

// The same for a row's right column, short: "done", "failed · exit 101", "failed as expected · exit 1", "infra", "time limit", "stopped".
export function shortOutcome(e) {
  if (isExpectedFail(e)) return Number.isInteger(e.exit) ? `failed as expected · exit ${e.exit}` : 'failed as expected';
  if (e.outcome === 'failed') return Number.isInteger(e.exit) ? `failed · exit ${e.exit}` : 'failed';
  if (e.outcome === 'limit') return 'time limit';
  if (e.outcome === 'ok') return 'done';
  return e.outcome || e.state;
}

// The tone a finished entry reads in: failure red, infra amber, done green, stopped grey. A fail-first run that failed is grey (it did
// what it was meant to), one that passed amber (the test did not catch the bug).
export const outcomeTone = (e) => (isFailure(e) ? 'red' : isInfra(e) || isFailPassed(e) ? 'orange' : isExpectedFail(e) ? 'gray' : e.outcome === 'ok' || e.state === 'done' ? 'green' : 'gray');

// The word badges of a row: `failed as expected` (grey) or `fail-first run passed` (amber), `fallback` and `-Local` (grey, the
// policy's words), `retried` (more than one attempt), `infra`.
export function badgesOf(e) {
  const out = [];
  if (isExpectedFail(e)) out.push({ text: 'failed as expected', tone: '' });
  if (isFailPassed(e)) out.push({ text: 'fail-first run passed', tone: 'orange' });
  if (e.placement?.kind === 'fallback') out.push({ text: 'fallback', tone: '' });
  if (e.placement?.kind === 'owner') out.push({ text: '-Local', tone: '' });
  if (e.attempts.length > 1) out.push({ text: 'retried', tone: '' });
  if (isInfra(e) || (e.attempts.some((a) => a.outcome === 'infra') && e.state === 'running')) out.push({ text: 'infra', tone: 'orange' });
  return out;
}

// "fixed since 14:02": the neutral word of a failure that a later run (`pass`, an entry) of the same command passed.
export const fixedWords = (pass) => `fixed since ${clockShort(pass.times.ended)}`;

// --- what a job needed, what the machine had, what the attempt used (all optional: a missing figure says nothing)

const gbWords = (n) => `${Number(n.toFixed(1))} GB`;
const mbWords = (mb) => (mb >= 1024 ? gbWords(mb / 1024) : `${Math.round(mb)} MB`);
const threadsWords = (n) => `${n} ${n === 1 ? 'thread' : 'threads'}`;
const figure = (v) => (num(v) !== undefined && v >= 0 ? v : undefined);

// "needs 6 GB · 16 threads · exclusive" (what the scheduler reserved for the job), '' when it recorded nothing.
export function needWords(e) {
  const n = e.placement?.need;
  if (!n) return '';
  const parts = [figure(n.memGb) !== undefined ? gbWords(n.memGb) : '', figure(n.threads) !== undefined ? threadsWords(n.threads) : '', n.exclusive === true ? 'exclusive' : ''].filter(Boolean);
  return parts.length ? `needs ${parts.join(' · ')}` : '';
}

// "room 14 GB · 20 threads · 1 of 4 jobs" (what the chosen machine had free when the job was admitted, before it), '' when unknown.
export function roomWords(e) {
  const r = e.placement?.room;
  if (!r) return '';
  const jobs = figure(r.jobs) !== undefined && figure(r.cap) !== undefined ? `${r.jobs} of ${r.cap} jobs` : '';
  const parts = [figure(r.memGb) !== undefined ? gbWords(r.memGb) : '', figure(r.threads) !== undefined ? threadsWords(r.threads) : '', jobs].filter(Boolean);
  return parts.length ? `room ${parts.join(' · ')}` : '';
}

// Did the attempt hold more memory than the job reserved? false when either figure is missing.
// A need of 0 GB is no need (the scheduler rounds small needs down to 0): nothing is "above" it.
export const peakOverNeed = (e, a) => figure(a.peakMemMb) !== undefined && figure(e.placement?.need?.memGb) > 0 && a.peakMemMb / 1024 > e.placement.need.memGb;

// " · 16 threads · peak 3.2 GB" for an attempt line ('' when it has neither figure); a peak above the need says so.
const usageWords = (e, a) => {
  const parts = [figure(a.threads) !== undefined ? threadsWords(a.threads) : '', figure(a.peakMemMb) !== undefined ? `peak ${mbWords(a.peakMemMb)}${peakOverNeed(e, a) ? ` (above its ${gbWords(e.placement.need.memGb)} need)` : ''}` : ''].filter(Boolean);
  return parts.length ? ` · ${parts.join(' · ')}` : '';
};

const attemptWords = (a, i, nameOf, now, e) => `${attemptCore(a, i, nameOf, now)}${usageWords(e, a)}`;

const attemptCore = (a, i, nameOf, now) => {
  const start = num(a.started);
  const end = num(a.ended);
  const took = start !== undefined ? duration(Math.max(0, ((end ?? now) - start) / 1000)) : '';
  const head = `Attempt ${a.n ?? i + 1} on ${nameOf(a.machine) || 'an unknown machine'}`;
  const exit = Number.isInteger(a.exit) ? `exit ${a.exit}` : '';
  switch (a.outcome) {
    case 'running':
      return `${head} · running ${took}`.trim();
    case 'ok':
      return [head, took, exit || 'exit 0'].filter(Boolean).join(' · ');
    case 'infra':
      return [head, took ? `dropped after ${took}` : 'dropped', `infra${a.reason ? `: ${a.reason}` : ''}`].join(' · ');
    case 'limit':
      return [head, took, 'time limit reached'].filter(Boolean).join(' · ');
    case 'stopped':
      return [head, took ? `stopped after ${took}` : 'stopped', a.reason].filter(Boolean).join(' · ');
    default:
      return [head, took, `failed${exit ? `, ${exit}` : ''}`, a.reason].filter(Boolean).join(' · ');
  }
};

// The timeline of an entry, in text: requested, the wait, each attempt, the end. -> [{ at (ms | null), text, tone }]
export function timelineOf(e, nameOf, now) {
  const steps = [];
  const requested = num(e.times?.requested);
  const started = num(e.times?.started) ?? num(e.attempts[0]?.started);
  if (requested !== undefined) steps.push({ at: requested, text: 'Requested', tone: '' });
  if (isLiveEntry(e) && started === undefined) {
    const since = waitSince(e);
    const reasons = waitWords(e, nameOf, now);
    steps.push({ at: since ?? null, text: `Waiting ${since !== undefined ? duration(Math.max(0, (now - since) / 1000)) : ''}${reasons ? ` · ${reasons}` : ''}`.replace(/\s+/g, ' ').trim(), tone: 'orange' });
  } else if (requested !== undefined && started !== undefined) {
    const waited = (started - requested) / 1000;
    const reasons = waitWords(e, nameOf, now);
    if (waited >= 1 || reasons) steps.push({ at: requested, text: `Waited ${duration(Math.max(0, waited))}${reasons ? ` · ${reasons}` : ''}`, tone: '' });
  }
  const wanted = isExpectedFail(e); // the failed attempt of a fail-first run is not red
  e.attempts.forEach((a, i) => {
    const tone = a.outcome === 'infra' ? 'orange' : (a.outcome === 'failed' && !wanted) || a.outcome === 'limit' ? 'red' : '';
    steps.push({ at: num(a.started) ?? null, text: attemptWords(a, i, nameOf, now, e), tone: tone || (peakOverNeed(e, a) ? 'orange' : '') });
  });
  const ended = num(e.times?.ended);
  if (!isLiveEntry(e)) {
    const total = requested !== undefined && ended !== undefined ? ` · ${duration(Math.max(0, (ended - requested) / 1000))} from request to end` : '';
    steps.push({ at: ended ?? null, text: `${outcomeWords(e)}${total}`, tone: outcomeTone(e) === 'green' ? '' : outcomeTone(e) });
  }
  return steps;
}
