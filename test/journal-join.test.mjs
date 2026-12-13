import test from 'node:test';
import assert from 'node:assert/strict';
import { loadCollectors } from '../src/collectors.mjs';
import { validateConfig } from '../src/config.mjs';
import { Poller } from '../src/poller.mjs';
import { reportCheck } from '../src/cli.mjs';
import { journalVerdict } from '../src/policy.mjs';
import { ago, live, finished, line, listing, NOW, ORIGIN_NOW } from './support/journal-fixtures.mjs';

const { registry } = await loadCollectors();

const row = (...f) => f.join('\t');
const ID = {
  job: '20261213140211123-4242-a3f',
  gate: '20261213140200000-4200-aaa',
  fallback: '20261213140300000-6100-b2c',
  fixed: '20261213140400000-7100-c3d',
  recycled: '20261213140500000-8000-d4e',
};
const RUN_ID = '20261213-140251-77ab';

// main: a gate (4200) running a job dispatcher (4242) that runs ssh; a cargo nobody journaled (5000); two desktop runs (hidden-run.js
// with a journal id in its command line, 6000 and 7000); a dispatcher whose pid was recycled (8000). All rows are Windows rows:
// pid, ppid, name, cpu s, rss, elapsed s, exe, command line.
// A process section as the script prints it: the clock first (the origin's clock, `skewS` seconds before the journal section's), then the
// rows. A row's elapsed time is what the snapshot measured at its own clock.
const MAIN_ROWS = [
  [4200, 1, 'pwsh.exe', 150, 'pwsh -File C:\\x\\gate.ps1'],
  [4242, 4200, 'pwsh.exe', 120, 'pwsh -File C:\\x\\job.ps1 -Class win-run cargo test'],
  [4300, 4242, 'ssh.exe', 100, 'ssh builder run'],
  [5000, 1, 'cargo.exe', 40, 'cargo test --workspace'],
  [6000, 1, 'node.exe', 50, `node C:\\x\\hidden-run.js --journal ${ID.fallback} --local "builder unreachable" cargo build`],
  [6001, 6000, 'cargo.exe', 49, 'cargo build'],
  [7000, 1, 'node.exe', 45, `node C:\\x\\hidden-run.js --journal ${ID.fixed} cargo check`],
  [7001, 7000, 'cargo.exe', 44, 'cargo check'],
  [8000, 1, 'pwsh.exe', 30, 'pwsh -File C:\\x\\job.ps1 -Class portable cargo test'],
];
const procsText = (rows, skewS = 0) => [`now=${ORIGIN_NOW - skewS * 1000}`, ...rows.map(([pid, ppid, name, elapsed, cmd, exe = `C:\\x\\${name}`]) => row(pid, ppid, name, '1.00', 1000, elapsed - skewS, exe, cmd))].join('\n');
const MAIN_PROCS = procsText(MAIN_ROWS);

// builder: a runner started by a scheduled task (an -Interactive run), whose command line holds the run id.
const BUILDER_PROCS = procsText([
  [10, 1, 'svchost.exe', 3000, 'svchost.exe -k netsvcs -s Schedule'],
  [11, 10, 'powershell.exe', 90, `powershell -File C:\\run\\${RUN_ID}\\runner.ps1`],
  [12, 11, 'cargo.exe', 85, 'cargo test -p core'],
  [13, 12, 'rustc.exe', 80, 'rustc --crate-name core'],
]);

const JOURNAL = (extra = []) => listing([
  line(live(ID.job, { pid: 4242, startedAgo: 120_000, link: RUN_ID })),
  line(live(ID.gate, { pid: 4200, startedAgo: 150_000, kind: 'group', class: 'gate', attempts: [], placement: { kind: 'pinned', reason: 'machines given', skipped: [] } })),
  line(live(ID.fallback, { pid: 6100, startedAgo: 50_000, machine: 'main', link: ID.fallback, placement: { kind: 'fallback', machine: 'main', preferred: 'builder', reason: 'builder unreachable since 14:02:11', skipped: [] } })),
  line(live(ID.fixed, { pid: 7100, startedAgo: 45_000, machine: 'main', link: ID.fixed, placement: { kind: 'fixed', machine: 'main', reason: 'desktop-only work (heavy helper)', skipped: [] } })),
  line(live(ID.recycled, { pid: 8000, startedAgo: 3_600_000, machine: 'builder', link: 'run-nobody-runs' })),
  line(finished('20261213130000000-4242-fff')),
  ...extra,
]);

