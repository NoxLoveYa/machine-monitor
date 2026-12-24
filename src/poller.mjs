// Polls every machine on its own interval: one combined call per poll, then each collector parses its own section.

import { helpers } from './quote.mjs';
import { combine, newNonce, splitSections, streamScript } from './script.mjs';
import { PROCS_ID, PROCS_NOW, procsScript, parseProcs, parseProcsNow, addCpu } from './procs.mjs';
import { normalizeResult, mergeResults } from './normalize.mjs';
import { applyPolicy, compilePolicy } from './policy.mjs';
import { chainFacts, keepChains, joinJournal } from './journal.mjs';
import { run as defaultRun, stream as defaultStream } from './runner.mjs';
import { createSamples, WINDOW_MS } from './history.mjs';
import { queueStateOf } from './queuestate.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const LIVED_INTERVALS = 3; // a persistent session that lasted this many intervals was healthy: the next reopen is not a retry

// A job without its policy verdict (the verdict of a machine that does not answer is the last poll's, not a fact).
const withoutPolicy = ({ policy, ...job }) => job;

// A job with what the journal join found (src/journal.mjs): the entry it is linked to or folded into, and the entry's verdict.
function withPatch(job, patch) {
  if (!patch) return job;
  const { policy, ...rest } = patch;
  const out = { ...job, ...rest };
  if ('policy' in patch) {
    if (policy) out.policy = policy;
    else delete out.policy;
  }
  return out;
}

// JSON with sorted keys: equal machines give equal text however their keys were ordered.
function stableJson(v) {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${stableJson(v[k])}`).join(',')}}`;
  return JSON.stringify(v) ?? 'null';
}

export class Poller {
  // machines: validated config machines. registry: collector registry. runner(machine, script) -> Promise<{ok, stdout, error}>.
  // streamer(machine, { script, nonce, intervalMs }, { signal, onFrame }) -> Promise<{ error?, frames }>: a persistent session of a machine
  // with `persistent: true`; it calls onFrame(text) for every frame and resolves when the session ends.
  constructor(machines, registry, { runner = defaultRun, streamer = defaultStream, now = Date.now, sleep: wait = sleep } = {}) {
    this.registry = registry;
    this.runner = runner;
    this.streamer = streamer;
    this.now = now;
    this.sleep = wait;
    this.stopped = false;
    this.started = false;
    this.pace = 1; // the engine polls this many times slower while the app's window is hidden
    this.samples = createSamples(); // the last 5 minutes of every machine's loads, for GET /api/history
    this.machines = machines.map((m) => this.makeState(m));
    this.lastPatches = new Map(); // machine id -> (job id -> { journalId?, foldedInto?, inWorktreeOf? }): the links of the last snapshot in which the machine answered
  }

  makeState(m) {
    return {
      cfg: m,
      fingerprint: stableJson(m),
      policy: compilePolicy(m.jobPolicy), // from the validated config; null when the machine has no policy
      stopped: false, // set when the machine is removed or replaced by apply(): its loop ends and an in-flight poll is dropped
      abort: new AbortController(), // aborted with `stopped`: the runner kills the poll process of this state
      status: m.paused ? 'paused' : 'connecting',
      error: null,
      updatedAt: null,
      polledAt: null,
      collectorErrors: {},
      memory: {},
      // `key` is the section id: the same collector may appear twice on a machine (two flag files), so the id alone is not unique.
      collectors: m.collectors.map((c, i) => ({ ...c, key: `${c.id}.${i}`, mod: this.registry.get(c.id).mod, lastRun: 0, result: null, memory: {} })),
      view: { health: {}, jobs: [], queues: [], notes: [] },
      journals: [], // what the entry's job-journal collectors read (src/journal.mjs); served by journal(), not as part of the machine
    };
  }


  start() {
    this.started = true;
    for (const m of this.machines) if (!m.cfg.paused) this.run(m);
  }

  // The loop of a machine: one session for a `persistent` machine, else a poll per interval.
  run(m) {
    return m.cfg.persistent ? this.streamLoop(m) : this.loop(m);
  }

  stop() {
    this.stopped = true;
    for (const m of this.machines) m.abort.abort();
  }

