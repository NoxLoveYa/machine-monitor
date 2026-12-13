// A wrong guess of the worktree rule must never cost visibility: a process row that is not the job's (an old leftover, another project,
// the machine that dispatched the job, a stale snapshot, a loop that restarts its child) is listed with its own verdict, whether or not
// the rule annotated it. Each case is the program of an audit of the rule, run through a poller.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadCollectors } from '../src/collectors.mjs';
import { validateConfig } from '../src/config.mjs';
import { Poller } from '../src/poller.mjs';
import { live, line, listing, NOW, ORIGIN_NOW } from './support/journal-fixtures.mjs';

const { registry } = await loadCollectors();
const row = (...f) => f.join('\t');
const procsText = (rows, now = ORIGIN_NOW) => [`now=${now}`, ...rows.map(([pid, ppid, name, elapsed, cmd, exe = `C:\\x\\${name}`]) => row(pid, ppid, name, '1.00', 1000, elapsed, exe, cmd))].join('\n');
const MATCH = '[\\\\/]app(?:-wt-(?<wt>[\\w-]+))?(?=[\\\\/\\s"]|$)';
const OTHER = '[\\\\/]other(?:-wt-(?<wt>[\\w-]+))?(?=[\\\\/\\s"]|$)';
const RULES = [{ path: '[\\\\/]target[\\\\/]', kind: 'test', label: '{exe}' }];
const PATTERNS = [
  { match: MATCH, label: '{wt|main}', projectId: 'app', worktree: '{wt|main}' },
  { match: OTHER, label: '{wt|main}', projectId: 'other', worktree: '{wt|main}' },
];
const RUN_ID = '20261213-140251-77ab';
const ID = '20261213140211123-4242-a3f';
const KEY = `main/job-journal/${ID}`;
const RUNNER = [[11, 1, 'powershell.exe', 90, `powershell -File C:\\run\\${RUN_ID}\\runner.ps1`]];
const exeRow = (pid, folder, elapsed, ppid = 1, name = 'host.exe') => { const exe = `C:\\scratch\\${folder}\\target\\debug\\${name}`; return [pid, ppid, name, elapsed, `"${exe}" --serve`, exe]; };

function machines({ builderOs = 'windows', policy, builderInterval } = {}) {
  const { machines: list, errors } = validateConfig({
    machines: [
      { id: 'main', transport: 'local', os: 'windows', collectors: [{ id: 'processes', options: { rules: RULES, projectPatterns: PATTERNS } }, { id: 'job-journal', options: { dir: 'C:\\jobs\\journal' } }] },
      { id: 'builder', transport: 'local', os: builderOs, ...(policy ? { jobPolicy: policy } : {}), collectors: [{ id: 'processes', options: { rules: RULES, projectPatterns: PATTERNS }, ...(builderInterval ? { intervalMs: builderInterval } : {}) }] },
    ],
  }, registry);
  assert.ok(list, JSON.stringify(errors));
  list[0].collectors[1].project = 'app';
  return list;
}

function runner(answers) {
  return async (machine, script) => {
    const nonce = /@@mm:(\w+):begin/.exec(script)[1];
    let out = '';
    for (const [, id] of script.matchAll(/@@mm:\w+:begin:([\w.-]+)@@/g)) out += `@@mm:${nonce}:begin:${id}@@\n${answers()[machine.id][id.replace(/\.\d+$/, '')] ?? ''}\n@@mm:${nonce}:end:${id}@@\n`;
    return { ok: true, stdout: out };
  };
}

const served = (poller) => JSON.parse(JSON.stringify({ machines: poller.snapshot(), journal: poller.journal() }));
const jobOf = (s, machine, pid) => s.machines.find((m) => m.id === machine).jobs.find((j) => j.id === `proc-${pid}`);
// the row is a row of the lists: neither merged into an entry nor folded into one
const listed = (job) => job !== undefined && job.journalId === undefined && job.foldedInto === undefined;

async function polled({ journal, builder, builderOs, policy }) {
  const answers = { main: { _procs: procsText([]), 'job-journal': journal }, builder: { _procs: builder } };
  const poller = new Poller(machines({ builderOs, policy }), registry, { now: () => NOW, runner: runner(() => answers) });
  for (const m of poller.machines) await poller.pollOnce(m);
  const s = served(poller);
  return { s, job: (pid, machine = 'builder') => jobOf(s, machine, pid), entry: s.journal.entries.find((e) => e.id === ID) };
}

test('an old leftover of the worktree is listed, not annotated, and not among the entry\'s links', async () => {
  const { job, entry } = await polled({ journal: listing([line(live(ID, { link: RUN_ID }))]), builder: procsText([...RUNNER, exeRow(40, 'app-wt-docs-5e6f7a8b', 7200)]) });
  assert.ok(listed(job(40)));
  assert.equal(job(40).inWorktreeOf, undefined);
  assert.deepEqual(entry.links, [], 'the leftover is not the job\'s process');
  assert.deepEqual(entry.related, []);
});

test('a row of another project with the same worktree label is listed and not annotated', async () => {
  const { job, entry } = await polled({ journal: listing([line(live(ID, { link: RUN_ID, worktree: 'app' }))]), builder: procsText([...RUNNER, exeRow(40, 'other', 20)]) });
  assert.deepEqual([job(40).projectId, job(40).worktree, entry.worktree], ['other', 'main', 'main']);
  assert.ok(listed(job(40)));
  assert.equal(job(40).inWorktreeOf, undefined);
});