const MATCH = '[\\\\/]app(?:-wt-(?<wt>[\\w-]+))?(?=[\\\\/\\s"]|$)';
const RULES = [
  { name: '^cargo$', kind: 'build', label: 'cargo' },
  { name: '^pwsh$', cmd: '(?:gate|job)\\.ps1', kind: 'run', label: 'dispatcher' },
  { path: '[\\\\/]target[\\\\/]', kind: 'test', label: '{exe}' }, // the default rule for a test binary
];

function machines({ policy = { warnKinds: ['build', 'test'] } } = {}) {
  const { machines: list } = validateConfig({
    machines: [
      {
        id: 'main', transport: 'local', os: 'windows', jobPolicy: policy,
        collectors: [{ id: 'processes', options: { rules: RULES, projectPatterns: [{ match: MATCH, label: '{wt|main}', projectId: 'app', worktree: '{wt|main}' }] } }, { id: 'job-journal', options: { dir: 'C:\\jobs\\journal' } }],
      },
      { id: 'builder', transport: 'local', os: 'windows', collectors: ['processes'] },
    ],
  }, registry);
  list[0].collectors[1].project = 'app'; // what a version 2 config's `project` does
  return list;
}

function runner(answers) {
  return async (machine, script) => {
    const nonce = /@@mm:(\w+):begin/.exec(script)[1];
    let out = '';
    for (const [, id] of script.matchAll(/@@mm:\w+:begin:([\w.-]+)@@/g)) out += `@@mm:${nonce}:begin:${id}@@\n${answers[machine.id][id.replace(/\.\d+$/, '')] ?? ''}\n@@mm:${nonce}:end:${id}@@\n`;
    return { ok: true, stdout: out };
  };
}

async function polled({ journal = JOURNAL(), policy, main = MAIN_PROCS, builder = BUILDER_PROCS } = {}) {
  const poller = new Poller(machines({ policy }), registry, { now: () => NOW, runner: runner({ main: { _procs: main, 'job-journal': journal }, builder: { _procs: builder } }) });
  for (const m of poller.machines) await poller.pollOnce(m);
  const state = JSON.parse(JSON.stringify({ machines: poller.snapshot(), journal: poller.journal() })); // as /api/state serves it
  const job = (machine, pid) => state.machines.find((m) => m.id === machine).jobs.find((j) => j.id === `proc-${pid}`);
  const entry = (id) => state.journal.entries.find((e) => e.id === id);
  return { poller, state, job, entry };
}

test('the poll gives one entry per file, newest first, with the machine it ran on and the project of the collector entry', async () => {
  const { state, entry } = await polled();
  assert.equal(state.journal.entries.length, 6);
  assert.deepEqual(state.journal.sources, [{ machine: 'main', name: 'job-journal', ok: true, entries: 6, live: 5, skipped: { unknownSchema: 0, bad: 0, big: 0, more: 0 } }]);
  const e = entry(ID.job);
  assert.equal(e.key, `main/job-journal/${ID.job}`);
  assert.deepEqual([e.originMachine, e.originStatus, e.ranOn, e.ranOnStatus], ['main', 'online', 'builder', 'online']);
  assert.equal(e.projectId, 'app');
  assert.equal(e.worktree, 'docs', 'app-wt-docs through the project pattern, as the process rows label it');
  assert.equal(entry(ID.gate).ranOn, null, 'a group has no attempt');
  assert.equal(entry('20261213130000000-4242-fff').state, 'done');
});

