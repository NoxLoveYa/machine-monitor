// Facts about a job's processes for its expanded row, in the generic job schema (stats and sections, see docs/collectors.md),
// and the peak memory seen across polls.

const CHILDREN_SHOWN = 5;
const PIDS_SHOWN = 8;

export const stat = (label, value, kind = 'text', unit) => ({ label, value, kind, unit });

const mb = (n) => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : `${Math.round(n / 1024 ** 2)} MB`);

// root: the job's main process; members: its descendants (from buildTree); now: the poll time in ms.
// -> { stats, sections }
export function processFacts(root, members, now) {
  const all = [root, ...members];
  const pids = all.map((p) => p.pid);
  const stats = [stat(all.length > 1 ? 'Processes' : 'Process', `${pids.slice(0, PIDS_SHOWN).join(', ')}${pids.length > PIDS_SHOWN ? ` (+${pids.length - PIDS_SHOWN})` : ''}`)];
  if (root.elapsedSec > 0 && now) stats.push(stat('Started', now - root.elapsedSec * 1000, 'time'));
  stats.push(stat('CPU time', all.reduce((s, p) => s + (p.cpuSec || 0), 0), 'duration'));
  if (root.cmd) stats.push(stat('Command', root.cmd, 'code'));
  const top = [...members].sort((a, b) => (b.cpuPct || 0) - (a.cpuPct || 0) || b.rssBytes - a.rssBytes).slice(0, CHILDREN_SHOWN);
  const cores = (p) => (Math.round((p.cpuPct || 0) / 10) / 10).toFixed(1);
  const sections = top.length ? [{ title: 'Top children', items: top.map((p) => ({ label: p.name, value: `${cores(p)} cores · ${mb(p.rssBytes)}` })) }] : [];
  return { stats, sections };
}

// Adds a "Peak memory" stat to each job: the highest memory seen for its id since the monitor started. `memory` is the
// collector's own. Ids that are gone are forgotten, so the map stays as small as the list of running jobs.
export function trackPeaks(memory, jobs) {
  const before = memory.peaks || new Map();
  const next = new Map();
  for (const j of jobs) {
    if (j.rssBytes === undefined) continue;
    const peak = Math.max(before.get(j.id) || 0, j.rssBytes);
    next.set(j.id, peak);
    j.stats = [...(j.stats || []), stat('Peak memory', peak, 'bytes')];
  }
  memory.peaks = next;
  return jobs;
}
