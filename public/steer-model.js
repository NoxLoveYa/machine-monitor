// What the owner needs to steer build and test throughput, worked out of the job journal (docs/job-journal.md, "Steering figures"):
// as few runs as keep quality, as many at once as fit, the dispatching machine (the "desktop") only when a job would otherwise wait over
// its limit (an hour by default, journal-model.js setSteering). Pure: no DOM, no clock (the time is an argument); it imports the journal
// model, the page model (runsOf, for countedEntries) and the text formatters.
//   countedEntries the entries the figures count: a waiting entry whose dispatcher is gone or silent waits for nobody
//   waitFigures    total wait, median, p90 and the jobs that waited over 5 min, per class and per machine
//   idleCapacity   machines that have room while jobs wait, for how long, and why the scheduler says it holds them
//   lostTime       time lost to failed gates (and the step), plain failures, hangs and limits, stops
//   gateRepeats    gates per worktree and day, a worktree with more than 3 flagged
//   desktopUse     what ran on the dispatching machine, and whether the laptop wait estimate backs it
//   dailyOf        the days of the optional history.csv collector
//   producerGaps   what the journal lacks for a figure (a step name, a wave, the laptop estimate)

import { awayState, coarse } from './format.js';
import { desktopWaitMs, hasFailed, isExpectedFail, isFailure, isGroup, isInfra, isLiveEntry, KEEP, machineOf, parentKey, reasonKind, windowOf } from './journal-model.js';
import { runsOf } from './model.js';

export const SLOW_WAIT_MS = 5 * 60_000; // "waited over 5 min"
export const GATE_REPEAT_LIMIT = 3; // more gates than this for one worktree on one day is a repeat to look at
export const IDLE_NOTICE_MS = 60_000; // a machine idle this long while jobs wait is listed
export const IDLE_ALERT_MS = 10 * 60_000; // and this long is a row in Needs attention
export const P90_MIN_JOBS = 5; // fewer waits than this have no p90 worth showing: the line says how many there are instead
export const BUSY_CPU_PCT = 50; // a machine whose CPU is this busy now is not idle, whatever the journal says it runs
const DISPATCH_GRACE_MS = 30_000; // a job that waited less than this waited for the dispatch, not for room

const num = (v) => (Number.isFinite(v) ? v : undefined);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const klass = (e) => e.class || 'other';
const isWaiting = (e) => e.state === 'waiting' || e.state === 'queued';
// A waiting entry whose dispatcher process is gone waits for nobody: it is no wait and holds no machine back.
const leaves = (entries, keep) => windowOf(entries, keep).all.filter((e) => !isGroup(e) && !(isWaiting(e) && e.ownerAlive === false));

// The entries of the state that the figures count (what the steering block and Needs attention both work from). A waiting entry whose
// dispatcher is gone (`ownerAlive === false`) or whose dispatcher machine does not answer is dropped: nobody will ever place it. The
// running attempts of such an entry stay, as load on the machine they run on. -> [entry]
export function countedEntries(state) {
  const silent = new Set(runsOf(state).filter((r) => !r.originLive).map((r) => r.e));
  return (state.journal?.entries ?? []).filter((e) => !(isWaiting(e) && (e.ownerAlive === false || silent.has(e))));
}

// --- the wait

const medianOf = (sorted) => {
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : Math.floor((sorted[mid - 1] + sorted[mid]) / 2);
};

// { n, totalMs, medianMs, p90Ms, maxMs, slow, pending } of a list of waits in ms. p90 is the nearest rank, and null with fewer than
// P90_MIN_JOBS waits (with three jobs it is just the longest). `pending`: how many of them are jobs still waiting (their wait so far
// counts: it is the least they will have waited).
export function figureOf(waits, pending = 0) {
  const s = [...waits].sort((a, b) => a - b);
  if (!s.length) return { n: 0, totalMs: 0, medianMs: null, p90Ms: null, maxMs: null, slow: 0, pending: 0 };
  return { n: s.length, totalMs: s.reduce((a, b) => a + b, 0), medianMs: medianOf(s), p90Ms: s.length >= P90_MIN_JOBS ? s[Math.max(0, Math.ceil(s.length * 0.9) - 1)] : null, maxMs: s.at(-1), slow: s.filter((w) => w > SLOW_WAIT_MS).length, pending };
}

