// The top N processes by CPU, from the shared process snapshot (sends no script of its own).
//
// Options: count (default 3, at most 10), exclude (process names to leave out), minCpu (percent of one core, default 1).

import { PROCS_ID } from '../src/procs.mjs';
import { formatBytes } from '../src/format.mjs';

export const id = 'top';
export const title = 'Top processes';
export const os = ['windows', 'macos', 'linux'];
export const uses = ['procs'];

const ALWAYS_SKIP = new Set(['system idle process', 'idle', 'system', 'registry', 'memory compression', 'kernel_task']);

export function validate(options) {
  const errors = [];
  if (options.count !== undefined && !(Number.isInteger(options.count) && options.count >= 1 && options.count <= 10)) errors.push('count must be a whole number from 1 to 10');
  if (options.exclude !== undefined && !(Array.isArray(options.exclude) && options.exclude.every((n) => typeof n === 'string'))) errors.push('exclude must be a list of process names');
  if (options.minCpu !== undefined && typeof options.minCpu !== 'number') errors.push('minCpu must be a number');
  return errors;
}

export function script() {
  return '';
}

export function parse(_stdout, options, ctx) {
  const procs = ctx.shared[PROCS_ID];
  if (!procs) throw new Error('no process snapshot');
  const count = options.count ?? 3;
  const minCpu = options.minCpu ?? 1;
  const skip = new Set((options.exclude || []).map((n) => n.toLowerCase().replace(/\.exe$/, '')));
  const rows = procs
    .filter((p) => !ALWAYS_SKIP.has(p.name.toLowerCase()) && !skip.has(p.base) && p.cpuPct >= minCpu)
    .sort((a, b) => b.cpuPct - a.cpuPct)
    .slice(0, count);
  return {
    notes: [{
      id: 'top',
      label: options.label || 'Top processes',
      value: rows.length ? '' : 'idle',
      items: rows.map((p) => ({ label: p.base, value: `${Math.round(p.cpuPct)}%`, sub: formatBytes(p.rssBytes) })),
    }],
  };
}
