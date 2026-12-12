// Polls every machine on its own interval: one combined call per poll, then each collector parses its own section.

import { helpers } from './quote.mjs';
import { combine, newNonce, splitSections } from './script.mjs';
import { PROCS_ID, procsScript, parseProcs, addCpu } from './procs.mjs';
import { normalizeResult, mergeResults } from './normalize.mjs';
import { run as defaultRun } from './runner.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Poller {
  // machines: validated config machines. registry: collector registry. runner(machine, script) -> Promise<{ok, stdout, error}>.
  constructor(machines, registry, { runner = defaultRun, now = Date.now } = {}) {
    this.runner = runner;
    this.now = now;
    this.stopped = false;
    this.machines = machines.map((m) => ({
      cfg: m,
      status: m.paused ? 'paused' : 'connecting',
      error: null,
      updatedAt: null,
      polledAt: null,
      collectorErrors: {},
      memory: {},
      collectors: m.collectors.map((c) => ({ ...c, mod: registry.get(c.id).mod, lastRun: 0, result: null, memory: {} })),
      view: { health: {}, jobs: [], queues: [], notes: [] },
    }));
  }

  start() {
    for (const m of this.machines) if (!m.cfg.paused) this.loop(m);
  }

  stop() {
    this.stopped = true;
  }

  async loop(m) {
    while (!this.stopped) {
      const started = this.now();
      await this.pollOnce(m);
      await sleep(Math.max(200, m.cfg.intervalMs - (this.now() - started)));
    }
  }

  // One poll of one machine. Updates m in place.
  async pollOnce(m) {
    const at = this.now();
    m.polledAt = at;
    const os = m.cfg.os;
    const due = m.collectors.filter((c) => at - c.lastRun >= c.intervalMs);
    const needProcs = due.some((c) => c.mod.uses?.includes('procs'));
    const nonce = newNonce();
    const sections = [];
    if (needProcs) sections.push({ id: PROCS_ID, script: procsScript(os) });
    const asked = new Set();
    const broken = new Set();
    for (const c of due) {
      let text = '';
      try {
        text = c.mod.script ? c.mod.script(os, c.options, helpers) || '' : '';
      } catch (err) {
        c.result = { error: `script: ${err.message}` };
        broken.add(c.id);
        continue;
      }
      if (text) {
        sections.push({ id: c.id, script: text });
        asked.add(c.id);
      }
    }
    let out = {};
    if (sections.length) {
      const res = await this.runner(m.cfg, combine(os, sections, nonce));
      out = splitSections(res.stdout || '', nonce);
      if (!Object.keys(out).length) {
        m.status = 'offline';
        m.error = (res.error || 'no data').slice(0, 160);
        return;
      }
    }
    const finished = this.now();
    const shared = {};
    if (needProcs) {
      const s = out[PROCS_ID];
      if (s && s.complete) shared[PROCS_ID] = addCpu(parseProcs(s.text, os), m.memory, finished);
    }
    for (const c of due) {
      if (broken.has(c.id)) continue;
      c.lastRun = at;
      const s = out[c.id];
      if (asked.has(c.id) && !(s && s.complete)) {
        c.result = { error: 'no data' };
        continue;
      }
      try {
        const r = await c.mod.parse(s ? s.text : '', c.options, { os, machine: m.cfg.id, memory: c.memory, shared, now: finished });
        c.result = { data: normalizeResult(r) };
      } catch (err) {
        c.result = { error: String(err.message || err).slice(0, 160) };
      }
    }
    m.collectorErrors = {};
    const parts = [];
    for (const c of m.collectors) {
      if (c.result?.error) m.collectorErrors[c.id] = c.result.error;
      else if (c.result?.data) parts.push(c.result.data);
    }
    m.view = mergeResults(parts);
    m.status = 'online';
    m.error = null;
    m.updatedAt = finished;
  }

  snapshot() {
    const t = this.now();
    return this.machines.map((m) => ({
      id: m.cfg.id,
      name: m.cfg.name,
      os: m.cfg.os,
      transport: m.cfg.transport,
      status: m.status,
      error: m.error,
      updatedAt: m.updatedAt,
      ageMs: m.updatedAt ? t - m.updatedAt : null,
      intervalMs: m.cfg.intervalMs,
      collectorErrors: m.collectorErrors,
      ...m.view,
    }));
  }
}