  // Ends a state: its loop stops and the poll in flight is killed and dropped.
  retire(m) {
    m.stopped = true;
    m.abort.abort();
  }

  // Applies a new machine list without a restart, diffing by machine id (see docs/design-config-v2.md section 5):
  // same: untouched; changed: new state and loop, memory of equal entries carried over; removed: stopped; added: started.
  // Every new state is built first, then the list is swapped and the old states are aborted, and only then do the new loops start.
  apply(next) {
    const before = new Map(this.machines.map((m) => [m.cfg.id, m]));
    const kept = new Set();
    const started = [];
    const machines = next.map((cfg) => {
      const old = before.get(cfg.id);
      const fresh = this.makeState(cfg);
      if (old && old.fingerprint === fresh.fingerprint) {
        kept.add(old);
        return old;
      }
      if (old) {
        fresh.memory = old.memory;
        fresh.view = old.view;
        fresh.journals = old.journals;
        fresh.updatedAt = old.updatedAt;
        // An entry keeps its memory (cargo and step estimates) when name, collector and options are all equal.
        const spare = [...old.collectors];
        for (const c of fresh.collectors) {
          const i = spare.findIndex((o) => o.id === c.id && (o.name ?? o.id) === (c.name ?? c.id) && stableJson(o.options) === stableJson(c.options));
          if (i >= 0) c.memory = spare.splice(i, 1)[0].memory;
        }
      }
      started.push(fresh);
      return fresh;
    });
    this.machines = machines;
    this.samples.keep(machines.map((m) => m.cfg.id));
    for (const old of before.values()) if (!kept.has(old)) this.retire(old);
    if (this.started && !this.stopped) for (const m of started) if (!m.cfg.paused) this.run(m);
  }

  // n: the intervals between two polls. Back at 1, a machine that was waiting longer is polled at once.
  setPace(n) {
    this.pace = n;
    if (n === 1) for (const m of this.machines) m.wake?.();
  }

  async loop(m) {
    while (!this.stopped && !m.stopped) {
      const started = this.now();
      try {
        await this.pollOnce(m);
      } catch (err) {
        // A bug or an unexpected error must not end this machine's loop (or the server): show it and poll again.
        m.status = 'offline';
        m.error = String(err?.message || err).slice(0, 160);
      }
      m.paced = 1; // how many intervals this wait has grown to
      await this.sleep(Math.max(200, m.cfg.intervalMs - (this.now() - started)));
      // one interval at a time, and setPace(1) ends the wait at once. shortcut: a persistent session keeps its own pace
      for (let i = 1; i < this.pace && !this.stopped && !m.stopped; i++) {
        m.paced = i + 1;
        await Promise.race([this.sleep(m.cfg.intervalMs), new Promise((wake) => (m.wake = wake))]);
      }
    }
  }

  // The scripts of the collectors in `list` (and the shared process snapshot when `needProcs`): { sections, asked, broken }.
  // `asked`: the keys of the collectors that have a script; `broken`: the ones whose script() threw (their result is the error).
  plan(m, list, needProcs) {
    const os = m.cfg.os;
    const sections = [];
    if (needProcs) sections.push({ id: PROCS_ID, script: procsScript(os) });
    const asked = new Set();
    const broken = new Set();
    for (const c of list) {
      let text = '';
      try {
        text = c.mod.script ? c.mod.script(os, c.options, helpers) || '' : '';
      } catch (err) {
        c.result = { error: `script: ${err.message}` };
        broken.add(c.key);
        continue;
      }
      if (text) {
        sections.push({ id: c.key, script: text });
        asked.add(c.key);
      }
    }
    return { sections, asked, broken };
  }