// The waits of the window's jobs (`times.started - times.requested`; a job that still waits counts as `now - requested`), as figures:
// { all, classes: { name: figure }, machines: { key: figure } }. A job that waits has no machine yet, so it is in no machine's figure.
export function waitFigures(entries, now, keep = KEEP) {
  const groups = { all: { list: [], pending: 0 }, classes: {}, machines: {} };
  const add = (g, w, pending) => {
    g.list.push(w);
    if (pending) g.pending++;
  };
  for (const e of leaves(entries, keep)) {
    const requested = num(e.times?.requested);
    if (requested === undefined) continue;
    const started = num(e.times?.started) ?? num(e.attempts[0]?.started);
    const pending = started === undefined;
    if (pending && !isLiveEntry(e)) continue; // it ended without ever starting: no wait to speak of
    const wait = Math.max(0, (started ?? now) - requested);
    const on = machineOf(e);
    for (const g of [groups.all, (groups.classes[klass(e)] ??= { list: [], pending: 0 }), ...(on ? [(groups.machines[on] ??= { list: [], pending: 0 })] : [])]) add(g, wait, pending);
  }
  const done = (g) => figureOf(g.list, g.pending);
  return { all: done(groups.all), classes: Object.fromEntries(Object.entries(groups.classes).map(([k, g]) => [k, done(g)])), machines: Object.fromEntries(Object.entries(groups.machines).map(([k, g]) => [k, done(g)])) };
}

// "2h 28m in all · p90 6m · 14 over 5m": a figure in a line ('' for no waits). Under P90_MIN_JOBS waits: "n=3" in place of the p90.
export function waitLine(f) {
  if (!f || !f.n) return '';
  return `${coarse(f.totalMs / 1000)} in all · ${f.p90Ms === null ? `n=${f.n}` : `p90 ${coarse(f.p90Ms / 1000)}`} · ${f.slow} over 5m`;
}

// --- idle capacity while jobs wait

// A machine the scheduler disabled or put in maintenance takes no job: it is no idle capacity, whatever its load.
const answers = (m) => !m.paused && !awayState(m) && (m.status === 'online' || m.status === 'degraded');

// The number of jobs a machine takes at once, from the newest placement that names it (`placement.room.cap`); null when no entry says.
// The room is the chosen machine's when the job was admitted, so it belongs to `placement.machine`, not to where a retry ran it.
export function slotCap(entries, id) {
  let best = null;
  for (const e of entries) {
    const cap = e.placement?.room?.cap;
    if ((e.placement?.machine ?? machineOf(e)) !== id || !Number.isFinite(cap) || cap <= 0) continue;
    const at = e.times?.started ?? e.times?.requested ?? 0;
    if (!best || at >= best.at) best = { at, cap };
  }
  return best ? best.cap : null;
}

