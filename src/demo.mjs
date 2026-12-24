// Demo mode: three invented machines with slowly changing numbers. Used for screenshots and for trying the app without a config.
// Scenarios (`--scenario`): busy (the default: five projects at once, a failure, jobs that wait), idle (nothing runs or waits) and
// away (one machine the scheduler switched off, one that does not answer).

import { sampleOf, WINDOW_MS } from './history.mjs';

const GB = 1024 ** 3;
const wave = (t, period, lo, hi, phase = 0) => lo + ((Math.sin((t / period) * 2 * Math.PI + phase) + 1) / 2) * (hi - lo);

export const SCENARIOS = ['busy', 'idle', 'away'];

// The one project of the demo's config: its cargo jobs are its two worktrees. The others (atlas-web, game-tools) are known only from the
// job journal, and the two Ghidra files only from their process.
const PROJECT = { id: 'workspace', name: 'Workspace' };

// The lines a test run has written after `t` seconds: one more every three seconds, the last 24 kept.
const TESTS = ['routes::health_is_public', 'routes::unknown_path_is_404', 'auth::expired_token_is_refused', 'auth::token_survives_restart', 'retry::backs_off_twice', 'retry::gives_up_after_five', 'store::writes_are_atomic', 'store::reads_during_compaction', 'limits::burst_is_smoothed', 'limits::per_key_counters'];
function testLog(startedAt, t) {
  const done = Math.min(236, 96 + Math.floor(t / 3));
  return Array.from({ length: 24 }, (_, i) => {
    const n = done - 23 + i;
    return `${new Date(startedAt + (n - 96) * 3000).toISOString().slice(11, 19)} INFO  test ${TESTS[n % TESTS.length]} ... ok`;
  });
}

const INTERVAL_MS = 5000;
const OFFSET_MS = { workstation: 0, 'build-box': 1700, 'studio-mac': 3100 }; // each machine reports at its own moment of the interval