  // One poll of one machine. Updates m in place.
  async pollOnce(m) {
    const at = this.now();
    m.polledAt = at;
    const os = m.cfg.os;
    const due = m.collectors.filter((c) => at - c.lastRun >= c.intervalMs);
    const needProcs = due.some((c) => c.mod.uses?.includes('procs'));
    const nonce = newNonce();
    const { sections, asked, broken } = this.plan(m, due, needProcs);
    let out = {};
    let partial = null; // the run failed (timeout) but produced sections: shown as "degraded", not as a silent "online"
    if (sections.length) {
      let res;
      try {
        res = await this.runner(m.cfg, combine(os, sections, nonce), { signal: m.abort.signal });
      } catch (err) {
        res = { ok: false, stdout: '', error: String(err?.message || err) };
      }
      if (m.stopped || this.stopped) return; // removed or replaced while the poll ran: the result is dropped
      out = splitSections(res.stdout || '', nonce);
      if (res.ok === false) partial = (res.error || 'the poll failed').slice(0, 160);
      if (!Object.keys(out).length) {
        m.status = 'offline';
        m.error = (res.error || 'no data').slice(0, 160);
        return;
      }
      // The command ended with an error (ssh dropped: 255) after only some sections came back.
      if (!partial && res.code && sections.some((s) => !out[s.id]?.complete)) partial = (res.error || `exit code ${res.code}`).slice(0, 160);
    }
    await this.ingest(m, { due, needProcs, asked, broken, out, partial });
  }

  // A machine with `persistent: true`: one session that prints a frame every interval, reopened when it ends. The scripts are built once
  // per session; a collector that asks to run less often than the frame runs in every k-th frame (the remote loop counts frames).
  async streamLoop(m) {
    let failures = 0; // sessions in a row that were short (lived less than LIVED_INTERVALS intervals)
    while (!this.stopped && !m.stopped) {
      const interval = m.cfg.intervalMs;
      const everyOf = (c) => Math.max(1, Math.round(c.intervalMs / interval));
      const users = m.collectors.filter((c) => c.mod.uses?.includes('procs'));
      const plan = this.plan(m, m.collectors, users.length > 0);
      const sections = plan.sections.map((s) => ({ ...s, every: s.id === PROCS_ID ? [...new Set(users.map(everyOf))] : [everyOf(m.collectors.find((c) => c.key === s.id))] }));
      const nonce = newNonce();
      let queue = Promise.resolve(); // frames are applied one after the other, in the order they came
      const onFrame = (text) => {
        queue = queue.then(() => this.frame(m, plan, text, nonce)).catch((err) => {
          m.status = 'offline';
          m.error = String(err?.message || err).slice(0, 160);
        });
      };
      const opened = this.now();
      m.polledAt = opened;
      let res;
      try {
        res = await this.streamer(m.cfg, { script: streamScript(m.cfg.os, sections, interval, nonce, m.cfg.timeoutMs), nonce, intervalMs: interval }, { signal: m.abort.signal, onFrame });
      } catch (err) {
        res = { error: String(err?.message || err), frames: 0 };
      }
      await queue;
      if (m.stopped || this.stopped) return;
      m.status = 'offline';
      m.error = `${res.frames ? 'connection lost' : 'cannot connect'}: ${res.error || 'the session ended'}`.slice(0, 160);
      // A session that lived a few intervals was a dropped link: it is reopened after one interval. A short one (it never connected, or
      // it ended after a frame or two, as a host that accepts the login and drops it again does) backs off, up to a minute, whatever
      // it printed: one frame is no proof that the next login will last.
      failures = this.now() - opened >= LIVED_INTERVALS * interval ? 0 : failures + 1;
      await this.sleep(Math.min(60_000, interval * 2 ** Math.max(0, failures - 1)));
    }
  }

  // One frame of a session: the sections that were due in it.
  async frame(m, plan, text, nonce) {
    if (m.stopped || this.stopped) return;
    const at = this.now();
    m.polledAt = at;
    const out = splitSections(text, nonce);
    if (!Object.keys(out).length) {
      // A frame in which no section was due: the session is alive and says nothing new. The state of the machine stays as it is.
      if (m.status === 'online' || m.status === 'degraded') m.updatedAt = at;
      return;
    }
    // A collector with a script of its own is due when its section is in the frame; one that only reads the shared process snapshot
    // (it has no script) when that section is in the frame and its own interval has passed; any other when its interval has.
    const due = m.collectors.filter((c) => {
      if (plan.asked.has(c.key)) return Boolean(out[c.key]);
      const late = at - c.lastRun >= c.intervalMs;
      return c.mod.uses?.includes('procs') ? Boolean(out[PROCS_ID]) && late : late;
    });
    const needProcs = Boolean(out[PROCS_ID]) && due.some((c) => c.mod.uses?.includes('procs'));
    await this.ingest(m, { due, needProcs, asked: plan.asked, broken: plan.broken, out, partial: null });
  }

