import test from 'node:test';
import assert from 'node:assert/strict';
import * as ghidra from '../collectors/ghidra.mjs';
import { parseProcs, addCpu, PROCS_ID } from '../src/procs.mjs';
import { helpers } from '../src/quote.mjs';
import { normalizeResult } from '../src/normalize.mjs';

test('progress.log lines: analyze, running, done and failed', () => {
  assert.deepEqual(ghidra.parseProgress('2026-01-02 03:04:05Z running 0.1 min, java 0.5 GB RAM, 9 s CPU, project 0.01 GB; log: 2026-01-02 03:04:04 INFO  (TLSDirectory) TLS callbacks'), {
    state: 'running',
    text: '0.1 min, java 0.5 GB RAM, 9 s CPU, project 0.01 GB',
  });
  assert.deepEqual(ghidra.parseProgress('2026-01-02 03:04:20Z done in 0.3 min: 1582 functions, 79501 instructions'), { state: 'done', text: 'in 0.3 min: 1582 functions, 79501 instructions' });
  assert.deepEqual(ghidra.parseProgress('2026-01-02 03:44:20Z failed after 40 min: exit 1 OutOfMemoryError'), { state: 'failed', text: 'after 40 min: exit 1 OutOfMemoryError' });
  assert.equal(ghidra.parseProgress('2026-01-02 03:04:00Z analyze C:\\work\\demo.exe as demo').state, 'analyze');
  assert.equal(ghidra.parseProgress('2026-01-02 03:04:00Z something else'), null);
  assert.equal(ghidra.parseProgress(''), null);
});

test('the latest INFO/WARN/ERROR log line names the analyzer; DEBUG lines are skipped', () => {
  const lines = [
    '2026-01-02 03:04:01 INFO  (HeadlessAnalyzer) REPORT: Import succeeded',
    '2026-01-02 03:04:02 WARN  (NoReturnFunctionAnalyzer) Ignoring leading underscores',
    '2026-01-02 03:04:03 DEBUG (PackedDatabase) Unpacking database',
    'free text without a timestamp',
  ];
  assert.deepEqual(ghidra.lastInfo(lines), { analyzer: 'NoReturnFunctionAnalyzer', message: 'Ignoring leading underscores' });
  assert.deepEqual(ghidra.lastInfo(['INFO  Found 12 items (ExampleAnalyzer)  ', '\tat java.base/Foo.run(Foo.java:1)']), { analyzer: 'ExampleAnalyzer', message: 'Found 12 items' }, 'the analyser output has no timestamp');
  assert.equal(ghidra.lastInfo(['nothing']), null);
});

// The script prefixes every log line with ">": only lines without it are markers.
// Ages: demo-app has a process in some tests (30 s), old-tool finished 10 min ago, stale-tool is older than the default 24 h.
const SECTION = `##project\tdemo-app\t30
>2026-01-02 03:04:01 INFO  (DWARFAnalyzer) Unable to find DWARF information, skipping DWARF analysis
>2026-01-02 03:04:03 DEBUG (PackedDatabase) Unpacking
##first
>2026-01-02 03:00:00 INFO  (HeadlessAnalyzer) REPORT: Processing input files:
##marks
##err
##phases
>2026-01-02 03:00:30 INFO  (HeadlessAnalyzer) ANALYZING all memory and code: file:///data/in/demo.exe
>2026-01-02 03:00:31 WARN  (NoReturnFunctionAnalyzer) Ignoring leading underscores
>2026-01-02 03:04:01 INFO  (DWARFAnalyzer) Unable to find DWARF information, skipping DWARF analysis
##pfirst
>2026-01-02 03:00:00Z analyze demo.exe as 'demo-app', heap 14G
##progress
>2026-01-02 03:04:05Z running 0.1 min, java 0.5 GB RAM
##project\told-tool\t600
>2026-01-02 02:00:01 INFO  (HeadlessAnalyzer) REPORT: Import succeeded
##first
>2026-01-02 01:59:40 INFO  (HeadlessAnalyzer) REPORT: Processing input files:
##marks
>2026-01-02 02:00:01 INFO  (HeadlessAnalyzer) REPORT: Save succeeded for: /old-tool.exe (old-tool:/old-tool.exe)
>2026-01-02 02:00:01 INFO  (HeadlessAnalyzer) REPORT: Import succeeded
##pfirst
>2026-01-02 01:59:38Z analyze old-tool.exe as 'old-tool', heap 14G
##progress
>2026-01-02 02:00:20Z done in 0.3 min: 12 functions, 340 instructions
##project\tstale-tool\t99999
>2026-01-01 01:00:01 INFO  (HeadlessAnalyzer) REPORT: Import succeeded
##marks
>2026-01-01 01:00:01 INFO  (HeadlessAnalyzer) REPORT: Import succeeded
##project\tno-progress\t90
>2026-01-02 03:00:00 INFO  (HeadlessAnalyzer) REPORT: Import succeeded
##first
>2026-01-02 02:52:30 INFO  (HeadlessAnalyzer) REPORT: Processing input files:
##marks
>2026-01-02 03:00:00 INFO  (HeadlessAnalyzer) REPORT: Import succeeded
##project\tcrashed\t3600
>2026-01-02 03:00:00 INFO  (SomeAnalyzer) working
##marks
##err`;

