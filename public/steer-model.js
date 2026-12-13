// What the owner needs to steer build and test throughput, worked out of the job journal (docs/job-journal.md, "Steering figures"):
// as few runs as keep quality, as many at once as fit, the desktop only when a job would otherwise wait over an hour. Pure: no DOM, no
// clock (the time is an argument), no import but the journal model and the text formatters.
//   waitFigures    total wait, median, p90 and the jobs that waited over 5 min, per class and per machine
//   idleCapacity   machines that have room while jobs wait, for how long, and why the scheduler says it holds them
//   lostTime       time lost to failed gates (and the step), hangs and limits, stops
//   gateRepeats    gates per worktree and day, a worktree with more than 3 flagged
//   desktopUse     what ran on the dispatching machine, and whether the laptop wait estimate backs it
//   dailyOf        the days of the optional history.csv collector
//   producerGaps   what the journal lacks for a figure (a step name, a wave, the laptop estimate)

import { coarse } from './format.js';
import { DESKTOP_WAIT_MS, hasFailed, isExpectedFail, isFailure, isGroup, isInfra, isLiveEntry, KEEP, machineOf, parentKey, reasonKind, windowOf } from './journal-model.js';

export const SLOW_WAIT_MS = 5 * 60_000; // "waited over 5 min"
export const GATE_REPEAT_LIMIT = 3; // more gates than this for one worktree on one day is a repeat to look at
export const IDLE_NOTICE_MS = 60_000; // a machine idle this long while jobs wait is listed
export const IDLE_ALERT_MS = 10 * 60_000; // and this long is a row in Needs attention
const DISPATCH_GRACE_MS = 30_000; // a job that waited less than this waited for the dispatch, not for room

const num = (v) => (Number.isFinite(v) ? v : undefined);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const klass = (e) => e.class || 'other';
const leaves = (entries, keep) => windowOf(entries, keep).all.filter((e) => !isGroup(e));

// --- the wait

const medianOf = (sorted) => {
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : Math.floor((sorted[mid - 1] + sorted[mid]) / 2);
};

// { n, totalMs, medianMs, p90Ms, maxMs, slow, pending } of a list of waits in ms. p90 is the nearest rank. `pending`: how many of them are
// jobs still waiting (their wait so far counts: it is the least they will have waited).
export function figureOf(waits, pending = 0) {
  const s = [...waits].sort((a, b) => a - b);
  if (!s.length) return { n: 0, totalMs: 0, medianMs: null, p90Ms: null, maxMs: null, slow: 0, pending: 0 };
  return { n: s.length, totalMs: s.reduce((a, b) => a + b, 0), medianMs: medianOf(s), p90Ms: s[Math.max(0, Math.ceil(s.length * 0.9) - 1)], maxMs: s.at(-1), slow: s.filter((w) => w > SLOW_WAIT_MS).length, pending };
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

// "2h 28m lost · p90 6m · 14 over 5m": a figure in a line ('' for no waits).
export function waitLine(f) {
  if (!f || !f.n) return '';
  return `${coarse(f.totalMs / 1000)} in all · p90 ${coarse(f.p90Ms / 1000)} · ${f.slow} over 5m`;
}

// --- idle capacity while jobs wait

const answers = (m) => !m.paused && (m.status === 'online' || m.status === 'degraded');

// For each machine that answers: is it idle (no job running, or at most half of its threads in use), how long has it been idle with a job
// waiting that it could have taken, how many wait now and what the scheduler says about it, and the time the window lost that way.
// A job "could be taken" by a machine that has run its class in the window, is its class's preferred one, or is named in its wait.
// -> [{ id, capacity, usedThreads, freeThreads, running, idle, idleWaitingMs, waitingNow, classes, reasons: [{ why, kind, n }], lostMs }]
export function idleCapacity(entries, machines, now, keep = KEEP) {
  const all = leaves(entries, keep);
  const capable = new Map(); // class -> machine keys
  const can = (cls, m) => {
    if (!m) return;
    if (!capable.has(cls)) capable.set(cls, new Set());
    capable.get(cls).add(m);
  };
  for (const e of all) {
    for (const a of e.attempts) can(klass(e), a.machine);
    can(klass(e), e.placement?.preferred);
    can(klass(e), machineOf(e));
  }
  const waits = [];
  for (const e of all) {
    const from = num(e.times?.requested);
    if (from === undefined) continue;
    const started = num(e.times?.started) ?? num(e.attempts[0]?.started);
    const to = started ?? (isLiveEntry(e) ? now : undefined);
    // the first seconds of every wait are the dispatch itself, not a machine left idle
    if (to !== undefined && to > from + DISPATCH_GRACE_MS) waits.push({ e, from: from + DISPATCH_GRACE_MS, to, cls: klass(e), still: started === undefined });
  }
  return machines.filter(answers).map((m) => {
    const key = m.id;
    const cap = num(m.health?.cpu?.cores);
    const runs = all.flatMap((e) =>
      e.attempts
        .filter((a) => a.machine === key && num(a.started) !== undefined)
        .map((a) => ({ from: a.started, to: num(a.ended) ?? (a.outcome === 'running' ? Infinity : undefined), threads: num(a.threads) ?? num(e.placement?.need?.threads), exclusive: e.placement?.need?.exclusive === true }))
        .filter((r) => r.to !== undefined),
    );
    const mine = waits.filter((w) => capable.get(w.cls)?.has(key) || w.e.wait?.machines?.some((x) => x.machine === key));
    const usedAt = (t) => {
      const u = { jobs: 0, threads: 0, unknown: 0 };
      for (const r of runs) {
        if (r.from > t || r.to <= t) continue;
        u.jobs++;
        if (r.exclusive && cap !== undefined) u.threads += cap;
        else if (r.threads !== undefined) u.threads += r.threads;
        else u.unknown++;
      }
      return u;
    };
    const idleAt = (u) => u.jobs === 0 || (cap !== undefined && u.unknown === 0 && u.threads <= cap / 2);
    const times = [...new Set([now, ...runs.flatMap((r) => [r.from, r.to]), ...mine.flatMap((w) => [w.from, w.to])].filter((t) => t <= now))].sort((a, b) => a - b);
    let lostMs = 0;
    let idleWaitingMs = 0;
    let trailing = true; // the run of idle-with-a-waiter segments that ends now
    for (let i = times.length - 2; i >= 0; i--) {
      const mid = (times[i] + times[i + 1]) / 2;
      const hit = idleAt(usedAt(mid)) && mine.some((w) => w.from <= mid && mid < w.to);
      if (hit) {
        lostMs += times[i + 1] - times[i];
        if (trailing) idleWaitingMs += times[i + 1] - times[i];
      } else trailing = false;
    }
    const u = usedAt(now);
    const known = u.unknown === 0 && (u.jobs === 0 || cap !== undefined);
    const waiting = mine.filter((w) => w.still);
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
      idle: idleAt(u),
      idleWaitingMs: waiting.length ? idleWaitingMs : 0,
      waitingNow: waiting.length,
      classes,
      reasons: [...why].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([text, n]) => ({ why: text, kind: reasonKind(text), n })),
      lostMs,
    };
  });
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