  // The part of a poll after the output is in: parse every due collector's section and publish the machine's view.
  async ingest(m, { due, needProcs, asked, broken, out, partial }) {
    const os = m.cfg.os;
    const at = m.polledAt;
    const finished = this.now();
    const shared = {};
    if (needProcs) {
      const s = out[PROCS_ID];
      if (s && s.complete) {
        shared[PROCS_NOW] = parseProcsNow(s.text); // the clock the elapsed times of the rows were measured by
        // CPU% is a change over the machine's own clock: frames of a persistent session can arrive in a burst (a stalled link that
        // catches up), and the time they reach this process is no measure of the time between the two snapshots.
        shared[PROCS_ID] = addCpu(parseProcs(s.text, os), m.memory, shared[PROCS_NOW] ?? finished);
      }
    }
    for (const c of due) {
      if (broken.has(c.key)) continue;
      c.lastRun = at;
      const s = out[c.key];
      if (asked.has(c.key) && !(s && s.complete)) {
        c.result = { error: 'no data' };
        continue;
      }
      try {
        const r = await c.mod.parse(s ? s.text : '', c.options, { os, machine: m.cfg.id, memory: c.memory, shared, now: finished });
        const data = normalizeResult(r, m.cfg.id);
        const chains = data.jobs ? chainFacts(data.jobs) : null; // before the policy removes the command lines and process ids
        if (data.jobs) applyPolicy(data.jobs, m.policy);
        // An entry bound to a project gives its jobs that project; a projectId the collector set is never overwritten.
        if (c.project && data.jobs) data.jobs = data.jobs.map((j) => (j.projectId ? j : { ...j, projectId: c.project }));
        if (chains) keepChains(data.jobs, chains);
        c.result = { data };
      } catch (err) {
        c.result = { error: String(err.message || err).slice(0, 160) };
      }
    }
    m.collectorErrors = {};
    const parts = [];
    for (const c of m.collectors) {
      const twice = m.collectors.filter((o) => o.id === c.id).length > 1;
      if (c.result?.error) m.collectorErrors[twice ? c.key : c.id] = c.result.error;
      else if (c.result?.data) parts.push(c.result.data);
    }
    m.view = mergeResults(parts);
    m.journals = this.readJournals(m);
    m.status = partial ? 'degraded' : 'online';
    m.error = partial;
    m.updatedAt = finished;
    // A point only when a collector that ran in this poll brought health: a poll where only a slower collector was due would otherwise
    // record the last health again as new. A machine removed while its poll was parsing leaves no sample behind.
    const measured = due.some((c) => !broken.has(c.key) && c.result?.data?.health);
    if (measured && !m.stopped && !this.stopped) this.samples.record(m.cfg.id, finished, m.view.health);
  }

  // The journals of a machine's collectors, one per `job-journal` entry (or any collector that returns `journal`), with the entry's
  // name and project. An entry whose poll failed is listed with its error and no entries.
  readJournals(m) {
    const out = [];
    for (const c of m.collectors) {
      const base = { name: c.name ?? c.id, projectId: c.project };
      const data = c.result?.data?.journal;
      if (data) out.push({ ...base, ...data, ok: true });
      else if (c.id === 'job-journal' && c.result?.error) out.push({ ...base, origin: m.cfg.id, entries: [], skipped: { unknownSchema: 0, bad: 0, big: 0, more: 0 }, ok: false, error: c.result.error });
    }
    return out;
  }

  // What GET /api/state serves as `journal`: { entries, sources } (docs/job-journal.md). Entries are joined with the process rows of
  // the machines that answer; the rows themselves are marked by snapshot().
  journal(join = joinJournal(this.machines)) {
    return { entries: join.entries, sources: join.sources };
  }

