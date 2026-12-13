// The job journal (docs/job-journal.md): cleaning an entry, and joining the entries with the machines' process rows.
//
// A scheduler writes one JSON file per job; the `job-journal` collector reads them. Here:
//   cleanEntry       one parsed file -> an entry (the collector converts times and machine names through `opts`)
//   normalizeJournal what a collector's `journal` result may hold (bounded again, so a custom collector cannot break the page)
//   chains           per job object: the command lines and process ids the join needs (the policy removes them from the job)
//   joinJournal      entries <-> process rows: links, folds, the job policy's verdict (D10 of the plan), the machine a job ran on

import { str, num } from './clean.mjs';
import { compile, test, fill } from './template.mjs';
import { journalVerdict } from './policy.mjs';

export const SCHEMA = 'job-journal/1';
export const MAX_FILE_BYTES = 16 * 1024;
export const MAX_KEEP = 200;
export const MAX_ENTRIES = MAX_KEEP + 30; // the newest `keep` finished entries and the live ones, at most, per result
const MAX_RAW_ENTRIES = 1000; // how many items of a collector's list are looked at, whatever they hold
export const ENTRY_ID = /^[A-Za-z0-9._-]{1,80}$/;
export const LIVE_STATES = new Set(['queued', 'waiting', 'running']);
const STATES = new Set([...LIVE_STATES, 'done', 'failed', 'stopped']);
const OUTCOMES = new Set(['ok', 'failed', 'limit', 'infra', 'stopped']);
const ATTEMPT_OUTCOMES = new Set(['running', ...OUTCOMES]);
const PLACEMENTS = new Set(['fastest', 'only', 'pinned', 'fallback', 'owner', 'direct', 'fixed']);
const same = (x) => x;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const int = (v) => (Number.isInteger(v) ? v : undefined);
const pid = (v) => (Number.isInteger(v) && v >= 1 ? v : undefined);
const time = (conv, v) => {
  const t = num(v);
  return t !== undefined && t >= 0 ? conv(t) : undefined;
};
// A list of at most `max` cleaned items; items that clean to nothing are dropped.
const items = (v, max, f) => (Array.isArray(v) ? v.slice(0, max).map(f).filter((x) => x !== undefined) : []);

function proc(v, conv) {
  if (!isObj(v)) return undefined;
  return { pid: pid(v.pid), pidStart: time(conv, v.pidStart) };
}

function wait(w, opts) {
  if (!isObj(w)) return null;
  return {
    since: time(opts.time, w.since),
    position: int(w.position),
    of: int(w.of),
    machines: items(w.machines, 8, (m) => (isObj(m) && str(m.machine, 40) ? { machine: opts.machine(str(m.machine, 40)), why: str(m.why, 60) ?? '', downSince: time(opts.time, m.downSince) } : undefined)),
  };
}

function placement(p, opts) {
  if (!isObj(p)) return null;
  const name = (v) => (str(v, 40) ? opts.machine(str(v, 40)) : undefined);
  return {
    kind: PLACEMENTS.has(p.kind) ? p.kind : undefined,
    machine: name(p.machine),
    preferred: name(p.preferred),
    reason: str(p.reason, 200),
    skipped: items(p.skipped, 8, (s) => (isObj(s) && name(s.machine) ? { machine: name(s.machine), why: str(s.why, 60) ?? '' } : undefined)),
    // optional figures: no key at all when the writer gave none
    ...(need(p.need) ? { need: need(p.need) } : {}),
    ...(room(p.room) ? { room: room(p.room) } : {}),
  };
}

// A non-negative finite number, or undefined: the figures of `need` and `room` that a scheduler may leave out.
const amount = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);
// What the job reserved: { memGb, threads, exclusive }. undefined when it holds none of them.
function need(v) {
  if (!isObj(v)) return undefined;
  const out = { memGb: amount(v.memGb), threads: amount(v.threads), exclusive: v.exclusive === true ? true : undefined };
  return Object.values(out).some((x) => x !== undefined) ? out : undefined;
}
// What the machine had free when the job was admitted: { memGb, threads, jobs, cap, memFreeGb }.
function room(v) {
  if (!isObj(v)) return undefined;
  const out = { memGb: amount(v.memGb), threads: amount(v.threads), jobs: amount(v.jobs), cap: amount(v.cap), memFreeGb: amount(v.memFreeGb) };
  return Object.values(out).some((x) => x !== undefined) ? out : undefined;
}

