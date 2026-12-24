// Which jobs run and wait, and what the counters count, built from the normalized state. Pure: the time is an argument.
// A job of the job journal is ONE item ({ m, j, run }) in place of the process rows it is linked to or folded into
// (docs/job-journal.md).

import { isGroup, isLiveEntry, namer, waitSince } from './journal-model.js';
import { lanesOf, waitingForOf } from './overview-model.js';
import { idleOf, idleSignals } from './steer-model.js';
import { groupSentence, isCoveredRow, isLive, runsOf, visibleJobs } from './model.js';

const RUNNING_SORT = { running: 0, degraded: 1, queued: 2 };
const WAITING_LIMIT = 20;

const namers = new WeakMap();
export function nameOfIn(state) {
  if (!namers.has(state)) namers.set(state, namer(state.machines));
  return namers.get(state);
}

// A run as an item of the lists ({ m, j, run }), so every list treats entries and process rows alike.
const asItem = (r, extra = {}) => ({ m: r.m, j: r.j, run: r, ...extra });

// The jobs that wait for machine `m`, as `run:<key>`: live entries that name it in their wait and that nobody has given up (the
// same ones overview-model.js waitingForOf counts), the longest wait first.
export function machineWaiting(state, m) {
  return runsOf(state)
    .filter((r) => isLiveEntry(r.e) && r.originLive && !r.gone && r.j.state === 'queued' && (r.e.wait?.machines ?? []).some((x) => x.machine === m.id))
    .sort((a, b) => (waitSince(a.e) ?? Infinity) - (waitSince(b.e) ?? Infinity))
    .slice(0, WAITING_LIMIT)
    .map((r) => `run:${r.e.key}`);
}

// What counts as a job running: not a gate (a group entry: its jobs are the jobs), not one that is shown as unknown, and not a
// process row annotated as running in the worktree of an entry that is counted (it is listed, but the entry is the job).
const isCounted = (state, item) => !item.stale && !(item.run && isGroup(item.run.e)) && !isCoveredRow(state, item.j);

// The jobs running (or queued, or degraded), running first: [{ m, j }] for a process row of a machine that answers, [{ m, j, run }] for
// a journal entry (`stale`: the machine it runs on does not answer, so it is listed as unknown and counted nowhere).
const runningJobs = (state) => {
  // the sort is stable: at the same state a journal job comes before the process nobody scheduled
  const jobs = [
    ...runsOf(state).filter((r) => isLiveEntry(r.e) && !r.gone && r.j.state in RUNNING_SORT).map((r) => asItem(r, { stale: !isLive(r.m) || !r.originLive })),
    ...state.machines.flatMap((m) => (isLive(m) ? visibleJobs(state, m).filter((j) => j.state in RUNNING_SORT).map((j) => ({ m, j })) : [])),
  ];
  return jobs.sort((a, b) => RUNNING_SORT[a.j.state] - RUNNING_SORT[b.j.state]);
};

// The sentence of a group ("building on Desktop · failed on Mac"); '' when nothing is going on.
export const groupText = (g, now) =>
  groupSentence(g, now)
    .map((c) => (c.more ? c.verb : `${c.verb}${c.machines.length ? ` on ${c.machines.join(', ')}` : ''}`))
    .join(' · ');

// How long an item has waited (seconds; null when nothing says: a process row of a machine's own queue).
const waitedSec = (item, now) => {
  const since = item.run ? waitSince(item.run.e) : undefined;
  return since === undefined ? null : Math.max(0, (now - since) / 1000);
};
// Waiting: the longest wait first, those with no known wait last (a stable sort keeps the list's order inside a tie).
const byLongestWait = (now) => (a, b) => (waitedSec(b, now) ?? -1) - (waitedSec(a, now) ?? -1);
// Running: grouped by machine (the machines' order), the longest elapsed first.
const byMachineThenElapsed = (state) => {
  const order = new Map(state.machines.map((m, i) => [m.id, i]));
  return (a, b) => (order.get(a.m.id) ?? 1e9) - (order.get(b.m.id) ?? 1e9) || (Number.isFinite(b.j.elapsedSec) ? b.j.elapsedSec : -1) - (Number.isFinite(a.j.elapsedSec) ? a.j.elapsedSec : -1);
};

// The jobs of `state` at the time `now` (ms) that the counters count, a job once: -> { counts: { running, waiting, lanes },
// jobs: { running, waiting } }, both lists in display order. `lanes`: overview-model.js lanesOf.
export function buildList(state, now) {
  const counted = runningJobs(state).filter((item) => isCounted(state, item));
  const isWaiting = ({ j }) => j.state === 'queued';
  const running = counted.filter((item) => !isWaiting(item)).sort(byMachineThenElapsed(state));
  const waiting = counted.filter(isWaiting).sort(byLongestWait(now));
  const lanes = lanesOf(state, now, { waitingFor: waitingForOf(state), idle: idleSignals(idleOf(state, now)) });
  return { counts: { running: running.length, waiting: waiting.length, lanes }, jobs: { running, waiting } };
}