test('log lines that look like markers are data, not new projects or sections', () => {
  const text = ['##project\tgood\t10', '>##project\tfake\t5', '>##progress', '>##marks', '>2026-01-02 03:04:01 INFO  (HeadlessAnalyzer) REPORT: Import succeeded', '>', '##progress', '>2026-01-02 03:04:05Z done in 0.1 min: 1 functions, 2 instructions'].join('\n');
  const p = ghidra.parseProjects(text);
  assert.deepEqual(p.map((x) => x.name), ['good']);
  assert.deepEqual(p[0].lines.slice(0, 3), ['##project\tfake\t5', '##progress', '##marks'], 'kept as log lines, without the prefix');
  assert.equal(p[0].lines.length, 4, 'the empty log line is dropped');
  assert.deepEqual(p[0].marks, []);
  assert.equal(p[0].progress, '2026-01-02 03:04:05Z done in 0.1 min: 1 functions, 2 instructions');
  // Unprefixed text that is not a marker (noise before the first project, an error message) is ignored.
  assert.deepEqual(ghidra.parseProjects('tail: cannot open\n2026-01-02 INFO x\n'), []);
});

test('project sections split with their marks and progress lines', () => {
  const p = ghidra.parseProjects(SECTION.replace(/\n/g, '\r\n'));
  assert.deepEqual(p.map((x) => [x.name, x.ageSec, x.lines.length, x.marks.length, x.progress.slice(0, 22)]), [
    ['demo-app', 30, 2, 0, '2026-01-02 03:04:05Z r'],
    ['old-tool', 600, 1, 2, '2026-01-02 02:00:20Z d'],
    ['stale-tool', 99999, 1, 1, ''],
    ['no-progress', 90, 1, 1, ''],
    ['crashed', 3600, 1, 0, ''],
  ]);
  assert.equal(p[0].progressFirst, "2026-01-02 03:00:00Z analyze demo.exe as 'demo-app', heap 14G");
  assert.equal(p[0].first, '2026-01-02 03:00:00 INFO  (HeadlessAnalyzer) REPORT: Processing input files:');
  assert.equal(p[0].phases.length, 3);
});

const JAVA = [
  [10, 1, 'java', '100.00', 7_000_000_000, 400, '/opt/jdk/bin/java', '/opt/jdk/bin/java -Xmx14G ghidra.app.util.headless.AnalyzeHeadless /data/projects demo-app -import /data/in/demo.exe -overwrite'],
  [11, 1, 'bash', '0.10', 2000, 400, '/bin/bash', 'bash /opt/ghidra/support/analyzeHeadless /data/projects demo-app -import /data/in/demo.exe'],
  [12, 1, 'java', '5.00', 100000000, 400, '/opt/jdk/bin/java', '/opt/jdk/bin/java -jar /opt/other/tool.jar'],
].map((f) => f.join('\t')).join('\n');

const NO_PROCS = { [PROCS_ID]: [] };
const withJava = () => ({ [PROCS_ID]: addCpu(parseProcs(JAVA, 'windows'), {}, 1_000_000) });
const jobsOf = (text, options = {}, shared = NO_PROCS, memory = {}) => ghidra.parse(text, options, { os: 'linux', shared, memory, now: 1_800_000_000_000 }).jobs;
const one = (name, ageSec, parts) => `##project\t${name}\t${ageSec}\n${parts}`;
const lines = (...l) => l.map((x) => `>${x}`).join('\n');

test('a running analysis comes from the java process, the last log line and the import file', () => {
  const jobs = jobsOf(SECTION, {}, withJava());
  const running = jobs.filter((j) => j.state === 'running');
  assert.equal(running.length, 1, 'only the analyser java counts');
  const run = running[0];
  assert.equal(run.id, 'ghidra-demo-app');
  assert.equal(run.label, 'Ghidra · demo-app');
  assert.equal(run.project, 'demo.exe');
  assert.equal(run.detail, 'DWARFAnalyzer · Unable to find DWARF information, skipping DWARF analysis');
  assert.equal(run.elapsedSec, 400);
  assert.equal(run.quietSec, 30);
  assert.equal(Math.round(run.cpu), 25);
  assert.equal(jobs.filter((j) => j.label === 'Ghidra · demo-app').length, 1, 'one row per project');
  // generic schema: stats, a phase section, the log tail
  assert.deepEqual(run.stats.map((s) => s.label), ['Process', 'Started', 'CPU time', 'Command', 'Peak memory']);
  assert.equal(run.stats.find((s) => s.label === 'Process').value, '10');
  assert.equal(run.stats.find((s) => s.label === 'Started').value, 1_800_000_000_000 - 400_000);
  assert.deepEqual(run.sections[0].items.map((i) => [i.label, i.value]), [['1. NoReturnFunctionAnalyzer', '+1s'], ['2. DWARFAnalyzer', '+3m 31s']]);
  assert.equal(run.log.length, 2);
});