// The time the window lost: { gates, hangs, stops, totalMs }, each `{ n, ms, items: [{ e, ms, step?, why }] }` (largest first, 8 at most).
// gates: gates (group entries) that failed or hit their limit: their whole run, and the step. hangs: jobs that hit their limit or whose
// attempt says `hung`: the time those attempts ran. stops: stopped jobs and gates: their time up to the stop. The jobs of a gate that is
// counted are not counted again. A fail-first run that failed as wanted is no loss.
export function lostTime(entries, keep = KEEP) {
  const w = windowOf(entries, keep).finished.filter((e) => e.expect !== 'fail' && !isExpectedFail(e));
  const out = { gates: { n: 0, ms: 0, items: [] }, hangs: { n: 0, ms: 0, items: [] }, stops: { n: 0, ms: 0, items: [] }, totalMs: 0 };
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
  }
  for (const b of [out.gates, out.hangs, out.stops]) {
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
const isGate = (e) => isGroup(e) || (!e.parent && /^gate/i.test(e.class || ''));

// Gates per worktree and day: [{ day, worktree, n, source: 'history' | 'journal', flagged }], newest day first. A day the history.csv
// covers is counted from it (it holds every job of the day, the journal only the last 100); the other days from the journal's gates.
// `history`: the days of the history collector ([{ day, gates: { worktree: n } }]) or none. `flagged`: more than GATE_REPEAT_LIMIT.
export function gateRepeats(entries, history = [], { keep = KEEP, tz } = {}) {
  const counts = new Map();
  for (const e of windowOf(entries, keep).all) {
    if (!isGate(e)) continue;
    const at = num(e.times?.requested) ?? num(e.updated);
    if (at === undefined) continue;
    const k = `${dayOf(at, tz)}\0${e.worktree || '(none)'}`;
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const fromHistory = new Set(history.map((d) => d.day));
  const rows = [];
  for (const d of history) for (const [worktree, n] of Object.entries(d.gates || {})) rows.push({ day: d.day, worktree, n, source: 'history' });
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
    const verdict = e.placement?.kind === 'owner' ? 'asked' : estimateMin === undefined ? 'unknown' : estimateMin > DESKTOP_WAIT_MS / 60_000 ? 'backed' : 'short';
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