// For each machine that answers: is it idle (no job running, or at most half of its threads in use and a free job slot, and its CPU not busy now), how long
// has it been idle with a job waiting that it could have taken, how many wait now and what the scheduler says about it, and the time the
// window lost that way. A job "could be taken" by a machine that has run its class in the window, is its class's preferred one, or is named
// in its wait. The machine that dispatched the entry (`originMachine`, the "desktop") does not become one of those by running a class once
// (-Local, a fallback): it takes a job only past the wait limit (desktopWaitMs), unless the wait names no machine but it.
// One sweep over the sorted change points of each machine: O(P log P) for P runs and waits.
// -> [{ id, capacity, usedThreads, freeThreads, running, idle, idleWaitingMs, waitingNow, classes, reasons: [{ why, kind, n }], lostMs }]
export function idleCapacity(entries, machines, now, keep = KEEP) {
  const all = leaves(entries, keep);
  const limit = desktopWaitMs();
  const capable = new Map(); // class -> machine keys
  const can = (cls, m) => {
    if (!m) return;
    if (!capable.has(cls)) capable.set(cls, new Set());
    capable.get(cls).add(m);
  };
  for (const e of all) {
    for (const a of e.attempts) if (a.machine !== e.originMachine) can(klass(e), a.machine);
    can(klass(e), e.placement?.preferred);
    if (machineOf(e) !== e.originMachine) can(klass(e), machineOf(e));
  }
  const waits = [];
  for (const e of all) {
    const from = num(e.times?.requested);
    if (from === undefined) continue;
    const started = num(e.times?.started) ?? num(e.attempts[0]?.started);
    const to = started ?? (isLiveEntry(e) ? now : undefined);
    // the first seconds of every wait are the dispatch itself, not a machine left idle
    if (to !== undefined && to > from + DISPATCH_GRACE_MS) waits.push({ e, from: from + DISPATCH_GRACE_MS, to, cls: klass(e), still: started === undefined, past: from + limit });
  }
  return machines.filter(answers).map((m) => {
    const key = m.id;
    const cap = num(m.health?.cpu?.cores);
    const pct = num(m.health?.cpu?.pct);
    const busyNow = pct !== undefined && pct >= BUSY_CPU_PCT;
    const mine = [];
    for (const w of waits) {
      const named = w.e.wait?.machines?.some((x) => x.machine === key);
      // the machine that dispatched the job is a candidate once the limit has passed, unless the wait names no other machine
      // (-Local, -Machine desktop, a desktop-only class): the producer lists every capable machine, the desktop among them
      const onlyOrigin = w.e.wait?.machines?.length > 0 && w.e.wait.machines.every((x) => x.machine === w.e.originMachine);
      const dispatching = key === w.e.originMachine && !onlyOrigin;
      if (!named && !dispatching && !capable.get(w.cls)?.has(key)) continue;
      const from = dispatching ? Math.max(w.from, w.past) : w.from;
      if (w.to > from) mine.push({ ...w, from });
    }
    // change points: [time, jobs, threads, jobs of unknown threads, waiters]; the ones after `now` do not exist yet
    const events = [];
    for (const e of all) {
      for (const a of e.attempts) {
        const from = num(a.started);
        if (a.machine !== key || from === undefined) continue;
        const to = num(a.ended) ?? (a.outcome === 'running' ? (isLiveEntry(e) ? Infinity : num(e.times?.ended) ?? num(e.updated)) : undefined);
        if (to === undefined || from > now) continue;
        const threads = num(a.threads) ?? num(e.placement?.need?.threads);
        const d = e.placement?.need?.exclusive === true && cap !== undefined ? [1, cap, 0] : threads !== undefined ? [1, threads, 0] : [1, 0, 1];
        events.push([from, ...d, 0]);
        if (to <= now) events.push([to, ...d.map((x) => -x), 0]);
      }
    }
    for (const w of mine) {
      if (w.from > now) continue;
      events.push([w.from, 0, 0, 0, 1]);
      if (w.to <= now) events.push([w.to, 0, 0, 0, -1]);
    }
    events.sort((a, b) => a[0] - b[0]);
    // a machine at its job-slot cap takes no job, whatever its threads say: it is full, not idle
    const slots = slotCap(entries, key);
    const idleAt = (u) => u.jobs === 0 || ((slots === null || u.jobs < slots) && cap !== undefined && u.unknown === 0 && u.threads <= cap / 2);
    const u = { jobs: 0, threads: 0, unknown: 0, waiters: 0 };
    const segments = []; // [length, idle with a waiter] of every stretch between two change points, oldest first
    let at = events.length ? events[0][0] : now;
    let i = 0;
    while (i < events.length) {
      const t = events[i][0];
      if (t > at) segments.push([t - at, idleAt(u) && u.waiters > 0]);
      for (; i < events.length && events[i][0] === t; i++) {
        u.jobs += events[i][1];
        u.threads += events[i][2];
        u.unknown += events[i][3];
        u.waiters += events[i][4];
      }
      at = t;
    }
    if (now > at) segments.push([now - at, idleAt(u) && u.waiters > 0]);
    let lostMs = 0;
    let idleWaitingMs = 0;
    let trailing = true; // the run of idle-with-a-waiter segments that ends now
    for (let k = segments.length - 1; k >= 0; k--) {
      const [length, hit] = segments[k];
      if (hit) {
        lostMs += length;
        if (trailing) idleWaitingMs += length;
      } else trailing = false;
    }
    const known = u.unknown === 0 && (u.jobs === 0 || cap !== undefined);
    const waiting = mine.filter((w) => w.still && w.from <= now);
    const classes = {};
    const why = new Map();
    for (const w of waiting) {
      classes[w.cls] = (classes[w.cls] ?? 0) + 1;
      const text = w.e.wait?.machines?.find((x) => x.machine === key)?.why;
      if (text) why.set(text, (why.get(text) ?? 0) + 1);
    }
    return {
      id: key,
      capacity: cap ?? null,
      usedThreads: known ? u.threads : null,
      freeThreads: known && cap !== undefined ? Math.max(0, cap - u.threads) : null,
      running: u.jobs,
      idle: idleAt(u) && !busyNow,
      idleWaitingMs: waiting.length && !busyNow ? idleWaitingMs : 0,
      waitingNow: waiting.length,
      classes,
      reasons: [...why].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([text, n]) => ({ why: text, kind: reasonKind(text), n })),
      lostMs,
    };
  });
}

