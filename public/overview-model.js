// What the Overview pane says, as data (docs/ux-redesign/layout.md, "The Overview pane"). Pure: the time is an argument, no DOM.
//   fleetLede   one sentence from the counters, then at most two steering facts: a machine that does not answer, idle capacity while
//               jobs wait, a full machine while jobs wait. It carries no red: the alerts carry the red.
//   lanesOf     one line per machine: CPU, MEM, running and free slots, waiting for it (at most four figures)
//   todayOf     one line from steer-model.js: the day's jobs and busy time, wait p90, the time lost

import { coarse } from './format.js';
import { hasSource, machineOf } from './journal-model.js';
import { fleetOf, lastSeen } from './model.js';
import { countedEntries, dailyOf, dayLine, dayOf, idleOf, idleSignals, lostTime, waitFigures } from './steer-model.js';

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// The number of jobs a machine takes at once, from the newest placement that names it (`placement.room.cap`); null when no entry says.
export function slotCap(state, id) {
  let best = null;
  for (const e of state.journal?.entries ?? []) {
    const cap = e.placement?.room?.cap;
    if (machineOf(e) !== id || !Number.isFinite(cap) || cap <= 0) continue;
    const at = e.times?.started ?? e.times?.requested ?? 0;
    if (!best || at >= best.at) best = { at, cap };
  }
  return best ? best.cap : null;
}

// The waiting entries of `state` (the counted ones: a waiter whose dispatcher is gone waits for nobody) that name machine `id` in
// their wait, as a number per machine id: "waiting for it".
export function waitingForOf(state) {
  const out = {};
  for (const e of countedEntries(state)) {
    if (e.state !== 'waiting' && e.state !== 'queued') continue;
    for (const id of new Set((e.wait?.machines ?? []).map((x) => x.machine))) out[id] = (out[id] ?? 0) + 1;
  }
  return out;
}

// One lane per machine, in the list's order. `idle`: idleSignals of the state (the machines idle while jobs wait).
// -> [{ id, name, sel, live, paused, status, cpu, mem, running, cap, free, waitingFor, idleMs, idleWaiting, away }]
export function lanesOf(state, now, { waitingFor = waitingForOf(state), idle = idleSignals(idleOf(state, now)) } = {}) {
  const idleBy = new Map(idle.map((c) => [c.id, c]));
  return fleetOf(state, now).map((f) => {
    const m = state.machines.find((x) => x.id === f.id);
    const cap = slotCap(state, f.id);
    const signal = idleBy.get(f.id);
    return {
      id: f.id,
      name: f.name,
      sel: `machine:${f.id}`,
      live: f.live,
      paused: f.paused,
      status: f.paused ? 'paused' : f.status,
      cpu: f.live ? f.cpu : null,
      mem: f.live ? f.mem : null,
      running: f.running,
      cap,
      free: f.live && cap !== null ? Math.max(0, cap - f.running) : null,
      waitingFor: waitingFor[f.id] ?? 0,
      idleMs: signal ? signal.idleWaitingMs : 0,
      idleWaiting: signal ? signal.waitingNow : 0,
      away: f.live || f.paused ? '' : lastSeen(m, now),
    };
  });
}

// The sentence at the top of the pane -> { hi, lo }: `hi` the counters in words, `lo` the steering facts ('' when there are none).
export function fleetLede({ running, waiting, lanes = [] }) {
  const facts = [];
  const down = lanes.filter((l) => !l.live && !l.paused);
  if (down.length) facts.push(`${down[0].name} is not answering${down.length > 1 ? ` (and ${down.length - 1} more)` : ''}`);
  const idle = lanes.filter((l) => l.idleMs > 0).sort((a, b) => b.idleMs - a.idleMs)[0];
  if (idle) facts.push(`${idle.name} has been idle ${coarse(idle.idleMs / 1000)} while ${plural(idle.idleWaiting, 'job')} ${idle.idleWaiting === 1 ? 'waits' : 'wait'}`);
  const full = waiting > 0 ? lanes.filter((l) => l.live && l.free === 0 && l.running > 0) : [];
  if (full.length) facts.push(`${full[0].name} is full${full.length > 1 ? ` (and ${full.length - 1} more)` : ''}`);
  const lo = facts.slice(0, 2).join('; ');
  const hi = running || waiting ? `${running ? `${running} running` : 'nothing running'}, ${waiting ? `${waiting} waiting` : 'none waiting'}.` : facts.length ? 'Nothing running.' : 'All quiet.';
  return { hi, lo: lo ? `${lo}.` : '' };
}

// The Today line: "212 jobs · 6h 40m busy · wait p90 6m · 1h 05m lost to failures and hangs"; '' without a job journal or a figure.
export function todayOf(state, now) {
  if (!hasSource(state)) return '';
  const entries = countedEntries(state);
  const day = dailyOf(state.machines)?.days.find((d) => d.day === dayOf(now));
  const wait = waitFigures(entries, now).all;
  const lost = lostTime(entries).totalMs;
  return [day ? dayLine({ ...day, failed: 0, abandoned: 0 }) : '', wait.p90Ms !== null ? `wait p90 ${coarse(wait.p90Ms / 1000)}` : '', lost >= 60_000 ? `${coarse(lost / 1000)} lost to failures and hangs` : ''].filter(Boolean).join(' · ');
}