// The demo's job journal (docs/job-journal.md): what the poller's journal() returns, in the monitor's clock. The running test is the
// `workstation` job 'b'; the finished ones are a few minutes to an hour old.
function demoJournal(now, scenario) {
  const min = 60_000;
  const attempt = (n, machine, startedAgo, endedAgo, outcome, extra = {}) => ({
    n, machine, started: now - startedAgo * min, ended: endedAgo === null ? undefined : now - endedAgo * min, outcome, exit: undefined, reason: undefined, runId: `20260102-0${n}${machine.length}-${n}a1f`, log: `C:\\queue\\logs\\${machine}-20260102-0${n}${machine.length}-${n}a1f.log`, link: [`20260102-0${n}${machine.length}-${n}a1f`], ...extra,
  });
  // as a scheduler writes it: the command of a job is its label, unless it says more; a gate has none
  const entry = (id, over) => ({
    key: `workstation/job-journal/${id}`, id, parent: null, kind: 'test', label: id, command: over.kind === 'group' ? undefined : over.label, class: 'win-run', project: 'workspace', projectId: PROJECT.id, worktree: 'api-server',
    origin: { machine: 'workstation', pid: 4242, pidStart: now - 90 * min }, owner: { pid: 4242, pidStart: now - 90 * min },
    state: 'done', wait: null, placement: { kind: 'fastest', machine: 'build-box', preferred: 'build-box', reason: 'fastest free', skipped: [] },
    times: { requested: now - 10 * min, started: now - 10 * min, ended: now - 8 * min }, attempts: [], exit: 0, outcome: 'ok', updated: now - 8 * min, adopted: undefined,
    ownerAlive: undefined, originAlive: undefined, originMachine: 'workstation', originStatus: 'online', ranOn: 'build-box', ranOnStatus: 'degraded', links: [], folded: [], dispatcherGone: false, ...over,
  });
  const live = { state: 'running', exit: null, outcome: null, updated: now - 2000, ownerAlive: true, originAlive: true, times: { requested: now - 3 * min, started: now - 3 * min } };
  const entries = [
    entry('demo-run', {
      ...live, label: 'cargo test -p api-server', ranOn: 'workstation', ranOnStatus: 'online',
      placement: { kind: 'fallback', machine: 'workstation', preferred: 'build-box', reason: 'build-box unreachable since 03:01:12', skipped: [{ machine: 'studio-mac', why: 'busy flag' }] },
      attempts: [attempt(1, 'workstation', 3, null, 'running', { link: ['demo-run'] })], links: [{ machine: 'workstation', jobId: 'b' }],
    }),
    entry('demo-wait', {
      state: 'waiting', label: 'cargo check --workspace', kind: 'build', class: 'win-build', exit: null, outcome: null, ranOn: null, ranOnStatus: null, updated: now - 4000, ownerAlive: true, originAlive: true,
      wait: { since: now - 100_000, position: 1, of: 2, machines: [{ machine: 'build-box', why: 'busy flag' }, { machine: 'studio-mac', why: 'slot taken' }] },
      placement: null, times: { requested: now - 100_000 }, attempts: [],
    }),
    entry('demo-ok', { label: 'cargo test -p parser-core', ranOn: 'studio-mac', ranOnStatus: 'online', class: 'portable', placement: { kind: 'only', machine: 'studio-mac', preferred: 'studio-mac', reason: 'only machine for portable', skipped: [] }, attempts: [attempt(1, 'studio-mac', 10, 8, 'ok', { exit: 0 })] }),
    entry('demo-failed', {
      label: 'cargo test -p api-server -- retry::', state: 'failed', exit: 101, outcome: 'failed', times: { requested: now - 25 * min, started: now - 24 * min, ended: now - 21 * min },
      attempts: [attempt(1, 'build-box', 24, 21, 'failed', { exit: 101, reason: 'tests failed' })],
    }),
    entry('demo-infra', {
      label: 'cargo build --release', kind: 'build', class: 'win-build', times: { requested: now - 55 * min, started: now - 54 * min, ended: now - 50 * min },
      attempts: [attempt(1, 'studio-mac', 54, 53, 'infra', { exit: 3, reason: 'push failed' }), attempt(2, 'build-box', 53, 50, 'ok', { exit: 0 })],
    }),
  ];
  // the projects the config does not name: the journal carries only their name, so each is its own group
  const elsewhere = (project, worktree) => ({ project, projectId: undefined, worktree });
  const on = (machine, status, jobId, ago, id) => ({
    ranOn: machine, ranOnStatus: status, times: { requested: now - (ago + 1) * min, started: now - ago * min },
    placement: { kind: 'fastest', machine, preferred: 'studio-mac', reason: 'fastest free', skipped: [] }, attempts: [attempt(1, machine, ago, null, 'running', { link: [id] })], links: [{ machine, jobId }],
  });
  entries.push(
    entry('demo-web', { ...live, ...elsewhere('atlas-web', 'checkout-flow'), label: 'npm run build', command: 'npm run build -- --mode production', kind: 'build', class: 'portable', ...on('build-box', 'degraded', 'w', 4, 'demo-web') }),
    entry('demo-bench', { ...live, ...elsewhere('game-tools', 'mesh-packer'), label: 'cargo bench -p mesh-packer', kind: 'bench', class: 'portable', ...on('build-box', 'degraded', 'x', 11, 'demo-bench') }),
    entry('demo-render', { ...live, ...elsewhere('game-tools', 'turntable'), label: 'render turntable', command: 'blender -b turntable.blend -a', kind: 'render', class: 'portable', ...on('studio-mac', 'online', 'r', 16, 'demo-render') }),
    entry('demo-wait-web', {
      ...elsewhere('atlas-web', 'checkout-flow'), state: 'waiting', label: 'npm run e2e', kind: 'test', class: 'portable', exit: null, outcome: null, ranOn: null, ranOnStatus: null, updated: now - 3000, ownerAlive: true, originAlive: true,
      wait: { since: now - 7 * min, position: 1, of: 1, machines: [{ machine: 'studio-mac', why: 'slot taken' }] }, placement: null, times: { requested: now - 7 * min }, attempts: [],
    }),
    entry('demo-wait-game', {
      ...elsewhere('game-tools', 'mesh-packer'), state: 'waiting', label: 'cargo test -p mesh-packer', kind: 'test', class: 'win-run', exit: null, outcome: null, ranOn: null, ranOnStatus: null, updated: now - 3000, ownerAlive: true, originAlive: true,
      wait: { since: now - 40_000, position: 2, of: 2, machines: [{ machine: 'build-box', why: 'slot taken' }] }, placement: null, times: { requested: now - 40_000 }, attempts: [],
    }),
    entry('demo-web-failed', {
      ...elsewhere('atlas-web', 'main'), label: 'npm test', command: 'npm test -- --ci', state: 'failed', exit: 1, outcome: 'failed', class: 'portable', ranOn: 'studio-mac', ranOnStatus: 'online',
      placement: { kind: 'fastest', machine: 'studio-mac', preferred: 'studio-mac', reason: 'fastest free', skipped: [] },
      times: { requested: now - 9 * min, started: now - 8 * min, ended: now - 6 * min }, updated: now - 6 * min, attempts: [attempt(1, 'studio-mac', 8, 6, 'failed', { exit: 1, reason: '2 tests failed' })],
    }),
  );
  // a job whose dispatcher died: still `running` on the build box, nobody updates it any more
  entries.push(entry('demo-gone', {
    ...live, label: 'cargo test -p scheduler', class: 'win-run', ranOn: 'build-box', ranOnStatus: 'degraded', updated: now - 14 * min, ownerAlive: false, originAlive: false, dispatcherGone: true,
    times: { requested: now - 15 * min, started: now - 15 * min }, attempts: [attempt(1, 'build-box', 15, null, 'running', { link: ['demo-gone'] })],
    placement: { kind: 'fastest', machine: 'build-box', preferred: 'build-box', reason: 'fastest free', skipped: [] },
  }));
  // a gate that ran two jobs, and sixty-odd finished jobs: the history the figures count (some away from their preferred machine,
  // a few fallbacks to the workstation and two asked for there, some failures, some moved after an infra drop, one that never ran)
  const gate = entry('demo-gate', {
    kind: 'group', class: 'gate', label: 'gate on build-box', worktree: 'parser-core', times: { requested: now - 70 * min, started: now - 70 * min, ended: now - 64 * min },
    placement: { kind: 'pinned', machine: 'build-box', preferred: 'build-box', reason: 'the gate runs on build-box', skipped: [] }, ranOn: null, ranOnStatus: null, updated: now - 64 * min, attempts: [],
  });
  entries.push(gate);
  const CLASSES = [
    { class: 'win-run', kind: 'test', preferred: 'build-box', other: 'studio-mac', verb: 'cargo test -p', wait: 1 },
    { class: 'win-build', kind: 'build', preferred: 'build-box', other: 'studio-mac', verb: 'cargo check -p', wait: 3 },
    { class: 'portable', kind: 'test', preferred: 'studio-mac', other: 'build-box', verb: 'cargo test -p', wait: 0.4 },
  ];
  const CRATES = ['api-server', 'parser-core', 'scheduler', 'docs-site'];
  for (let i = 0; i < 62; i++) {
    const c = CLASSES[i % 3];
    const fallback = i % 11 === 5;
    const asked = i === 12 || i === 39;
    const away = !fallback && !asked && i % 6 === 4;
    const dropped = i % 31 === 9;
    const on = fallback || asked ? 'workstation' : away ? c.other : c.preferred;
    const failed = i % 9 === 7 && i < 34;
    const ago = 20 + i * 8; // minutes since it ended
    const took = 2 + (i % 5);
    const drop = dropped ? 2 + (i % 4) : 0; // minutes on a machine that then went away
    const reason = fallback ? 'build-box unreachable since 02:14:09' : asked ? 'asked for this machine' : away ? `${c.preferred} busy flag` : 'fastest free';
    entries.push(entry(`demo-h${i}`, {
      label: `${c.verb} ${CRATES[i % 4]}`, kind: c.kind, class: c.class, state: failed ? 'failed' : 'done', outcome: failed ? 'failed' : 'ok', exit: failed ? 101 : 0,
      parent: i === 0 || i === 1 ? gate.id : null, ranOn: on, ranOnStatus: on === 'build-box' ? 'degraded' : 'online',
      placement: { kind: fallback ? 'fallback' : asked ? 'owner' : 'fastest', machine: on, preferred: c.preferred, reason, skipped: away ? [{ machine: c.preferred, why: 'busy flag' }] : [] },
      times: { requested: now - (ago + took + drop + c.wait) * min, started: now - (ago + took + drop) * min, ended: now - ago * min }, updated: now - ago * min,
      attempts: [...(dropped ? [attempt(1, on === 'studio-mac' ? 'build-box' : 'studio-mac', ago + took + drop, ago + took, 'infra', { exit: 3, reason: 'connection lost' })] : []), attempt(dropped ? 2 : 1, on, ago + took, ago, failed ? 'failed' : 'ok', { exit: failed ? 101 : 0, runId: `demo-h${i}-run`, link: [`demo-h${i}-run`] })],
    }));
  }
  entries.push(entry('demo-nowhere', {
    label: 'cargo check -p docs-site', kind: 'build', class: 'win-build', state: 'failed', outcome: 'infra', exit: null, ranOn: null, ranOnStatus: null, placement: null,
    times: { requested: now - 400 * min, ended: now - 380 * min }, updated: now - 380 * min, attempts: [],
  }));
  const shown = scenario === 'idle' ? entries.filter((e) => !['running', 'waiting'].includes(e.state)) : entries;
  if (scenario === 'away') for (const e of shown) if (e.ranOn === 'build-box') e.ranOnStatus = 'offline';
  return {
    entries: shown,
    sources: [{ machine: 'workstation', name: 'job-journal', ok: true, entries: shown.length, live: shown.filter((e) => ['running', 'waiting'].includes(e.state)).length, skipped: { unknownSchema: 0, bad: 0, big: 0, more: 0 } }],
  };
}

