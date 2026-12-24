// The job journal (docs/job-journal.md): cleaning an entry, and joining the entries with the machines' process rows.
//
// A scheduler writes one JSON file per job; the `job-journal` collector reads them. Here:
//   cleanEntry       one parsed file -> an entry (the collector converts times and machine names through `opts`)
//   normalizeJournal what a collector's `journal` result may hold (bounded again, so a custom collector cannot break the app)
//   chains           per job object: the command lines and process ids the join needs (the policy removes them from the job)
//   joinJournal      entries <-> process rows: links, folds, the job policy's verdict (D10 of the plan), the machine a job ran on

import { line, str, num } from './clean.mjs';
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
    // optional: the producer's estimate of the laptop's wait in minutes when it chose where to run (the desktop is used above 60)
    ...(amount(p.waitEstimateMin) !== undefined ? { waitEstimateMin: amount(p.waitEstimateMin) } : {}),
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
    ...(line(raw.wave, 40) ? { wave: line(raw.wave, 40) } : {}), // optional: the producer's wave (at most 40 characters)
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

// Before the policy: [{ texts, pids, ancestors, startedAt }], one per job in the same order. `startedAt`: the monitor's clock (ms) at
// which the row's process started, worked out when its snapshot was parsed (a collector that cannot tell leaves it out). Never leaves the engine.
export const chainFacts = (jobs) => jobs.map((j) => ({ texts: j.policyText || [], pids: j.pids || [], ancestors: j.ancestorPids || [], startedAt: Number.isFinite(j.startedAt) ? j.startedAt : undefined }));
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
// (queued, a group) has none. machineOf (model/journal-model.js) is the same rule.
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
//   { entries, sources, patches }  patches: Map(machine id -> Map(job id -> { journalId?, foldedInto?, inWorktreeOf?, policy? })), applied by the poller's snapshot.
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
  linkByWorktree(order.map((w) => ({ out: served.get(w), raw: w.e.worktree })), ctx); // after every run id, fold and dispatcher link: it only takes the rows they left
  const entries = work.map((w) => served.get(w));
  entries.sort((a, b) => (b.times.requested ?? b.updated ?? 0) - (a.times.requested ?? a.updated ?? 0));
  return { entries, sources, patches };
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const START_SLACK_MS = 15_000; // a row may have started this long before the attempt did (the clocks and the poll are not exact)
// What the entry's worktree text must be to name a row's worktree: the whole text, or the text plus `-` and the 8 lowercase hex
// digits the producer appends to a checkout's folder, with at least one letter among them: an 8-digit tail such as a date
// (`20261213`) is a name, not a hash (a real hash that is all digits, about 1 in 40, stays a row: it fails closed). The file systems of Windows and macOS ignore case by default, Linux's does not.
const worktreeMatchers = (names, ignoreCase) => names.map((n) => ({
  exact: new RegExp(`^${escapeRe(n)}$`, ignoreCase ? 'i' : ''),
  hashed: new RegExp(`^${escapeRe(n)}-(?=[0-9]*[a-f])[0-9a-f]{8}$`, ignoreCase ? 'i' : ''),
}));
// 2: the worktree is an entry's own name, 1: the name and a hash, 0: not its worktree.
const nameRank = (matchers, worktree) => (matchers.some((m) => m.exact.test(worktree)) ? 2 : matchers.some((m) => m.hashed.test(worktree)) ? 1 : 0);

// 4. a program a job starts through a launcher has neither the run id nor the dispatcher in its chain, but it runs in the job's own
// checkout: the machine checks each worktree out as `<worktree>-<hash>`. A row left unlinked by the rules above, of the entry's
// project, on a machine other than the one that dispatched the entry or the one its file names as its origin (there the rules
// above own the chain), where the entry's live attempt runs, whose worktree is the entry's (`^<worktree>(-<8 hex>)?$`, whole
// text, ignoring case except on Linux) and which started no earlier than the attempt (15 s of slack), by the start time its
// collector worked out when it parsed the snapshot, is annotated: `inWorktreeOf: <entry key>`. A row without a start time is not.
// Of several running entries that fit, the one named exactly wins over one named with a hash, then the newest attempt: the last
// job started there is the likeliest parent of a process that is running now.
// An annotation only says where the row runs; a wrong guess must cost no visibility. So the row is neither linked nor folded: it
// stays a row of every list with its own verdict, it is not counted as a job while its entry is (it is left out of the totals;
// an entry whose origin machine does not answer is not counted, so a row of its worktree is not annotated: it counts), and it is not in the entry's
// `links`, so the entry's live numbers stay its own process's. The entry lists it under `related`.
// `served`: [{ out, raw }], the entries of serve() (the joined form of an entry) with the worktree text as the file has it (`out.worktree` is the project's label
// of it, like the rows'); `out` is changed in place. Either text may name the row's worktree.
function linkByWorktree(served, ctx) {
  const { byId, patch } = ctx;
  const running = [];
  for (const { out, raw } of served) {
    if (!liveEntry(out)) continue;
    const attempt = liveAttempt(out);
    const target = attempt && byId.get(attempt.machine);
    const names = [...new Set([out.worktree, raw].filter(Boolean))];
    // an entry whose origin machine does not answer is listed as unknown (nothing says it still runs): a row is not "its" then
    const origin = byId.get(out.originMachine);
    if (origin && !answers(origin)) continue;
    if (!target || !answers(target) || target.cfg.id === out.originMachine || target.cfg.id === out.origin?.machine || !names.length || !Number.isFinite(attempt.started)) continue;
    running.push({ out, target, started: attempt.started, matchers: worktreeMatchers(names, target.cfg.os !== 'linux') });
  }
  for (const target of new Set(running.map((r) => r.target))) {
    const mine = running.filter((r) => r.target === target);
    for (const job of target.view.jobs) {
      const key = `${target.cfg.id}/${job.id}`;
      const facts = chainOf.get(job);
      if (!facts || !job.worktree || !job.projectId || !Number.isFinite(facts.startedAt) || (job.state !== 'running' && job.state !== 'degraded')) continue;
      if (ctx.linked.has(key) || ctx.folded.has(key) || facts.pids.some((p) => ctx.dispatchers.has(`${target.cfg.id}/${p}`))) continue;
      let best = null;
      let bestRank = 0;
      for (const r of mine) {
        const rank = nameRank(r.matchers, job.worktree);
        if (!rank || r.out.projectId !== job.projectId || facts.startedAt < r.started - START_SLACK_MS) continue;
        if (rank > bestRank || (rank === bestRank && r.started > best.started)) {
          best = r;
          bestRank = rank;
        }
      }
      if (!best) continue;
      patch(target.cfg.id, job.id).inWorktreeOf = best.out.key;
      best.out.related.push({ machine: target.cfg.id, jobId: job.id });
    }
  }
}

const entryKey = (origin, source, e) => `${origin.cfg.id}/${source.name}/${e.id}`;
// The pids of an entry's dispatcher that are alive by the collector's check (an `undefined` answer is not alive: see below).
const livePids = (e) => [e.originAlive ? e.origin.pid : undefined, e.ownerAlive ? e.owner.pid : undefined].filter((p) => p !== undefined);

function serve(e, origin, source, ctx) {
  const { states, byId, patch } = ctx;
  const out = { ...e, key: entryKey(origin, source, e), originMachine: origin.cfg.id, originStatus: origin.status, projectId: source.projectId, ranOn: null, ranOnStatus: null, links: [], folded: [], related: [], dispatcherGone: false };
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