function attempt(a, opts) {
  if (!isObj(a)) return undefined;
  return {
    n: int(a.n),
    machine: str(a.machine, 40) ? opts.machine(str(a.machine, 40)) : undefined,
    started: time(opts.time, a.started),
    ended: time(opts.time, a.ended),
    outcome: ATTEMPT_OUTCOMES.has(a.outcome) ? a.outcome : undefined,
    exit: int(a.exit),
    reason: str(a.reason, 200),
    runId: str(a.runId, 80),
    log: str(a.log, 300),
    link: items(a.link, 4, (l) => (typeof l === 'string' && l.length >= 6 && l.length <= 120 && !/[\u0000-\u001f\u007f]/.test(l) ? l : undefined)),
    // optional figures: no key at all when the writer gave none
    ...(amount(a.threads) !== undefined ? { threads: amount(a.threads) } : {}),
    ...(amount(a.peakMemMb) !== undefined ? { peakMemMb: amount(a.peakMemMb) } : {}),
  };
}

// A `state` word this reader does not know: a newer writer's entry, to be counted like another schema, not as a broken file.
export const hasUnknownState = (raw) => isObj(raw) && typeof raw.state === 'string' && !STATES.has(raw.state);

// One parsed journal file -> an entry, or null when it is not a valid job-journal/1 entry. The caller has checked `schema`.
// opts: { time(t) -> t converted, machine(name) -> name mapped }. The result holds only the fields of the schema.
export function cleanEntry(raw, opts = { time: same, machine: same }) {
  if (!isObj(raw) || typeof raw.id !== 'string' || !ENTRY_ID.test(raw.id) || !STATES.has(raw.state)) return null;
  if (!isObj(raw.origin) || !str(raw.origin.machine, 40)) return null;
  const parent = typeof raw.parent === 'string' && ENTRY_ID.test(raw.parent) ? raw.parent : null;
  const origin = proc(raw.origin, opts.time);
  const times = isObj(raw.times) ? raw.times : {};
  return {
    id: raw.id,
    parent,
    kind: str(raw.kind, 20) || 'run',
    label: str(raw.label, 200) || raw.id,
    command: str(raw.command, 1500),
    class: str(raw.class, 40),
    project: str(raw.project, 80),
    worktree: str(raw.worktree, 80),
    origin: { machine: opts.machine(str(raw.origin.machine, 40)), ...origin },
    owner: proc(raw.owner, opts.time) ?? origin,
    state: raw.state,
    wait: wait(raw.wait, opts),
    placement: placement(raw.placement, opts),
    times: { requested: time(opts.time, times.requested), started: time(opts.time, times.started), ended: time(opts.time, times.ended) },
    attempts: items(raw.attempts, 20, (a) => attempt(a, opts)),
    exit: int(raw.exit) ?? null,
    outcome: OUTCOMES.has(raw.outcome) ? raw.outcome : null,
    updated: time(opts.time, raw.updated),
    adopted: raw.adopted === true ? true : undefined,
    expect: raw.expect === 'fail' ? 'fail' : undefined,
  };
}

// What the collector adds to an entry on the machine that dispatched it: is the process still there (undefined: it cannot tell).
const alive = (v) => (typeof v === 'boolean' ? v : undefined);