test('phases: no total is known, so the label says "phase N" with no bar; an earlier duration adds a labelled estimate', () => {
  const { jobs: [plain] } = { jobs: jobsOf(SECTION, {}, withJava()) };
  assert.deepEqual(plain.progress, { label: 'phase 2 · DWARFAnalyzer' });
  // the project's progress.log has an earlier "done in 12 min" line (a log that is appended to)
  const withEarlier = SECTION.replace('##project\told-tool', '##pdone\n>2025-12-31 01:00:00Z done in 12 min: 5 functions\n##project\told-tool');
  const [est] = jobsOf(withEarlier, {}, withJava());
  assert.deepEqual([est.progress.done, est.progress.total, est.progress.unit, est.progress.estimate, est.progress.etaSeconds], [400, 720, 's', true, 320]);
  assert.match(est.progress.label, /^phase 2 · DWARFAnalyzer · estimate from the last run \(12 min\)$/);
  // the same, from a run this monitor saw finish
  const memory = new Map([['demo-app', 600]]);
  assert.equal(jobsOf(SECTION, {}, withJava(), { durations: memory })[0].progress.total, 600);
  // past the earlier duration the bar is full and says so
  const old = jobsOf(SECTION, {}, withJava(), { durations: new Map([['demo-app', 300]]) })[0].progress;
  assert.deepEqual([old.done, old.total, old.etaSeconds], [300, 300, undefined]);
  assert.match(old.label, /longer than the last run/);
  // before the analysis starts: importing; at the end: finishing
  assert.equal(jobsOf(one('demo-app', 5, lines('2026-01-02 03:00:00 INFO  (HeadlessAnalyzer) IMPORTING: file:///x')), {}, withJava())[0].progress.label, 'importing');
  // (the real line, as the script would pick it: see the test for MARKS below)
  assert.match(jobsOf(one('demo-app', 5, `##marks\n${lines('2026-01-02 03:00:00 INFO  (HeadlessAnalyzer) REPORT: Analysis succeeded for file: file:///x')}`), {}, withJava())[0].progress.label, /^finishing/);
  assert.equal(jobsOf('', {}, withJava())[0].progress, undefined, 'no log: no progress');
});

test('a finished run is remembered for the next estimate', () => {
  const memory = {};
  jobsOf(SECTION, {}, NO_PROCS, memory);
  assert.equal(memory.durations.get('old-tool'), 18);
  assert.equal(memory.durations.has('no-progress'), true, 'from the log times: 7.5 min');
});

test('done: the progress log, or the log\'s success markers, with the finish time and duration', () => {
  const jobs = jobsOf(SECTION);
  const done = Object.fromEntries(jobs.map((j) => [j.label, j]));
  // progress.log says "done in 0.3 min: ..."
  assert.equal(done['Ghidra · old-tool'].state, 'done');
  assert.equal(done['Ghidra · old-tool'].detail, '12 functions, 340 instructions');
  assert.equal(done['Ghidra · old-tool'].durationSec, 18);
  assert.equal(done['Ghidra · old-tool'].finishedAgoSec, 600);
  // no progress.log: Ghidra's "REPORT: Import succeeded"; the duration is the log's first to last timestamp (7.5 min)
  assert.equal(done['Ghidra · no-progress'].state, 'done');
  assert.equal(done['Ghidra · no-progress'].detail, 'finished');
  assert.equal(done['Ghidra · no-progress'].durationSec, 450);
  assert.equal(done['Ghidra · no-progress'].finishedAgoSec, 90);
  // "Save succeeded" alone (-process mode, or an Import line cut off) counts too
  const j = jobsOf(one('save-only', 100, `##marks\n${lines('2026-01-02 03:00:00 INFO  (HeadlessAnalyzer) REPORT: Save succeeded for processed file: /x')}`));
  assert.equal(j[0].state, 'done');
  // the analyser's own output (no timestamps) works the same
  const out = jobsOf(one('out-only', 100, `##marks\n${lines('INFO  REPORT: Import succeeded (HeadlessAnalyzer)')}`));
  assert.equal(out[0].state, 'done');
  assert.equal(out[0].durationSec, undefined);
});

test('done: a progress.log "done in" line wins, its duration is exact', () => {
  const j = jobsOf(one('p', 100, '##pfirst\n>2026-01-02 02:00:00Z analyze x as p\n##progress\n>2026-01-02 02:12:00Z done in 12 min: 5 functions'));
  assert.equal(j[0].state, 'done');
  assert.equal(j[0].durationSec, 720);
  // without the "in N min" text the two timestamps give it
  const k = jobsOf(one('p', 100, '##pfirst\n>2026-01-02 02:00:00Z analyze x as p\n##progress\n>2026-01-02 02:12:30Z done'));
  assert.equal(k[0].durationSec, 750);
  assert.equal(k[0].detail, 'finished');
});

