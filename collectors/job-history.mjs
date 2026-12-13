// Daily totals from the scheduler's history.csv (one CSV row per finished job; the format is in src/jobhistory.mjs). Optional: the page
// shows a daily view when a machine has this collector, and works without it. The journal holds the last 100 jobs, about five hours; this
// file holds every job, so it can say what a day cost. Read-only: the script prints the last `rows` lines of the file and changes nothing.
//
// Options: path (required; the history.csv of the machine that runs the scheduler),
//          days (days to show, 14 by default, at most 60), rows (lines of the file to read, 5000 by default, at most 20000),
//          gateClass (a pattern for the class of a gate, "^gate" by default: the gates counted per worktree and day).

import { compile } from '../src/template.mjs';
import { aggregate, DEFAULT_DAYS, MAX_DAYS } from '../src/jobhistory.mjs';

export const id = 'job-history';
export const title = 'Job history (daily totals)';
export const os = ['windows', 'macos', 'linux'];
export const intervalMs = 60000;

const DEFAULT_ROWS = 5000;
const MAX_ROWS = 20000;

export function validate(options) {
  const errors = [];
  if (typeof options.path !== 'string' || !options.path) errors.push('path is required (the history.csv of the scheduler)');
  if (options.days !== undefined && !(Number.isInteger(options.days) && options.days >= 1 && options.days <= MAX_DAYS)) errors.push(`days must be a whole number from 1 to ${MAX_DAYS}`);
  if (options.rows !== undefined && !(Number.isInteger(options.rows) && options.rows >= 100 && options.rows <= MAX_ROWS)) errors.push(`rows must be a whole number from 100 to ${MAX_ROWS}`);
  if (options.gateClass !== undefined) {
    try {
      compile(options.gateClass, 'gateClass');
    } catch (err) {
      errors.push(err.message);
    }
  }
  return errors;
}

export function script(osName, options, h) {
  const file = h.pathArg(osName, options.path);
  const rows = options.rows ?? DEFAULT_ROWS;
  if (osName === 'windows') {
    return `
$f = ${file}
if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { '!nofile'; return }
Get-Content -LiteralPath $f -Tail ${rows}
`;
  }
  return `
f=${file}
if [ ! -f "$f" ]; then echo '!nofile'; exit 0; fi
tail -n ${rows} "$f"
`;
}

export function parse(stdout, options) {
  const lines = String(stdout).split('\n').map((l) => l.replace(/\r$/, ''));
  if (lines[0]?.trim() === '!nofile') return { history: { missing: true, days: [], rows: 0, bad: 0 }, notes: [{ id: 'job-history', label: 'Job history', value: 'file not found', tone: 'orange' }] };
  const gate = compile(options.gateClass ?? '^gate', 'gateClass');
  // `tail` printed exactly `rows` lines: the file went further back, so its oldest day in them is partial (src/jobhistory.mjs, aggregate).
  const cut = lines.filter((l) => l.trim()).length >= (options.rows ?? DEFAULT_ROWS);
  const agg = aggregate(lines, { days: options.days ?? DEFAULT_DAYS, gate, cut });
  const result = { history: agg };
  // A file that is not this format gives rows that parse to nothing: say so instead of an empty table.
  if (agg.bad && agg.bad >= Math.max(5, agg.rows)) result.notes = [{ id: 'job-history', label: 'Job history', value: `${agg.bad} lines are not rows of history.csv`, tone: 'orange' }];
  return result;
}