test('link: the run id in the runner\'s command line (a scheduled-task chain) ties the entry to the cargo row of the machine that ran it', async () => {
  const { entry, job } = await polled();
  assert.deepEqual(entry(ID.job).links, [{ machine: 'builder', jobId: 'proc-12' }]);
  assert.equal(job('builder', 12).journalId, `main/job-journal/${ID.job}`);
  assert.equal(job('builder', 12).foldedInto, undefined);
  assert.deepEqual(entry(ID.recycled).links, [], 'a link nobody carries links nothing');
  // a journal id in a desktop job's command line links on the desktop too
  assert.deepEqual(entry(ID.fallback).links, [{ machine: 'main', jobId: 'proc-6001' }]);
});

test('fold: the dispatcher rows leave into the entry whose live pid they hold; the job before the gate that holds it', async () => {
  const { entry, job } = await polled();
  assert.deepEqual(entry(ID.job).folded, [{ machine: 'main', jobId: 'proc-4200' }]);
  assert.deepEqual(entry(ID.gate).folded, [{ machine: 'main', jobId: 'proc-4200' }], 'the gate holds the same row');
  assert.equal(job('main', 4200).foldedInto, `main/job-journal/${ID.job}`, 'folded into the more specific entry');
});

test('fold refuses a recycled pid and a dead dispatcher: the row stays, the entry says the dispatcher is gone', async () => {
  const { entry, job } = await polled();
  assert.deepEqual(entry(ID.recycled).folded, [], 'pid 8000 is there, but started 30 s ago, not an hour');
  assert.equal(job('main', 8000).foldedInto, undefined);
  assert.equal(entry(ID.recycled).dispatcherGone, true);
  assert.equal(entry(ID.fallback).dispatcherGone, true, 'pid 6100 is no process');
  assert.equal(entry(ID.job).dispatcherGone, false);
  assert.equal(entry('20261213130000000-4242-fff').dispatcherGone, false, 'a finished entry has no dispatcher to lose');
});

test('fold: the journal section read 8 s after the process snapshot does not make a live dispatcher "gone"', async () => {
  const { entry, job } = await polled({ main: procsText(MAIN_ROWS, 8) });
  assert.equal(entry(ID.job).dispatcherGone, false);
  assert.equal(entry(ID.job).ownerAlive, true);
  assert.deepEqual(entry(ID.job).folded, [{ machine: 'main', jobId: 'proc-4200' }]);
  assert.equal(job('main', 4200).foldedInto, `main/job-journal/${ID.job}`);
  assert.equal(entry(ID.recycled).dispatcherGone, true, 'a recycled pid is still refused');
});

test('link: a row below a dispatcher that wrote no --journal of its own is the entry\'s job, with the entry\'s verdict', async () => {
  const rows = [
    [6000, 1, 'node.exe', 50, 'node C:\\x\\hidden-run.js --local "builder unreachable" cargo build'],
    [6001, 6000, 'cargo.exe', 49, 'cargo build'],
    [6100, 1, 'cargo.exe', 30, 'cargo test --workspace'],
  ];
  const mine = line(live('20261213140700000-6000-aaa', { pid: 6000, startedAgo: 50_000, machine: 'main', link: 'nothing-in-a-command-line', placement: { kind: 'fallback', machine: 'main', preferred: 'builder', reason: 'builder unreachable since 14:02:11', skipped: [] } }));
  const { entry, job } = await polled({ journal: listing([mine]), main: procsText(rows) });
  const e = entry('20261213140700000-6000-aaa');
  assert.deepEqual(e.links, [{ machine: 'main', jobId: 'proc-6001' }]);
  assert.equal(job('main', 6001).journalId, e.key);
  assert.deepEqual(job('main', 6001).policy, { state: 'fallback', reason: 'builder unreachable since 14:02:11' });
  assert.deepEqual(job('main', 6100).policy, { state: 'warn' }, 'a stray cargo beside it still warns');
  assert.equal(job('main', 6100).journalId, undefined);
  // the same entry whose pid started at another time (a recycled one) ties nothing
  const recycled = line(live('20261213140700000-6000-aaa', { pid: 6000, startedAgo: 3_600_000, machine: 'main', link: 'nothing-in-a-command-line' }));
  const no = await polled({ journal: listing([recycled]), main: procsText(rows) });
  assert.deepEqual(no.entry('20261213140700000-6000-aaa').links, []);
  assert.equal(no.job('main', 6001).journalId, undefined);
});