// A collector's `journal` result: { origin, entries, skipped } -> the same, bounded. Entries were converted by the collector.
export function normalizeJournal(j) {
  const skipped = isObj(j.skipped) ? j.skipped : {};
  const entries = [];
  const seen = new Set();
  // The live entries come first: a long list cut at the cap loses finished ones, never a job that still runs.
  const given = Array.isArray(j.entries) ? j.entries : [];
  const isLive = (e) => isObj(e) && LIVE_STATES.has(e.state);
  const head = given.slice(0, MAX_RAW_ENTRIES);
  for (const e of [...head.filter(isLive), ...head.filter((x) => !isLive(x))]) {
    if (entries.length >= MAX_ENTRIES) break;
    const clean = cleanEntry(e);
    if (clean && !seen.has(clean.id)) {
      seen.add(clean.id);
      entries.push({ ...clean, ownerAlive: alive(e.ownerAlive), originAlive: alive(e.originAlive) });
    }
  }
  return { origin: str(j.origin, 40) ?? '', entries, skipped: { unknownSchema: int(skipped.unknownSchema) ?? 0, bad: int(skipped.bad) ?? 0, big: int(skipped.big) ?? 0, more: int(skipped.more) ?? 0 } };
}

// --- chains: what the join needs of a job, kept in memory next to the job object (the job loses policyText and pids on the way)

const chainOf = new WeakMap();

// Before the policy: [{ texts, pids, ancestors }], one per job in the same order.
export const chainFacts = (jobs) => jobs.map((j) => ({ texts: j.policyText || [], pids: j.pids || [], ancestors: j.ancestorPids || [] }));
// After the policy and any copying of the jobs: ties each job object to its facts.
export function keepChains(jobs, facts) {
  jobs.forEach((j, i) => chainOf.set(j, facts[i]));
}

// --- the join

const liveEntry = (e) => LIVE_STATES.has(e.state);
// Is `needle` in `text` as a whole word? The characters just before and after must not be ones an id is made of, so the link
// `build-1` does not tie a row that carries `build-12`. A plain text search: nothing from a file becomes a pattern.
const ID_CHAR = /[A-Za-z0-9._-]/;
function hasToken(text, needle) {
  for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + 1)) {
    const before = at === 0 ? '' : text[at - 1];
    const after = text[at + needle.length] ?? '';
    if (!ID_CHAR.test(before) && !ID_CHAR.test(after)) return true;
  }
  return false;
}
const answers = (m) => m.status === 'online' || m.status === 'degraded';
const liveAttempt = (e) => e.attempts.findLast((a) => a.outcome === 'running' && a.ended === undefined);
// The machine a job runs on, or ran on. A live job is on the machine of its running attempt: between two attempts (the first was
// dropped, the next is not placed yet) it is on none. A finished job ran on the machine of its newest attempt; one with no attempt
// (queued, a group) has none. The page's machineOf (public/journal-model.js) is the same rule.
const lastMachine = (e) => (liveEntry(e) ? liveAttempt(e)?.machine : e.attempts.at(-1)?.machine) ?? null;

// The worktree label of a journal entry's `worktree` text, through the project's own pattern (`app-wt-docs` -> `docs`), so a journal
// row groups with the `processes` rows of the same worktree. The folder text is tested the way a path component is: after a separator.
const patterns = new Map();
function compiled(source) {
  if (!patterns.has(source)) {
    let re = null;
    try {
      re = compile(source, 'projectPatterns');
    } catch {
      /* a pattern the processes collector refuses is refused there; here it is only skipped */
    }
    if (patterns.size > 200) patterns.clear();
    patterns.set(source, re);
  }
  return patterns.get(source);
}

function worktreeLabel(states, projectId, worktree) {
  if (!projectId || !worktree) return worktree;
  for (const m of states) {
    for (const c of m.collectors || []) {
      if (c.id !== 'processes') continue;
      for (const p of c.options?.projectPatterns || []) {
        if (p.projectId !== projectId || typeof p.match !== 'string') continue;
        const re = compiled(p.match);
        const r = re && test(re, `/${worktree}`);
        if (r?.ok) return fill(p.worktree ?? p.label ?? '', r.groups) || worktree;
      }
    }
  }
  return worktree;
}

