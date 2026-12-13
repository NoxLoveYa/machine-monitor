// The producer's history.csv as daily totals (docs/job-journal.md, "Daily totals"). One row per finished job, no header:
//   time,class,machine,seconds,exit,abandoned,worktree
//   2026-12-13T14:02:11,win-run,builder,95.3,0,False,app-wt-docs
// time: local time, ISO without a zone (the day is its first ten characters). seconds: the run time, printed with the writer's number
// format ("1,234.5" or "1 234,5" past 1000 s: the thousands separator may be a comma, so the seconds are the fields between the
// machine and the last three). exit: the exit code, empty when unknown. abandoned: True or False.
// The monitor stores nothing: the file is read in full (its tail) at every poll and counted here.

import { str } from './clean.mjs';

export const MAX_DAYS = 60;
export const DEFAULT_DAYS = 14;
const MAX_NAMES = 12; // classes, machines and worktrees kept per day (the busiest ones)
const TIME = /^(\d{4}-\d\d-\d\d)T\d\d:\d\d:\d\d/;

// "95.3", "95.25", "1,234.5", "1 234,5", "1234,5" -> number of seconds, or undefined. The last separator starts the decimals, however many
// there are. Three digits after it, behind digits that are themselves groups of three with the same separator ("1,234", "1.234.567",
// "95.123"), are a thousands group of a number with no decimals, or three decimals: the text does not say, so it is no number.
export function secondsOf(text) {
  const s = String(text).replace(/[\s\u00a0\u202f]/g, '');
  const m = /^(\d[\d.,]*?)[.,](\d+)$/.exec(s) || /^(\d+)()$/.exec(s);
  if (!m) return undefined;
  const sep = s[m[1].length];
  if (m[2].length === 3 && new RegExp(`^\\d{1,3}(?:\\${sep}\\d{3})*$`).test(m[1])) return undefined; // "1,234": groups of three, the same separator
  return Number(m[2] ? `${m[1].replace(/[.,]/g, '')}.${m[2]}` : m[1]);
}

// One line -> { day, class, machine, sec, exit, abandoned, worktree } or null.
export function parseRow(line) {
  const f = String(line).replace(/\r$/, '').split(',');
  if (f.length < 7) return null;
  const t = TIME.exec(f[0]);
  const sec = secondsOf(f.slice(3, f.length - 3).join(','));
  if (!t || sec === undefined || !f[1] || !f[2]) return null;
  const exit = f[f.length - 3].trim();
  return {
    day: t[1],
    class: f[1].trim().slice(0, 40),
    machine: f[2].trim().slice(0, 40),
    sec,
    exit: /^-?\d+$/.test(exit) ? Number(exit) : null,
    abandoned: /^true$/i.test(f[f.length - 2].trim()),
    worktree: f[f.length - 1].trim().slice(0, 80),
  };
}

const bump = (o, k, sec) => {
  const x = (o[k] ??= { n: 0, sec: 0 });
  x.n++;
  x.sec += sec;
};
const top = (o, by) => Object.fromEntries(Object.entries(o).sort((a, b) => by(b[1]) - by(a[1]) || (a[0] < b[0] ? -1 : 1)).slice(0, MAX_NAMES));

// lines -> { days: [{ day, jobs, busySec, failed, abandoned, byClass, byMachine, gates }] newest first, rows, bad }.
// `gate`: a RegExp for the class of a gate; `gates` counts them per worktree (the repeat count). `cut`: the lines are the tail of a longer
// file, so the oldest day in them is only partly there and is left out (unless it is the only one); `covers` is then the number of days
// that are whole, and `truncated` says that the file went further back.
export function aggregate(lines, { days = DEFAULT_DAYS, gate = /^gate/i, cut = false } = {}) {
  const byDay = new Map();
  let rows = 0;
  let bad = 0;
  for (const line of lines) {
    if (!String(line).trim()) continue;
    const r = parseRow(line);
    if (!r) {
      bad++;
      continue;
    }
    rows++;
    const d = byDay.get(r.day) ?? { day: r.day, jobs: 0, busySec: 0, failed: 0, abandoned: 0, byClass: {}, byMachine: {}, gates: {} };
    byDay.set(r.day, d);
    d.jobs++;
    d.busySec += r.sec;
    if (r.abandoned) d.abandoned++;
    else if (r.exit !== null && r.exit !== 0) d.failed++;
    bump(d.byClass, r.class, r.sec);
    bump(d.byMachine, r.machine, r.sec);
    if (gate.test(r.class) && r.worktree) d.gates[r.worktree] = (d.gates[r.worktree] ?? 0) + 1;
  }
  const all = [...byDay.values()].sort((a, b) => (a.day < b.day ? 1 : -1));
  if (cut && all.length > 1) all.pop();
  const list = all.slice(0, days);
  for (const d of list) {
    d.busySec = Math.round(d.busySec);
    d.byClass = top(d.byClass, (x) => x.sec);
    d.byMachine = top(d.byMachine, (x) => x.sec);
    d.gates = Object.fromEntries(Object.entries(d.gates).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, MAX_NAMES));
    for (const x of [...Object.values(d.byClass), ...Object.values(d.byMachine)]) x.sec = Math.round(x.sec);
  }
  return { days: list, rows, bad, covers: all.length, truncated: cut };
}

const count = (v) => (Number.isInteger(v) && v >= 0 ? v : 0);
const table = (o) => Object.fromEntries(Object.entries(o && typeof o === 'object' ? o : {}).slice(0, MAX_NAMES).map(([k, v]) => [String(k).slice(0, 80), { n: count(v?.n), sec: count(v?.sec) }]));

// What a collector's `history` result may hold, bounded again so that a custom collector cannot break the page.
export function normalizeHistory(h) {
  const days = (Array.isArray(h?.days) ? h.days : []).slice(0, MAX_DAYS).filter((d) => d && typeof d.day === 'string' && /^\d{4}-\d\d-\d\d$/.test(d.day)).map((d) => ({
    day: d.day,
    jobs: count(d.jobs),
    busySec: count(d.busySec),
    failed: count(d.failed),
    abandoned: count(d.abandoned),
    byClass: table(d.byClass),
    byMachine: table(d.byMachine),
    gates: Object.fromEntries(Object.entries(d.gates && typeof d.gates === 'object' ? d.gates : {}).slice(0, MAX_NAMES).map(([k, n]) => [String(k).slice(0, 80), count(n)])),
  }));
  return { source: str(h?.source, 40) ?? 'history.csv', rows: count(h?.rows), bad: count(h?.bad), missing: h?.missing === true, truncated: h?.truncated === true, covers: count(h?.covers), days };
}
