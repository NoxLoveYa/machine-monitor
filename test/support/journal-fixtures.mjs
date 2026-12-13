// Invented job-journal files and the script output that lists them (docs/job-journal.md). Machines main, builder and mac-mini, project app.

export const NOW = 1_800_000_000_000; // the monitor's clock at the poll
export const OFFSET = 3 * 3_600_000; // the origin's clock is 3 hours ahead: it is what the entries and the printed `now=` are in
export const ORIGIN_NOW = NOW + OFFSET;
export const ago = (ms) => ORIGIN_NOW - ms; // a time `ms` ago, as the origin's clock reads it
export const inMonitorClock = (ms) => NOW - ms; // the same time as the monitor must show it

// A finished job, as a file holds it.
export function finished(id, over = {}) {
  return {
    schema: 'job-journal/1', id, parent: null, kind: 'test', label: 'cargo test -p core', command: 'cargo test -p core -- --test-threads 4', class: 'win-run', project: 'app', worktree: 'app-wt-docs',
    origin: { machine: 'main', pid: 4242, pidStart: ago(600_000) }, owner: { pid: 4242, pidStart: ago(600_000) },
    state: 'done', wait: null,
    placement: { kind: 'fastest', machine: 'builder', preferred: 'builder', reason: 'fastest free', skipped: [{ machine: 'mac-mini', why: 'busy flag' }] },
    times: { requested: ago(100_000), started: ago(95_000), ended: ago(30_000) },
    attempts: [{ n: 1, machine: 'builder', started: ago(95_000), ended: ago(30_000), outcome: 'ok', exit: 0, runId: `run-${id}`, log: `/tmp/runs/${id}.log`, link: [`run-${id}`] }],
    exit: 0, outcome: 'ok', updated: ago(30_000), ...over,
  };
}

// A job that is running on `machine` under the run id `link`, dispatched by process `pid` that started `startedAgo` ms ago.
export function live(id, { machine = 'builder', link = `run-${id}`, pid = 4242, startedAgo = 120_000, ...over } = {}) {
  return finished(id, {
    state: 'running', exit: null, outcome: null,
    origin: { machine: 'main', pid, pidStart: ago(startedAgo) }, owner: { pid, pidStart: ago(startedAgo) },
    times: { requested: ago(startedAgo), started: ago(startedAgo - 5000), ended: null },
    attempts: [{ n: 1, machine, started: ago(startedAgo - 5000), ended: null, outcome: 'running', runId: link, link: [link] }],
    updated: ago(2000), ...over,
  });
}

// One line of the script's output for a file (the name is the entry's id).
export const line = (entry) => `>${entry.id}.json\t${JSON.stringify(entry)}`;

// The whole output of the script: the origin's clock, then the lines.
export const listing = (lines, now = ORIGIN_NOW) => [`now=${now}`, ...lines].join('\n');

// A row of the shared process snapshot, as parseProcs makes it.
export const proc = (pid, ppid, name, cmd, elapsedSec = 60) => ({ pid, ppid, name, base: name.toLowerCase().replace(/\.exe$/, ''), exe: '', cmd, cpuSec: 1, cpuPct: 0, rssBytes: 1000, elapsedSec });