// idleCapacity of a state's counted entries, worked out once per state and clock reading: the steering block and Needs attention both ask.
const idleCache = new WeakMap();
export function idleOf(state, now) {
  const hit = idleCache.get(state);
  if (hit && hit.now === now) return hit.value;
  const value = idleCapacity(countedEntries(state), state.machines, now);
  idleCache.set(state, { now, value });
  return value;
}

// The machines worth a line: idle with a job waiting for at least `minMs`, longest first.
export const idleSignals = (capacity, minMs = IDLE_NOTICE_MS) => capacity.filter((c) => c.idle && c.waitingNow > 0 && c.idleWaitingMs >= minMs).sort((a, b) => b.idleWaitingMs - a.idleWaitingMs);

// "Laptop 31 of 32 threads idle for 40m, held for a gate, 6 waiting (win-build 4, win-run 2)"
export function idleWords(c, nameOf) {
  const free = c.freeThreads !== null ? `${c.freeThreads} of ${c.capacity} threads idle` : c.running ? `${plural(c.running, 'job')} running, the rest idle` : 'idle, no job running';
  const why = c.reasons.slice(0, 2).map((r) => r.why).join(' / ');
  const classes = Object.entries(c.classes).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 3).map(([k, n]) => `${k} ${n}`).join(', ');
  return `${nameOf(c.id)} ${free} for ${coarse(c.idleWaitingMs / 1000)}${why ? `, ${why}` : ''}, ${c.waitingNow} waiting${classes ? ` (${classes})` : ''}`;
}

// --- time lost