test('link: of nested live dispatchers the nearest one above the row owns it, whatever the file order', async () => {
  const rows = [
    [100, 1, 'cmd.exe', 120, 'cmd /c outer'],
    [200, 100, 'cmd.exe', 110, 'cmd /c inner'],
    [300, 200, 'cargo.exe', 100, 'cargo build'],
  ];
  const outer = '20261213150000000-100-aaa';
  const inner = '20261213150000001-200-bbb';
  const journal = listing([line(live(outer, { pid: 100, startedAgo: 120_000, link: 'nothing-a' })), line(live(inner, { pid: 200, startedAgo: 110_000, link: 'nothing-b' }))]);
  const { entry, job } = await polled({ journal, main: procsText(rows) });
  assert.equal(job('main', 300).journalId, `main/job-journal/${inner}`);
  assert.deepEqual(entry(inner).links, [{ machine: 'main', jobId: 'proc-300' }]);
  assert.deepEqual(entry(outer).links, []);
});

test('link: a row that is folded into a job is not also linked to the gate above it', async () => {
  const rows = [
    [4100, 1, 'cmd.exe', 150, 'cmd /c gate'],
    [4200, 4100, 'pwsh.exe', 140, 'pwsh -File C:\\x\\job.ps1 -Class win-run cargo test'],
    [4242, 4200, 'pwsh.exe', 120, 'pwsh -File C:\\x\\job.ps1 -Class win-run cargo test'],
  ];
  const gate = '20261213150100000-4100-ggg';
  const journal = listing([
    line(live(ID.job, { pid: 4242, startedAgo: 120_000, link: 'nothing-c' })),
    line(live(gate, { pid: 4100, startedAgo: 150_000, kind: 'group', class: 'gate', attempts: [], placement: { kind: 'pinned', reason: 'machines given', skipped: [] } })),
  ]);
  const { entry, job } = await polled({ journal, main: procsText(rows) });
  assert.equal(job('main', 4200).foldedInto, `main/job-journal/${ID.job}`);
  assert.deepEqual(entry(ID.job).folded, [{ machine: 'main', jobId: 'proc-4200' }]);
  assert.deepEqual(entry(gate).links, []);
  assert.equal(job('main', 4200).journalId, undefined);
});

test('an origin name that is not this machine\'s id and has no mapping: nothing folds, the row keeps its warning, the pane says why', async () => {
  const stranger = live('20261213150200000-5000-sss', { pid: 5000, startedAgo: 40_000, machine: 'main', link: 'nothing-d', placement: { kind: 'fallback', machine: 'main', preferred: 'builder', reason: 'builder unreachable', skipped: [] } });
  stranger.origin.machine = 'laptop';
  const { poller, entry, job } = await polled({ journal: listing([line(stranger)]) });
  const e = entry('20261213150200000-5000-sss');
  assert.deepEqual([e.ownerAlive, e.originAlive, e.dispatcherGone, e.folded, e.links], [undefined, undefined, false, [], []]);
  assert.equal(job('main', 5000).foldedInto, undefined);
  assert.deepEqual(job('main', 5000).policy, { state: 'warn' });
  assert.ok(poller.snapshot()[0].notes.some((n) => /1 live entry names origin 'laptop', not this machine: map it with `machines`/.test(n.value)));
});

