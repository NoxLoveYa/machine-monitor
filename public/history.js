// The short past of every machine: CPU, memory and GPU load as [time, percent] points, for the sparklines. In memory only; no timers
// of its own. Two sources, one ring: seed() takes the server's last 5 minutes (GET /api/history, once at load and after a reconnect),
// record() takes the live state after each good poll. A point is placed by the machine's report time (`updatedAt`: the monitor's
// clock at the end of the poll), so the two sources agree: a sample is inserted in time order and the same report twice (live and from the history) is one
// point. A sample is taken only when the machine reported anew and while it answers, so a render between polls, a repeated poll and an
// offline or paused machine add nothing. Points older than WINDOW_MS before the newest leave (and a report that far before the newest
// is a clock that went back: the machine's line starts over); a machine that left the state is forgotten. Each series counts its own points (`n`), the revision of its chart: a series that took nothing this time (a machine with no
// GPU report) is not redrawn.

import { gpusOf, isLive } from './model.js';

export const WINDOW_MS = 300_000; // the chart's span: "last 5 min"
export const MAX_SAMPLES = 300; // per series, whatever the interval
const SERIES = ['cpu', 'mem', 'gpu'];
const MAX_ROWS = 1000; // a history answer longer than this is cut (the newest rows are kept)

// How long a silence between two reports of machine `m` is a gap in its chart: three of its intervals, at least 10 s.
export const gapOf = (m) => Math.max(10_000, 3 * (Number.isFinite(m?.intervalMs) ? m.intervalMs : 5000));

const finite = (v) => (Number.isFinite(v) ? Math.max(0, Math.min(100, v)) : null);

// CPU, memory and GPU load of a machine in percent, each null when it does not report it. The GPU is the busiest one.
function sampleOf(m) {
  const hl = m.health || {};
  const util = gpusOf(hl).map((g) => g.util).filter((u) => u !== null);
  return { cpu: finite(hl.cpu?.pct), mem: hl.mem?.total > 0 ? finite((hl.mem.used / hl.mem.total) * 100) : null, gpu: util.length ? Math.max(...util) : null };
}

const empty = () => ({ at: 0, n: { cpu: 0, mem: 0, gpu: 0 }, cpu: [], mem: [], gpu: [] });

export function createHistory() {
  const rings = new Map(); // machine id -> { at, n: { cpu, mem, gpu }, cpu: [[t, v], …], mem, gpu } (each in time order)

  // The newest time the machine's ring knows, of any series (live or seeded).
  const newestOf = (ring) => Math.max(ring.at, ...SERIES.map((key) => ring[key].at(-1)?.[0] ?? 0));

  // Puts the point [t, v] in its place in `ring[key]`; false (and no revision) when that time is already there or is already outside the
  // window of the newest point. Then prunes the window and the count.
  function put(ring, key, t, v) {
    const list = ring[key];
    if (t < newestOf(ring) - WINDOW_MS) return false;
    let i = list.length;
    while (i > 0 && list[i - 1][0] > t) i--;
    if (i > 0 && list[i - 1][0] === t) return false;
    list.splice(i, 0, [t, v]);
    const edge = list[list.length - 1][0] - WINDOW_MS;
    let cut = 0;
    while (cut < list.length && list[cut][0] < edge) cut++;
    cut = Math.max(cut, list.length - MAX_SAMPLES);
    if (cut > 0) list.splice(0, cut);
    ring.n[key]++;
    return true;
  }

  return {
    // state: a normalized state.
    record(state) {
      const ids = new Set(state.machines.map((m) => m.id));
      for (const id of rings.keys()) if (!ids.has(id)) rings.delete(id);
      for (const m of state.machines) {
        if (!isLive(m) || !m.updatedAt) continue;
        let ring = rings.get(m.id);
        if (!ring) rings.set(m.id, (ring = empty()));
        if (ring.at === m.updatedAt) continue;
        if (m.updatedAt < newestOf(ring) - WINDOW_MS) {
          // The server's clock went back by more than the window: what is here belongs to a time that will not come again and would pin
          // the window in the future. The line starts over (the revisions move on, so every chart is drawn again, empty).
          for (const key of SERIES) {
            ring[key].length = 0;
            ring.n[key]++;
          }
          ring.at = 0;
        }
        ring.at = Math.max(ring.at, m.updatedAt);
        const sample = sampleOf(m);
        for (const key of SERIES) if (sample[key] !== null) put(ring, key, m.updatedAt, sample[key]);
      }
    },
    // payload: the answer of /api/history, { machines: { id: [[t, cpu, mem, gpu], …] } }. Anything that is not that shape is ignored,
    // a row with a bad time is skipped, a bad value is left out. Only machines the page knows (`ids`, when given) take rows.
    seed(payload, ids = null) {
      const machines = payload && typeof payload === 'object' && payload.machines && typeof payload.machines === 'object' ? payload.machines : {};
      for (const [id, rows] of Object.entries(machines)) {
        if (!Array.isArray(rows) || (ids && !ids.has(id))) continue;
        let ring = rings.get(id);
        if (!ring) rings.set(id, (ring = empty()));
        for (const row of rows.slice(-MAX_ROWS)) {
          if (!Array.isArray(row) || !(row[0] > 0) || !Number.isFinite(row[0])) continue;
          SERIES.forEach((key, i) => {
            const v = finite(row[i + 1]);
            if (v !== null) put(ring, key, row[0], v);
          });
        }
      }
    },
    // -> { n: { cpu, mem, gpu }, cpu: [[t, v], …], mem, gpu } (the arrays are the ring itself: read them, do not change them); an empty
    // history for an unknown machine. `n[series]` goes up with every new point of that series, so a view redraws a chart only when its
    // own series changed.
    get(id) {
      return rings.get(id) || { n: { cpu: 0, mem: 0, gpu: 0 }, cpu: [], mem: [], gpu: [] };
    },
  };
}