// What a real out-of-memory death leaves in ghidra.log and analyze.out (names invented).
const OOM_LOG = [
  '2026-01-02 08:49:32 INFO  (HeadlessAnalyzer) REPORT: Processing input files:',
  '2026-01-02 09:31:38 ERROR (GTimerTask) Unexpected exception running timer task java.lang.OutOfMemoryError: Java heap space',
  '2026-01-02 09:31:38 ERROR (HeadlessAnalyzer) Abort due to Headless analyzer error: Java heap space java.lang.OutOfMemoryError: Java heap space',
  '\tat java.base/java.util.HashMap.resize(HashMap.java:700)',
  '\tat ghidra.GhidraLauncher.launch(GhidraLauncher.java:78)',
];

test('failed: out of memory, abort, timeout, error and a vanished process', () => {
  const marks = OOM_LOG.slice(1, 3);
  const oom = jobsOf(one('oom', 50, `${lines(...OOM_LOG)}\n##first\n${lines(OOM_LOG[0])}\n##marks\n${lines(...marks)}\n##err\n${lines(OOM_LOG[2])}\n##pfirst\n>2026-01-02 08:49:30Z analyze big.exe as oom, heap 19G\n##progress\n>2026-01-02 09:31:40Z analyze big.exe as oom, heap 19G`))[0];
  assert.equal(oom.state, 'failed');
  assert.equal(oom.detail, 'out of memory (Java heap space)');
  assert.equal(oom.durationSec, 42 * 60 + 6, 'first to last timestamp of the log');
  assert.equal(oom.finishedAgoSec, 50);
  assert.equal(oom.log.some((l) => /^\s+at /.test(l)), false, 'stack frames are not log lines worth showing');
  assert.match(oom.log[oom.log.length - 1], /Abort due to/);
  // a wrapper that writes "failed after" gives the duration; the log gives the specific reason
  const wrapped = jobsOf(one('oom', 50, `##marks\n${lines(...marks)}\n##progress\n>2026-01-02 09:31:40Z failed after 40 min: exit 1 OutOfMemoryError`))[0];
  assert.deepEqual([wrapped.state, wrapped.detail, wrapped.durationSec], ['failed', 'out of memory (Java heap space)', 2400]);
  // only the wrapper's line, no log: its words are shortened
  const bare = jobsOf(one('oom', 50, '##progress\n>2026-01-02 09:31:40Z failed after 40 min: exit 1 OutOfMemoryError'))[0];
  assert.deepEqual([bare.state, bare.detail], ['failed', 'out of memory']);
  const other = jobsOf(one('x', 50, '##progress\n>2026-01-02 09:31:40Z failed after 2 min: exit 2 bad option'))[0];
  assert.equal(other.detail, 'exit 2 bad option');
  // a wrapper may put a second figure in brackets: "after 38.9 min (2331 s): stopped by user; not retrying"
  const stopped = jobsOf(one('x', 50, '##progress\n>2026-01-02 09:31:40Z failed after 38.9 min (2331 s): stopped by user; not retrying'))[0];
  assert.deepEqual([stopped.state, stopped.detail, stopped.durationSec], ['stopped', 'stopped by user; not retrying', 2334]);
  // the analyser's own output format
  const out = jobsOf(one('x', 50, `##marks\n${lines('ERROR Unexpected exception running timer task (GTimerTask) java.lang.OutOfMemoryError: Java heap space', 'ERROR Abort due to Headless analyzer error: Java heap space (HeadlessAnalyzer) java.lang.OutOfMemoryError: Java heap space')}`))[0];
  assert.equal(out.detail, 'out of memory (Java heap space)');
  // abort without OOM
  const abort = jobsOf(one('x', 50, `##marks\n${lines('2026-01-02 09:00:00 ERROR (HeadlessAnalyzer) Abort due to Headless analyzer error: Could not find project (HeadlessAnalyzer) more')}`))[0];
  assert.equal(abort.detail, 'aborted: Could not find project');
  // a timed-out analysis is still saved afterwards: the timeout wins over the later success marker
  const timeout = jobsOf(one('x', 50, `##marks\n${lines('2026-01-02 09:00:00 ERROR (HeadlessAnalyzer) REPORT: Analysis timed out at 86400 seconds. Processing not completed for file: /x', '2026-01-02 09:00:01 INFO  (HeadlessAnalyzer) REPORT: Import succeeded')}`))[0];
  assert.deepEqual([timeout.state, timeout.detail], ['failed', 'timed out after 24 h']);
  assert.equal(jobsOf(one('x', 50, `##marks\n${lines('2026-01-02 09:00:00 ERROR (HeadlessAnalyzer) REPORT: Import failed for file: /x')}`))[0].detail, 'import failed');
  // an ERROR line with no success marker ends the run: process gone
  const err = jobsOf(one('x', 50, `${lines('2026-01-02 09:00:00 ERROR (Loader) Cannot read the file')}\n##marks\n##err\n${lines('2026-01-02 09:00:00 ERROR (Loader) Cannot read the file')}`))[0];
  assert.deepEqual([err.state, err.detail], ['failed', 'error: Cannot read the file']);
  // ... but not after the success marker
  const late = jobsOf(one('x', 50, `##marks\n${lines('2026-01-02 09:00:01 INFO  (HeadlessAnalyzer) REPORT: Import succeeded')}\n##err\n${lines('2026-01-02 09:00:00 ERROR (Loader) Cannot read the file')}`))[0];
  assert.equal(late.state, 'done');
  // no marker at all, process gone: failed
  const gone = jobsOf(one('crashed', 3600, `${lines('2026-01-02 03:00:00 INFO  (SomeAnalyzer) working')}\n##marks\n##err`))[0];
  assert.deepEqual([gone.state, gone.detail], ['failed', 'ended without a success marker']);
  // ... except in the first seconds: the wrapper may not have written its last line yet
  assert.deepEqual(jobsOf(one('fresh', 5, `${lines('2026-01-02 03:00:00 INFO  (SomeAnalyzer) working')}\n##marks`)), []);
});