test('a pidStart in ticks, a FileTime or seconds: the dispatcher is not "gone", nothing folds, the pane counts the entries', async () => {
  const wrong = (id, start) => {
    const e = live(id, { pid: 4242, startedAgo: 120_000, link: `nothing-${id}` });
    e.origin.pidStart = start;
    e.owner.pidStart = start;
    return e;
  };
  const ids = { ticks: '20261213150300000-4242-ttt', filetime: '20261213150300001-4242-fff', seconds: '20261213150300002-4242-sss' };
  const journal = listing([line(wrong(ids.ticks, 6e17)), line(wrong(ids.filetime, 1e17)), line(wrong(ids.seconds, 2e9))]);
  const { poller, entry, job } = await polled({ journal });
  for (const id of Object.values(ids)) {
    assert.deepEqual([entry(id).ownerAlive, entry(id).dispatcherGone, entry(id).folded], [undefined, false, []], id);
  }
  assert.equal(job('main', 4200).foldedInto, undefined);
  assert.ok(poller.snapshot()[0].notes.some((n) => /^3 live entries have a pidStart that is not epoch milliseconds/.test(n.value)));
});

test('link: a link string matches a whole word of the command line, not a part of a longer id', async () => {
  const builder = procsText([
    [20, 1, 'cargo.exe', 60, 'cargo test --run build-12'],
    [21, 1, 'cargo.exe', 60, 'cargo test --run build-1'],
    [22, 1, 'cargo.exe', 60, 'cargo test --run build-1.log'],
    [23, 1, 'cargo.exe', 60, 'cargo test --run=build-1 -q'],
  ]);
  const { entry, job } = await polled({ journal: listing([line(live('20261213140800000-4242-bbb', { link: 'build-1' }))]), builder });
  assert.deepEqual(entry('20261213140800000-4242-bbb').links, [{ machine: 'builder', jobId: 'proc-21' }, { machine: 'builder', jobId: 'proc-23' }]);
  assert.equal(job('builder', 20).journalId, undefined);
  assert.equal(job('builder', 22).journalId, undefined);
});

// A test of the scheduler's runner starts a harmless copy of a system program on purpose, to check that the runner stops strays. It is
// put under `target\<run id>\leftover.exe`, so the run id in its path links it to its job like any other row: no special rule.
const decoyOf = (runId) => { const exe = `C:\\scratch\\wt\\proj-1a2b3c\\target\\${runId}\\leftover.exe`; return [30, 1, 'leftover.exe', 20, `"${exe}" -n 300 127.0.0.1`, exe]; };

test('link: a process whose path holds the running job\'s run id as a folder (target\\<run id>\\leftover.exe) is that job\'s row', async () => {
  const builder = procsText([[11, 1, 'powershell.exe', 90, `powershell -File C:\\run\\${RUN_ID}\\runner.ps1`], [12, 11, 'cargo.exe', 85, 'cargo test -p core'], decoyOf(RUN_ID)]);
  const { entry, job } = await polled({ builder });
  assert.equal(job('builder', 30).journalId, `main/job-journal/${ID.job}`);
  assert.equal(job('builder', 30).foldedInto, undefined);
  assert.deepEqual(entry(ID.job).links.map((l) => l.jobId).sort(), ['proc-12', 'proc-30']);
  assert.deepEqual(entry(ID.job).folded, [{ machine: 'main', jobId: 'proc-4200' }], 'the entry\'s folded rows are its dispatcher\'s only');
  // the same image under another run's folder is not this job's
  const other = await polled({ builder: procsText([[12, 11, 'cargo.exe', 85, 'cargo test -p core'], decoyOf('20261213-090000-abcd')]) });
  assert.equal(other.job('builder', 30).journalId, undefined);
});

// Nothing hides a stray: while journaled jobs run on a machine, a target binary that is no job's keeps its own row and its warning.
const STRAY_EXE = 'C:\\scratch\\repro\\target\\debug\\repro.exe';
const STRAY = [9100, 1, 'repro.exe', 7200, `"${STRAY_EXE}" --nocapture`, STRAY_EXE]; // hand-started 2 h before any journaled job
const OLD_RUN = '20261213-090000-dead';
const ORPHAN_EXE = 'C:\\scratch\\other\\target\\debug\\t-abc.exe';
const ORPHAN = [9200, 1, 't-abc.exe', 5400, `"${ORPHAN_EXE}" --run ${OLD_RUN}`, ORPHAN_EXE]; // a runaway that carries the run id of a finished run

