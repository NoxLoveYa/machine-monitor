// The short past of every machine's load, kept by the server so a freshly opened page draws full charts at once: per machine a ring of
// { t, cpu, mem, gpu } (t: the monitor's own clock at the end of the poll that got the report, ms; the loads in percent, null for a series it does not report) for the last
// WINDOW_MS, from successful polls only. In memory; the count is bounded (MAX_SAMPLES per machine) whatever the poll interval is.

export const WINDOW_MS = 300_000;
export const MAX_SAMPLES = 300;

const pct = (v) => (Number.isFinite(v) ? Math.round(Math.max(0, Math.min(100, v)) * 10) / 10 : null);

// CPU, memory and the busiest GPU of a normalized `health`, each null when it is not reported.
export function sampleOf(health) {
  const hl = health && typeof health === 'object' ? health : {};
  const util = (Array.isArray(hl.gpus) ? hl.gpus : []).map((g) => pct(g?.util)).filter((u) => u !== null);
  return {
    cpu: pct(hl.cpu?.pct),
    mem: hl.mem?.total > 0 && Number.isFinite(hl.mem.used) ? pct((hl.mem.used / hl.mem.total) * 100) : null,
    gpu: util.length ? Math.max(...util) : null,
  };
}

export function createSamples({ windowMs = WINDOW_MS, max = MAX_SAMPLES } = {}) {
  const rings = new Map(); // machine id -> [{ t, cpu, mem, gpu }] oldest first
  return {
    // One good poll of machine `id` that ended at `t`. The same time twice is ignored; a report with no number at all is not a sample.
    // A time before the newest one means the clock went back (a step, not a late answer: the polls of a machine run one after the
    // other): the samples from `t` on belong to a future that did not happen and go, so the chart does not freeze until the clock
    // catches up. The ring drops what is older than the window and, at the count, the oldest.
    record(id, t, health) {
      if (!Number.isFinite(t)) return;
      const s = sampleOf(health);
      if (s.cpu === null && s.mem === null && s.gpu === null) return;
      let ring = rings.get(id);
      if (!ring) rings.set(id, (ring = []));
      if (ring.length && ring.at(-1).t === t) return;
      while (ring.length && ring.at(-1).t > t) ring.pop();
      ring.push({ t, ...s });
      while (ring.length && (ring[0].t < t - windowMs || ring.length > max)) ring.shift();
    },
    // A machine that left the config is forgotten: `ids` are the ids that remain.
    keep(ids) {
      const keep = new Set(ids);
      for (const id of rings.keys()) if (!keep.has(id)) rings.delete(id);
    },
    // -> { [id]: [[t, cpu, mem, gpu], …] } for the samples still inside the window at `now`.
    export(now) {
      const out = {};
      for (const [id, ring] of rings) out[id] = ring.filter((s) => s.t >= now - windowMs).map((s) => [s.t, s.cpu, s.mem, s.gpu]);
      return out;
    },
  };
}
