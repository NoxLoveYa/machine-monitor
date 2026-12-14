// What the Overview pane says, as data (docs/ux-redesign/layout.md, "The Overview pane"). Pure: the time is an argument, no DOM.
//   fleetLede   one sentence from the counters, then at most two steering facts: a machine that does not answer, idle capacity while
//               jobs wait, a full machine while jobs wait. It carries no red: the alerts carry the red.
//   lanesOf     one line per machine: CPU, MEM, running and free slots, waiting for it (at most four figures)
//   todayOf     one line from steer-model.js: the day's jobs and busy time, wait p90, the time lost

import { awayState, coarse, queueLine } from './format.js';
import { hasSource } from './journal-model.js';
import { fleetOf, lastSeen } from './model.js';
import { machineDown } from './notify-model.js';
import { countedEntries, dailyOf, dayLine, dayOf, idleOf, idleSignals, lostTime, slotCap, waitFigures } from './steer-model.js';

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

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
// -> [{ id, name, sel, live, paused, status, cpu, mem, running, cap, free, waitingFor, idleMs, idleWaiting, down, connecting, away }]
// `down`: the machine-down alert's own rule (notify-model.js machineDown), so the lede never says "not answering" before the bell does.
export function lanesOf(state, now, { waitingFor = waitingForOf(state), idle = idleSignals(idleOf(state, now)) } = {}) {
  const idleRows = idleOf(state, now); // cached per state and clock: the slots in use are counted the way the idle check counts them
  const idleBy = new Map(idle.map((c) => [c.id, c]));
  const entries = state.journal?.entries ?? [];
  return fleetOf(state, now).map((f) => {
    const m = state.machines.find((x) => x.id === f.id);
    const cap = slotCap(entries, f.id);
    const signal = idleBy.get(f.id);
    const slots = idleRows.find((c) => c.id === f.id);
    return {
      id: f.id,
      name: f.name,
      sel: `machine:${f.id}`,
      live: f.live,
      paused: f.paused,
      status: f.paused ? 'paused' : f.status,
      sched: f.paused || !awayState(m) ? '' : queueLine(m.queue, now), // disabled or in maintenance, in one line
      cpu: f.live ? f.cpu : null,
      mem: f.live ? f.mem : null,
      running: f.running,
      cap,
      // the slots in use are the journal jobs idleCapacity counts, so the figure and the idle check never disagree (a hand-started
      // process row has no entry: it is in `running`, not in the slots)
      free: f.live && cap !== null && slots ? Math.max(0, cap - slots.running) : null,
      waitingFor: waitingFor[f.id] ?? 0,
      idleMs: signal ? signal.idleWaitingMs : 0,
      idleWaiting: signal ? signal.waitingNow : 0,
      down: machineDown(m, now),
      connecting: !f.live && !f.paused && f.status === 'connecting',
      away: f.live || f.paused ? '' : lastSeen(m, now),
    };
  });
}

// The sentence at the top of the pane -> { hi, lo }: `hi` the counters in words, `lo` the steering facts ('' when there are none).
export function fleetLede({ running, waiting, lanes = [] }) {
  const facts = [];
  const down = lanes.filter((l) => l.down);
  if (down.length) facts.push(`${down[0].name} is not answering${down.length > 1 ? ` (and ${down.length - 1} more)` : ''}`);
  const connecting = lanes.filter((l) => l.connecting);
  if (connecting.length) facts.push(`${connecting[0].name} is connecting${connecting.length > 1 ? ` (and ${connecting.length - 1} more)` : ''}`);
  const idle = lanes.filter((l) => l.idleMs > 0).sort((a, b) => b.idleMs - a.idleMs)[0];
  if (idle) facts.push(`${idle.name} has been idle ${coarse(idle.idleMs / 1000)} while ${plural(idle.idleWaiting, 'job')} ${idle.idleWaiting === 1 ? 'waits' : 'wait'}`);
  // a full machine is a steering fact only when a job waits for it
  const full = waiting > 0 ? lanes.filter((l) => l.live && l.free === 0 && l.running > 0 && l.waitingFor > 0) : [];
  if (full.length) facts.push(`${full[0].name} is full${full.length > 1 ? ` (and ${full.length - 1} more)` : ''}`);
  const lo = facts.slice(0, 2).join('; ');
  const hi = running || waiting ? `${running ? `${running} running` : 'nothing running'}, ${waiting ? `${waiting} waiting` : 'none waiting'}.` : facts.length ? 'Nothing running.' : 'All quiet.';
  return { hi, lo: lo ? `${lo}.` : '' };
}

// The Today line: "212 jobs · 6h 40m busy · wait p90 6m · 1h 05m lost to failures and hangs"; '' without a job journal or a figure.
export function todayOf(state, now) {
  if (!hasSource(state)) return '';
  // the journal's window is the last 100 jobs, which may reach back days: only the jobs requested today are today's
  const today = dayOf(now);
  const entries = countedEntries(state).filter((e) => Number.isFinite(e.times?.requested) && dayOf(e.times.requested) === today);
  const day = dailyOf(state.machines)?.days.find((d) => d.day === today);
  const wait = waitFigures(entries, now).all;
  const lost = lostTime(entries).totalMs;
  return [day ? dayLine({ ...day, failed: 0, abandoned: 0 }) : '', wait.p90Ms !== null ? `wait p90 ${coarse(wait.p90Ms / 1000)}` : '', lost >= 60_000 ? `${coarse(lost / 1000)} lost to failures and hangs` : ''].filter(Boolean).join(' · ');
}