test('a hand-started target binary, or a runaway of a finished run, keeps its row and its warning while a job runs on the machine', async () => {
  const quiet = await polled({ journal: listing([line(finished('20261213130000000-4242-fff'))]), main: procsText([STRAY, ORPHAN]) });
  assert.equal(quiet.job('main', 9100).policy?.state, 'warn', 'precondition: the policy flags it when nothing runs');
  const busy = await polled({ main: procsText([...MAIN_ROWS, STRAY, ORPHAN]) });
  for (const pid of [9100, 9200]) {
    assert.equal(busy.job('main', pid).foldedInto, undefined, `${pid} is not folded into a running job`);
    assert.equal(busy.job('main', pid).journalId, undefined, `${pid} is not linked to one`);
    assert.deepEqual(busy.job('main', pid).policy, { state: 'warn' }, `${pid} keeps its warning`);
  }
  assert.deepEqual(busy.entry(ID.fixed).folded, [], 'nothing was added to the running job');
  assert.equal(busy.entry(ID.fixed).links.some((l) => l.jobId === 'proc-9100' || l.jobId === 'proc-9200'), false);
  // a target binary of a worktree the project's pattern names, and a stray cargo, are rows as before
  const named = ['C:\\work\\app-wt-docs\\target\\debug\\x.exe', 'C:\\work\\app\\target\\debug\\y.exe'];
  const main = procsText([...MAIN_ROWS, [40, 1, 'x.exe', 20, `"${named[0]}"`, named[0]], [41, 1, 'y.exe', 20, `"${named[1]}"`, named[1]]]);
  const rows = await polled({ main });
  assert.equal(rows.job('main', 40).worktree, 'docs');
  for (const pid of [40, 41, 5000]) assert.equal(rows.job('main', pid).foldedInto, undefined, String(pid));
});

test('the same entry id from two collector entries of one machine is two entries with two keys', async () => {
  const cfg = machines();
  cfg[0].collectors.push({ ...cfg[0].collectors[1], name: 'second' });
  const poller = new Poller(cfg, registry, { now: () => NOW, runner: runner({ main: { _procs: MAIN_PROCS, 'job-journal': listing([line(finished('same-id'))]) }, builder: { _procs: BUILDER_PROCS } }) });
  await poller.pollOnce(poller.machines[0]);
  const keys = poller.journal().entries.map((e) => e.key).sort();
  assert.deepEqual(keys, ['main/job-journal/same-id', 'main/second/same-id']);
});

test('state() joins once for the machines and the journal; each alone gives the same', async () => {
  const { poller } = await polled();
  const both = JSON.parse(JSON.stringify(poller.state()));
  assert.deepEqual(both, JSON.parse(JSON.stringify({ machines: poller.snapshot(), journal: poller.journal() })));
});

test('policy: a journaled fallback reads as a fallback, an on-purpose placement has no verdict, a stray cargo still warns', async () => {
  const { job } = await polled();
  assert.deepEqual(job('main', 6001).policy, { state: 'fallback', reason: 'builder unreachable since 14:02:11' }, 'it was a warning before the entry spoke');
  assert.equal(job('main', 7001).policy, undefined, 'fixed: the scheduler placed it there');
  assert.deepEqual(job('main', 5000).policy, { state: 'warn' }, 'no entry: judged as before');
  assert.equal(job('main', 6001).journalId, `main/job-journal/${ID.fallback}`);
  assert.equal(job('main', 7001).journalId, `main/job-journal/${ID.fixed}`);
});

test('policy: without the journal the same rows warn, so the verdicts above come from the entries', async () => {
  const { job } = await polled({ journal: listing([]) });
  for (const pid of [5000, 6001, 7001]) assert.deepEqual(job('main', pid).policy, { state: 'warn' }, String(pid));
  assert.equal(job('main', 6001).journalId, undefined);
});