// states: the poller's machine states ({ cfg, status, collectors, view.jobs, journals }). Returns
//   { entries, sources, patches }  patches: Map(machine id -> Map(job id -> { journalId?, foldedInto?, policy? })), applied by the poller's snapshot.
// `policy: null` in a patch removes the job's verdict.
export function joinJournal(states) {
  const byId = new Map(states.map((m) => [m.cfg.id, m]));
  const patches = new Map();
  const patch = (machine, jobId) => {
    if (!patches.has(machine)) patches.set(machine, new Map());
    const per = patches.get(machine);
    if (!per.has(jobId)) per.set(jobId, {});
    return per.get(jobId);
  };
  const ctx = { states, byId, patch, linked: new Set(), folded: new Set(), dispatchers: new Map() };
  const sources = [];
  const work = [];
  for (const m of states) {
    for (const j of m.journals || []) {
      sources.push({ machine: m.cfg.id, name: j.name, ok: j.ok, error: j.error, entries: j.entries.length, live: j.entries.filter(liveEntry).length, skipped: j.skipped });
      for (const e of j.entries) work.push({ e, m, j });
    }
  }
  // A process row holds a gate and the jobs it started: the row is folded into the job (the more specific entry) first.
  const order = [...work.filter((w) => w.e.kind !== 'group'), ...work.filter((w) => w.e.kind === 'group')];
  // The live dispatchers of each machine: `<machine>/<pid>` -> the key of the entry that holds the pid (the more specific entry first).
  for (const w of order) {
    if (!liveEntry(w.e)) continue;
    for (const p of livePids(w.e)) {
      const at = `${w.m.cfg.id}/${p}`;
      if (!ctx.dispatchers.has(at)) ctx.dispatchers.set(at, entryKey(w.m, w.j, w.e));
    }
  }
  const served = new Map(order.map((w) => [w, serve(w.e, w.m, w.j, ctx)]));
  const entries = work.map((w) => served.get(w));
  entries.sort((a, b) => (b.times.requested ?? b.updated ?? 0) - (a.times.requested ?? a.updated ?? 0));
  foldDecoys(byId, entries, ctx);
  return { entries, sources, patches };
}

// The path of the program a command line starts: `"C:\a b\x.exe" -n 3` and `/opt/x -n 3` give the part before the arguments.
const programOf = (cmd) => (/^\s*"([^"]*)"/.exec(cmd) ?? /^\s*(\S*)/.exec(cmd))?.[1] ?? '';
const TARGET_IMAGE = /[\\/]target[\\/]/i;

// A decoy: a process row on a machine where the scheduler runs a job right now, that is no part of any job (no run id or journal id in
// its command chain, not below a dispatcher) and is a bare program under a `target` folder (the default rule's "test binary") that no
// project's worktree pattern names. A test of the scheduler's own runner starts such a process on purpose (a copy of a system program
// named `target\leftover.exe` in a throw-away worktree) to check that the runner stops strays. The row is folded into the newest job that
// runs on that machine, with that job's verdict, and leaves the lists: it is the job's surroundings, not a job of its own. With no
// journaled job running on the machine (or the row linked, folded, or named by a worktree pattern) nothing changes, so a real stray
// build or test binary still shows as its own row, and is still judged by the job policy.
function foldDecoys(byId, entries, ctx) {
  const running = new Map(); // machine id -> the newest live job (leaf) whose running attempt is on it
  for (const e of entries) {
    if (!liveEntry(e) || e.kind === 'group' || !e.ranOn || running.has(e.ranOn)) continue;
    running.set(e.ranOn, e);
  }
  for (const [machine, e] of running) {
    const m = byId.get(machine);
    if (!m || !answers(m)) continue;
    for (const job of m.view.jobs) {
      const facts = chainOf.get(job);
      const key = `${machine}/${job.id}`;
      if (!facts || job.worktree || ctx.linked.has(key) || ctx.folded.has(key) || !TARGET_IMAGE.test(programOf(facts.texts[0] ?? ''))) continue;
      ctx.folded.add(key);
      const p = ctx.patch(machine, job.id);
      p.foldedInto = e.key;
      if (job.policy) p.policy = journalVerdict(e);
    }
  }
}