// The state as the poller has it: { config, projects, machines, journal }. Every machine reports every INTERVAL_MS, as a real one does: its numbers
// (and `updatedAt`) are those of its last report and change once per interval, not at every request.
export function demoState(startedAt, now = Date.now(), scenario = 'busy') {
  const state = snapshot(startedAt, now, scenario);
  state.journal = demoJournal(now, scenario);
  state.machines = state.machines.map((m) => {
    if (m.status === 'offline') return m;
    const at = now - ((((now - OFFSET_MS[m.id]) % INTERVAL_MS) + INTERVAL_MS) % INTERVAL_MS);
    return { ...snapshot(startedAt, at, scenario).machines.find((x) => x.id === m.id), updatedAt: at, ageMs: now - at };
  });
  return state;
}

// Everything at the moment `now`, every machine as if it had just reported, as the scenario has it.
function snapshot(startedAt, now, scenario = 'busy') {
  const state = busy(startedAt, now);
  const [workstation, buildBox, mac] = state.machines;
  if (scenario === 'idle') {
    for (const m of state.machines) {
      m.jobs = m.jobs.filter((j) => j.state === 'done' || j.state === 'failed');
      m.queues = [];
      m.notes = [];
      m.health.cpu.pct = 1 + m.health.cpu.pct / 14;
      for (const g of m.health.gpus ?? []) Object.assign(g, { util: Math.round(g.util / 40), powerW: 21, temp: 38 });
    }
    Object.assign(buildBox, { status: 'online', error: null });
  } else if (scenario === 'away') {
    // the build box stopped answering 14 minutes before the demo started; the scheduler was told to leave the Mac alone
    Object.assign(buildBox, { status: 'offline', error: 'ssh: connect timed out', updatedAt: startedAt - 14 * 60_000, ageMs: now - startedAt + 14 * 60_000 });
    Object.assign(mac, { queue: { state: 'disabled', reason: 'travelling with it', until: startedAt + 26 * 3_600_000 }, jobs: mac.jobs.filter((j) => j.state === 'failed') });
    workstation.queues = [];
  }
  return state;
}