test('journalVerdict: fallback and owner give a fallback with the reason; everything else gives none', () => {
  const v = (kind, reason) => journalVerdict({ placement: { kind, reason } });
  assert.deepEqual(v('fallback', 'builder unreachable'), { state: 'fallback', reason: 'builder unreachable' });
  assert.deepEqual(v('owner', '-Local'), { state: 'fallback', reason: '-Local' });
  assert.deepEqual(v('owner', undefined), { state: 'fallback' });
  assert.deepEqual(v('fallback', `a${'b'.repeat(300)}`).reason.length, 120);
  for (const kind of ['fastest', 'only', 'pinned', 'direct', 'fixed', undefined]) assert.equal(v(kind, 'x'), null, String(kind));
  assert.equal(journalVerdict({ placement: null }), null);
});

test('the served state has neither the command lines nor the process ids', async () => {
  const { state } = await polled();
  const text = JSON.stringify(state.machines);
  assert.ok(!text.includes('policyText') && !text.includes('"pids"'));
  assert.ok(!text.includes('hidden-run.js'), 'the parents\' command lines are not served');
});

test('an offline target machine: the entry says so and links nothing new; its rows keep the link of their last answer', async () => {
  const { poller } = await polled();
  poller.machines[1].status = 'offline';
  const entry = poller.journal().entries.find((e) => e.id === ID.job);
  assert.deepEqual([entry.ranOn, entry.ranOnStatus, entry.links], ['builder', 'offline', []]);
  const builder = poller.snapshot().find((m) => m.id === 'builder');
  assert.deepEqual(builder.jobs.filter((j) => j.journalId).map((j) => j.id), ['proc-12'], 'the linked row is still the entry\'s: it does not come back as a second row');
  assert.deepEqual(entry.folded, [{ machine: 'main', jobId: 'proc-4200' }], 'the dispatcher is on the origin, which answers');
  poller.machines[0].status = 'offline';
  const down = poller.journal().entries.find((e) => e.id === ID.job);
  assert.deepEqual([down.originStatus, down.folded], ['offline', []], 'nothing is folded on a machine that does not answer');
});

test('a machine that stops answering keeps the links and folds of its last answer, and no verdict; a row or an entry that is gone drops its link', async () => {
  const { poller } = await polled();
  const key = `main/job-journal/${ID.job}`;
  const jobsOf = (id) => Object.fromEntries(poller.snapshot().find((m) => m.id === id).jobs.map((j) => [j.id, j]));
  assert.equal(jobsOf('main')['proc-4200'].foldedInto, key);
  assert.ok(jobsOf('main')['proc-5000'].policy, 'a stray cargo on a machine that answers has a verdict');
  // the dispatcher's machine goes silent: its folded row stays folded, and its verdicts are not shown
  poller.machines[0].status = 'offline';
  const main = jobsOf('main');
  assert.equal(main['proc-4200'].foldedInto, key, 'still the entry\'s row');
  assert.equal(main['proc-5000'].policy, undefined, 'the verdict of a machine that does not answer is not a fact');
  assert.equal(main['proc-5000'].foldedInto, undefined, 'a row nothing linked stays a row');
  // the target machine goes silent too: its linked row stays linked
  poller.machines[1].status = 'offline';
  assert.equal(jobsOf('builder')['proc-12'].journalId, key);
  // the row leaves the machine's last view: no link to remember
  poller.machines[1].view = { ...poller.machines[1].view, jobs: poller.machines[1].view.jobs.filter((j) => j.id !== 'proc-12') };
  assert.equal(jobsOf('builder')['proc-12'], undefined);
  assert.deepEqual([...poller.lastPatches.get('builder').keys()], [], 'and nothing is kept for it');
  // the entry leaves the journal: the folded row is a row again, and nothing is kept for it either
  poller.machines[0].journals = [];
  assert.equal(jobsOf('main')['proc-4200'].foldedInto, undefined);
  assert.deepEqual([...poller.lastPatches.get('main').keys()], []);
});