const entryKey = (origin, source, e) => `${origin.cfg.id}/${source.name}/${e.id}`;
// The pids of an entry's dispatcher that are alive by the collector's check (an `undefined` answer is not alive: see below).
const livePids = (e) => [e.originAlive ? e.origin.pid : undefined, e.ownerAlive ? e.owner.pid : undefined].filter((p) => p !== undefined);

function serve(e, origin, source, ctx) {
  const { states, byId, patch } = ctx;
  const out = { ...e, key: entryKey(origin, source, e), originMachine: origin.cfg.id, originStatus: origin.status, projectId: source.projectId, ranOn: null, ranOnStatus: null, links: [], folded: [], dispatcherGone: false };
  out.worktree = worktreeLabel(states, out.projectId, e.worktree);
  const target = byId.get(lastMachine(e));
  if (target) {
    out.ranOn = target.cfg.id;
    out.ranOnStatus = target.status;
  }
  if (!liveEntry(e)) return out;
  out.dispatcherGone = e.ownerAlive === false;
  const verdict = journalVerdict(e);
  // D10: a row the scheduler placed takes its verdict from the entry. Only a row that has a verdict is changed.
  const judge = (job, p) => {
    if (job.policy && !('policy' in p)) p.policy = verdict;
  };
  // 1. links: the running jobs of the machine the live attempt runs on whose command chain holds one of its link strings
  const attemptNow = liveAttempt(e);
  const linkTarget = attemptNow && byId.get(attemptNow.machine);
  if (linkTarget && answers(linkTarget) && attemptNow.link.length) {
    for (const job of linkTarget.view.jobs) {
      const facts = chainOf.get(job);
      const key = `${linkTarget.cfg.id}/${job.id}`;
      if (!facts || ctx.linked.has(key) || !facts.texts.some((t) => attemptNow.link.some((l) => hasToken(t, l)))) continue;
      ctx.linked.add(key);
      const p = patch(linkTarget.cfg.id, job.id);
      p.journalId = out.key;
      judge(job, p);
      out.links.push({ machine: linkTarget.cfg.id, jobId: job.id });
    }
  }
  // 2. folds: on the origin machine, the rows whose process set holds the entry's live dispatcher. The collector has already
  // refused a recycled pid (one that started at another time than the entry says): originAlive and ownerAlive are false then.
  // An `undefined` liveness (no start time, a start that is no time, an origin name that is not this machine's id, no process
  // snapshot) also blocks folding: only a pid that is told alive folds or links anything.
  if (answers(origin)) {
    const pids = new Set(livePids(e));
    if (pids.size) {
      for (const job of origin.view.jobs) {
        const facts = chainOf.get(job);
        if (!facts) continue;
        const key = `${origin.cfg.id}/${job.id}`;
        if (facts.pids.some((p) => pids.has(p))) {
          out.folded.push({ machine: origin.cfg.id, jobId: job.id });
          if (ctx.folded.has(key)) continue; // already folded into a more specific entry
          ctx.folded.add(key);
          const p = patch(origin.cfg.id, job.id);
          p.foldedInto = out.key;
          judge(job, p);
        } else if (!ctx.linked.has(key) && !ctx.folded.has(key) && !facts.pids.some((p) => ctx.dispatchers.has(`${origin.cfg.id}/${p}`))) {
          // 3. a row below the dispatcher that has no `--journal` in its command line (a helper that wrote its own entry): it is
          // the entry's job, so it takes the entry's verdict. The nearest live dispatcher above the row owns it; a row that is
          // folded into a job (by this entry or another) is the dispatcher's own and is not linked.
          const nearest = facts.ancestors.find((p) => ctx.dispatchers.has(`${origin.cfg.id}/${p}`));
          if (nearest === undefined || ctx.dispatchers.get(`${origin.cfg.id}/${nearest}`) !== out.key) continue;
          ctx.linked.add(key);
          const p = patch(origin.cfg.id, job.id);
          p.journalId = out.key;
          judge(job, p);
          out.links.push({ machine: origin.cfg.id, jobId: job.id });
        }
      }
    }
  }
  return out;
}
