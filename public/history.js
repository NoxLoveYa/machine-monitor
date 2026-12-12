// The short past of every machine: CPU, memory and GPU load from successive snapshots, for the sparklines. In memory only; no timers
// of its own: the page calls record() after each good poll. A sample is taken only when the machine reported anew (its `updatedAt`
// moved) and while it answers, so a render between polls, a repeated poll and an offline or paused machine add nothing. At most
// MAX_SAMPLES per series (3 minutes at the page's 2 s poll); a machine that left the state is forgotten.

import { gpusOf, isLive } from './model.js';

export const MAX_SAMPLES = 90;

const finite = (v) => (Number.isFinite(v) ? Math.max(0, Math.min(100, v)) : null);

// CPU, memory and GPU load of a machine in percent, each null when it does not report it. The GPU is the busiest one.
function sampleOf(m) {
  const hl = m.health || {};
  const util = gpusOf(hl).map((g) => g.util).filter((u) => u !== null);
  return { cpu: finite(hl.cpu?.pct), mem: hl.mem?.total > 0 ? finite((hl.mem.used / hl.mem.total) * 100) : null, gpu: util.length ? Math.max(...util) : null };
}

export function createHistory() {
  const rings = new Map(); // machine id -> { at, rev, cpu: [], mem: [], gpu: [] }
  return {
    // state: a normalized state.
    record(state) {
      const ids = new Set(state.machines.map((m) => m.id));
      for (const id of rings.keys()) if (!ids.has(id)) rings.delete(id);
      for (const m of state.machines) {
        if (!isLive(m) || !m.updatedAt) continue;
        let ring = rings.get(m.id);
        if (!ring) rings.set(m.id, (ring = { at: 0, rev: 0, cpu: [], mem: [], gpu: [] }));
        if (ring.at === m.updatedAt) continue;
        ring.at = m.updatedAt;
        ring.rev++;
        const sample = sampleOf(m);
        for (const key of ['cpu', 'mem', 'gpu']) {
          if (sample[key] === null) continue;
          ring[key].push(sample[key]);
          if (ring[key].length > MAX_SAMPLES) ring[key].shift();
        }
      }
    },
    // -> { rev, cpu, mem, gpu } (the arrays are the ring itself: read them, do not change them); an empty history for an unknown machine.
    // `rev` goes up with every new sample, so a view redraws a chart only when it changed.
    get(id) {
      return rings.get(id) || { rev: 0, cpu: [], mem: [], gpu: [] };
    },
  };
}