test('stopped: a run the user stopped is neutral, not failed; other failures stay failed', () => {
  const state = (progress, marks = '') => jobsOf(one('x', 50, `##marks\n${marks}\n##progress\n>${progress}`))[0];
  const first = state('2026-01-02 09:31:40Z failed after 65.8 min: exit 1 stopped by user');
  assert.deepEqual([first.state, first.detail, first.durationSec], ['stopped', 'exit 1 stopped by user', 3948]);
  const last = state('2026-01-02 09:31:41Z failed after 1 attempt(s): stopped by user; not retrying');
  assert.deepEqual([last.state, last.detail], ['stopped', 'stopped by user; not retrying']);
  assert.equal(state('2026-01-02 09:31:41Z failed after 2 attempt(s): stopped by user; not retrying').state, 'stopped');
  assert.equal(state('2026-01-02 09:31:41Z failed after 2 attempt(s): exit 1 OutOfMemoryError; not retrying').state, 'failed');
  // the before-start line (no attempt ran) is stopped too, whatever the previous run's log marks say
  const before = state('2026-01-02 09:31:41Z stopped by user before the analysis started; not retrying', 'ERROR (GTimerTask) java.lang.OutOfMemoryError: Java heap space');
  assert.deepEqual([before.state, before.detail], ['stopped', 'stopped by user before the analysis started; not retrying']);
  assert.equal(normalizeResult({ jobs: [first] }).jobs[0].state, 'stopped', 'normalization keeps the state');
  assert.equal(jobsOf(one('x', 50, `##progress\n>2026-01-02 09:31:41Z failed after 1 attempt(s): stopped by user; not retrying`), { keepFinishedHours: 0 }).length, 0, 'kept like done and failed: keepFinishedHours applies');
});

test('the project listing skips the supervisor\'s per-attempt copies', () => {
  const copy = new RegExp(ghidra.COPY_NAME);
  for (const name of ['demo-101321.attempt1', 'demo-101321-t12.attempt12', 'demo.killed', 'demo.killed.2', '.killed.demo']) assert.ok(copy.test(name), name);
  for (const name of ['demo-101321', 'demo-101321-t12', 'attempt1', 'killed-demo', 'demo.attempts']) assert.equal(copy.test(name), false, name);
  const script = ghidra.script('windows', { projectsDir: 'C:/work/projects' }, helpers);
  assert.ok(script.includes(`-notmatch '${ghidra.COPY_NAME}'`), 'the Windows listing filters the names');
  assert.ok(ghidra.script('linux', { projectsDir: '/work/projects' }, helpers).includes(`grep -v -E '${ghidra.COPY_NAME}'`), 'the POSIX listing filters the names');
});

test('a running process wins over old failure markers in the same project', () => {
  const text = one('demo-app', 20, `${lines(...OOM_LOG)}\n##marks\n${lines(...OOM_LOG.slice(1, 3))}`);
  const jobs = jobsOf(text, {}, withJava());
  assert.deepEqual(jobs.map((j) => [j.label, j.state]), [['Ghidra · demo-app', 'running']]);
});

test('expired: finished and failed rows older than keepFinishedHours are dropped, 0 hides them all', () => {
  const names = (options) => jobsOf(SECTION, options).map((j) => j.label.replace('Ghidra · ', ''));
  // demo-app has no process in these runs, so its 30 s old log with no marker counts as failed
  assert.deepEqual(names({}), ['demo-app', 'old-tool', 'no-progress', 'crashed'], 'stale-tool is 27 h old');
  assert.deepEqual(names({ keepFinishedHours: 1 }), ['demo-app', 'old-tool', 'no-progress', 'crashed']);
  assert.deepEqual(names({ keepFinishedHours: 0.5 }), ['demo-app', 'old-tool', 'no-progress'], 'crashed is 1 h old');
  assert.deepEqual(names({ keepFinishedHours: 30 }), ['demo-app', 'old-tool', 'stale-tool', 'no-progress', 'crashed']);
  assert.deepEqual(names({ keepFinishedHours: 0 }), []);
  // a running analysis stays even when its log is older than that
  assert.equal(jobsOf(one('demo-app', 999999, ''), { keepFinishedHours: 0 }, withJava()).length, 1);
});