test('the rows of the separate worktrees `audit-<date>` and `audit-<short hash>` are listed and not annotated', async () => {
  const { job } = await polled({ journal: listing([line(live(ID, { link: RUN_ID, worktree: 'app-wt-audit' }))]), builder: procsText([...RUNNER, exeRow(40, 'app-wt-audit-20261213', 20), exeRow(41, 'app-wt-audit-cafe12', 20)]) });
  for (const pid of [40, 41]) {
    assert.ok(listed(job(pid)), String(pid));
    assert.equal(job(pid).inWorktreeOf, undefined, String(pid));
  }
});

test('on Linux the match is case-sensitive: an App-wt-Docs row is listed and not annotated', async () => {
  const { job } = await polled({ journal: listing([line(live(ID, { link: RUN_ID, worktree: 'app-wt-docs' }))]), builderOs: 'linux', builder: `now=${ORIGIN_NOW}\n40 1 1000 00:00:01 00:20 /scratch/app-wt-Docs-5e6f7a8b/target/debug/host --serve` });
  assert.equal(job(40).worktree, 'Docs-5e6f7a8b');
  assert.ok(listed(job(40)));
  assert.equal(job(40).inWorktreeOf, undefined);
});

test('an annotated row keeps its warning: it is still listed and still a policy warning', async () => {
  const { job } = await polled({ journal: listing([line(live(ID, { link: RUN_ID, worktree: 'app-wt-docs' }))]), policy: { warnKinds: ['test'] }, builder: procsText([...RUNNER, exeRow(40, 'app-wt-docs-5e6f7a8b', 20)]) });
  assert.ok(listed(job(40)));
  assert.equal(job(40).inWorktreeOf, KEY);
  assert.deepEqual(job(40).policy, { state: 'warn' });
});

test('an entry the file says was dispatched on the machine it runs on is not matched by worktree, whichever machine read it', async () => {
  // the file is read on `main`, its dispatcher (`origin.machine`) is `builder`, where it runs: the rules before the worktree one own that chain
  const e = live(ID, { machine: 'builder' });
  e.origin.machine = 'builder';
  e.worktree = 'app-wt-docs';
  const { s, job } = await polled({ journal: listing([line(e)]), builder: procsText([exeRow(40, 'app-wt-docs', 20)]) });
  const entry = s.journal.entries.find((x) => x.id === ID);
  assert.equal(entry.originMachine, 'main');
  assert.equal(entry.origin.machine, 'builder');
  assert.ok(listed(job(40)));
  assert.equal(job(40).inWorktreeOf, undefined);
  assert.deepEqual(entry.related, []);
});

test('a row of an old snapshot is judged by its own start time: with a slower processes interval a stray 40 s older than the attempt stays plain', async () => {
  let clock = NOW;
  let journal = listing([]);
  const builder = procsText([exeRow(40, 'app-wt-docs-0a1b2c3d', 20)]); // at NOW the stray is 20 s old: it started at NOW - 20 s
  const poller = new Poller(machines({ builderInterval: 60_000 }), registry, { now: () => clock, runner: runner(() => ({ main: { _procs: procsText([], ORIGIN_NOW + (clock - NOW)), 'job-journal': journal }, builder: { _procs: builder } })) });
  const [main, builderState] = poller.machines;
  await poller.pollOnce(builderState); // the snapshot is taken at NOW
  clock = NOW + 50_000; // 50 s later; processes (60 s) is not due on builder: its row is the old snapshot's
  journal = listing([line(live(ID, { startedAgo: -15_000 }))], ORIGIN_NOW + 50_000); // the attempt started at NOW + 20 s: 40 s after the stray
  await poller.pollOnce(builderState);
  await poller.pollOnce(main);
  const s = served(poller);
  const entry = s.journal.entries.find((e) => e.id === ID);
  assert.equal(entry.attempts[0].started, NOW + 20_000);
  assert.equal(jobOf(s, 'builder', 40).elapsedSec, 20, 'the row is the one of the old snapshot');
  assert.ok(listed(jobOf(s, 'builder', 40)));
  assert.equal(jobOf(s, 'builder', 40).inWorktreeOf, undefined, 'it started 40 s before the attempt, more than the 15 s of slack');
  assert.equal(JSON.stringify(s.machines).includes('startedAt'), false, 'the start time is internal: never served');
});

// Known limit: an old parent loop that restarts its child inside the attempt's window gets the child annotated (the child is new, its
// parent is not). The annotation costs nothing: the row stays listed, with its verdict.
test('a stray loop older than the attempt that restarts its child: the child stays listed whether or not it is annotated', async () => {
  const loop = [30, 1, 'pwsh.exe', 7200, 'pwsh -c while(1){ & C:\\scratch\\app-wt-docs-0a1b2c3d\\target\\debug\\host.exe --serve }', 'C:\\x\\pwsh.exe'];
  const { job, entry } = await polled({ journal: listing([line(live(ID))]), builder: procsText([loop, exeRow(40, 'app-wt-docs-0a1b2c3d', 20, 30)]) });
  assert.ok(listed(job(40)), 'the child is a row of the lists');
  assert.deepEqual(entry.links, [], 'and it is not the job\'s numbers');
});