test('a live entry between two attempts is on no machine; on the running attempt\'s machine otherwise', async () => {
  const between = live('20261213140700000-4242-f6a', { state: 'waiting', attempts: [{ n: 1, machine: 'builder', started: ago(60_000), ended: ago(50_000), outcome: 'infra', exit: 3, runId: 'x-1', link: ['x-1'] }], times: { requested: ago(70_000), started: ago(60_000), ended: null }, wait: { since: ago(50_000), position: 1, of: 1, machines: [{ machine: 'builder', why: 'busy flag' }] } });
  const { entry } = await polled({ journal: JOURNAL([line(between)]) });
  assert.deepEqual([entry('20261213140700000-4242-f6a').ranOn, entry('20261213140700000-4242-f6a').ranOnStatus], [null, null], 'the machine that just dropped it is not its place');
  assert.equal(entry(ID.job).ranOn, 'builder', 'a running attempt is');
  assert.equal(entry('20261213130000000-4242-fff').ranOn, 'builder', 'a finished entry: the machine of its last attempt');
});

test('an unknown machine in an attempt is text, not a machine: nothing runs there and nothing links', async () => {
  const lonely = line(live('20261213140600000-4242-e5f', { machine: 'mac-mini', link: 'run-on-the-mini-0001' }));
  const { entry } = await polled({ journal: JOURNAL([lonely]) });
  const e = entry('20261213140600000-4242-e5f');
  assert.deepEqual([e.ranOn, e.ranOnStatus, e.links], [null, null, []]);
  assert.equal(e.attempts[0].machine, 'mac-mini');
});

test('a collector entry that fails is a source with its error; the machine keeps its other collectors', async () => {
  const poller = new Poller(machines(), registry, { now: () => NOW, runner: runner({ main: { _procs: MAIN_PROCS, 'job-journal': 'not the script output' }, builder: { _procs: BUILDER_PROCS } }) });
  await poller.pollOnce(poller.machines[0]);
  const { sources, entries } = poller.journal();
  assert.deepEqual(entries, []);
  assert.deepEqual(sources, [{ machine: 'main', name: 'job-journal', ok: false, error: 'unexpected output', entries: 0, live: 0, skipped: { unknownSchema: 0, bad: 0, big: 0, more: 0 } }]);
  assert.equal(poller.snapshot()[0].jobs.length, 5, 'the processes of the machine are still there');
});

test('check prints one line per journal; the policy still counts what the entries do not explain', async () => {
  const { poller } = await polled();
  const lines = [];
  const code = reportCheck(poller.snapshot(), (l) => lines.push(l), poller.journal().sources);
  assert.ok(lines.some((l) => /^ {2}main +job-journal: 6 entries, 5 live, 0 skipped$/.test(l)), lines.join('\n'));
  assert.ok(lines.some((l) => /policy: build "cargo" should run on another machine/.test(l)), 'the stray cargo');
  assert.equal(lines.filter((l) => /should run on another machine/.test(l)).length, 1, 'the journaled rows do not warn');
  assert.equal(code, 1);
  const failed = [];
  reportCheck([], (l) => failed.push(l), [{ machine: 'main', name: 'job-journal', ok: false, error: 'no data', entries: 0, live: 0, skipped: { unknownSchema: 0, bad: 0, big: 0, more: 0 } }]);
  assert.deepEqual(failed, [`  ${'main'.padEnd(16)} job-journal: no data (no data)`]);
});

test('hot reload keeps what a machine read: a changed config does not empty the journal until the next poll', async () => {
  const { poller } = await polled();
  const before = poller.journal().entries.length;
  const next = machines({ policy: { warnKinds: ['build'] } });
  next[0].collectors[1].project = 'app';
  poller.apply(next);
  assert.equal(poller.journal().entries.length, before);
});

test('the demo serves a journal in the same shape', async () => {
  const { demoState } = await import('../src/demo.mjs');
  const { normalizeResult } = await import('../src/normalize.mjs');
  const { journal, machines: shown } = demoState(Date.now() - 5000);
  assert.ok(journal.entries.length >= 5);
  const clean = normalizeResult({ journal: { origin: 'workstation', entries: journal.entries } }).journal.entries;
  assert.equal(clean.length, journal.entries.length, 'every demo entry passes the same cleaning as a real one');
  assert.equal(shown[0].jobs.find((j) => j.journalId).journalId, journal.entries.find((e) => e.links.length).key);
});