test('a job keeps its state and generic fields through normalization, failed included', () => {
  const j = normalizeResult({ jobs: jobsOf(SECTION).concat(jobsOf(one('oom', 50, `##marks\n${lines(...OOM_LOG.slice(1, 3))}`))) }).jobs;
  assert.deepEqual(j.map((x) => x.state), ['failed', 'done', 'done', 'failed', 'failed']);
  assert.equal(j[1].durationSec, 18);
  assert.equal(normalizeResult({ jobs: [{ label: 'x', state: 'bogus' }] }).jobs[0].state, 'running');
  const run = normalizeResult({ jobs: jobsOf(SECTION, {}, withJava()) }).jobs.find((x) => x.state === 'running');
  assert.equal(run.sections[0].title, 'Phases (analyzers that logged)');
  assert.equal(run.stats.find((s) => s.label === 'Command').kind, 'code');
});

// Real shape of the script's output on Windows: CRLF lines, the ghidra.log of a finished run. Same sections, same ">" prefix.
test('Windows output shape: CRLF lines, the ghidra.log of a finished run', () => {
  const text = [
    '##project\ttesthost\t4',
    '>2026-01-02 07:59:49 INFO  (HeadlessAnalyzer) REPORT: Analysis succeeded for file: file:///C:/work/in/demo.exe  ',
    '>2026-01-02 07:59:49 INFO  (HeadlessAnalyzer) REPORT: Import succeeded  ',
    '##first',
    '>2026-01-02 07:59:30 INFO  (HeadlessAnalyzer) HEADLESS: execution starts',
    '##marks',
    '>2026-01-02 07:59:49 INFO  (HeadlessAnalyzer) REPORT: Save succeeded for: /demo.exe (testhost:/demo.exe)  ',
    '>2026-01-02 07:59:49 INFO  (HeadlessAnalyzer) REPORT: Import succeeded  ',
    '##err',
    '##phases',
    '>2026-01-02 07:59:42 INFO  (HeadlessAnalyzer) ANALYZING all memory and code: file:///C:/work/in/demo.exe  ',
    '>2026-01-02 07:59:42 WARN  (NoReturnFunctionAnalyzer) Ignoring leading underscores  ',
    '>2026-01-02 07:59:47 INFO  (ApplyDataArchiveAnalyzer) Applied data type archive: windows_vs12_64  ',
    '##pfirst',
    '>2026-01-02 07:59:32Z analyze C:\\work\\in\\demo.exe (0 MB) as \'testhost\', heap 15G, timeout 24h; log C:\\work\\projects\\testhost.ghidra.log',
    '##progress',
    '>2026-01-02 07:59:52Z done in 0.3 min: 1582 functions, 79501 instructions',
    '##pdone',
    '>2026-01-02 07:59:52Z done in 0.3 min: 1582 functions, 79501 instructions',
  ].join('\r\n');
  const [job] = jobsOf(text);
  assert.deepEqual([job.id, job.state, job.detail, job.durationSec, job.finishedAgoSec], ['ghidra-testhost', 'done', '1582 functions, 79501 instructions', 18, 4]);
  assert.deepEqual(job.sections[0].items.map((i) => [i.label, i.value]), [['1. NoReturnFunctionAnalyzer', '+0s'], ['2. ApplyDataArchiveAnalyzer', '+5s']]);
});

test('phaseHistory: the first line of each analyzer after the analysis starts, relative to it', () => {
  const p = ghidra.phaseHistory([
    '2026-01-02 03:00:30 INFO  (HeadlessAnalyzer) ANALYZING all memory and code: x',
    '2026-01-02 03:00:31 WARN  (NoReturnFunctionAnalyzer) a',
    '2026-01-02 03:00:40 INFO  (GhidraScript) not an analyzer',
    '2026-01-02 03:05:31 INFO  (FormatStringAnalyzer) b',
  ]);
  assert.deepEqual(p, [{ label: 'NoReturnFunctionAnalyzer', atSec: 1 }, { label: 'FormatStringAnalyzer', atSec: 301 }]);
  assert.deepEqual(ghidra.phaseHistory([]), []);
});