  // What GET /api/state serves of the machines: { machines, journal }. The join is worked out once for both.
  state() {
    const join = joinJournal(this.machines);
    return { machines: this.snapshot(join), journal: this.journal(join) };
  }

  // What GET /api/history serves: { generatedAt, machines: { id: [[t, cpu, mem, gpu], …] } } for the last 5 minutes.
  history() {
    const now = this.now();
    return { generatedAt: now, windowS: WINDOW_MS / 1000, machines: this.samples.export(now) };
  }

  // The links of the rows of a machine that does not answer: its rows are the last poll's, so what the join found then (the entry a row
  // is linked to or folded into, or whose worktree it runs in) stays, as long as the row is still in the machine's last view and the
  // entry in the journal. Without it the row would come back beside the entry the moment the machine stops answering.
  remembered(m, join) {
    const id = m.cfg.id;
    if (m.status === 'online' || m.status === 'degraded') {
      const now = new Map();
      for (const j of m.view.jobs) {
        const { journalId, foldedInto, inWorktreeOf } = join.patches.get(id)?.get(j.id) || {};
        if (journalId || foldedInto || inWorktreeOf) now.set(j.id, { ...(journalId ? { journalId } : {}), ...(foldedInto ? { foldedInto } : {}), ...(inWorktreeOf ? { inWorktreeOf } : {}) });
      }
      this.lastPatches.set(id, now);
      return now;
    }
    const kept = new Map();
    const keys = new Set(join.entries.map((e) => e.key));
    const jobs = new Set(m.view.jobs.map((j) => j.id));
    for (const [jobId, p] of this.lastPatches.get(id) || []) {
      if (!jobs.has(jobId)) continue;
      const left = Object.fromEntries(Object.entries(p).filter(([, key]) => keys.has(key)));
      if (Object.keys(left).length) kept.set(jobId, left);
    }
    this.lastPatches.set(id, kept);
    return kept;
  }

  // The scheduler's machines snapshot (machines.json next to a journal, docs/job-journal.md): machine id -> the entry of the file. The
  // last read of every job-journal collector counts, even when its machine does not answer now: a disable is a standing fact, and its
  // end is judged by this clock (src/queuestate.mjs).
  queueEntries() {
    const out = new Map();
    for (const m of this.machines) {
      for (const c of m.collectors) for (const e of c.result?.data?.queueMachines?.machines ?? []) out.set(e.id, e);
    }
    return out;
  }

  snapshot(join = joinJournal(this.machines)) {
    const t = this.now();
    const { patches } = join;
    const entries = this.queueEntries();
    const ids = new Set(this.machines.map((m) => m.cfg.id));
    for (const id of this.lastPatches.keys()) if (!ids.has(id)) this.lastPatches.delete(id);
    return this.machines.map((m) => {
      const links = this.remembered(m, join);
      const answers = m.status === 'online' || m.status === 'degraded';
      const queue = queueStateOf(entries.get(m.cfg.id), t); // disabled, maintenance or invalid in the scheduler; absent when enabled
      return {
        id: m.cfg.id,
        name: m.cfg.name,
        os: m.cfg.os,
        transport: m.cfg.transport,
        persistent: m.cfg.persistent === true,
        paused: m.cfg.paused === true,
        projects: m.cfg.projects || [],
        status: m.status,
        error: m.error,
        updatedAt: m.updatedAt,
        ageMs: m.updatedAt ? t - m.updatedAt : null,
        intervalMs: m.cfg.intervalMs,
        // the waits a hidden window added are not silence: the staleness rule (public/model.js) must not count them
        timeoutMs: m.cfg.timeoutMs + ((m.paced || 1) - 1) * m.cfg.intervalMs,
        collectorErrors: m.collectorErrors,
        ...(queue ? { queue } : {}),
        ...m.view,
        // a machine that does not answer keeps the links of its last poll, but not its verdicts
        jobs: answers ? m.view.jobs.map((j) => withPatch(j, patches.get(m.cfg.id)?.get(j.id))) : m.view.jobs.map((j) => withoutPolicy(withPatch(j, links.get(j.id)))),
      };
    });
  }
}