const STEP_PATTERNS = [/\bFAILED:\s*(.+)$/i, /\bfailed (?:at|in) (?:step )?["'“]?(.+?)["'”]?$/i, /\bstep ["'“]?(.+?)["'”]?\s+failed\b/i];
const stepIn = (text) => {
  for (const re of STEP_PATTERNS) {
    const m = re.exec(String(text || '').trim());
    if (m) return m[1].trim().slice(0, 120);
  }
  return null;
};

// The step a failed gate failed at, when the journal says it: the reason of an attempt (a log line such as "FAILED: clippy"), else the
// label of the job of the gate that failed. -> { step, from: 'reason' | 'job' } | null (the journal carries no step name).
export function failedStepOf(gate, kids = []) {
  for (const e of [gate, ...kids]) {
    for (const a of [...e.attempts].reverse()) {
      const step = stepIn(a.reason);
      if (step) return { step, from: 'reason' };
    }
  }
  const bad = kids.find((k) => hasFailed(k) || isInfra(k));
  return bad ? { step: bad.label, from: 'job' } : null;
}

const spanMs = (a, b) => (num(a) !== undefined && num(b) !== undefined ? Math.max(0, b - a) : 0);
const attemptMs = (a) => spanMs(a.started, a.ended);
const startOf = (e) => num(e.times?.started) ?? num(e.attempts[0]?.started) ?? num(e.times?.requested);
const isHung = (a) => a.outcome === 'limit' || /\bhung\b/i.test(a.reason || '');

// The time the window lost: { gates, failed, hangs, stops, totalMs }, each `{ n, ms, items: [{ e, ms, step?, why }] }` (largest first, 8 at most).
// gates: gates (group entries) that failed or hit their limit: their whole run, and the step. failed: jobs that failed outside a counted
// gate (a plain test run, a gate that passed or is not in the window): the time of the failed attempts. hangs: jobs that hit their limit
// or whose attempt says `hung`: the time those attempts ran. stops: stopped jobs and gates: their time up to the stop. The jobs of a gate
// that is counted are not counted again. A fail-first run that failed as wanted (`isExpectedFail`) is no loss; one that hung or was
// stopped, or never ran (exit 126, 127), is.
export function lostTime(entries, keep = KEEP) {
  const w = windowOf(entries, keep).finished.filter((e) => !isExpectedFail(e));
  const out = { gates: { n: 0, ms: 0, items: [] }, failed: { n: 0, ms: 0, items: [] }, hangs: { n: 0, ms: 0, items: [] }, stops: { n: 0, ms: 0, items: [] }, totalMs: 0 };
  const kidsOf = (g) => w.filter((e) => !isGroup(e) && e.parent && parentKey(e) === g.key);
  const counted = new Set();
  const put = (bucket, e, ms, extra = {}) => {
    bucket.n++;
    bucket.ms += ms;
    bucket.items.push({ e, ms, ...extra });
  };
  for (const e of w) {
    if (!isGroup(e)) continue;
    const ms = spanMs(startOf(e), num(e.times?.ended));
    if (isFailure(e) || e.outcome === 'limit') {
      const kids = kidsOf(e);
      put(out.gates, e, ms, { step: failedStepOf(e, kids), why: e.outcome === 'limit' ? 'limit' : 'failed' });
      counted.add(e.key);
    } else if (e.outcome === 'stopped' || e.state === 'stopped') {
      put(out.stops, e, ms, { why: 'stopped' });
      counted.add(e.key);
    }
  }
  for (const e of w) {
    if (isGroup(e) || (e.parent && counted.has(parentKey(e)))) continue;
    const hung = e.attempts.filter(isHung);
    if (hung.length || e.outcome === 'limit') put(out.hangs, e, hung.reduce((s, a) => s + attemptMs(a), 0) || spanMs(startOf(e), num(e.times?.ended)), { why: hung.find((a) => a.reason)?.reason || 'time limit' });
    else if (e.outcome === 'stopped' || e.state === 'stopped') put(out.stops, e, e.attempts.filter((a) => a.outcome === 'stopped').reduce((s, a) => s + attemptMs(a), 0) || spanMs(startOf(e), num(e.times?.ended)), { why: 'stopped' });
    else if (isFailure(e)) put(out.failed, e, e.attempts.filter((a) => a.outcome === 'failed').reduce((s, a) => s + attemptMs(a), 0) || spanMs(startOf(e), num(e.times?.ended)), { why: 'failed' });
  }
  for (const b of [out.gates, out.failed, out.hangs, out.stops]) {
    b.items = b.items.sort((a, c) => c.ms - a.ms).slice(0, 8);
    out.totalMs += b.ms;
  }
  return out;
}

// --- repeats

// The day of a time, "2026-12-13": local time, or `tz` minutes behind UTC (the offset getTimezoneOffset gives) for a fixed one.
export function dayOf(ms, tz) {
  if (tz !== undefined) return new Date(ms - tz * 60_000).toISOString().slice(0, 10);
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// A gate is a group entry, or a job of class `gate` that no group holds. The class pattern is the same as the history collector's default.
export const isGate = (e) => isGroup(e) || (!e.parent && /^gate/i.test(e.class || ''));

// Gates per worktree and day: [{ day, worktree, n, source: 'history' | 'journal', flagged }], newest day first. A day the history.csv
// covers is counted from it (it holds every finished job of the day, the journal only the last 100) plus the gates the journal still has
// running or waiting (the history gets a job when it ends, and dates it by its end); the other days from the journal's gates.
// `history`: the days of the history collector ([{ day, gates: { worktree: n } }]) or none. `flagged`: more than GATE_REPEAT_LIMIT.
export function gateRepeats(entries, history = [], { keep = KEEP, tz } = {}) {
  const counts = new Map();
  const unfinished = new Map(); // the same, for gates that have not ended
  for (const e of windowOf(entries, keep).all) {
    if (!isGate(e)) continue;
    const at = num(e.times?.requested) ?? num(e.updated);
    if (at === undefined) continue;
    const k = `${dayOf(at, tz)}\0${e.worktree || '(none)'}`;
    counts.set(k, (counts.get(k) ?? 0) + 1);
    if (isLiveEntry(e)) unfinished.set(k, (unfinished.get(k) ?? 0) + 1);
  }
  const fromHistory = new Set(history.map((d) => d.day));
  const rows = [];
  const live = new Map(unfinished);
  for (const d of history) {
    for (const [worktree, n] of Object.entries(d.gates || {})) {
      const k = `${d.day}\0${worktree}`;
      rows.push({ day: d.day, worktree, n: n + (live.get(k) ?? 0), source: 'history' });
      live.delete(k);
    }
  }
  for (const [k, n] of live) {
    const [day, worktree] = k.split('\0');
    if (fromHistory.has(day)) rows.push({ day, worktree, n, source: 'history' });
  }
  for (const [k, n] of counts) {
    const [day, worktree] = k.split('\0');
    if (!fromHistory.has(day)) rows.push({ day, worktree, n, source: 'journal' });
  }
  const out = rows.map((r) => ({ ...r, flagged: r.n > GATE_REPEAT_LIMIT })).sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : b.n - a.n || (a.worktree < b.worktree ? -1 : 1)));
  return { rows: out, flagged: out.filter((r) => r.flagged) };
}

// --- the desktop decision

// What ran on the machine that dispatches (the desktop), with the producer's reason and its laptop wait estimate when it wrote them.
// verdict: 'asked' (placement `owner`: the user asked for it), 'backed' (the estimate is over an hour), 'short' (an estimate of an hour or
// less: the desktop was not needed), 'unknown' (no estimate in the entry). -> { n, backed, short, unknown, asked, items: [{ e, verdict, estimateMin, reason }] }
export function desktopUse(entries, keep = KEEP) {
  const out = { n: 0, backed: 0, short: 0, unknown: 0, asked: 0, items: [] };
  for (const e of leaves(entries, keep)) {
    const on = machineOf(e);
    if (!on || on !== e.originMachine) continue;
    const estimateMin = num(e.placement?.waitEstimateMin);
    const verdict = e.placement?.kind === 'owner' ? 'asked' : estimateMin === undefined ? 'unknown' : estimateMin > desktopWaitMs() / 60_000 ? 'backed' : 'short';
    out.n++;
    out[verdict]++;
    out.items.push({ e, verdict, estimateMin, reason: e.placement?.reason || '' });
  }
  out.items.sort((a, b) => (num(b.e.times?.requested) ?? 0) - (num(a.e.times?.requested) ?? 0));
  return out;
}

// --- the days of history.csv

// The daily rows of the first machine that has the history collector: { days, rows, bad, missing, machine } | null.
export function dailyOf(machines) {
  const m = machines.find((x) => x.history);
  return m ? { ...m.history, machine: m.id } : null;
}

// "1h 02m busy" and the rest of a day in one line: "212 jobs · 6h 40m busy · 9 failed · 2 abandoned"
export function dayLine(d) {
  return [plural(d.jobs, 'job'), `${coarse(d.busySec) || '0m'} busy`, d.failed ? `${d.failed} failed` : '', d.abandoned ? `${d.abandoned} abandoned` : ''].filter(Boolean).join(' · ');
}

// --- what the journal does not say

// The figures that need the producer to write more: [{ id, what }]. A figure whose data is there is not listed.
export function producerGaps(entries, keep = KEEP) {
  const gaps = [];
  const w = windowOf(entries, keep);
  const gates = w.finished.filter((e) => isGroup(e) && isFailure(e));
  if (gates.length && !gates.some((g) => failedStepOf(g, w.finished.filter((k) => !isGroup(k) && k.parent && parentKey(k) === g.key))?.from === 'reason')) {
    gaps.push({ id: 'failed-step', what: 'The step a gate failed at: no attempt reason carries it (a "FAILED: <step>" line in `attempts[].reason`). The failing job’s label stands in.' });
  }
  gaps.push({ id: 'step-times', what: 'Time per step of a gate: the log marks each step but not when it began, and the journal has no step list. A gate shows only the step it is in now (from the progress-log collector).' });
  gaps.push({ id: 'wave', what: 'Gates per wave: the journal has no wave field. Repeats are counted per worktree and day.' });
  const desk = desktopUse(entries, keep);
  if (desk.unknown > 0 && desk.backed + desk.short === 0) gaps.push({ id: 'wait-estimate', what: 'Why the desktop was used: no entry has `placement.waitEstimateMin` yet.' });
  return gaps;
}