test('scripts read only, quote the folder(s), and fit each OS', () => {
  const ps = ghidra.script('windows', { projectsDir: "C:\\work\\it's" }, helpers);
  assert.match(ps, /\$d = 'C:\\work\\it''s'/);
  assert.match(ghidra.script('macos', { projectsDir: '~/ghidra/projects' }, helpers), /d="\$HOME"'\/ghidra\/projects'/);
  assert.match(ghidra.script('macos', { projectsDir: '/p' }, helpers), /stat -f %m/);
  assert.match(ghidra.script('linux', { projectsDir: '/p' }, helpers), /stat -c %Y/);
  // Every log line is prefixed; a project whose files vanish between ls and stat is skipped instead of breaking the arithmetic.
  assert.match(ps, /\$run \| Select-Object -Last 30 \| ForEach-Object \{ ">\$_" \}/);
  assert.match(ps, /\$run \| Where-Object \{ \$_ -match '[^']*Abort due to[^']*' \}/);
  assert.match(ps, /\$fs\.Length - 8388608/, 'a log is read from its last 8 MB at most');
  assert.match(ps, /'##phases'/);
  const sh = ghidra.script('linux', { projectsDir: '/p' }, helpers);
  assert.match(sh, /cur \| tail -n 30 \| sed 's\/\^\/>\/'/);
  assert.match(sh, /cur \| grep -E '[^']*Abort due to[^']*' \| tail -n 12 \| sed 's\/\^\/>\/'/);
  assert.match(sh, /tail -c 8388608 -- "\$f"/);
  assert.match(sh, /mt=\$\(stat -c %Y [^\n]*2>\/dev\/null \| sort -n \| tail -n 1\)\n\[ -n "\$mt" \] \|\| continue\nprintf '##project/);
  assert.match(sh, /echo '##phases'\ncur \| awk '\/ANALYZING all memory\//);
  // Two folders: one block each.
  assert.equal(ghidra.script('linux', { projectsDir: ['/p', '/q'] }, helpers).split('\nd=').length - 1, 2);
  assert.equal(ghidra.script('windows', { projectsDir: ['C:\\a', 'C:\\b'] }, helpers).split('$d = ').length - 1, 2);
  for (const os of ghidra.os) assert.doesNotMatch(ghidra.script(os, { projectsDir: '/p' }, helpers), /\b(rm|Remove-Item|Set-Content|Out-File|mv|kill|Stop-Process)\b/);
  assert.equal(ghidra.validate({}).length, 1);
  assert.equal(ghidra.validate({ projectsDir: [] }).length, 1);
  assert.equal(ghidra.validate({ projectsDir: ['/a', '/b'], keepFinishedHours: 12 }).length, 0);
  assert.equal(ghidra.validate({ projectsDir: '/a', keepFinishedHours: 'x' }).length, 1);
  assert.deepEqual(ghidra.validate({ projectsDir: '/a', recentMinutes: 30 }), ['recentMinutes was renamed keepFinishedHours (hours)']);
});

// A real analyzeHeadless line names "<project>/<folder in the project>": the project is the part before the "/".
const FOLDER_CMD = '/opt/jdk/bin/java -cp /opt/ghidra/Utility.jar ghidra.Ghidra ghidra.app.util.headless.AnalyzeHeadless /data/projects demo-app/firmware -import /data/in/fw.bin';
const javaWith = (cmd) => ({ [PROCS_ID]: addCpu(parseProcs([[10, 1, 'java', '100.00', 7_000_000_000, 400, '/opt/jdk/bin/java', cmd].join('\t')].join('\n'), 'windows'), {}, 1_000_000) });

test('a project folder after the project name ("demo-app/firmware") is not part of the name: one running row, no failed twin', () => {
  const jobs = jobsOf(SECTION, {}, javaWith(FOLDER_CMD)).filter((j) => /demo-app/.test(j.label));
  assert.deepEqual(jobs.map((j) => [j.id, j.state]), [['ghidra-demo-app', 'running']]);
  assert.equal(jobs[0].project, 'fw.bin');
  // a quoted project with a folder, and an option where the project would be: no name, and no crash
  assert.equal(jobsOf(SECTION, {}, javaWith(FOLDER_CMD.replace('demo-app/firmware', '"demo-app/firmware"'))).filter((j) => j.state === 'running')[0].id, 'ghidra-demo-app');
  const odd = jobsOf(SECTION, {}, javaWith('java ghidra.app.util.headless.AnalyzeHeadless /data/projects -import /data/in/fw.bin')).filter((j) => j.state === 'running');
  assert.deepEqual(odd.map((j) => j.label), ['Ghidra · headless'], 'a name that starts with "-" is an option, not a project');
});

test('the running row carries its command line and its parents\' for the job policy; finished rows carry none', () => {
  const parent = 'bash /opt/tools/run-analysis.sh --local "remotes offline"';
  const table = [[9, 1, 'bash', '0.10', 2000, 900, '/bin/bash', parent], [10, 9, 'java', '100.00', 7_000_000_000, 400, '/opt/jdk/bin/java', FOLDER_CMD]];
  const shared = { [PROCS_ID]: addCpu(parseProcs(table.map((f) => f.join('\t')).join('\n'), 'windows'), {}, 1_000_000) };
  const jobs = jobsOf(SECTION, {}, shared);
  assert.deepEqual(jobs.find((j) => j.state === 'running').policyText, [FOLDER_CMD, parent]);
  assert.ok(jobs.filter((j) => j.state !== 'running').every((j) => j.policyText === undefined));
});

// The log of a project is appended to by every run: yesterday's run died of OOM, today's succeeded.
const APPENDED = [
  '2026-01-02 10:00:00 INFO  (HeadlessAnalyzer) HEADLESS: execution starts',
  '2026-01-02 10:00:05 INFO  (HeadlessAnalyzer) REPORT: Processing input files:',
  '2026-01-02 10:00:06 INFO  (HeadlessAnalyzer) ANALYZING all memory and code: file:///a.bin',
  '2026-01-02 10:05:00 INFO  (HeadlessAnalyzer) REPORT: Analysis succeeded for file: file:///a.bin',
  '2026-01-02 10:05:30 INFO  (HeadlessAnalyzer) REPORT: Save succeeded for: /a.bin (proj:/a.bin)',
  '2026-01-02 10:05:30 INFO  (HeadlessAnalyzer) REPORT: Import succeeded',
];

test('appended log: only the last run counts, a success after an old out-of-memory is done with the new run\'s duration', () => {
  // what the script prints: the sections of the last run only (see test/real-shell.test.mjs for the script itself)
  const text = one('proj', 600, `${lines(...APPENDED)}\n##first\n${lines(APPENDED[0])}\n##marks\n${lines(...APPENDED.slice(3))}`);
  const [job] = jobsOf(text);
  assert.deepEqual([job.state, job.detail, job.durationSec], ['done', 'finished', 330]);
});

test('"REPORT: Analysis succeeded" is one of the marks the script picks, so a running row says "finishing"', () => {
  const marks = new RegExp(ghidra.MARKS);
  const log = ['2026-01-02 10:00:06 INFO  (HeadlessAnalyzer) ANALYZING all memory and code: file:///a.bin', ...APPENDED.slice(3, 4)];
  assert.deepEqual(log.filter((l) => marks.test(l)), [APPENDED[3]], 'what the script prints in ##marks');
  const progress = jobsOf(one('demo-app', 5, `${lines(...log)}\n##marks\n${lines(...log.filter((l) => marks.test(l)))}`), {}, withJava())[0].progress;
  assert.match(progress.label, /^finishing \(scripts, save\)/);
  // ... and it does not end the run: with no process left and no import or save marker the run is not "done"
  assert.equal(jobsOf(one('x', 100, `##marks\n${lines(APPENDED[3])}`))[0].state, 'failed');
});

// A script run over an existing project (a query server): `-process` with no `-import` is not an analysis.
const SERVER_CMD = '/opt/jdk/bin/java -cp /opt/ghidra/Utility.jar ghidra.Ghidra ghidra.app.util.headless.AnalyzeHeadless /data/projects demo-app -process -noanalysis -postScript Query.java --serve 9000';
const FINISHED = `${lines(...APPENDED)}\n##first\n${lines(APPENDED[0])}\n##marks\n${lines(...APPENDED.slice(3))}`;

test('-process with no -import is no analysis: no running row, no estimate, the finished log stays done', () => {
  const memory = new Map([['demo-app', 3300]]);
  const jobs = jobsOf(one('demo-app', 100_000, FINISHED), { keepFinishedHours: 48 }, javaWith(SERVER_CMD), { durations: memory });
  assert.deepEqual(jobs.map((j) => [j.id, j.state]), [['ghidra-demo-app', 'done']], 'one row, from the log, not a second one for the process');
  assert.equal(jobs[0].progress, undefined);
  assert.equal(jobs[0].etaSeconds, undefined);
  assert.equal(jobs.some((j) => j.state === 'running'), false);
  // quoted and "project/folder" forms, and -process before the project's other options
  for (const cmd of [SERVER_CMD.replace('demo-app', '"demo-app/fw"'), SERVER_CMD.replace('-noanalysis ', '')]) {
    assert.deepEqual(jobsOf(one('demo-app', 100_000, FINISHED), { keepFinishedHours: 48 }, javaWith(cmd)).map((j) => j.state), ['done']);
  }
});

test('-import still makes a running analysis with its estimate, also when -process is named too', () => {
  const memory = new Map([['demo-app', 3300]]);
  for (const cmd of [FOLDER_CMD, SERVER_CMD + ' -import /data/in/fw.bin']) {
    const [run] = jobsOf(one('demo-app', 5, lines('2026-01-02 03:00:00 INFO  (HeadlessAnalyzer) IMPORTING: file:///x')), {}, javaWith(cmd), { durations: memory });
    assert.equal(run.state, 'running');
    assert.deepEqual([run.progress.total, run.progress.estimate], [3300, true]);
  }
});

test('a command line with neither -import nor -process is read as an analysis, as before', () => {
  const [run] = jobsOf(one('demo-app', 5, lines('2026-01-02 03:00:00 INFO  (HeadlessAnalyzer) IMPORTING: file:///x')), {}, javaWith('java ghidra.app.util.headless.AnalyzeHeadless /data/projects demo-app'));
  assert.equal(run.state, 'running');
  assert.equal(run.progress.label, 'importing');
  // an option that only contains the word is not the option
  assert.equal(jobsOf('', {}, javaWith('java ghidra.app.util.headless.AnalyzeHeadless /data/projects demo-app -postScript my-process.java'))[0].state, 'running');
});
