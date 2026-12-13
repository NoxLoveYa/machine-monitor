import test from 'node:test';
import assert from 'node:assert/strict';
import { loadCollectors } from '../src/collectors.mjs';
import { validateConfig } from '../src/config.mjs';
import { Poller } from '../src/poller.mjs';
import { reportCheck } from '../src/cli.mjs';
import { journalVerdict } from '../src/policy.mjs';
import { cleanEntry, joinJournal, keepChains } from '../src/journal.mjs';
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
const BUILDER_ROWS = [
  [10, 1, 'svchost.exe', 3000, 'svchost.exe -k netsvcs -s Schedule'],
  [11, 10, 'powershell.exe', 90, `powershell -File C:\\run\\${RUN_ID}\\runner.ps1`],
  [12, 11, 'cargo.exe', 85, 'cargo test -p core'],
  [13, 12, 'rustc.exe', 80, 'rustc --crate-name core'],
];
const BUILDER_PROCS = procsText(BUILDER_ROWS);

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

// A second project, for the rows of another project that carry the same worktree label.
const TOOL = '[\\\\/]tool(?:-wt-(?<wt>[\\w-]+))?(?=[\\\\/\\s"]|$)';

function machines({ policy = { warnKinds: ['build', 'test'] }, builderRules = false, builderOs = 'windows', match = MATCH } = {}) {
  const { machines: list } = validateConfig({
    machines: [
      {
        id: 'main', transport: 'local', os: 'windows', jobPolicy: policy,
        collectors: [{ id: 'processes', options: { rules: RULES, projectPatterns: [{ match: MATCH, label: '{wt|main}', projectId: 'app', worktree: '{wt|main}' }] } }, { id: 'job-journal', options: { dir: 'C:\\jobs\\journal' } }],
      },
      builderRules
        ? { id: 'builder', transport: 'local', os: builderOs, jobPolicy: policy, collectors: [{ id: 'processes', options: { rules: RULES, projectPatterns: [{ match, label: '{wt|main}', projectId: 'app', worktree: '{wt|main}' }, { match: TOOL, label: '{wt|main}', projectId: 'tool', worktree: '{wt|main}' }] } }] }
        : { id: 'builder', transport: 'local', os: 'windows', collectors: ['processes'] },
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

async function polled({ journal = JOURNAL(), policy, builderRules, builderOs, match, main = MAIN_PROCS, builder = BUILDER_PROCS } = {}) {
  const poller = new Poller(machines({ policy, builderRules, builderOs, match }), registry, { now: () => NOW, runner: runner({ main: { _procs: main, 'job-journal': journal }, builder: { _procs: builder } }) });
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

// A program a running job starts through a launcher carries neither the run id nor the dispatcher, but it runs in the job's checkout,
// which the producer names `<worktree>-<8 hex>` on a remote machine (the entry says `app-wt-docs`, the row's worktree is `docs-0a1b2c3d`).
const hostRow = (pid, folder, elapsed = 20) => { const exe = `C:\\scratch\\${folder}\\target\\debug\\host.exe`; return [pid, 1, 'host.exe', elapsed, `"${exe}" --serve`, exe]; };
const withHost = (...hosts) => procsText([...BUILDER_ROWS, ...hosts]);
const DOCS = 'app-wt-docs-0a1b2c3d';
const KEY = (id) => `main/job-journal/${id}`;

// A row of the job's worktree is annotated (`inWorktreeOf`), never linked: it stays a row, with its own verdict, and the entry's own
// links (the numbers of the job) stay the process of its run id.
const annotated = (job, pid) => job('builder', pid).inWorktreeOf;
const stays = (job, pid) => job('builder', pid).journalId === undefined && job('builder', pid).foldedInto === undefined;

test('worktree: a row of the checkout `<worktree>-<hash>` of a job running on the machine is annotated with that job, and stays a row', async () => {
  const { entry, job } = await polled({ builderRules: true, builder: withHost(hostRow(40, DOCS)) });
  assert.equal(annotated(job, 40), KEY(ID.job));
  assert.ok(stays(job, 40), 'no journalId and no foldedInto: the page lists it');
  assert.equal(job('builder', 40).worktree, 'docs-0a1b2c3d');
  assert.deepEqual(entry(ID.job).related, [{ machine: 'builder', jobId: 'proc-40' }]);
  assert.deepEqual(entry(ID.job).links, [{ machine: 'builder', jobId: 'proc-12' }], 'the numbers of the job stay the process of its run id');
  assert.deepEqual(entry(ID.recycled).related, []);
  assert.equal(job('builder', 12).inWorktreeOf, undefined, 'the run id row is linked, not annotated');
  // with no process of the run id the job has no numbers at all: the annotated row is not borrowed for them
  const alone = await polled({ builderRules: true, builder: procsText([hostRow(40, DOCS)]) });
  assert.deepEqual(alone.entry(ID.job).links, []);
  assert.deepEqual(alone.entry(ID.job).related, [{ machine: 'builder', jobId: 'proc-40' }]);
  // the same row from a worktree of another name is not annotated
  const other = await polled({ builderRules: true, builder: withHost(hostRow(40, 'app-wt-other-0a1b2c3d')) });
  assert.equal(annotated(other.job, 40), undefined);
});

test('worktree: of several running jobs of the worktree the newest attempt is named, whatever the order of the files', async () => {
  const older = live('20261213130000000-9001-aaa', { pid: 9001, startedAgo: 3_600_000, link: 'run-older-0001' });
  const newer = live('20261213140000000-9002-bbb', { pid: 9002, startedAgo: 120_000, link: 'run-newer-0001' });
  for (const order of [[older, newer], [newer, older]]) {
    const { job, entry } = await polled({ builderRules: true, journal: listing(order.map(line)), builder: withHost(hostRow(40, DOCS)) });
    assert.equal(annotated(job, 40), KEY(newer.id), order.map((e) => e.id).join(' then '));
    assert.deepEqual(entry(older.id).related, []);
    assert.deepEqual(entry(newer.id).related, [{ machine: 'builder', jobId: 'proc-40' }]);
  }
});

test('worktree: an entry whose worktree is the row\'s exactly beats one that needs the hash, however old', async () => {
  const hashed = live('20261213140000000-9003-ccc', { pid: 9003, startedAgo: 60_000, link: 'run-hashed-0001', worktree: 'app-wt-docs' });
  const exact = live('20261213130000000-9004-ddd', { pid: 9004, startedAgo: 600_000, link: 'run-exact-0001', worktree: DOCS });
  const { job, entry } = await polled({ builderRules: true, journal: listing([line(hashed), line(exact)]), builder: withHost(hostRow(40, DOCS)) });
  assert.equal(annotated(job, 40), KEY(exact.id));
  assert.deepEqual(entry(hashed.id).related, []);
});

test('worktree: the row keeps the warning it has on its own; a row of the run id still takes the entry\'s verdict', async () => {
  const { job } = await polled({ builderRules: true, builder: withHost(hostRow(40, DOCS)) });
  assert.deepEqual(job('builder', 40).policy, { state: 'warn' }, 'annotated, and still flagged');
  assert.equal(job('builder', 12).policy, undefined, 'the row of the run id takes the entry\'s verdict: none for a placement on purpose');
});

test('worktree: a machine that stops answering keeps the row annotated, with no verdict', async () => {
  const { poller } = await polled({ builderRules: true, builder: withHost(hostRow(40, DOCS)) });
  poller.machines[1].status = 'offline';
  const row = poller.snapshot().find((m) => m.id === 'builder').jobs.find((j) => j.id === 'proc-40');
  assert.equal(row.inWorktreeOf, KEY(ID.job));
  assert.equal(row.journalId, undefined);
  assert.equal(row.policy, undefined, 'no verdict of a machine that does not answer');
  // the entry gone from the journal: the annotation goes with it
  poller.machines[0].journals = [];
  assert.equal(poller.snapshot().find((m) => m.id === 'builder').jobs.find((j) => j.id === 'proc-40').inWorktreeOf, undefined);
});

test('worktree: an entry whose origin machine does not answer is listed as unknown: no row is annotated with it', async () => {
  const { poller } = await polled({ builderRules: true, builder: withHost(hostRow(40, DOCS)) });
  const row = () => poller.snapshot().find((m) => m.id === 'builder').jobs.find((j) => j.id === 'proc-40');
  assert.equal(row().inWorktreeOf, KEY(ID.job));
  poller.machines[0].status = 'offline'; // `main` read the file and dispatched the job
  assert.equal(row().inWorktreeOf, undefined, 'the row is the only sign of the work: a plain row, counted by the page');
  assert.deepEqual(poller.journal().entries.find((e) => e.id === ID.job).related, []);
});

test('worktree: with no running job of the worktree on the machine a row stays a plain row with its warning', async () => {
  const idle = listing([line(finished('20261213130000000-4242-fff')), line(live('20261213140900000-4242-c7a', { worktree: 'app-wt-other' }))]);
  const { job, entry } = await polled({ builderRules: true, journal: idle, builder: withHost(hostRow(40, DOCS)) });
  assert.equal(annotated(job, 40), undefined);
  assert.ok(stays(job, 40));
  assert.deepEqual(job('builder', 40).policy, { state: 'warn' });
  assert.deepEqual(entry('20261213140900000-4242-c7a').related, []);
});

test('worktree: the worktree is matched whole, with an optional hash of exactly 8 lowercase hex digits', async () => {
  const journal = listing([line(live(ID.job, { link: RUN_ID, worktree: 'app-wt-x2' }))]);
  const builder = withHost(hostRow(40, 'app-wt-x2-extra-0a1b2c3d'), hostRow(41, 'app-wt-x2-0a1b2c3d'), hostRow(42, 'app-wt-x2'), hostRow(43, 'app-wt-x2-0a1b'), hostRow(44, 'app-wt-x2-xyz12345'));
  const { job } = await polled({ builderRules: true, journal, builder });
  assert.deepEqual([40, 41, 42, 43, 44].filter((pid) => annotated(job, pid)), [41, 42]);
  // a date, a short hash and a 7-digit one are other worktrees: `audit` does not take `audit-20261213` or `audit-cafe12`
  const audit = listing([line(live(ID.job, { link: RUN_ID, worktree: 'app-wt-audit' }))]);
  const rows = withHost(hostRow(40, 'app-wt-audit-20261213'), hostRow(41, 'app-wt-audit-cafe12'), hostRow(42, 'app-wt-audit-0a1b2c3'), hostRow(43, 'app-wt-audit-0a1b2c3d'), hostRow(44, 'app-wt-audit-0a1b2c3d4'));
  const second = await polled({ builderRules: true, journal: audit, builder: rows });
  assert.deepEqual([40, 41, 42, 43, 44].filter((pid) => annotated(second.job, pid)), [43]);
  for (const pid of [40, 41, 42, 43, 44]) assert.ok(stays(second.job, pid), `${pid} is listed`);
});

// A unix machine's rows are `ps` lines: pid ppid rss cputime etime args.
const psRow = (pid, elapsed, exe) => `${pid} 1 1000 00:00:01 00:${String(elapsed).padStart(2, '0')} ${exe} --serve`;
const psProcs = (...rows) => [`now=${ORIGIN_NOW}`, ...rows].join('\n');

test('worktree: case is ignored on Windows and macOS (case-insensitive file systems), not on Linux', async () => {
  const journal = listing([line(live(ID.job, { link: RUN_ID, worktree: 'app-wt-Docs-Tree' }))]);
  const win = await polled({ builderRules: true, journal, builder: withHost(hostRow(40, 'app-wt-docs-tree-0A1B2C3D')) });
  assert.equal(annotated(win.job, 40), KEY(ID.job), 'windows');
  assert.equal(win.entry(ID.job).links.filter((l) => l.jobId === 'proc-12').length, 1, 'the run id row is linked once');
  for (const [os, wanted] of [['macos', true], ['linux', false]]) {
    const { job } = await polled({ builderRules: true, builderOs: os, journal, builder: psProcs(psRow(40, 20, '/scratch/app-wt-docs-tree-0a1b2c3d/target/debug/host')) });
    assert.equal(Boolean(annotated(job, 40)), wanted, os);
    assert.equal(job('builder', 40).worktree, 'docs-tree-0a1b2c3d', `${os}: the row is a row of the project`);
  }
});

test('worktree: a row linked by its run id stays linked to that entry, once, and is not annotated though its path names a worktree too', async () => {
  const exe = `C:\\scratch\\${DOCS}\\target\\${RUN_ID}\\host.exe`;
  const both = [41, 1, 'host.exe', 20, `"${exe}" --serve`, exe];
  const worker = live('20261213141000000-9005-eee', { pid: 9005, startedAgo: 30_000, link: 'run-worker-0001' });
  const journal = listing([line(live(ID.job, { link: RUN_ID })), line(worker)]);
  const { job, entry } = await polled({ builderRules: true, journal, builder: withHost(both) });
  assert.equal(job('builder', 41).journalId, KEY(ID.job), 'the run id wins, though `worker` is the newer job of the worktree');
  assert.equal(job('builder', 41).inWorktreeOf, undefined);
  assert.equal(entry(ID.job).links.filter((l) => l.jobId === 'proc-41').length, 1);
  assert.deepEqual(entry(worker.id).related, []);
});

test('worktree: a process older than the attempt is a leftover (15 s of slack, then none): a plain row with its warning', async () => {
  // ID.job's attempt started 115 s before the poll
  const journal = listing([line(live(ID.job, { link: RUN_ID }))]); // alone: an older job of the worktree could own the older process
  const at = async (elapsed) => (await polled({ builderRules: true, journal, builder: withHost(hostRow(40, DOCS, elapsed)) })).job('builder', 40);
  assert.equal((await at(20)).inWorktreeOf, KEY(ID.job));
  assert.equal((await at(130)).inWorktreeOf, KEY(ID.job), 'exactly the slack');
  assert.equal((await at(131)).inWorktreeOf, undefined);
  const stray = await at(7200);
  assert.equal(stray.inWorktreeOf, undefined, 'a leftover of two hours ago stays a plain row');
  assert.deepEqual(stray.policy, { state: 'warn' });
  const { entry } = await polled({ builderRules: true, journal, builder: withHost(hostRow(40, DOCS, 7200)) });
  assert.deepEqual(entry(ID.job).related, []);
});

test('worktree: a row of another project with the same worktree label is not annotated; a row of the project is', async () => {
  const journal = listing([line(live(ID.job, { link: RUN_ID, worktree: 'app' }))]);
  const { job, entry } = await polled({ builderRules: true, journal, builder: withHost(hostRow(40, 'tool'), hostRow(41, 'app')) });
  assert.equal(job('builder', 40).projectId, 'tool');
  assert.equal(job('builder', 40).worktree, 'main');
  assert.equal(entry(ID.job).worktree, 'main');
  assert.equal(annotated(job, 40), undefined);
  assert.equal(annotated(job, 41), KEY(ID.job));
  // a row that belongs to no project is not annotated either
  const bare = await polled({ builderRules: true, journal, builder: withHost([42, 1, 'host.exe', 20, '"C:\\scratch\\elsewhere\\target\\debug\\host.exe"', 'C:\\scratch\\elsewhere\\target\\debug\\host.exe']) });
  assert.equal(annotated(bare.job, 42), undefined);
});

test('worktree: the main checkout\'s folder `<Project>-<hash>` is annotated when the pattern names it, and is a plain row when it does not', async () => {
  const journal = listing([line(live(ID.job, { link: RUN_ID, worktree: 'app' }))]);
  const loose = '[\\\\/]app(?:-wt-(?<wt>[\\w-]+))?'; // no lookahead: the match stops at `app`, the rest of the folder name is not read
  const named = await polled({ builderRules: true, match: loose, journal, builder: withHost(hostRow(40, 'app-0a1b2c3d')) });
  assert.equal(named.job('builder', 40).worktree, 'main');
  assert.equal(annotated(named.job, 40), KEY(ID.job));
  const unnamed = await polled({ builderRules: true, journal, builder: withHost(hostRow(40, 'app-0a1b2c3d')) });
  assert.equal(unnamed.job('builder', 40).projectId, undefined, 'the strict pattern does not name it: no project, no annotation');
  assert.equal(annotated(unnamed.job, 40), undefined);
});

test('worktree: a job running on another machine does not annotate the row of this one', async () => {
  const journal = listing([line(live(ID.job, { machine: 'main', link: 'run-on-main-0001' }))]);
  const { job, entry } = await polled({ builderRules: true, journal, builder: withHost(hostRow(40, DOCS)) });
  assert.equal(annotated(job, 40), undefined);
  assert.deepEqual(entry(ID.job).related, []);
});

// The rules before the worktree one keep what they took; the join is run on hand-made machine states to put a row in each case.
const stateOf = (id, jobs, journals = []) => ({ cfg: { id, os: 'windows' }, status: 'online', updatedAt: ORIGIN_NOW, collectors: [], view: { jobs }, journals });
const rowOf = (id, over = {}) => ({ id, kind: 'test', label: 'host', state: 'running', projectId: 'app', worktree: 'docs-0a1b2c3d', elapsedSec: 20, ...over });
const cleaned = (raw, extra = {}) => ({ ...cleanEntry(raw), ...extra });
const withFacts = (jobs, facts) => { keepChains(jobs, jobs.map((j) => ({ texts: [], pids: [], ancestors: [], startedAt: Number.isFinite(j.elapsedSec) ? ORIGIN_NOW - j.elapsedSec * 1000 : undefined, ...facts[j.id] }))); return jobs; };
const joined = (jobs, facts, entries) => joinJournal([
  stateOf('main', [], [{ name: 'job-journal', ok: true, projectId: 'app', entries, skipped: {} }]),
  stateOf('builder', withFacts(jobs, facts)),
]);
const building = (over = {}) => cleaned(live(ID.job, { link: 'nothing-links-this', worktree: 'docs', ...over }), { ownerAlive: false, originAlive: false });

test('worktree: a degraded row is annotated like a running one; a finished or queued one is not', () => {
  const jobs = [rowOf('a', { state: 'degraded' }), rowOf('b', { state: 'done' }), rowOf('c', { state: 'queued' })];
  const { patches, entries } = joined(jobs, {}, [building()]);
  assert.deepEqual([...patches.get('builder').keys()], ['a']);
  assert.equal(patches.get('builder').get('a').inWorktreeOf, KEY(ID.job));
  assert.equal(patches.get('builder').get('a').journalId, undefined, 'annotated, not linked');
  assert.deepEqual(entries[0].related, [{ machine: 'builder', jobId: 'a' }]);
  assert.deepEqual(entries[0].links, []);
});

test('worktree: a row with no start time, or an attempt with no start, is annotated by nothing', () => {
  const noStart = joined([rowOf('a'), rowOf('b')], { a: { startedAt: undefined }, b: { startedAt: NaN } }, [building()]);
  assert.deepEqual(noStart.entries[0].related, []);
  const unstarted = building();
  unstarted.attempts[0].started = undefined;
  assert.deepEqual(joined([rowOf('a')], {}, [unstarted]).entries[0].related, [], 'an attempt without a start is not compared to 0');
});

test('worktree: an entry the file names as read from another machine\'s dispatcher is skipped, whichever machine read it', () => {
  // read on `main`, but its file says it was dispatched on `builder` (where it runs): the rules before this one own that chain
  const foreign = building();
  foreign.origin.machine = 'builder';
  assert.deepEqual(joined([rowOf('a')], {}, [foreign]).entries[0].related, []);
  assert.deepEqual(joined([rowOf('a')], {}, [building()]).entries[0].related, [{ machine: 'builder', jobId: 'a' }], 'the same entry from `main` annotates');
});

test('worktree: the start time of the row decides, not its elapsed time, with 15 s of slack', () => {
  const old = { startedAt: ORIGIN_NOW - 40_000 }; // the elapsed time says 20 s: it is not used
  const { entries } = joined([rowOf('a'), rowOf('b')], { a: old, b: { startedAt: ORIGIN_NOW - 100_000 } }, [building()]); // the attempt started 115 s before: 130 s of slack
  assert.deepEqual(entries[0].related.map((r) => r.jobId), ['a', 'b']);
  const late = joined([rowOf('a')], { a: { startedAt: ORIGIN_NOW - 131_000 } }, [building()]);
  assert.deepEqual(late.entries[0].related, []);
});

test('worktree: a row a fold or a dispatcher took stays theirs', () => {
  // `b` holds the pid of a live dispatcher (pid 9100 of the entry `gate`, which started on builder), `c` is below it, `a` is neither
  const gate = cleaned(live('20261213141100000-9100-fff', { link: 'nothing-links-gate', pid: 9100, startedAgo: 200_000, kind: 'group', class: 'gate', attempts: [], placement: null }), { ownerAlive: true, originAlive: true });
  gate.origin.machine = 'builder';
  const jobs = [rowOf('a'), rowOf('b'), rowOf('c')];
  const side = joinJournal([
    stateOf('main', [], [{ name: 'job-journal', ok: true, projectId: 'app', entries: [building()], skipped: {} }]),
    { ...stateOf('builder', withFacts(jobs, { b: { pids: [9100] }, c: { ancestors: [9100] } }), [{ name: 'job-journal', ok: true, projectId: 'app', entries: [gate], skipped: {} }]) },
  ]);
  const taken = side.entries.find((e) => e.id === gate.id);
  assert.deepEqual(taken.folded.map((f) => f.jobId), ['b'], 'the dispatcher row folds into the gate');
  assert.deepEqual(taken.links.map((l) => l.jobId), ['c'], 'the row below it is the gate\'s');
  assert.deepEqual(side.entries.find((e) => e.id === ID.job).related.map((l) => l.jobId), ['a'], 'only the free row is annotated with the running job');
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
  // ID.fixed runs on main from app-wt-docs and was dispatched there: the worktree rule is for the machines it was sent to, so the
  // row of the same worktree on the dispatcher's own machine is not its row, and keeps its warning
  assert.equal(rows.job('main', 40).journalId, undefined);
  assert.equal(rows.job('main', 40).inWorktreeOf, undefined, 'not annotated either: the entry was dispatched on this machine');
  assert.deepEqual(rows.job('main', 40).policy, { state: 'warn' });
  assert.equal(rows.entry(ID.fixed).links.some((l) => l.jobId === 'proc-40'), false);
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