function busy(startedAt, now) {
  const t = (now - startedAt) / 1000;
  const base = (id, name, os, transport, projects = []) => ({ id, name, os, transport, paused: false, projects, status: 'online', error: null, updatedAt: now, ageMs: 0, intervalMs: INTERVAL_MS, collectorErrors: {} });
  const workstation = {
    ...base('workstation', 'Workstation', 'windows', 'local', [PROJECT.id]),
    intervalMs: 5000,
    health: {
      cpu: { pct: wave(t, 23, 28, 74), cores: 16 },
      mem: { total: 64 * GB, used: wave(t, 41, 31, 38) * GB },
      disks: [{ name: 'C:', total: 1000 * GB, free: 412 * GB }, { name: 'D:', total: 2000 * GB, free: 1310 * GB }],
      gpus: [{ name: 'GeForce RTX 4080', vendor: 'nvidia', util: wave(t, 19, 41, 88), memUsed: wave(t, 37, 7.2, 9.6) * GB, memTotal: 16 * GB, temp: Math.round(wave(t, 29, 58, 67)), powerW: Math.round(wave(t, 19, 150, 240)), powerLimitW: 320 }],
      power: { source: 'ac', percent: null, charging: false, mode: 'High performance', sleepDisabled: false },
    },
    jobs: [
      {
        id: 'a', kind: 'build', label: 'cargo build', project: 'parser-core', projectId: PROJECT.id, worktree: 'parser-core', summary: 'build · -p parser-core · debug', detail: 'via build.ps1', state: 'running', elapsedSec: 252 + t, cpu: wave(t, 17, 380, 640), rssBytes: wave(t, 31, 2.6, 3.4) * GB, children: 14,
        progress: { done: 118 + Math.floor(t / 6), total: 212, unit: 'units', estimate: true, label: `${118 + Math.floor(t / 6)} of ~212 units · estimate from the last run of this command`, etaSeconds: 160 },
        stats: [
          { label: 'Cargo command', value: 'build -p parser-core --target-dir target\\dev', kind: 'code' },
          { label: 'Profile', value: 'debug' },
          { label: 'rustc running', value: 6, kind: 'number' },
          { label: 'Linker', value: 'not running' },
          { label: 'Units rebuilt so far', value: 118, kind: 'number' },
          { label: 'Peak memory', value: 3.6 * GB, kind: 'bytes' },
          { label: 'CPU time', value: 1210, kind: 'duration' },
        ],
        sections: [{ title: 'Compiling now (6 rustc in parallel, longest first)', items: [{ label: 'regex_syntax · lib · ed. 2021 · opt 0', value: 41, kind: 'duration' }, { label: 'parser_core · lib · ed. 2021 · opt 0', value: 23, kind: 'duration' }, { label: 'serde_derive · proc-macro · ed. 2021 · opt 0', value: 9, kind: 'duration' }] }],
      },
      { id: 'b', kind: 'test', label: 'cargo test', project: 'api-server', projectId: PROJECT.id, worktree: 'api-server', journalId: 'workstation/job-journal/demo-run', state: 'running', elapsedSec: 71 + t, cpu: wave(t, 13, 90, 260), rssBytes: 0.9 * GB, children: 5,
        progress: { done: Math.min(236, 96 + Math.floor(t / 3)), total: 240, unit: 'tests', label: `${Math.min(236, 96 + Math.floor(t / 3))} of 240 tests` },
        log: testLog(startedAt, t),
      },
      {
        id: 'c', kind: 'analysis', label: 'Ghidra · sample-app', project: 'sample-app.exe', detail: 'DecompilerSwitchAnalyzer · found 214 switch tables', state: 'running', elapsedSec: 1130 + t, cpu: wave(t, 19, 95, 130), rssBytes: 11.8 * GB,
        progress: { label: 'phase 4 · DecompilerSwitchAnalyzer' },
        stats: [{ label: 'Process', value: '4120' }, { label: 'Peak memory', value: 12.4 * GB, kind: 'bytes' }],
        sections: [{ title: 'Phases (analyzers that logged)', items: [{ label: '1. NoReturnFunctionAnalyzer', value: '+0s' }, { label: '2. DWARFAnalyzer', value: '+1s' }, { label: '3. ApplyDataArchiveAnalyzer', value: '+5m 02s' }, { label: '4. DecompilerSwitchAnalyzer', value: '+9m 40s' }] }],
        log: ['2026-01-02 03:04:01 INFO  (ApplyDataArchiveAnalyzer) Applied data type archive: windows_vs12_64', '2026-01-02 03:13:40 INFO  (DecompilerSwitchAnalyzer) found 214 switch tables'],
      },
      { id: 'd', kind: 'analysis', label: 'Ghidra · tools-cli', detail: 'done in 0.3 min: 1582 functions, 79501 instructions', state: 'done', finishedAgoSec: 540 + t },
    ],
    queues: [{
      title: 'Heavy queue',
      items: [
        { n: 41, state: 'running', label: 'api-server release build' },
        { n: 42, state: 'reserved', label: 'docs site rebuild' },
        { n: 43, state: 'waiting', label: 'parser-core benchmarks' },
      ],
    }],
    notes: [],
  };
  const linuxBox = {
    ...base('build-box', 'Build Box', 'linux', 'ssh'),
    status: 'degraded',
    error: 'ssh reply slow (3.8 s)',
    intervalMs: 5000,
    health: {
      cpu: { pct: wave(t, 29, 82, 97, 1), cores: 8 },
      mem: { total: 32 * GB, used: wave(t, 37, 21.2, 23.4) * GB },
      disks: [{ name: '/', total: 512 * GB, free: 233 * GB }, { name: '/srv/cache', total: 1000 * GB, free: 640 * GB }],
      power: { source: 'ac', percent: 96, charging: false, mode: 'performance', sleepDisabled: false }, // a laptop on its charger
    },
    jobs: [
      { id: 'w', kind: 'build', label: 'npm run build', project: 'atlas-web', journalId: 'workstation/job-journal/demo-web', state: 'running', elapsedSec: 240 + t, cpu: wave(t, 15, 210, 340), rssBytes: 1.7 * GB, children: 9,
        progress: { done: 71, total: 100, unit: '%', label: 'bundling the checkout page', etaSeconds: 95 } },
      { id: 'x', kind: 'bench', label: 'cargo bench', project: 'game-tools', journalId: 'workstation/job-journal/demo-bench', state: 'running', elapsedSec: 660 + t, cpu: wave(t, 23, 300, 420), rssBytes: 0.6 * GB, children: 2,
        progress: { label: 'warming up pack_large' } },
    ],
    queues: [],
    notes: [
      { id: 'flag', label: 'Busy flag', value: 'busy', detail: 'nightly benchmark run', tone: 'orange' },
      { id: 'top', label: 'Top processes', value: '', items: [{ label: 'bench-runner', value: `${Math.round(wave(t, 11, 640, 720))}%`, sub: '2.1 GB' }, { label: 'compress', value: '88%', sub: '310 MB' }, { label: 'sshd', value: '6%', sub: '40 MB' }] },
    ],
  };
  const mac = {
    ...base('studio-mac', 'Studio Mac', 'macos', 'ssh', [PROJECT.id]),
    intervalMs: 5000,
    health: {
      cpu: { pct: wave(t, 31, 24, 41), cores: 12 },
      mem: { total: 24 * GB, used: wave(t, 47, 14.6, 15.4) * GB },
      disks: [{ name: '/System/Volumes/Data', total: 460 * GB, free: 286 * GB }],
      power: { source: 'ac', percent: 83, charging: false, mode: 'Automatic', sleepDisabled: true },
    },
    jobs: [
      { id: 'h', kind: 'analysis', label: 'Ghidra · app-bundle-old', detail: 'out of memory (Java heap space)', state: 'failed', finishedAgoSec: 240, durationSec: 2520,
        stats: [{ label: 'Peak memory', value: 7.9 * GB, kind: 'bytes' }, { label: 'Heap limit', value: 8 * GB, kind: 'bytes' }, { label: 'Exit code', value: 1, kind: 'number' }],
        log: ['2026-01-02 02:22:10 INFO  (AutoAnalysisManager) analysis started', '2026-01-02 02:41:57 INFO  (DecompilerSwitchAnalyzer) found 96 switch tables', '2026-01-02 02:58:03 WARN  (DecompInterface) heap at 91 %', '2026-01-02 03:03:46 WARN  (DecompInterface) heap at 98 %', '2026-01-02 03:04:09 ERROR (AutoAnalysisManager) java.lang.OutOfMemoryError: Java heap space', '2026-01-02 03:04:10 ERROR (HeadlessAnalyzer) analysis failed'] },
      { id: 'r', kind: 'render', label: 'render turntable', project: 'game-tools', journalId: 'workstation/job-journal/demo-render', state: 'running', elapsedSec: 960 + t, cpu: wave(t, 27, 480, 610), rssBytes: 4.2 * GB, children: 1,
        progress: { done: Math.min(238, 83 + Math.floor(t / 9)), total: 240, unit: 'frames', label: `frame ${Math.min(238, 83 + Math.floor(t / 9))} of 240`, etaSeconds: 1320 } },
      { id: 'g', kind: 'analysis', label: 'Ghidra · app-bundle', project: 'app-bundle.exe', detail: 'PEFunctionsThatDoNotReturn · no-return names loaded', state: 'running', elapsedSec: 507 + t, cpu: wave(t, 21, 98, 112), rssBytes: 6.7 * GB, quietSec: 12 },
    ],
    queues: [],
    notes: [],
  };
  return {
    config: { version: 2, generation: 1, loadedAt: startedAt, error: null, warnings: [] },
    projects: [{ id: PROJECT.id, name: PROJECT.name, machines: ['workstation', 'studio-mac'] }],
    machines: [workstation, linuxBox, mac],
  };
}

// The poller's history() in the demo: the last 5 minutes, one sample per report of each machine, from the same waves as the state.
export function demoHistory(startedAt, now = Date.now(), scenario = 'busy') {
  const machines = {};
  for (const m of demoState(startedAt, now, scenario).machines) {
    const rows = [];
    for (let at = m.updatedAt; at > now - WINDOW_MS; at -= m.intervalMs) {
      const past = snapshot(startedAt, at, scenario).machines.find((x) => x.id === m.id); // the machine's report at that time
      const s = sampleOf(past.health);
      rows.unshift([at, s.cpu, s.mem, s.gpu]);
    }
    machines[m.id] = rows;
  }
  return { generatedAt: now, windowS: WINDOW_MS / 1000, machines };
}
